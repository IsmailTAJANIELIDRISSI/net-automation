"use strict";
/**
 * BADRConnection – launches Edge with remote debugging via child_process,
 * then connects Playwright over CDP.
 *
 * Mirrors the Python BADRConnection class from the original reference code
 * but uses Playwright's chromium.connectOverCDP instead of Selenium.
 *
 * Anti-detection (same rules as the Python app, BADR only — Portnet is never
 * touched here): Edge starts with the human workstation flags, every document
 * gets the stealth script (badrStealth.js), every paced action goes through the
 * human mouse/keyboard/wheel/file-chooser layer, and the login / Accueil guards
 * never trust the URL alone (hab_login.xhtml lives under /badr/views).
 */

const { chromium } = require("playwright");
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const config = require("../config/config");
const { createLogger } = require("../utils/logger");
const pacing = require("./badrPacing");
const stealth = require("./badrStealth");

const log = createLogger("BADRConnection");

class BADRConnection {
  constructor() {
    this.browser = null;
    this.context = null;
    this.page = null;
    this.edgeProcess = null;
    this.stealth = null; // HumanLayer (badrStealth.js)
  }

  /**
   * Spawn a fresh Edge instance with remote debugging enabled.
   * Mirrors Python's start_fresh_edge().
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
        // Same human-workstation launch profile as the Python app: one single
        // --disable-features (Edge keeps only the last one), background
        // throttling off (PrimeFaces menus stay live behind another window),
        // maximised window + no crash-restore bubbles on the persistent profile.
        "--disable-features=msEdgeEnableNurturingFramework,msEdgeWelcomeExperience,msImplicitSignin,Translate,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--disable-sync",
        "--disable-component-update",
        "--disable-background-networking",
        "--disable-popup-blocking",
        "--disable-notifications",
        "--disable-infobars",
        "--start-maximized",
        "--hide-crash-restore-bubble",
        "--disable-session-crashed-bubble",
      ],
      { detached: false, stdio: "ignore" },
    );

    this.edgeProcess.on("error", (err) => {
      log.error("Edge process error", { message: err.message });
    });

    // Give Edge time to start and expose CDP endpoint (local, no BADR request)
    log.info("Waiting for Edge to start…");
    await pacing.sleep(pacing.jitterWait(4000));
    log.info("Edge started");
  }

  /**
   * Connect Playwright to the running Edge instance via CDP.
   * Mirrors Python's connect_to_edge().
   */
  async connectToEdge() {
    const { debuggingPort } = config.badr;
    const cdpUrl = `http://localhost:${debuggingPort}`;
    log.info(`Connecting Playwright via CDP → ${cdpUrl}`);

    // Edge may still be starting right after startFreshEdge(): retry locally
    // (no BADR request involved).
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        this.browser = await chromium.connectOverCDP(cdpUrl);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        if (attempt < 3) await pacing.sleep(1500);
      }
    }
    if (lastErr) throw lastErr;

    const contexts = this.browser.contexts();
    const rawContext = contexts.length
      ? contexts[0]
      : await this.browser.newContext();
    // Every BADR page goes through the pacing layer (think pauses, rate limit,
    // action log, stop-when-blocked) — see badrPacing.js. The same proxies are
    // returned for popups / context.pages(), so page identity checks still work.
    pacing.attachBlockDetection(rawContext);
    // Human-emulation layer (badrStealth.js): stealth script injected on every
    // document + human CDP mouse/keyboard/wheel/file chooser for paced actions.
    try {
      this.stealth = await stealth.install(rawContext, {
        log,
        enabled: config.badr.stealth !== false,
      });
      pacing.attachHuman(this.stealth);
      log.info(
        `BADR human layer active (${this.stealth._layout?.name || "keyboard layout on first use"}, speed ${this.stealth.speed})`,
      );
    } catch (e) {
      this.stealth = null;
      pacing.attachHuman(null);
      log.warn("Human-emulation layer not installed – plain Playwright", { message: e.message });
    }
    this.context = pacing.wrap(rawContext);

    const pages = this.context.pages();
    this.page = pages.length ? pages[0] : await this.context.newPage();

    this.page.setDefaultTimeout(config.timeout);
    log.info("Playwright connected to Edge");
  }

  // ── BADR page-state guards (same rules as the fixed Python app) ───────────
  // The login page lives UNDER /badr/views (/badr/views/hab/hab_login.xhtml):
  // a URL containing /badr/views NEVER proves a session is active. Trusting it
  // was the bug that skipped the login and sent an unauthenticated request to
  // hab_index.xhtml → F5 « Request Rejected » + 45 min block.

  /** Real BADR page state: 'login' | 'home' | 'unknown' (DOM-based). */
  async _pageState() {
    if (!this.page || this.page.isClosed()) return "unknown";
    const urlL = String(this.page.url() || "").toLowerCase();
    const hasLoginForm = await this.page
      .locator("#connexionForm\\:pwdConnexionId, #connexionForm\\:login")
      .count()
      .then((n) => n > 0)
      .catch(() => false);
    const hasMenu = await this.page
      .locator("#iframeMenu")
      .count()
      .then((n) => n > 0)
      .catch(() => false);
    if (hasLoginForm || urlL.includes("/badr/login") || urlL.includes("hab_login")) {
      return "login";
    }
    if (hasMenu || urlL.includes("hab_index")) return "home";
    return "unknown";
  }

  /** Error thrown when authentication could not be verified (no blind retry). */
  _loginFailed(message) {
    const err = new Error(message);
    err.badrLoginFailed = true;
    return err;
  }

  /** Error text shown on the login page (growl / PrimeFaces messages), if any. */
  async _loginErrorText() {
    return await this.page
      .locator(".ui-growl-message, .ui-growl-title, .ui-message-error-detail, .ui-messages-error-summary")
      .allTextContents()
      .then((arr) =>
        [...new Set(arr.map((t) => String(t || "").trim()).filter(Boolean))]
          .join(" | ")
          .slice(0, 300),
      )
      .catch(() => "");
  }

  /**
   * After clicking Connexion: poll the real page state for the redirect to the
   * home page (iframeMenu) or the « session active » prompt
   * (connexionForm:sessionConnexionId). Returns 'home' | 'session' | 'timeout'.
   */
  async _waitLoginOutcome(timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await pacing.sleep(pacing.jitterWait(750));
      const sessionLink = await this.page
        .locator("#connexionForm\\:sessionConnexionId")
        .count()
        .catch(() => 0);
      if (sessionLink > 0) return "session";
      if ((await this._pageState()) === "home") return "home";
    }
    return "timeout";
  }

  /**
   * Navigate to BADR and log in (mirrors the fixed Python navigate_and_login()):
   *  1. Navigate → real page state (persistent profile may already be home)
   *  2. Fill & verify password (human typing)
   *  3. Click Connexion (human click)
   *  4. Poll the DOM for the home page / active-session prompt — never assume
   *     success after a blind sleep; a failed login throws (no blind relaunch).
   */
  async navigateAndLogin(reason = "connexion") {
    const { url, password } = config.badr;
    // ≤ 3 logins / 15 min, a pause before a quick second login (badrPacing).
    await pacing.beforeLogin(reason);
    if (!this.page || this.page.isClosed()) {
      throw new Error("Page BADR fermée – connexion impossible");
    }
    // NOTE: BADR authenticates via USB certificate – no username field exists.
    log.info(`Navigating to BADR: ${url}`);
    await this.page.goto(url, { waitUntil: "domcontentloaded" });

    // Persistent profile: the server may redirect straight to the authenticated
    // home page (iframeMenu present, no login form) → nothing to type.
    let state = await this._pageState();
    if (state === "home") {
      log.info(`BADR session already active (persistent profile) → ${this.page.url()}`);
      await this.page.waitForTimeout(1500);
      return true;
    }
    if (state === "login") {
      log.info(`Login page detected (${this.page.url()}) → normal authentication…`);
    } else {
      log.warn(`Unexpected BADR page (${this.page.url() || "unknown URL"}) → trying login…`);
    }

    // Wait for the password field; the page may still finish loading on home.
    log.info("Waiting for password field…");
    try {
      await this.page.waitForSelector("#connexionForm\\:pwdConnexionId", {
        timeout: 12000,
      });
    } catch {
      if ((await this._pageState()) === "home") {
        log.info(`BADR session active → ${this.page.url()}`);
        await this.page.waitForTimeout(1500);
        return true;
      }
      throw this._loginFailed(
        `Formulaire de connexion BADR introuvable (${this.page.url() || "URL inconnue"}) – arrêt sans relance`,
      );
    }

    // Fill password and verify value (mirrors Python's check + retry logic)
    log.info("Filling BADR password…");
    await this._fillAndVerify("#connexionForm\\:pwdConnexionId", password);
    await this.page.waitForTimeout(1000);

    // Click Connexion button
    log.info("Clicking Connexion…");
    await this.page.waitForSelector("#connexionForm\\:login", {
      state: "visible",
      timeout: config.timeout,
    });
    await this.page.click("#connexionForm\\:login");
    log.info("Connexion clicked – waiting for the redirect…");

    // Wait for the REAL outcome (iframeMenu) or the active-session prompt.
    let outcome = await this._waitLoginOutcome(20000);
    if (outcome === "session") {
      log.warn("Active session detected – clicking to deactivate old session…");
      const sessionLink = this.page.locator("#connexionForm\\:sessionConnexionId");
      await sessionLink.waitFor({ state: "visible", timeout: 10000 }).catch(() => {});
      await sessionLink.click().catch((e) => log.warn("Session link click failed", { message: e.message }));
      outcome = await this._waitLoginOutcome(20000);
    }
    if (outcome === "home") {
      log.info(`BADR login verified → ${this.page.url()}`);
      return true;
    }

    // Still on the login form (or unexpected page) → clean stop WITHOUT relaunch:
    // navigating to hab_index.xhtml without a session is a F5 « Request Rejected ».
    const st = await this._pageState();
    if (st === "login") {
      const errText = await this._loginErrorText();
      throw this._loginFailed(
        `Connexion BADR non aboutie – toujours sur le formulaire de connexion${errText ? ` (${errText})` : ""} – aucune relance automatique`,
      );
    }
    throw this._loginFailed(
      `Connexion BADR non vérifiée – page inattendue (${this.page.url() || "URL inconnue"}) – aucune relance automatique`,
    );
  }

  /**
   * Fill an input and verify the value was accepted.
   * Clears and retries once if the value doesn't match (mirrors Python).
   */
  async _fillAndVerify(selector, value) {
    const field = this.page.locator(selector);

    const current = await field.inputValue();
    if (current === value) {
      log.info(`Field ${selector} already has correct value`);
      return;
    }
    if (current) {
      log.warn(`Field has stale value (len=${current.length}) – clearing…`);
      await field.clear();
      await this.page.waitForTimeout(500);
    }

    await field.fill(value);

    // Verify
    const filled = await field.inputValue();
    if (filled !== value) {
      log.warn(
        `Value mismatch (got len=${filled.length}, expected len=${value.length}) – retrying…`,
      );
      await field.clear();
      await this.page.waitForTimeout(500);
      await field.fill(value);
      log.info("Retry fill applied");
    }
  }

  /**
   * Full bootstrap: launch Edge → connect CDP → login.
   */
  async connect() {
    pacing.assertNotPaused(); // blocked → no request at all
    if (this.page && !this.page.isClosed()) {
      log.info("Reusing existing BADR page/session");
      return;
    }

    let connected = false;
    try {
      await this.connectToEdge();
      connected = true;
      log.info("Connected to existing Edge CDP session");
    } catch (existingErr) {
      if (pacing.isPausedError(existingErr)) throw existingErr;
      log.warn("No reusable Edge session found – launching fresh Edge", {
        message: existingErr.message,
      });
    }

    if (!connected) {
      await this.startFreshEdge();
      await this.connectToEdge();
    }

    // A failed LOGIN is never retried by launching another Edge: blind re-logins
    // and navigations to hab_index.xhtml without a session are what tripped the
    // F5 « Request Rejected » block. The error propagates to the caller.
    await this.navigateAndLogin();
  }

  /**
   * Reconnect without relaunching Edge (CDP already running).
   */
  async reconnect() {
    if (!this.page || this.page.isClosed()) {
      await this.connectToEdge();
    }
    // Only a verified home page (iframeMenu) counts as an active session — a
    // page parked on hab_login.xhtml must be authenticated, not skipped.
    if ((await this._pageState()) === "home") {
      log.info("BADR reconnect skipped: existing session is authenticated");
      return;
    }
    await this.navigateAndLogin();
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
   * Navigate to BADR Accueil and wait for page to stabilize.
   * Resets the DOM context to a known state before starting new operations.
   * Automatically recovers from session-timeout by re-logging in.
   */
  async navigateToAccueil({ force = false } = {}) {
    if (!this.page || this.page.isClosed()) {
      log.warn("BADR page is closed – cannot navigate to Accueil");
      return;
    }

    // ── Session timeout / login page: NEVER navigate straight to hab_index ───
    // Without a session that request is the F5 « Request Rejected » (45 min
    // block). The login page (hab_login.xhtml) also lives under /badr/views,
    // so the real DOM state is checked — never the URL alone.
    const timeoutScreen = await this._isSessionExpired();
    const pageState = await this._pageState();
    if (timeoutScreen || pageState === "login") {
      log.warn(
        timeoutScreen
          ? "BADR session expired — clicking recovery button and re-logging in…"
          : `BADR login page detected (${this.page.url()}) — re-logging in instead of navigating to Accueil…`,
      );
      // At most one re-login per 10 min, after a 30–60 s pause; a second
      // expiry that soon pauses BADR (another session may be using the account).
      await pacing.beforeExpiryRelogin();
      if (timeoutScreen) {
        // The timeout page has an 'Accueil' button that calls allerLogin('/badr')
        // Clicking it navigates to the login page automatically.
        await this.page
          .locator("#j_id32_j_id_1b")
          .click()
          .catch(() => {});
        await this.page.waitForTimeout(1500);
      }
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

    const { url } = config.badr;
    const parsed = new URL(url);
    const pathParts = parsed.pathname.split("/").filter(Boolean);
    const contextRoot = pathParts.length ? `/${pathParts[0]}` : "";
    const accueilUrl = `${parsed.origin}${contextRoot}/views/hab/hab_index.xhtml`;

    // Check if we're already on Accueil AND the menu exists in the DOM
    const isOnAccueil = this.page.url().includes("/views/hab/hab_index.xhtml");
    const menuExists = await this.page
      .locator(".ui-panelmenu-header a:has-text('MISE EN DOUANE')")
      .isVisible()
      .catch(() => false);

    // `force`: always reload Accueil. Needed to LEAVE an open declaration — it
    // lives in an iframe on the same Accueil URL, so the URL check alone can't tell
    // (and BADR swaps the left menu while a declaration is open).
    if (isOnAccueil && menuExists && !force) {
      log.info("BADR already on Accueil — skipping navigation");
      return;
    }

    if (!isOnAccueil) {
      log.info("Not on Accueil – navigating now");
    } else {
      log.info("On Accueil URL but menu missing – re-navigating to stabilize");
    }

    log.info(`Navigating to BADR Accueil: ${accueilUrl}`);
    await this.page.goto(accueilUrl, { waitUntil: "networkidle" });
    await this.page.waitForTimeout(2000);
    log.info("BADR Accueil ready");
  }

  /**
   * Best-effort graceful close (Browser.close over the DevTools endpoint, like
   * the Python app's close_browser): a clean shutdown flushes the persistent
   * profile, so no crash-restore bubble next time. Never throws.
   */
  async _gracefulBrowserClose(timeoutMs = 2500) {
    if (typeof WebSocket !== "function") return false;
    const { debuggingPort } = config.badr;
    try {
      const res = await fetch(`http://127.0.0.1:${debuggingPort}/json/version`, {
        signal: AbortSignal.timeout(2000),
      });
      const info = await res.json();
      const wsUrl = info && info.webSocketDebuggerUrl;
      if (!wsUrl) return false;
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          resolve();
        };
        const ws = new WebSocket(wsUrl);
        const timer = setTimeout(finish, timeoutMs);
        ws.onopen = () => {
          try {
            ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
          } catch {
            /* ignore */
          }
        };
        ws.onclose = () => {
          clearTimeout(timer);
          finish();
        };
        ws.onerror = () => {
          clearTimeout(timer);
          finish();
        };
      });
      for (let i = 0; i < 10; i++) {
        if (!this.edgeProcess || this.edgeProcess.exitCode !== null) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Disconnect Playwright from Edge (does NOT kill the Edge process).
   * Tries a graceful Browser.close first so the persistent profile is flushed.
   */
  async disconnect() {
    if (this.stealth) {
      try {
        this.stealth.stop();
      } catch {
        /* ignore */
      }
    }
    if (this.browser) {
      await this._gracefulBrowserClose().catch(() => {});
      await this.browser.close().catch(() => {});
      this.browser = null;
      log.info("Playwright disconnected from Edge");
    }
    pacing.attachHuman(null);
    this.stealth = null;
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
