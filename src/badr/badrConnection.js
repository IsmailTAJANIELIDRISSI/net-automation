"use strict";
/**
 * BADRConnection – drives the BADR Microsoft Edge over CDP.
 *
 * portnet-automation-playwright port of the connection layer described in
 * HUMAN_BEHAVIOUR_SPEC.md (§3 launch/CDP, §4 stealth, §5–§6 human layer,
 * §8 login, §11 F5 recovery): same launch flags, 127.0.0.1 CDP probe/retries,
 * human-layer install order (stealth → CDP log → F5 net hook → F5 watcher →
 * dialog acceptor), login by real typing + outcome polling, and Accueil via
 * the Accueil button / one reload instead of goto(hab_index).
 *
 * Kept compatible with this app: every BADR Page/Frame/Locator is wrapped by
 * the BADR pacing proxy (badrPacing.wrap), and the login guard
 * (pacing.beforeLogin / beforeExpiryRelogin) still runs before every login.
 */

const { chromium } = require("playwright");
const { spawn, spawnSync } = require("child_process");
const http = require("http");
const path = require("path");
const fs = require("fs");
const config = require("../config/config");
const { createLogger } = require("../utils/logger");
const pacing = require("./badrPacing");
const { humanPause, humanType } = require("./human");
const { installHumanLayer, detachHumanLayer, clickHuman } = require("./humanLayer");
const {
  BadrF5Error,
  isF5Error,
  badrNetHookInit,
  isRejectedPage,
  recoverHome,
  pageState,
  screenInfo,
  clearBlockState,
  writeBlockState,
  solveChallengeByReload,
} = require("./badrF5");
const { acceptBadrDialogs } = require("./tabNav");
const { dumpF5Evidence } = require("./actionLog");
const f5Alert = require("./badrF5Alert");

const log = createLogger("BADRConnection");

class BADRConnection {
  constructor() {
    this.browser = null;
    this.rawContext = null;
    this.context = null;
    this.page = null;
    this.edgeProcess = null;
    this.human = null; // HumanLayer (badrStealth.js) when active
    this.lastSupportId = "";
    // Last time F5 answered an XHR/document with its « Request Rejected » page
    // (epoch ms) + details. A refused PrimeFaces AJAX call leaves the
    // "Traitement en cours" overlay up forever — _waitBadrIdle() watches this
    // timestamp to refresh + retry instead of waiting the whole busy timeout.
    this.lastF5XhrAt = 0;
    this.lastF5XhrInfo = null;
    // F5 JS challenge page (« Please enable JavaScript… ») served as the HTTP
    // 200 answer to an AJAX POST: JSF ignores it → the veil never clears.
    this.lastF5ChallengeAt = 0;
    this.lastF5ChallengeInfo = null;
    // Non-beacon F5 refusals: total for the run + since the last progress (a DUM
    // signed / a login OK). The fuse stops a run that keeps being refused
    // without progress instead of hammering the IP.
    this.f5Refusals = 0;
    this.f5RefusalsSinceProgress = 0;
    this.f5LastInfo = null;
    this.f5FuseAt = 0;
    // Reconnects (logins) done AFTER the initial login — max 1 per run.
    this.reloginCount = 0;
    // Sticky « Request Rejected » recoveries done this run (clear cookies + ONE
    // reload each). Capped: a second rejection after the cookie clear = stop.
    this.stickyRejections = 0;
    // Pages whose « response » stream already feeds the F5 watcher (idempotent
    // watchF5Responses: popups opened by the finalize flows register here too).
    this._f5WatchedPages = new WeakSet();
  }

  // ── F5 (BIG-IP ASM) state ─────────────────────────────────────────────────

  /**
   * True when the current page is F5 ASM's « Request Rejected » page.
   * On this BADR portal that page is bound to the profile's ASM cookies
   * (TSPD_101 / TS* / JSESSIONID): clearing the cookies + ONE reload brings the
   * login page back. Waiting or reloading without clearing never helps.
   */
  async isF5Rejected() {
    try {
      const r = await isRejectedPage(pacing.unwrap(this.page));
      if (!r.rej) return false;
      if (r.sid) this.lastSupportId = r.sid;
      return true;
    } catch {
      return false;
    }
  }

  /** Clear the automation profile's cookies (CDP Network.clearBrowserCookies). */
  async clearProfileCookies() {
    try {
      const cdp = await this.context.newCDPSession(this.page);
      await cdp.send("Network.clearBrowserCookies");
      await cdp.detach().catch(() => {});
      return true;
    } catch (e) {
      log.warn("Network.clearBrowserCookies failed — fallback context.clearCookies()", {
        message: e.message,
      });
      try {
        await this.context.clearCookies();
        return true;
      } catch (e2) {
        log.warn("context.clearCookies() failed too", { message: e2.message });
        return false;
      }
    }
  }

  /**
   * Page state read from the DOM (never the URL alone):
   * 'home' | 'session' (session-active prompt) | 'login' | 'rejected' (F5
   * Request Rejected page) | 'challenge' (F5 "Please enable JavaScript" page)
   * | 'unknown'.
   */
  async loginPageState() {
    try {
      const st = await pageState(pacing.unwrap(this.page));
      return st.state;
    } catch {
      return "unknown";
    }
  }

  /** Visible login messages (e.g. « Utilisateur ou mot de passe erroné »). */
  async loginMessages() {
    try {
      return await this.page.evaluate(() =>
        Array.from(
          document.querySelectorAll(
            ".ui-growl-message, .ui-messages-error, .ui-message-error, .ui-growl-item-container",
          ),
        )
          .filter((e) => e.offsetParent !== null)
          .map((e) => (e.innerText || "").replace(/\s+/g, " ").trim().slice(0, 200))
          .filter(Boolean),
      );
    } catch {
      return [];
    }
  }

  // ── Edge launch / CDP connection ──────────────────────────────────────────

