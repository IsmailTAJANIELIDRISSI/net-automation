// F5 BIG-IP ASM handling for the BADR portal — Playwright port of the Python
// app's logic (human_pacing.py / badr_login_test.py; see the F5 notes).
//
// Two different F5 pages exist and need OPPOSITE treatments:
//   • "Request Rejected" (~250 B, "…Your support ID is: NNN") — sticky on the
//     profile's ASM cookies (TSPD_101 / TSPD_101_DID / TS* / JSESSIONID).
//     Recovery: clear cookies + ONE reload (never wait, never reload twice,
//     never goto(hab_index) or /badr/Login while in session).
//   • "Please enable JavaScript to view the page content" (~7-8 KB, /TSPD/…?type=10)
//     served as the HTTP 200 answer to an AJAX POST. JSF ignores it → the
//     "Traitement en cours" BlockUI veil never leaves / the iframe stays blank.
//     Recovery: abort the step at once → full page reload (the TSPD script runs,
//     sets its cookie) → resume from the checkpoint (re-open the declaration).
//
// Rules: one reconnect per run; never re-login in a loop; never goto hab_index
// while logged in (go home through the app's Accueil button, or one reload);
// a block cooldown file can stop the next start while the IP is penalised —
// OFF by default (config.f5.blockCooldownMin 0 = no block time, the operator
// can refresh / relaunch at any moment; BADR_BLOCK_COOLDOWN_MIN re-enables it).

const fsp = require("fs").promises;
const path = require("path");
const config = require("../config/config");
const { clickHuman } = require("./humanLayer");

const F5_REJECT_MAX_HTML = 60000;
const F5_CHALLENGE_MAX_HTML = 30000;
const HTTP_BLOCK_WORDS = [
  "403 forbidden",
  "429",
  "too many requests",
  "request rejected",
  "the requested url was rejected",
  "access denied",
  "accès refusé",
];

/**
 * Dedicated error class for F5 events. A generic `catch (e)` that re-throws
 * non-BadrF5Error keeps these visible instead of swallowing them.
 * kind: "rejected" | "challenge" | "sticky" | "session" | "fuse" | "login"
 */
class BadrF5Error extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = "BadrF5Error";
    this.kind = info.kind || "rejected";
    this.supportId = info.supportId || "";
    this.url = info.url || "";
    this.source = info.source || "";
  }
}

/** Terminal: the block-cooldown file says the IP is penalised — do not hammer. */
class BadrBlockedError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = "BadrBlockedError";
    this.retryAfter = info.retryAfter || 0;
  }
}

const isF5Error = (e) =>
  !!e && (e instanceof BadrF5Error || e?.name === "BadrF5Error");
const isBlockedError = (e) =>
  !!e && (e instanceof BadrBlockedError || e?.name === "BadrBlockedError");

// ────────────────────────────────────────────────────────────────────────────
// Block cooldown file (startup_guard in the Python app)
// ────────────────────────────────────────────────────────────────────────────
const BLOCK_STATE_PATH = () => path.join(process.cwd(), "badr_block_state.json");

async function readBlockState() {
  try {
    const raw = await fsp.readFile(BLOCK_STATE_PATH(), "utf8");
    const j = JSON.parse(raw);
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}

async function writeBlockState({ reason, cooldownMin = 0 }) {
  // 0 / negative = no block time (default, user decision 27/12): never leave a
  // cooldown file behind so the operator can refresh / relaunch immediately.
  if (!(Number(cooldownMin) > 0)) {
    await clearBlockState();
    return null;
  }
  const now = Date.now();
  const state = {
    blocked_at: new Date(now).toISOString(),
    reason: String(reason || "").slice(0, 300),
    retry_after: new Date(now + cooldownMin * 60000).toISOString(),
  };
  try {
    await fsp.writeFile(BLOCK_STATE_PATH(), JSON.stringify(state, null, 2));
  } catch {
    /* best effort */
  }
  return state;
}

async function clearBlockState() {
  try {
    await fsp.rm(BLOCK_STATE_PATH(), { force: true });
  } catch {
    /* best effort */
  }
}

// The sticky login rejection is NOT a block: waiting does not help, the login
// path clears the cookies instead (same exception as the Python guard).
const isStickyLoginReason = (reason) => {
  const r = String(reason || "").toLowerCase();
  return r.includes("request rejected") || r.includes("requested url was rejected");
};

/**
 * Startup guard: if a previous run wrote a block cooldown that has not expired
 * (and it is not the sticky login rejection), refuse to start — hammering an
 * IP-level penalty only extends it. Returns {blocked, state}.
 * Cooldown OFF by default (config.f5.blockCooldownMin = 0, or opts.cooldownMin
 * = 0): any leftover file is cleared and the start is never refused — the
 * operator can refresh / relaunch at any time ("no block time").
 */
async function assertNotBlocked(log, opts = {}) {
  const st = await readBlockState();
  const cooldownMin = opts.cooldownMin ?? config.f5?.blockCooldownMin ?? 0;
  if (!(Number(cooldownMin) > 0)) {
    if (st) {
      await clearBlockState();
      log?.(
        "info",
        `Cooldown BADR ignoré (BADR_BLOCK_COOLDOWN_MIN=0, aucune attente imposée) — dernier blocage: ${st.reason || "?"}`,
      );
    }
    return { blocked: false, state: st };
  }
  if (!st) return { blocked: false, state: null };
  const until = Date.parse(st.retry_after || 0);
  if (!until || until <= Date.now()) {
    await clearBlockState();
    return { blocked: false, state: st };
  }
  if (isStickyLoginReason(st.reason)) {
    // Waiting never helps a sticky login rejection: clear the mark and let the
    // login recovery (clear cookies + one reload) run.
    await clearBlockState();
    log?.(
      "info",
      "Cooldown file held a sticky login rejection — cleared (login recovery will clear cookies)",
    );
    return { blocked: false, state: st };
  }
  const mins = Math.max(1, Math.round((until - Date.now()) / 60000));
  log?.(
    "error",
    `⛔ BADR block cooldown active — last block: ${st.reason || "?"} ; retry after ${st.retry_after} (~${mins} min). Not starting.`,
  );
  throw new BadrBlockedError(
    `BADR block cooldown active until ${st.retry_after} (~${mins} min) — reason: ${st.reason || "?"}`,
    { retryAfter: until },
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Init script — network hook installed in EVERY frame/document (addInitScript)
// ────────────────────────────────────────────────────────────────────────────
/* eslint-disable no-var */
function badrNetHookInit() {
  if (window.__badrNetHook) return;
  window.__badrNetHook = true;
  window.__badrNetFails = 0;
  window.__badrF5 = 0;
  window.__badrInFlight = 0;
  window.__badrXhr = window.__badrXhr || [];
  window.__badrRes = window.__badrRes || [];
  window.__badrOpen = window.__badrOpen || {};
  window.__badrSeq = window.__badrSeq || 0;
  window.__badrErr = window.__badrErr || [];

  const pushErr = (m) => {
    try {
      window.__badrErr.push({ t: Date.now(), m: String(m).slice(0, 300) });
      while (window.__badrErr.length > 8) window.__badrErr.shift();
    } catch (e) {}
  };
  try {
    window.addEventListener("error", (ev) => {
      if (ev && (ev.message || ev.error)) pushErr(ev.message || ev.error);
    });
    window.addEventListener("unhandledrejection", (ev) =>
      pushErr(
        "promise: " +
          ((ev.reason && (ev.reason.stack || ev.reason.message)) || ev.reason),
      ),
    );

    const src = (b) => {
      try {
        if (typeof b !== "string" || b.length > 400000) return "";
        const g = (k) => {
          const m = b.match(
            new RegExp("(?:^|&)" + k.replace(/[.$]/g, "\\$&") + "=([^&]*)"),
          );
          return m ? decodeURIComponent(m[1].replace(/\+/g, " ")) : "";
        };
        const o = [];
        let s;
        s = g("javax.faces.source");
        if (s) o.push("source=" + s);
        s = g("javax.faces.partial.execute");
        if (s) o.push("exec=" + s);
        s = g("javax.faces.partial.render");
        if (s) o.push("render=" + s);
        s = g("idClickedTab");
        if (s) o.push("tab=" + s);
        s = g("mainTab_activeIndex");
        if (s) o.push("idx=" + s);
        return o.join(" ").slice(0, 260);
      } catch (e) {
        return "";
      }
    };

    const _open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, u) {
      try {
        this.__bm = String(m || "GET").toUpperCase();
        this.__bu = String(u || "");
      } catch (e) {}
      return _open.apply(this, arguments);
    };
    const _send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function () {
      const x = this,
        t0 = Date.now();
      let bi = "";
      try {
        bi = src(arguments[0]);
      } catch (e) {}
      window.__badrInFlight++;
      const oid = ++window.__badrSeq;
      try {
        window.__badrOpen[oid] = {
          t: t0,
          m: x.__bm || "GET",
          u: String(x.__bu || "").slice(0, 180),
          bi,
        };
      } catch (e) {}
      x.addEventListener("loadend", () => {
        try {
          delete window.__badrOpen[oid];
        } catch (e) {}
        window.__badrInFlight = Math.max(0, window.__badrInFlight - 1);
        const e = {
          t: t0,
          d: Date.now() - t0,
          m: x.__bm || "GET",
          u: String(x.__bu || "").slice(0, 180),
          s: 0,
          n: 0,
          f5: 0,
        };
        if (bi) e.bi = bi;
        try {
          if (x.responseType === "" || x.responseType === "text") {
            const t = x.responseText || "";
            e.s = x.status;
            e.n = t.length;
            if (
              t.length < 6000 &&
              (t.includes("Request Rejected") ||
                t.includes("requested URL was rejected"))
            ) {
              window.__badrF5++;
              e.f5 = 1;
              e.snip = t.slice(0, 120);
              const m = t.match(/support ID is:?\s*([0-9]+)/i);
              if (m) e.sid = m[1];
            }
            if (e.n && e.n <= 600000) {
              window.__badrRes.push({
                t: t0,
                d: e.d,
                m: e.m,
                u: e.u,
                s: e.s,
                n: e.n,
                bi,
                head: t.slice(0, 900),
                tail: t.slice(-400),
              });
              while (window.__badrRes.length > 6) window.__badrRes.shift();
            }
          } else {
            e.s = x.status;
          }
        } catch (er) {
          e.s = x.status;
        }
        try {
          window.__badrXhr.push(e);
          while (window.__badrXhr.length > 100) window.__badrXhr.shift();
        } catch (er) {}
        if (x.status === 0 || x.status === 403 || x.status === 429)
          window.__badrNetFails++;
        else if (x.status >= 200 && x.status < 400) window.__badrNetFails = 0;
      });
      return _send.apply(this, arguments);
    };
  } catch (e) {}
}

// ────────────────────────────────────────────────────────────────────────────
// Probe helpers
// ────────────────────────────────────────────────────────────────────────────

/** Support ID (or "") when `text` is the F5 "Please enable JavaScript" challenge. */
function challengeFromText(text) {
  if (!text) return null;
  const tl = String(text).toLowerCase();
  if (
    !tl.includes("please enable javascript") &&
    !tl.includes("support id is:")
  )
    return null;
  const m = String(text).match(/support id is:\s*(\d+)/i);
  return m ? m[1] : "";
}

/** Plain snapshot of one frame (state read from the DOM, never the URL alone). */
async function frameSnap(frame) {
  return frame
    .evaluate(() => {
      const q = (id) => document.getElementById(id);
      const body = ((document.body && document.body.innerText) || "").slice(
        0,
        3000,
      );
      const html_len = (
        (document.documentElement && document.documentElement.outerHTML) ||
        ""
      ).length;
      const res = (window.__badrRes || []).slice(-2).map((r) => ({
        t: r.t,
        u: r.u,
        s: r.s,
        n: r.n,
        head: String(r.head || "").slice(0, 420),
        tail: String(r.tail || "").slice(-400),
      }));
      const xhr = (window.__badrXhr || []).slice(-10);
      return {
        href: String(location.href),
        title: document.title || "",
        body,
        html_len,
        menu: !!q("iframeMenu"),
        pwd: !!q("connexionForm:pwdConnexionId"),
        sess: !!q("connexionForm:sessionConnexionId"),
        f5: window.__badrF5 || 0,
        net: window.__badrNetFails || 0,
        inflight: window.__badrInFlight || 0,
        jq:
          window.jQuery && typeof window.jQuery.active === "number"
            ? window.jQuery.active
            : -1,
        err: (window.__badrErr || []).slice(-4),
        res,
        xhr,
      };
    })
    .catch(() => null);
}

/**
 * Whole page (main frame + every iframe): classify each frame, collect
 * challenge responses ("Please enable JavaScript…" in an AJAX answer) and
 * "Request Rejected" pages.
 */
async function probePage(page) {
  const out = {
    frames: [],
    challengeSid: null,
    challengeUrl: "",
    rejectedFrame: null,
    rejectedPage: false,
    supportId: "",
  };
  for (const f of page.frames()) {
    const s = await frameSnap(f);
    if (!s) continue;
    out.frames.push(s);
    const low = (s.title + " " + s.body).toLowerCase();
    const rej =
      (low.includes("request rejected") ||
        low.includes("requested url was rejected")) &&
      s.html_len <= F5_REJECT_MAX_HTML;
    if (rej) {
      const m = (s.title + " " + s.body).match(
        /support\s*id\s*is\s*:?\s*(\d{5,})/i,
      );
      if (!out.rejectedFrame) {
        out.rejectedFrame = {
          href: s.href,
          title: s.title,
          sid: m ? m[1] : "",
        };
        out.supportId = m ? m[1] : "";
      }
    }
    for (const r of s.res || []) {
      const sid = challengeFromText((r.head || "") + "\n" + (r.tail || ""));
      if (sid !== null) {
        out.challengeSid = sid;
        out.challengeUrl = r.u || "";
      }
    }
    if ((s.f5 || 0) > 0 && !out.rejectedFrame) {
      const bad = (s.xhr || []).filter((e) => e.f5);
      const b = bad[bad.length - 1] || {};
      out.rejectedFrame = {
        href: s.href,
        title: "ajax Request Rejected",
        sid: b.sid || "",
        url: b.u || "",
      };
      out.supportId = b.sid || out.supportId;
    }
  }
  out.rejectedPage = !!out.rejectedFrame;
  return out;
}

/** Main-frame state from the DOM: home | login | session | rejected | challenge | unknown. */
async function pageState(page) {
  const s = await frameSnap(page.mainFrame());
  if (!s) return { state: "unknown", href: "" };
  const url = s.href.toLowerCase();
  const low = (s.title + " " + s.body).toLowerCase();
  if (s.menu || (url.includes("hab_index") && s.html_len > 20000))
    return { state: "home", href: s.href };
  if (s.sess) return { state: "session", href: s.href };
  // Content signatures FIRST: F5 answers on the login URL keep the /badr/Login
  // URL but their HTML is the tiny « Request Rejected » / « Please enable
  // JavaScript » page — the URL-only login fallback below would mask them
  // (observed offline: a refused /badr/Login read back as "login").
  if (
    (low.includes("request rejected") ||
      low.includes("requested url was rejected")) &&
    s.html_len <= F5_REJECT_MAX_HTML
  )
    return { state: "rejected", href: s.href };
  if (low.includes("please enable javascript"))
    return { state: "challenge", href: s.href };
  if (s.pwd || url.includes("/badr/login") || url.includes("hab_login"))
    return { state: "login", href: s.href };
  return { state: "unknown", href: s.href };
}

/**
 * Self-contained per-frame probe (serialized by page.evaluate): is this frame a
 * declaration screen, the « Modifier une déclaration » search form, and is a
 * PrimeFaces BlockUI veil (« en cours de traitement » / spinner) covering it?
 */
function frameInfoSync(isMain) {
  const de = document.documentElement;
  const box = de && de.getBoundingClientRect();
  const hidden = !box || box.height < 10 || box.width < 10;
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden") return false;
    if (st.pointerEvents === "none") return false;
    return Number(st.opacity || 1) > 0.05;
  };
  // Same blocker / veil as automation.js isBadrBusyNow(): BADR's PrimeFaces
  // blockUI (#j_id_9_blocker / .ui-blockui.ui-widget-overlay) + the jQuery
  // blockUI plugin, and its « Traitement en cours » content box.
  const busy =
    Array.from(
      document.querySelectorAll(
        "#j_id_9_blocker, .ui-widget-overlay.ui-blockui, .ui-blockui.ui-widget-overlay, .blockUI.blockOverlay",
      ),
    ).some(vis) ||
    Array.from(document.querySelectorAll(".ui-blockui-content")).some(
      (el) => vis(el) && /traitement en cours/i.test(el.innerText || ""),
    );
  if (isMain) {
    return {
      href: String(location.href),
      hidden,
      decl: false,
      search: false,
      busy: busy && !hidden,
    };
  }
  const decl = !!document.querySelector(
    "#quitter, #secure_2018, #secure__2002, #secure__2003",
  );
  const search =
    !!document.querySelector("[id$='btnConfirmer']") ||
    /recherche/i.test(String(location.href));
  return {
    href: String(location.href),
    hidden,
    decl: !hidden && decl,
    search: !hidden && search,
    busy: !hidden && busy,
  };
}

/**
 * Where are we really? The main frame is ALWAYS hab_index.xhtml with the h3
 * menu shell (#iframeMenu) while logged in — the working screen lives in the
 * #iframeMenu iframe (Accueil / recherche / ded_gestion). pageState() therefore
 * only tells the SHELL state; screenInfo() adds what the content iframe shows.
 *
 *   onAccueil  = shell home AND no declaration screen (#quitter / SIGNER…),
 *                no search form, and no stuck BlockUI veil in any frame.
 */
async function screenInfo(page) {
  const shell = await pageState(page);
  const out = {
    shell: shell.state,
    href: shell.href || "",
    onAccueil: false,
    decl: false,
    busy: false,
    iframes: [],
  };
  if (shell.state !== "home") return out;

  const main = await page
    .mainFrame()
    .evaluate(frameInfoSync, true)
    .catch(() => null);
  if (main && main.busy) out.busy = true;

  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    const info = await f
      .evaluate(frameInfoSync, false)
      .catch(() => null);
    if (!info) continue;
    out.iframes.push(info);
    if (info.decl) out.decl = true;
    if (info.busy) out.busy = true;
  }
  out.onAccueil =
    !out.decl && !out.busy && !out.iframes.some((i) => i.search);
  return out;
}