  /** True when an Edge DevTools endpoint answers on the debugging port. */
  async edgePortAnswers(timeoutMs = 1500) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (!done) {
          done = true;
          resolve(ok);
        }
      };
      try {
        const req = http.get(
          {
            host: "127.0.0.1",
            port: config.badr.debuggingPort,
            path: "/json/version",
            timeout: timeoutMs,
          },
          (res) => {
            res.resume();
            finish(res.statusCode === 200);
          },
        );
        req.on("timeout", () => {
          req.destroy();
          finish(false);
        });
        req.on("error", () => finish(false));
      } catch {
        finish(false);
      }
    });
  }

  /**
   * Spawn a fresh Edge instance with remote debugging enabled.
   * Mirrors Python's start_fresh_edge() + the human-profile flags of
   * HUMAN_BEHAVIOUR_SPEC.md §3.1 (normal maximized window, no crash bubbles /
   * infobars, background throttling off).
   */
  async startFreshEdge() {
    const { browserPath, debuggingPort, userDataDir } = config.badr;

    // Ensure profile dir exists
    if (!fs.existsSync(userDataDir)) {
      fs.mkdirSync(userDataDir, { recursive: true });
      log.info(`Created browser profile dir: ${userDataDir}`);
    }

    log.info(`Launching BADR browser (${browserPath}) on port ${debuggingPort}...`);

    this.edgeProcess = spawn(
      browserPath,
      [
        `--remote-debugging-port=${debuggingPort}`,
        `--user-data-dir=${userDataDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-popup-blocking",
        // Same human-profile flags as the BADR reference app: a normal
        // maximized window, no "restore pages?" / session-crashed bubbles, no
        // infobars, background throttling off.
        "--start-maximized",
        "--hide-crash-restore-bubble",
        "--disable-session-crashed-bubble",
        "--disable-infobars",
        "--disable-notifications",
        "--disable-sync",
        "--disable-component-update",
        "--disable-background-networking",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--disable-features=msEdgeEnableNurturingFramework,msEdgeWelcomeExperience,msImplicitSignIn,Translate,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling",
      ],
      { detached: false, stdio: "ignore" },
    );

    this.edgeProcess.on("error", (err) => {
      log.error("Edge process error", { message: err.message });
    });

    // Give Edge time to start and expose CDP endpoint (local, no BADR request).
    log.info("Waiting for Edge to start…");
    await new Promise((r) => setTimeout(r, 4000));
    log.info("Edge started");
  }

  /**
   * Connect Playwright to the running Edge instance via CDP.
   * Mirrors Python's connect_to_edge() + HUMAN_BEHAVIOUR_SPEC.md §3.2/§6.2:
   *   127.0.0.1 (never localhost), 10 tries × 1 s,
   *   raw context → block detection → HumanLayer (stealth + CDP input) →
   *   pacing proxy → F5 network hook in every document → F5 response watcher →
   *   dialog acceptor (Playwright auto-DISMISSES window.confirm() otherwise!).
   */
  async connectToEdge() {
    const { debuggingPort } = config.badr;
    // 127.0.0.1 (not localhost): on Windows localhost resolves to ::1 first and
    // Edge's DevTools port only listens on IPv4 → ECONNREFUSED ::1:9222.
    const cdpUrl = `http://127.0.0.1:${debuggingPort}`;
    log.info(`Connecting Playwright via CDP → ${cdpUrl}`);

    let lastErr = null;
    for (let i = 0; i < 10; i++) {
      try {
        this.browser = await chromium.connectOverCDP(cdpUrl);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        await pacing.sleep(1000);
      }
    }
    if (lastErr) throw lastErr;

    const contexts = this.browser.contexts();
    const rawContext = contexts.length
      ? contexts[0]
      : await this.browser.newContext();
    this.rawContext = rawContext;

    // Stop-when-blocked: watch BADR responses / failed requests (429/403, resets).
    pacing.attachBlockDetection(rawContext);

    // Human-emulation layer (badrStealth.js): anti-remnant script on every new
    // document + real CDP mouse/keyboard/wheel for the clicks and typing below.
    // Best effort: a failure leaves plain Playwright behavior.
    this.human = await installHumanLayer(rawContext);

    // Every BADR page goes through the pacing layer (think pauses, rate limit,
    // action journal, stop-when-blocked) — see badrPacing.js. The same proxies
    // are returned for popups / context.pages(), so page identity checks hold.
    this.context = pacing.wrap(rawContext);

    const pages = this.context.pages();
    this.page = pages.length ? pages[0] : await this.context.newPage();
    this.page.setDefaultTimeout(config.timeout);

    // F5 network hook (badrF5.js): XMLHttpRequest wrap installed in EVERY
    // frame/document before page scripts — keeps the last response heads/tails
    // (challenge page in an AJAX answer, support IDs) that the page-level
    // response watcher cannot read reliably inside iframes.
    await rawContext.addInitScript(badrNetHookInit).catch((e) =>
      log.warn("addInitScript(badrNetHookInit) failed", { message: e.message }),
    );
    for (const p of rawContext.pages()) {
      await p.evaluate(badrNetHookInit).catch(() => {});
    }

    const rawPage = pacing.unwrap(this.page);
    this.watchF5Responses(rawPage);
    // Playwright auto-DISMISSES window.confirm() when no dialog listener is
    // attached → BADR's « Les modifications apportées … Voulez-vous continuer ? »
    // returned false and the tab switch was cancelled. Accept them.
    acceptBadrDialogs(rawPage);

    log.info("Playwright connected to Edge");
  }

  /**
   * Watch the wire for F5 « Request Rejected » / « Please enable JavaScript »
   * answers to XHR/fetch/document requests. When F5 refuses a PrimeFaces AJAX
   * call, the response is a 200 with the tiny rejection page: the PrimeFaces
   * callback never runs, so BADR's "Traitement en cours" overlay stays up
   * forever. Recording when it happened lets waitBadrIdle() stop waiting,
   * refresh (back to Accueil) and retry.
   */
  watchF5Responses(page) {
    if (!page) return;
    if (!this._f5WatchedPages) this._f5WatchedPages = new WeakSet();
    if (this._f5WatchedPages.has(page)) return; // already watching this page
    this._f5WatchedPages.add(page);
    page.on("response", async (res) => {
      try {
        const req = res.request();
        const type = req.resourceType();
        if (type !== "xhr" && type !== "fetch" && type !== "document") return;
        const url = res.url();
        if (!/badr\.douane\.gov\.ma/i.test(url)) return;
        const headers = res.headers();
        const len = Number(headers["content-length"] || 0);
        if (len > 30000) return; // real pages ~250 KB, rejections ~250 B
        const ct = String(headers["content-type"] || "").toLowerCase();
        if (ct && !ct.includes("html") && !ct.includes("text")) return;
        const text = await res.text().catch(() => "");
        if (!text || text.length > 12000) return;
        const low = text.toLowerCase();
        const isRejected =
          low.includes("request rejected") ||
          low.includes("requested url was rejected");
        // F5 JS challenge served as the HTTP 200 answer to an AJAX POST
        // ("Please enable JavaScript to view the page content… Support ID").
        const isChallenge =
          !isRejected &&
          (low.includes("please enable javascript") ||
            (low.includes("support id is:") && text.length <= 30000));
        if (!isRejected && !isChallenge) return;
        const m = text.match(/support\s*id\s*(?:is)?\s*:?\s*<?(\d{5,})/i);
        let source = "";
        try {
          const pd = String(req.postData() || "");
          const mm = pd.match(/javax\.faces\.source=([^&]+)/);
          if (mm) source = decodeURIComponent(mm[1]).slice(0, 80);
        } catch {
          /* postData unavailable for this request type */
        }
        const pathOnly = url.replace(/^https?:\/\/[^/]+/, "");
        // AppDynamics telemetry beacons are NOT BADR traffic: a refusal there is
        // noise and must never count as a session signal or toward the fuse.
        if (/appdEum|adrum/i.test(pathOnly)) {
          log.debug("F5 refusal on an AppDynamics beacon (ignored)", { url: pathOnly });
          return;
        }
        // F5's own TSPD bootstrap/scripts (/TSPD/?type=10|11|20…) are served to
        // every browser and their JS/HTML mentions « Please enable JavaScript »:
        // never a refusal of OUR request.
        if (/^\/?TSPD\//i.test(pathOnly) || /\/TSPD\//i.test(pathOnly)) {
          log.debug("F5 TSPD asset (ignored for refusal counting)", { url: pathOnly });
          return;
        }
        const info = {
          at: Date.now(),
          url: pathOnly,
          source,
          supportId: m ? m[1] : "",
          kind: isChallenge ? "challenge" : "rejected",
        };
        if (isChallenge) {
          this.lastF5ChallengeAt = info.at;
          this.lastF5ChallengeInfo = info;
        } else {
          this.lastF5XhrAt = info.at;
          this.lastF5XhrInfo = info;
        }
        this.f5Refusals += 1;
        this.f5RefusalsSinceProgress += 1;
        this.f5LastInfo = info;
        log.warn(
          isChallenge
            ? "F5 'Please enable JavaScript' challenge page served to an XHR (BlockUI will stay up)"
            : "F5 'Request Rejected' on an XHR/document response",
          info,
        );
        // Team alert: EVERY refusal is emailed (even when the flow recovers
        // silently) — coalesced a few seconds, one mail per burst.
        f5Alert.detect(info, { count: this.f5RefusalsSinceProgress });
        // Archive the last XHRs to logs/badr_f5_evidence_*.json (Python _f5_evidence).
        dumpF5Evidence(page, info).catch(() => {});
        const fuse = config.f5?.fuseRefusals ?? 8;
        if (this.f5RefusalsSinceProgress >= fuse && !this.f5FuseAt) {
          this.f5FuseAt = info.at;
          log.error("F5 fuse tripped — too many refusals without progress; the run will stop", {
            count: this.f5RefusalsSinceProgress,
            ...info,
          });
        }
      } catch {
        /* a watcher error must never affect the page */
      }
    });
  }

  /**
   * Make a popup page a first-class BADR page, exactly like the main one:
   * pacing proxy (think pauses, rate cap, action journal, CDP human input),
   * dialog acceptor (Playwright auto-DISMISSES confirm() on a page with no
   * listener — and that is per page) and the F5 response watcher (a refusal in
   * a popup then feeds f5Since()/the fuse like one on the main page).
   * Idempotent: wrap() returns the same proxy and the watcher / dialog acceptor
   * keep per-page guards. Returns the paced proxy.
   */
  registerPopup(popup) {
    if (!popup) return popup;
    const raw = pacing.unwrap(popup);
    const paced = pacing.wrap(raw);
    try {
      this.watchF5Responses(raw);
    } catch {
      /* watcher registration is best effort */
    }
    acceptBadrDialogs(raw);
    return paced;
  }

  /** True when F5 refused an XHR/document response at/after `sinceMs`. */
  f5RejectedSince(sinceMs) {
    return this.lastF5XhrAt >= sinceMs;
  }

  /** True when an F5 JS challenge page answered an XHR at/after `sinceMs`. */
  f5ChallengeSince(sinceMs) {
    return this.lastF5ChallengeAt >= sinceMs;
  }

  /** Any non-beacon F5 refusal (Request Rejected OR JS challenge) since `sinceMs`. */
  f5Since(sinceMs) {
    return this.f5RejectedSince(sinceMs) || this.f5ChallengeSince(sinceMs);
  }

  /** True once the refusal fuse tripped (too many F5 refusals without progress). */
  f5FuseTripped() {
    return this.f5FuseAt > 0;
  }

  /**
   * Throws kind "fuse" when the refusal fuse tripped. Called before every
   * network step of the recovery/login flows: once tripped, NOT ONE more
   * request is sent.
   */
  throwIfFuse() {
    if (this.f5FuseTripped()) {
      throw this._f5Stop(
        `F5 a refusé ${this.f5RefusalsSinceProgress} requêtes depuis le dernier DUM signé — arrêt (fuse, support ID ${this.f5LastInfo?.supportId || this.lastSupportId || "?"})`,
        "fuse",
        this.f5LastInfo?.supportId || this.lastSupportId || "",
      );
    }
  }

  /**
   * Build an F5 hard-stop error AND email the team (stop alert). Every
   * hard-stop throw goes through here so no stop is ever silent; the same stop
   * reported twice (connection + main process) is de-duplicated by badrF5Alert.
   */
  _f5Stop(message, kind, supportId = "") {
    const err = new BadrF5Error(message, { kind, supportId: supportId || "" });
    try {
      f5Alert.stop(err);
    } catch {
      /* an alert problem must never replace the F5 error */
    }
    return err;
  }

  /** Progress (DUM signed / login OK): resets the fuse counter + cooldown file. */
  async noteProgress() {
    this.f5RefusalsSinceProgress = 0;
    this.f5FuseAt = 0;
    await clearBlockState().catch(() => {});
  }

  // ── Login ─────────────────────────────────────────────────────────────────

  /**
   * Fill a field and VERIFY the value; on mismatch retype and re-check up to 3
   * times (Python parity: Edge autofill once doubled the password → 16 chars
   * for 8 expected). Still wrong → throw: the caller never clicks with a wrong
   * value. Typing goes through the human layer (real CDP keys) when active.
   */
  async fillAndVerify(selector, value) {
    const field = this.page.locator(selector);
    await field.waitFor({ state: "visible", timeout: config.timeout });
    const want = String(value);
    await humanType(field, want); // type key-by-key (instant fill when disabled)
    for (let check = 1; check <= 3; check++) {
      const current = await field.inputValue();
      if (current === want) return;
      log.warn("Field value wrong after typing — clearing and retyping", {
        check,
        got: current.length,
        expected: want.length,
      });
      // Retype through the human layer (real keys) instead of an instant
      // fill — an instant value swap on a password field looks like a paste.
      await humanType(field, want);
    }
    const finalValue = await field.inputValue();
    if (finalValue !== want) {
      throw new Error(
        `Champ ${selector} toujours incorrect après 3 corrections (longueur ${finalValue.length} vs attendu ${want.length}) — action annulée`,
      );
    }
  }

  /** Back-compat alias (old name used by this app's connection). */
  async _fillAndVerify(selector, value) {
    return this.fillAndVerify(selector, value);
  }

  /**
   * Open the BADR login URL. A navigation that gets NO http answer at all within
   * the timeout is F5 doc failure mode 4 (network/IP-level block: new TCP killed
   * at TLS / fresh browser hangs). Nothing in code helps then — no reload, no
   * Edge restart, no retry: stop (do NOT hammer). The cooldown is OFF by
   * default (no block time); when configured, let it expire.
   */
  async gotoLoginPage() {
    try {
      await this.page.goto(config.badr.url, { waitUntil: "domcontentloaded" });
    } catch (navErr) {
      const msg = String(navErr?.message || "");
      if (navErr?.name === "TimeoutError" || /Timeout \d+ms exceeded/i.test(msg)) {
        throw this._f5Stop(
          `BADR ne répond pas (navigation sans réponse HTTP — blocage réseau/IP probable, mode 4 F5): ${msg.split("\n")[0]}`,
          "ipblock",
        );
      }
      throw navErr;
    }
  }

  /**
   * Navigate to BADR and log in.
   *   1. login guard (≤ 3 logins / 15 min, pause before a quick 2nd login)
   *   2. goto login URL (BadrF5Error ipblock if no HTTP answer)
   *   3. sticky F5 rejection at opening → clear cookies + ONE reload
   *   4. F5 challenge → one reload; rejected → stop
   *   5. persistent profile already logged in (home) → skip login
   *   6. type password with verification → pause → human click Connexion →
   *      wait the REAL outcome (home / session prompt / error / rejected)
   *   7. active-session prompt → click it (mouse, JS click fallback) → outcome
   */
  async navigateAndLogin(reason = "connexion", { atLoginPage = false } = {}) {
    this.throwIfFuse();
    // ≤ 3 logins / 15 min, a pause before a quick second login (badrPacing).
    await pacing.beforeLogin(typeof reason === "string" ? reason : "connexion");

    // atLoginPage: the caller already loaded the login URL after clearing the
    // cookies (sticky-rejection recovery) — no second goto (one reload only).
    if (!atLoginPage) await this.gotoLoginPage();

    // F5 ASM « Request Rejected » at opening: bound to the profile's ASM cookies
    // (TSPD_101 / TS* / JSESSIONID) → clear cookies + ONE reload. Reloading
    // without clearing, or waiting, never helps (the refusal is cookie-sticky).
    if (await this.isF5Rejected()) {
      if (atLoginPage) {
        // The recovery reload (cookies already cleared) was refused again → stop.
        throw this._f5Stop(
          `F5 'Request Rejected' persists after clearing cookies (support ID ${this.lastSupportId || "?"})`,
          "sticky",
          this.lastSupportId || "",
        );
      }
      log.warn(
        "F5 'Request Rejected' at login page — clearing automation profile cookies and reloading once",
        { supportId: this.lastSupportId || "?" },
      );
      await this.clearProfileCookies();
      await this.page.waitForTimeout(800);
      await this.gotoLoginPage();
      if (await this.isF5Rejected()) {
        // Second rejection after the ONE allowed cookie-clear + reload → stop
        // (do not loop).
        throw this._f5Stop(
          `F5 'Request Rejected' persists after clearing cookies (support ID ${this.lastSupportId || "?"})`,
          "sticky",
          this.lastSupportId || "",
        );
      }
      log.info("Login page reloaded without F5 rejection");
      f5Alert.remedy(
        "Rejet F5 « Request Rejected » sur la page de login — cookies du profil effacés + 1 reload",
        "OK (page de login sans rejet)",
        {
          kind: "sticky",
          supportId: this.lastSupportId || "",
          flow: `login (${reason})`,
        },
      );
    }

    // Persistent profile: a leftover BADR session may land directly on Accueil.
    let state = await this.loginPageState();
    if (state === "challenge") {
      // F5 JS challenge (« Please enable JavaScript ») served as the document:
      // ONE reload runs the TSPD script → login form / Accueil / rejected.
      log.warn("F5 JS challenge on the login URL — one reload (TSPD script)");
      await solveChallengeByReload(pacing.unwrap(this.page), 30000);
      state = await this.loginPageState();
      f5Alert.remedy(
        "Challenge JS F5 sur la page de login — 1 reload (script TSPD)",
        `état=${state}`,
        {
          kind: "challenge",
          supportId: this.lastF5ChallengeInfo?.supportId || this.lastSupportId || "",
          flow: `login (${reason})`,
        },
      );
    }
    if (state === "rejected") {
      throw this._f5Stop(
        `F5 'Request Rejected' on the login URL after reload (support ID ${this.lastSupportId || "?"})`,
        "sticky",
        this.lastSupportId || "",
      );
    }
    if (state === "home") {
      log.info("BADR session already active (persistent profile) — skipping login");
      return;
    }

    // NOTE: BADR authenticates via USB certificate – no username field exists.
    log.info("Waiting for password field…");
    await this.page.waitForSelector("#connexionForm\\:pwdConnexionId", {
      timeout: config.timeout,
    });

    if (!config.badr.password) {
      log.warn("BADR_PASSWORD is empty in .env — login form left as-is");
      return;
    }

    // Click Connexion and wait for the REAL outcome (home / session prompt /
    // error message) instead of a blind sleep.
    let outcome = await this.submitLogin();
    for (let i = 0; i < 3 && outcome === "session"; i++) {
      log.info("BADR 'session active' prompt — clicking to disconnect the old session...");
      // Bounded click: if the link is already detached (a previous click's AJAX
      // landed), a plain Playwright click would wait the full default timeout
      // here and crash the whole login.
      await clickHuman(this.page.locator("#connexionForm\\:sessionConnexionId"), {
        timeout: 15000,
      }).catch(() => {});
      // The prompt stays in the DOM until the PrimeFaces AJAX answer arrives —
      // wait for the prompt to actually go away instead of re-reading "session".
      outcome = await this.waitSessionPromptCleared(8000);
      if (outcome === "session") {
        // The prompt link is a multi-line <a href="#" onclick="PrimeFaces.ab(...)">
        // the mouse click can land between text lines and do nothing; the link's
        // own onclick is the PrimeFaces AJAX call → a JS click logs into Accueil.
        log.info("Prompt still shown after the mouse click — JS click on the session link");
        await this.page
          .evaluate(() => {
            const a = document.getElementById("connexionForm:sessionConnexionId");
            if (a) a.click();
          })
          .catch(() => {});
        outcome = await this.waitSessionPromptCleared(20000);
      }
    }

    if (outcome === "login") {
      // Old session dismissed → form shown again: try the login once more.
      log.info("Back on login form after dismissing the old session — retrying login once...");
      outcome = await this.submitLogin();
    }

    if (outcome !== "home") {
      const msgs = await this.loginMessages();
      if (outcome === "rejected") {
        // The login POST / page was answered by an F5 refusal page.
        throw this._f5Stop(
          `BADR login refused by F5 (support ID ${this.lastF5XhrInfo?.supportId || this.lastSupportId || "?"})`,
          "login",
          this.lastF5XhrInfo?.supportId || this.lastSupportId || "",
        );
      }
      throw new Error(
        `BADR login failed (state=${outcome}${msgs.length ? `, message: ${msgs.join(" | ")}` : ""})`,
      );
    }
    log.info("BADR login successful — Accueil loaded");
    await this.noteProgress();
  }

  /** Fill the password, click Connexion, wait for the outcome. */
  async submitLogin() {
    this.throwIfFuse();
    await this.fillAndVerify("#connexionForm\\:pwdConnexionId", config.badr.password);
    await humanPause(this.page, 400, 1500); // pause before submitting, as a person would
    const submittedAt = Date.now();
    // clickHuman: real mouse path to the button, native click if the layer
    // cannot act (HUMAN_STEALTH=false, covered/disabled…).
    await clickHuman(this.page.locator("#connexionForm\\:login"));
    log.info("Connexion clicked – waiting for BADR login outcome…");
    // submittedAt: an F5 « Request Rejected » as the answer to THIS POST is a
    // refusal of the login itself (the page stays the form — no rejection page).
    return this.waitLoginOutcome(45000, submittedAt);
  }

  /**
   * After dismissing the 'session active' prompt: wait until the prompt is gone
   * and report the new state (home / login), or "session" if it never clears.
   * Transient "unknown" states during the AJAX navigation are ignored.
   */
  async waitSessionPromptCleared(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.page.waitForTimeout(500).catch(() => {});
      if (await this.isF5Rejected()) return "rejected";
      const state = await this.loginPageState();
      if (state === "home" || state === "login") return state;
    }
    return "session";
  }

  /** Poll the page until home / session prompt / login error / F5 rejection. */
  async waitLoginOutcome(timeoutMs, sinceMs = 0) {
    const deadline = Date.now() + timeoutMs;
    let state = "unknown";
    while (Date.now() < deadline) {
      await this.page.waitForTimeout(750).catch(() => {});
      this.throwIfFuse();
      if (await this.isF5Rejected()) return "rejected";
      // F5 refused the login XHR itself (watcher): the form simply stays up,
      // so without this the outcome would read "session"/"login" and the code
      // would click again.
      if (sinceMs && this.f5RejectedSince(sinceMs)) return "rejected";
      state = await this.loginPageState();
      if (state === "home" || state === "session") return state;
      if (state === "login") {
        const msgs = await this.loginMessages();
        if (msgs.length) return "login";
      }
    }
    return state;
  }

  // ── Session lifecycle ─────────────────────────────────────────────────────

  /**
   * Full bootstrap: probe CDP port → launch Edge if needed → connect CDP →
   * human layer → login. A refused login (F5 / wrong password) is NOT retried.
   */
  async connect() {
    pacing.assertNotPaused(); // blocked → no request at all
    if (this.page && !this.page.isClosed()) {
      log.info("Reusing existing BADR page/session");
      return;
    }

    // Clean start: when nothing answers on the debugging port, start Edge
    // FIRST — no wasted ECONNREFUSED round-trip.
    if (!(await this.edgePortAnswers())) {
      log.info("No Edge on the debugging port — starting Edge first");
      await this.startFreshEdge();
    }

    try {
      await this.connectToEdge();
      await this.navigateAndLogin();
      log.info("Connected to BADR Edge session");
      return;
    } catch (firstErr) {
      if (pacing.isPausedError(firstErr)) throw firstErr;
      // A login that REACHED BADR and was refused (F5 or wrong credentials) is
      // not retried: no login loops — each retry is one more refused POST.
      if (
        firstErr?.name === "BadrF5Error" ||
        /BADR login failed|Request Rejected|request rejected|refused by F5/i.test(
          String(firstErr?.message || ""),
        )
      ) {
        throw firstErr;
      }
      log.warn("First BADR connect/login attempt failed — restarting Edge once", {
        message: String(firstErr?.message || "").split("\n")[0],
      });
      // Clean restart: drop the CDP connection and kill the Edge we spawned
      // (otherwise the second Edge re-uses the profile/port and connect fails).
      const pid = this.edgeProcess && this.edgeProcess.pid;
      try {
        await this.disconnect();
      } catch {
        /* ignore */
      }
      if (pid) {
        try {
          spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
        } catch {
          /* ignore */
        }
      }
      await this.startFreshEdge();
      await this.connectToEdge();
      await this.navigateAndLogin();
    }
  }

  /**
   * Reconnect without relaunching Edge (CDP already running).
   */
  async reconnect() {
    pacing.assertNotPaused();
    if (this.page && !this.page.isClosed()) {
      log.info("BADR reconnect skipped: existing page is active");
      return;
    }

    await this.connectToEdge();
    await this.navigateAndLogin();
  }

  /**
   * One reconnect per run: the initial login in connect() is free; a later
   * session loss may reconnect ONCE. A second loss stops the run — never a
   * login loop.
   */
  async ensureSession(reason) {
    this.reloginCount += 1;
    const max = config.f5?.maxReconnectsPerRun ?? 1;
    if (this.reloginCount > max) {
      throw this._f5Stop(
        `Session BADR expirée de nouveau (${reason}) — reconnexion déjà utilisée (max ${max} par run) → arrêt`,
        "session",
        this.lastSupportId || "",
      );
    }
    log.warn("BADR session lost — reconnecting (the single reconnect allowed per run)", {
      reason,
      relogin: this.reloginCount,
      max,
    });
    await this.navigateAndLogin(reason);
  }

  /**
   * F5 « Request Rejected » is sticky on the profile's ASM cookies (TSPD_101 /
   * TS* / JSESSIONID): the ONLY way out is to clear the cookies + ONE reload of
   * the login URL (HUMAN_BEHAVIOUR_SPEC.md §11.4). A refusal page is NOT a lost
   * session: this never touches the reconnect budget and never loops — a
   * refusal that persists after the cookie clear throws kind "sticky".
   * Returns the state reached after the reload: "login" | "home" | "session".
   */
  async recoverStickyRejection(reason) {
    this.throwIfFuse();
    this.stickyRejections += 1;
    const max = config.f5?.maxStickyRejections ?? 2;
    const supportId = this.lastSupportId || this.lastF5XhrInfo?.supportId || "";
    if (this.stickyRejections > max) {
      throw this._f5Stop(
        `F5 « Request Rejected » répété (${this.stickyRejections}e fois dans ce run, support ID ${supportId || "?"}) → arrêt`,
        "sticky",
        supportId,
      );
    }
    log.warn(
      "F5 « Request Rejected » — clearing the profile cookies + ONE reload of the login URL (sticky recovery)",
      { reason, n: this.stickyRejections, max, supportId: supportId || "?" },
    );
    await this.clearProfileCookies();
    await this.page.waitForTimeout(800);
    await this.gotoLoginPage(); // BadrF5Error kind ipblock propagates as-is
    await this.page.waitForTimeout(1200);
    if (await this.isF5Rejected()) {
      throw this._f5Stop(
        `F5 « Request Rejected » persiste après effacement des cookies (support ID ${this.lastSupportId || "?"}) → arrêt`,
        "sticky",
        this.lastSupportId || supportId,
      );
    }
    let st = await this.loginPageState();
    if (st === "challenge") {
      // Fresh TSPD cookie: one more reload runs the script → login / home.
      await solveChallengeByReload(pacing.unwrap(this.page), 45000);
      st = await this.loginPageState();
      f5Alert.remedy(
        "Challenge JS F5 après effacement des cookies — 1 reload (script TSPD)",
        `état=${st}`,
        { kind: "challenge", supportId, flow: reason },
      );
      if (st === "rejected") {
        throw this._f5Stop(
          `F5 « Request Rejected » après rechargement suivant le challenge (support ID ${this.lastSupportId || "?"}) → arrêt`,
          "sticky",
          this.lastSupportId || supportId,
        );
      }
    }
    log.info("✓ Sticky F5 rejection cleared (cookies cleared + one reload)", {
      state: st,
      n: this.stickyRejections,
    });
    f5Alert.remedy(
      "Rejet F5 « Request Rejected » (sticky) — cookies du profil effacés + 1 reload (page login)",
      `OK (état=${st})`,
      { kind: "sticky", supportId, flow: reason },
    );
    return st;
  }

  /**
   * Hard-stop F5 error (fuse / sticky / session / ipblock / login): persist the
   * IP cooldown (badr_block_state.json) ONLY when a cooldown is configured
   * (config.f5.blockCooldownMin > 0) — the next launch is refused until it
   * expires (never hammer a penalised IP). Default 0 = no block time: any old
   * file is cleared and the operator can refresh / relaunch at any moment.
   */
  async noteF5Stop(err) {
    if (!isF5Error(err)) return;
    if (!["fuse", "session", "sticky", "ipblock", "login"].includes(err.kind)) return;
    // Team alert: an F5 hard stop is never silent (de-duplicated with the
    // alert already sent by _f5Stop()/throwIfFuse() for the same error).
    try {
      f5Alert.stop(err);
    } catch {
      /* an alert problem must never replace the flow error */
    }
    const cooldownMin = Number(config.f5?.blockCooldownMin ?? 0);
    const reason = String(err.message).split("\n")[0];
    if (cooldownMin > 0) {
      await writeBlockState({ reason: err.message, cooldownMin }).catch(() => {});
      log.error("⛔ F5 — cooldown written to badr_block_state.json", {
        minutes: cooldownMin,
        kind: err.kind,
        reason,
      });
      return;
    }
    await clearBlockState().catch(() => {});
    log.error(
      "⛔ F5 — arrêt (aucune attente imposée : rafraîchir / relancer à tout moment)",
      { kind: err.kind, reason },
    );
  }

  /**
   * Recovery after an F5 refusal hit a normal flow step (HUMAN_BEHAVIOUR_SPEC
   * §11, rules R14/R15):
   *   • fuse tripped → persist the cooldown file (badr_block_state.json) when
   *     a cooldown is configured (blockCooldownMin > 0) and throw kind "fuse"
   *     — the run must stop;
   *   • back to Accueil: Accueil button → ONE reload (the TSPD script runs),
   *     then navigateToAccueil() applies the F5 rules (sticky cookie-clear,
   *     single reconnect budget, never goto(hab_index));
   *   • a hard-stop F5 error (sticky / session / ipblock / login / fuse)
   *     writes the cooldown file (when enabled) then propagates to abort the
   *     run.
   * Returns the screen info reached after recovery, or throws.
   */
  async recoverAfterF5(reason = "") {
    if (this.f5FuseTripped()) {
      try {
        this.throwIfFuse();
      } catch (err) {
        await this.noteF5Stop(err);
        throw err;
      }
    }
    if (!this.page || this.page.isClosed()) return null;
    log.warn(
      "F5 refusal during a flow step — recovering to BADR Accueil (Accueil button → one reload)",
      {
        reason,
        kind:
          this.lastF5ChallengeAt > 0 && this.lastF5ChallengeAt >= this.lastF5XhrAt
            ? "challenge"
            : "rejected",
        supportId: this.lastF5XhrInfo?.supportId || this.f5LastInfo?.supportId || this.lastSupportId || "?",
      },
    );
    const raw = pacing.unwrap(this.page);
    let ok = false;
    try {
      ok = await recoverHome(raw);
    } catch {
      ok = false;
    }
    const hitKind =
      this.lastF5ChallengeAt > 0 && this.lastF5ChallengeAt >= this.lastF5XhrAt
        ? "challenge"
        : "rejected";
    const hitSid =
      this.lastF5XhrInfo?.supportId ||
      this.f5LastInfo?.supportId ||
      this.lastSupportId ||
      "";
    if (ok) {
      const si = await screenInfo(raw).catch(() => null);
      log.info("✓ F5 recovery — back on BADR Accueil (one reload / Accueil button)", {
        shell: si?.shell || "?",
        onAccueil: !!si?.onAccueil,
        reason,
      });
      // Team alert: the remedy (even a silent recovery) is emailed.
      f5Alert.remedy(
        "Récupération après refus F5 — retour Accueil (bouton Accueil / 1 reload)",
        `OK (shell=${si?.shell || "?"}, onAccueil=${!!si?.onAccueil})`,
        { kind: hitKind, supportId: hitSid, flow: reason },
      );
      return si;
    }
    try {
      await this.navigateToAccueil();
    } catch (err) {
      if (!isF5Error(err)) {
        f5Alert.remedy(
          "Récupération après refus F5 — retour Accueil",
          `ÉCHEC : ${String(err?.message || err).split("\n")[0]}`,
          { kind: hitKind, supportId: hitSid, flow: reason },
        );
      }
      await this.noteF5Stop(err);
      throw err;
    }
    const si = await screenInfo(raw).catch(() => null);
    log.info("✓ F5 recovery — Accueil reachable after login flow", {
      shell: si?.shell || "?",
      onAccueil: !!si?.onAccueil,
      reason,
    });
    f5Alert.remedy(
      "Récupération après refus F5 — retour Accueil via le flux login",
      `OK (shell=${si?.shell || "?"}, onAccueil=${!!si?.onAccueil})`,
      { kind: hitKind, supportId: hitSid, flow: reason },
    );
    return si;
  }

  /**
   * Returns true when the current page is the BADR session-expired screen.
   * Detected by URL path OR by the visible error message in the DOM.
   */
  async _isSessionExpired() {
    if (!this.page || this.page.isClosed()) return false;
    if (this.page.url().includes("session_timeout")) return true;
    return await this.page
      .locator(".ui-messages-error-detail")
      .filter({ hasText: /expir/i })
      .isVisible()
      .catch(() => false);
  }

  /**
   * Return to Accueil WITHOUT goto(hab_index) — the direct jump is what returns
   * F5 « Request Rejected » (rule #1 of the F5 doc).
   *   • session-timeout page → click its Accueil recovery button → re-login
   *     (this app's own expiry flow, guarded by pacing.beforeExpiryRelogin);
   *   • already on Accueil (shell home + content iframe clear) → nothing to do;
   *   • transient "unknown" (document swapping) → settle-poll, never a reconnect;
   *   • logged in but content not Accueil (search screen / stuck veil / force) →
   *     Accueil button, then ONE reload;
   *   • F5 JS challenge → one full reload (the TSPD script runs);
   *   • F5 Request Rejected → clear cookies + ONE reload, then login normally
   *     (sticky recovery — NOT a reconnect);
   *   • session really lost (login / session prompt) → the single reconnect.
   */
  async navigateToAccueil({ force = false } = {}) {
    if (!this.page || this.page.isClosed()) {
      log.warn("BADR page is closed – cannot navigate to Accueil");
      return;
    }
    this.throwIfFuse();

    // ── Session timeout detection: click the recovery button → re-login ─────
    if (await this._isSessionExpired()) {
      log.warn("BADR session expired — clicking recovery button and re-logging in…");
      // At most one re-login per 10 min, after a 30–60 s pause; a second
      // expiry that soon pauses BADR (another session may be using the account).
      await pacing.beforeExpiryRelogin();
      // The timeout page has an 'Accueil' button that calls allerLogin('/badr')
      // — clicking it navigates to the login page automatically.
      await this.page
        .locator("#j_id32_j_id_1b")
        .click()
        .catch(() => {});
      await this.page.waitForTimeout(1500);
      await this.navigateAndLogin("session expirée");
      log.info("Session recovery complete — BADR re-login successful.");
      return;
    }

    // First, close any open popups from previous operations
    const allPages = this.context.pages();
    for (const p of allPages) {
      if (p !== this.page && !p.isClosed()) {
        log.info("Closing stray popup before Accueil navigation");
        await p.close().catch(() => {});
      }
    }

    const raw = pacing.unwrap(this.page);
    // The shell (#iframeMenu + h3 menu) is ALWAYS hab_index while logged in —
    // the working screen lives in the iframeMenu iframe. "On Accueil" therefore
    // means shell home AND content iframe clear (screenInfo().onAccueil), never
    // just the URL.
    let info = await screenInfo(raw);

    // Right after an AJAX answer / reload the document can be transiently
    // "unknown" for a few seconds — wait for the state to settle instead of
    // treating it as a lost session.
    if (info.shell === "unknown") {
      const t0 = Date.now();
      while (info.shell === "unknown" && Date.now() - t0 < 8000) {
        await this.page.waitForTimeout(400).catch(() => {});
        info = await screenInfo(raw);
      }
      if (info.shell === "unknown") {
        // A keepalive reload that timed out (slow BADR: no domcontentloaded in
        // 30 s — 27/12 16:25 "BADR keepalive reload failed … trying
        // navigateToAccueil" → "état stabilisé {shell:unknown}") is still
        // navigating: let the document finish loading and give the shell a
        // last chance to classify before declaring the state lost.
        if (typeof raw.waitForLoadState === "function") {
          await raw
            .waitForLoadState("domcontentloaded", { timeout: 20000 })
            .catch(() => {});
        }
        for (let i = 0; i < 8 && info.shell === "unknown"; i++) {
          await this.page.waitForTimeout(500).catch(() => {});
          info = await screenInfo(raw);
        }
      }
      log.info("Accueil demandé — état stabilisé", {
        shell: info.shell,
        waitedMs: Date.now() - t0,
      });
    }

    if (info.shell === "home" && info.onAccueil && !force) {
      // Already there — no navigation, no extra request. BADR never reaches
      // networkidle: never wait on it (it hung ~120 s).
      await this.page.waitForTimeout(500);
      log.info("BADR already on Accueil — skipping navigation");
      return;
    }

    if (info.shell === "home") {
      // Logged in, but the content iframe still shows the declaration/search
      // screen or a stuck « en cours de traitement » veil (or `force`: leave an
      // open declaration) → Accueil button first, then ONE reload.
      log.info("Not on Accueil content — Accueil button / one reload (F5 rules)", {
        force,
        decl: info.decl,
        busy: info.busy,
      });
      if (await recoverHome(raw)) {
        log.info("✓ Back on BADR Accueil (content iframe cleared)");
        return;
      }
      // The reload itself can be answered by F5 (rejected/challenge) or land on
      // the login / session-prompt page — re-classify what we actually have.
      info = await screenInfo(raw);
      if (info.shell === "home") {
        if (info.onAccueil) return;
        // Logged in, shell + menu usable, content iframe still on a declaration/
        // search screen (never settled after the reload): the DUM flow re-opens
        // 「Modifier une déclaration」 from the menu, so proceed instead of
        // throwing the run away.
        log.warn(
          "Accueil content not clear after button/reload — continuing on the home shell (menu usable)",
          { decl: info.decl, busy: info.busy },
        );
        return;
      }
    }

    if (info.shell === "challenge") {
      // F5 JS challenge page on top: ONE full reload runs the TSPD script and
      // lands on Accueil / login / a Request Rejected page.
      log.warn("F5 JS challenge page — one reload (TSPD script)");
      if (await recoverHome(raw)) {
        log.info("✓ Back on BADR Accueil after challenge reload");
        f5Alert.remedy(
          "Challenge JS F5 sur la page BADR — 1 reload (script TSPD)",
          "OK — retour Accueil",
          { kind: "challenge", supportId: this.lastF5ChallengeInfo?.supportId || this.lastSupportId || "" },
        );
        return;
      }
      info = await screenInfo(raw);
      if (info.shell === "home") {
        if (!info.onAccueil) await recoverHome(raw).catch(() => false);
        log.info("✓ Back on BADR Accueil after challenge reload (home shell)");
        f5Alert.remedy(
          "Challenge JS F5 sur la page BADR — 1 reload (script TSPD)",
          "OK — Accueil (shell home)",
          { kind: "challenge", supportId: this.lastF5ChallengeInfo?.supportId || this.lastSupportId || "" },
        );
        return;
      }
    }

    if (info.shell === "rejected") {
      // Sticky F5 refusal: clear cookies + ONE reload of the login URL, then a
      // normal login (atLoginPage → no second goto). Never the reconnect budget.
      const st = await this.recoverStickyRejection("Accueil demandé");
      if (st === "login" || st === "session") {
        await this.navigateAndLogin("sticky F5 recovery", { atLoginPage: true });
      }
      const after = await screenInfo(raw);
      if (after.shell === "home") {
        if (!after.onAccueil) await recoverHome(raw).catch(() => false);
        log.info("✓ Back on BADR Accueil (sticky rejection cleared)");
        return;
      }
      throw this._f5Stop(
        `Impossible de revenir sur l'Accueil BADR après effacement des cookies (état=${await this.loginPageState()}, support ID ${this.lastSupportId || "?"})`,
        "sticky",
        this.lastSupportId || "",
      );
    }

    if (info.shell === "login" || info.shell === "session") {
      // Real session loss → the single reconnect allowed per run (it does its
      // own goto(login URL) + login).
      await this.ensureSession(`Accueil demandé (état=${info.shell})`);
      const after2 = await screenInfo(raw);
      if (after2.shell === "home") {
        if (!after2.onAccueil) await recoverHome(raw).catch(() => false);
        log.info("✓ Back on BADR Accueil after reconnect (home shell)");
        return;
      }
    }

    const state1 = await this.loginPageState();
    if (state1 === "rejected") {
      // Rejection appeared between reads — same sticky recovery.
      const st = await this.recoverStickyRejection("Accueil demandé (rejet tardif)");
      if (st === "login" || st === "session") {
        await this.navigateAndLogin("sticky F5 recovery", { atLoginPage: true });
      }
      if ((await screenInfo(raw)).onAccueil) return;
    }
    throw this._f5Stop(
      `Impossible de revenir sur l'Accueil BADR (état=${await this.loginPageState()}, support ID ${this.lastSupportId || "?"})`,
      "rejected",
      this.lastSupportId || "",
    );
  }

  /**
   * Disconnect Playwright from Edge (does NOT kill the Edge process).
   */
  async disconnect() {
    detachHumanLayer();
    this.human = null;
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
      log.info("Playwright disconnected from Edge");
    }
  }

  /**
   * Kill the Edge process completely.
   */
  kill() {
    if (this.edgeProcess) {
      this.edgeProcess.kill();
      this.edgeProcess = null;
      log.info("Edge process killed");
    }
  }
}

module.exports = BADRConnection;