/** Main frame is the tiny F5 "Request Rejected" page. */
async function isRejectedPage(page) {
  const s = await frameSnap(page.mainFrame());
  if (!s) return { rej: false, sid: "", title: "" };
  const low = (s.title + " " + s.body).toLowerCase();
  const rej =
    (low.includes("request rejected") ||
      low.includes("requested url was rejected")) &&
    s.html_len <= F5_REJECT_MAX_HTML;
  const m = (s.title + " " + s.body).match(
    /support\s*id\s*is\s*:?\s*(\d{5,})/i,
  );
  return { rej, sid: rej && m ? m[1] : "", title: s.title };
}

/** Clear the automation profile's cookies (CDP Network.clearBrowserCookies). */
async function clearProfileCookies(context, page) {
  try {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.clearBrowserCookies");
    await cdp.detach().catch(() => {});
    return true;
  } catch {
    try {
      await context.clearCookies();
      return true;
    } catch {
      return false;
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Recovery
// ────────────────────────────────────────────────────────────────────────────

/**
 * Press the browser's « stop loading » button ourselves (CDP Page.stopLoading,
 * fallback window.stop()). BADR's pages never finish loading: the Accueil UI
 * is fully rendered and usable but the tab spinner keeps running forever (a
 * hanging synchronous resource blocks DOMContentLoaded), which is what made
 * every reload wait 1–2 min until the user pressed stop by hand. Once the DOM
 * we need is there, stopping the pending load leaves the page fully usable
 * (the script's next clicks work — observed on the live portal).
 */
async function stopPageLoad(page) {
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Page.stopLoading").catch(() => {});
    await cdp.detach().catch(() => {});
    return true;
  } catch {
    try {
      await page.evaluate(() => window.stop());
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Full reload of the top document: the TSPD script (/TSPD/…?type=10) runs as a
 * document, sets its cookie, and the app lands back on Accueil (h3 menu).
 *
 * The reload is awaited with `commit` ONLY (navigation committed) — never
 * `domcontentloaded`/`load`: on BADR those may never fire (the tab spinner runs
 * forever although the dashboard is rendered), so reload() waited its 30 s
 * timeout, then the fallback goto waited again → ~1–2 min stuck per return to
 * Accueil until the stop button was pressed. We poll the DOM instead and,
 * once the shell is there, press that stop button ourselves (stopPageLoad).
 *
 * Returns true when the shell menu is back (home); false on login page /
 * session prompt / sticky rejection / timeout.
 */
async function solveChallengeByReload(page, timeoutMs = 45000) {
  try {
    page.removeAllListeners("dialog");
  } catch {}
  page.on("dialog", (d) => d.accept().catch(() => {}));
  const url = page.url();
  let committed = false;
  try {
    await page.reload({ waitUntil: "commit", timeout: 20000 });
    committed = true;
  } catch {
    // Reload did not even commit → ONE goto of the same URL (never a loop).
    try {
      await page.goto(url, { waitUntil: "commit", timeout: 20000 });
      committed = true;
    } catch {
      committed = false;
    }
  }
  if (!committed) return false;
  const t0 = Date.now();
  let homeAt = 0;
  let accueilStreak = 0;
  while (Date.now() - t0 < timeoutMs) {
    await page.waitForTimeout(600).catch(() => {});
    const st = await pageState(page);
    if (st.state === "home") {
      if (!homeAt) homeAt = Date.now();
      const si = await screenInfo(page);
      // Accueil content clear for two reads in a row → usable now.
      if (si.onAccueil) accueilStreak++;
      else accueilStreak = 0;
      const shellOnlyOk = !si.busy && Date.now() - homeAt >= 5000;
      if (accueilStreak >= 2 || shellOnlyOk) {
        await stopPageLoad(page);
        return true;
      }
      continue;
    }
    accueilStreak = 0;
    if (Date.now() - t0 > 4000) {
      if (st.state === "login" || st.state === "session") return false;
      if (st.state === "rejected") return false; // sticky — reload won't fix it
    }
  }
  // Timed out: the shell may still be home with a content iframe that never
  // settled — stop the hanging load and report home rather than hang further.
  const fin = await pageState(page);
  if (fin.state === "home") {
    await stopPageLoad(page);
    return true;
  }
  return false;
}

/**
 * Click the app's own "Accueil" button (#quitter) inside the CONTENT iframe
 * (never in the main frame: its h3 menu also says "Accueil"). Returns true
 * only when the click was really delivered — no swallowing, so the caller can
 * fall back to ONE reload when the button is covered by a BlockUI veil.
 */
async function clickAccueilButton(page, opts = {}) {
  const waitMs = opts.waitMs ?? 2500;
  const deadline = Date.now() + waitMs;
  for (;;) {
    for (const f of page.frames()) {
      if (f === page.mainFrame()) continue;
      const btn = f.locator("#quitter, a:has-text('Accueil')").first();
      if (await btn.isVisible().catch(() => false)) {
        try {
          // clickHuman: real mouse path + rate pacing + CSV row (same as every
          // other click); falls back to a native click if the layer cannot act.
          await clickHuman(btn, { timeout: 2500 });
          return true;
        } catch {
          return false;
        }
      }
    }
    if (Date.now() >= deadline) return false;
    await page.waitForTimeout(200).catch(() => {});
  }
}

/**
 * Return to Accueil the way the Python app does: through the app (Accueil
 * button) and, only if that fails, ONE full reload (TSPD script). Never
 * goto(hab_index).
 *
 * The shell (#iframeMenu) is ALWAYS there while logged in, so success is
 * checked on the CONTENT iframe (screenInfo.onAccueil), not on pageState().
 * When an AJAX veil (« en cours de traitement ») is stuck the button cannot be
 * clicked at all — that is exactly the case the user describes: refresh → the
 * app lands back on Accueil on its own.
 */
async function recoverHome(page, opts = {}) {
  const clickWaitMs = opts.waitMs ?? 12000;
  let info = await screenInfo(page);
  if (info.shell === "home" && info.onAccueil) return true;

  if (info.shell === "home" && info.decl && !info.busy) {
    if (await clickAccueilButton(page)) {
      const t0 = Date.now();
      let accueilStreak = 0;
      while (Date.now() - t0 < clickWaitMs) {
        await page.waitForTimeout(400).catch(() => {});
        info = await screenInfo(page);
        if (info.shell === "home" && info.onAccueil) {
          // Two reads in a row → the content iframe really is the Accueil one.
          if (++accueilStreak >= 2) {
            // The click may have triggered a full shell navigation that never
            // "finishes" (tab spinner) — press stop like the user does.
            await stopPageLoad(page);
            return true;
          }
        } else if (info.shell === "home" || info.shell === "unknown") {
          accueilStreak = 0; // declaration/search content or navigation in flight
        } else {
          break; // login / session prompt / F5 page — reload handles it below
        }
      }
    }
  }

  // ONE full reload: the TSPD script runs as a document, sets its cookie and
  // BADR lands back on Accueil ("just refresh it will go home automatically").
  if (await solveChallengeByReload(page, opts.reloadMs ?? 45000)) {
    const after = await screenInfo(page);
    if (after.shell === "home" && after.onAccueil) {
      await stopPageLoad(page);
      return true;
    }
    // Shell is home but the content iframe still shows a declaration/search
    // screen or a veil: usable for the menu flow, but NOT reported as Accueil.
    return false;
  }
  return false;
}

module.exports = {
  F5_REJECT_MAX_HTML,
  F5_CHALLENGE_MAX_HTML,
  HTTP_BLOCK_WORDS,
  BadrF5Error,
  BadrBlockedError,
  isF5Error,
  isBlockedError,
  readBlockState,
  writeBlockState,
  clearBlockState,
  isStickyLoginReason,
  assertNotBlocked,
  badrNetHookInit,
  challengeFromText,
  frameSnap,
  probePage,
  pageState,
  screenInfo,
  isRejectedPage,
  clearProfileCookies,
  stopPageLoad,
  solveChallengeByReload,
  clickAccueilButton,
  recoverHome,
};
