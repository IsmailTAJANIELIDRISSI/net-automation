"use strict";
// BADR anti-detection layer: stealth script, key layout, human path maths,
// pacing integration (human takeover + native fallback) and the DOM-based
// login / Accueil guards (hab_login.xhtml must never be treated as a session).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "badr-stealth-test-"));
process.env.LOGS_DIR = path.join(tmpRoot, "logs");
process.env.BADR_SHARED_DIR = path.join(tmpRoot, "shared");

const config = require("../src/config/config");
const stealth = require("../src/badr/badrStealth");
const { BADRPacing } = require("../src/badr/badrPacing");
const pacing = require("../src/badr/badrPacing");
const BADRConnection = require("../src/badr/badrConnection");

// ── Stealth script ───────────────────────────────────────────────────────────
test("stealth script: navigator.webdriver=false, cdc_* and automation leftovers removed", () => {
  class Navigator {
    get webdriver() {
      return true;
    }
  }
  const attrs = new Set(["webdriver"]);
  const win = {
    cdc_asdjfloasdf: 1,
    $cdc_foo: 2,
    __webdriver_evaluate: 3,
    __selenium_evaluate: 4,
    __pw_manual: 5,
    __playwright__binding__: 6,
    domAutomation: true,
    addEventListener() {},
  };
  const doc = {
    cdc_docVar: 1,
    readyState: "complete",
    documentElement: { removeAttribute: (n) => attrs.delete(n) },
    addEventListener() {},
  };
  const nav = new Navigator();
  vm.runInNewContext(`(${stealth.badrStealthScript.toString()})();`, {
    window: win,
    document: doc,
    navigator: nav,
    Navigator,
    setTimeout: (fn) => {
      fn();
      return 0;
    },
  });
  assert.equal(nav.webdriver, false);
  assert.equal(win.cdc_asdjfloasdf, undefined);
  assert.equal(win.$cdc_foo, undefined);
  assert.equal(win.__webdriver_evaluate, undefined);
  assert.equal(win.__selenium_evaluate, undefined);
  assert.equal(win.__pw_manual, undefined);
  assert.equal(win.__playwright__binding__, undefined);
  assert.equal(win.domAutomation, undefined);
  assert.equal(doc.cdc_docVar, undefined);
  assert.equal(attrs.has("webdriver"), false);
});

// ── Key layout ───────────────────────────────────────────────────────────────
test("key layout fallback (no Windows map) maps ASCII with US codes", () => {
  const lay = new stealth.KeyLayout({ useWindows: false });
  assert.equal(lay.available, false);
  assert.deepEqual(lay.key("a"), {
    key: "a",
    code: "KeyA",
    vk: 65,
    shift: false,
    ctrl: false,
    alt: false,
  });
  assert.equal(lay.key("A").shift, true);
  assert.equal(lay.key("1").code, "Digit1");
  assert.equal(lay.key(" ").code, "Space");
  assert.equal(lay.key("é"), null);
});

test("key layout uses the Windows layout (VkKeyScanW + scan code) when available", (t) => {
  if (process.platform !== "win32") return t.skip("Windows only");
  const map = stealth.loadWindowsKeyboardMap();
  if (!map) return t.skip("VkKeyScanW unavailable");
  const lay = new stealth.KeyLayout();
  assert.equal(lay.available, true);
  const k = lay.key("a");
  assert.ok(k && k.vk && k.code && k.code.startsWith("Key"));
  // On AZERTY (fr-FR) 'a' is the physical Q key and 'é' is Digit2; on QWERTY/QWERTZ
  // the letter stays on KeyA. Both come from the real Windows layout.
  if (lay.azerty) {
    assert.equal(k.code, "KeyQ");
    assert.equal(k.vk, 65);
    const e = lay.key("é");
    assert.ok(e, "é must be mappable on AZERTY");
    assert.equal(e.code, "Digit2");
    assert.equal(e.shift, false);
    const at = lay.key("@");
    assert.ok(at);
    assert.equal(at.alt && at.ctrl, true, "@ is AltGr+0 on AZERTY");
  }
});

// ── Path maths ───────────────────────────────────────────────────────────────
test("min-jerk curve + Bézier endpoints + Fitts duration bounds", () => {
  const { minJerk, bezierAt, fittsDuration } = stealth._internals;
  assert.equal(minJerk(0), 0);
  assert.equal(minJerk(1), 1);
  let prev = -1;
  for (let i = 0; i <= 20; i++) {
    const v = minJerk(i / 20);
    assert.ok(v >= prev);
    prev = v;
  }
  assert.equal(bezierAt(10, 40, 60, 90, 0), 10);
  assert.equal(bezierAt(10, 40, 60, 90, 1), 90);
  const d = fittsDuration(400, 1, () => 0.5);
  assert.ok(d >= 0.14 && d <= 1.25);
  assert.ok(fittsDuration(1200, 1, () => 0.5) >= fittsDuration(50, 1, () => 0.5));
});

// ── Pacing ↔ human layer ─────────────────────────────────────────────────────
class Locator {
  constructor(sel, calls) {
    this._selector = sel;
    this.calls = calls;
  }
  async click() {
    this.calls.push(`click ${this._selector}`);
  }
  async fill(v) {
    this.calls.push(`fill ${v}`);
  }
  async pressSequentially(text) {
    this.calls.push(`key ${text}`);
  }
  locator(sel) {
    return new Locator(`${this._selector} ${sel}`, this.calls);
  }
}
class Page {
  constructor() {
    this.calls = [];
  }
  locator(sel) {
    return new Locator(sel, this.calls);
  }
  async goto(url) {
    this.calls.push(`goto ${url}`);
  }
  async waitForTimeout() {}
}

function makePacing() {
  const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), "badr-stealth-pacing-"));
  return new BADRPacing({
    cfg: {
      ...config.badrPacing,
      enabled: true,
      sharedDir,
      thinkMs: [10, 10],
      longPauseMs: [10, 10],
      longPauseEvery: [9999, 9999],
      focusMs: [5, 5],
      maxActionsPerMin: 1000,
      maxItemsPerHour: 1000,
      logins: [],
    },
    sleep: async () => {},
    logActions: false,
  });
}

test("pacing: human layer performs click/fill/pressSequentially; native fallback when it declines", async () => {
  const p = makePacing();
  const seen = [];
  const human = {
    async perform({ method, args }) {
      seen.push([method, args[0]]);
      if (["click", "fill", "pressSequentially"].includes(method)) {
        return { handled: true, value: undefined };
      }
      return null; // goto → native
    },
    async preNavigation() {
      seen.push(["preNavigation"]);
    },
    async postLoadPause() {
      seen.push(["postLoadPause"]);
    },
    stop() {},
  };
  assert.equal(p.attachHuman(human), human);
  assert.equal(human.pacing, p);

  const page = p.wrap(new Page());
  await page.locator("#a").click();
  await page.locator("#b").fill("v");
  await page.locator("#c").pressSequentially("301", { delay: 80 });
  assert.deepEqual(page.calls, [], "native Playwright actions must not run when human handled them");
  assert.deepEqual(seen, [
    ["click", undefined],
    ["fill", "v"],
    ["pressSequentially", "301"],
  ]);

  // A method the human layer declines → the normal Playwright call runs.
  const human2 = { ...human, perform: async () => null };
  p.attachHuman(human2);
  await page.locator("#d").click();
  await page.locator("#e").pressSequentially("ab");
  assert.ok(page.calls.includes("click #d"));
  assert.ok(page.calls.includes("key a") && page.calls.includes("key b"));

  // goto → pre-navigation drift + post-load pause around the native call.
  seen.length = 0;
  const p2 = makePacing();
  p2.attachHuman(human);
  const page2 = p2.wrap(new Page());
  await page2.goto("https://example.invalid/x");
  assert.ok(page2.calls.includes("goto https://example.invalid/x"));
  assert.deepEqual(
    seen.filter((s) => typeof s[0] === "string" && s[0].startsWith("pre") || s[0] === "postLoadPause"),
    [["preNavigation"], ["postLoadPause"]],
  );
  p.attachHuman(null);
  p2.attachHuman(null);
});

// ── BADRConnection session guards (DOM state, never URL alone) ───────────────
const LOGIN_SEL = "#connexionForm\\:pwdConnexionId, #connexionForm\\:login";

function fakePage({ url, counts = {}, menuVisible = false } = {}) {
  const state = { url, goto: null, clicked: [], counts };
  const page = {
    _state: state,
    isClosed: () => false,
    url: () => state.url,
    setUrl: (u) => {
      state.url = u;
    },
    async waitForTimeout() {},
    async goto(u) {
      state.goto = u;
    },
    async waitForSelector() {},
    async click(sel) {
      state.clicked.push(sel);
    },
    locator(sel) {
      const loc = {
        _sel: sel,
        count: async () => (typeof state.counts[sel] === "function" ? state.counts[sel]() : state.counts[sel] || 0),
        filter: () => loc,
        first: () => loc,
        isVisible: async () => (sel.includes("MISE EN DOUANE") ? menuVisible : false),
        allTextContents: async () => [],
        waitFor: async () => {},
        click: async () => {
          state.clicked.push(sel);
        },
      };
      return loc;
    },
  };
  return page;
}

test("_pageState: hab_login.xhtml (under /badr/views) is LOGIN, iframeMenu is HOME", async () => {
  const conn = new BADRConnection();

  conn.page = fakePage({ url: "https://badr.douane.gov.ma:40444/badr/views/hab/hab_login.xhtml" });
  assert.equal(await conn._pageState(), "login", "URL alone must never mean authenticated");

  conn.page = fakePage({
    url: "https://badr.douane.gov.ma:40444/badr/views/hab/hab_index.xhtml",
    counts: { [LOGIN_SEL]: 1, "#iframeMenu": 0 },
  });
  assert.equal(await conn._pageState(), "login", "login form present wins over URL");

  conn.page = fakePage({
    url: "https://badr.douane.gov.ma:40444/badr/views/hab/hab_index.xhtml",
    counts: { [LOGIN_SEL]: 0, "#iframeMenu": 1 },
  });
  assert.equal(await conn._pageState(), "home");

  conn.page = fakePage({
    url: "https://badr.douane.gov.ma:40444/badr/views/hab/hab_index.xhtml",
    counts: { [LOGIN_SEL]: 0, "#iframeMenu": 0 },
  });
  assert.equal(await conn._pageState(), "home", "hab_index URL marker");

  conn.page = fakePage({ url: "https://badr.douane.gov.ma:40444/badr/views/err.xhtml" });
  assert.equal(await conn._pageState(), "unknown");
});

test("navigateToAccueil on the login page re-logs in and NEVER requests hab_index.xhtml", async () => {
  const conn = new BADRConnection();
  const page = fakePage({ url: "https://badr.douane.gov.ma:40444/badr/views/hab/hab_login.xhtml" });
  conn.page = page;
  conn.context = { pages: () => [page] };

  const calls = [];
  const orig = pacing.beforeExpiryRelogin;
  pacing.beforeExpiryRelogin = async () => calls.push("beforeExpiryRelogin");
  conn.navigateAndLogin = async (reason) => calls.push(`login:${reason}`);
  try {
    await conn.navigateToAccueil();
  } finally {
    pacing.beforeExpiryRelogin = orig;
  }
  assert.equal(page._state.goto, null, "no goto(hab_index) from the login page (F5 block)");
  assert.deepEqual(calls, ["beforeExpiryRelogin", "login:session expirée"]);
});

test("navigateToAccueil on the timeout screen clicks recovery then re-logs in", async () => {
  const conn = new BADRConnection();
  const page = fakePage({
    url: "https://badr.douane.gov.ma:40444/badr/session_timeout.xhtml",
  });
  conn.page = page;
  conn.context = { pages: () => [page] };
  const calls = [];
  const orig = pacing.beforeExpiryRelogin;
  pacing.beforeExpiryRelogin = async () => calls.push("beforeExpiryRelogin");
  conn.navigateAndLogin = async (reason) => calls.push(`login:${reason}`);
  try {
    await conn.navigateToAccueil();
  } finally {
    pacing.beforeExpiryRelogin = orig;
  }
  assert.equal(page._state.goto, null);
  assert.ok(page._state.clicked.includes("#j_id32_j_id_1b"));
  assert.deepEqual(calls, ["beforeExpiryRelogin", "login:session expirée"]);
});

test("navigateToAccueil on Accueil with menu skips navigation; force reloads", async () => {
  const conn = new BADRConnection();
  const page = fakePage({
    url: "https://badr.douane.gov.ma:40444/badr/views/hab/hab_index.xhtml",
    counts: { [LOGIN_SEL]: 0, "#iframeMenu": 1 },
    menuVisible: true,
  });
  conn.page = page;
  conn.context = { pages: () => [page] };
  await conn.navigateToAccueil();
  assert.equal(page._state.goto, null, "already on Accueil → no request");
  await conn.navigateToAccueil({ force: true });
  assert.equal(
    page._state.goto,
    "https://badr.douane.gov.ma:40444/badr/views/hab/hab_index.xhtml",
    "force reloads Accueil",
  );
});

test("_waitLoginOutcome polls the DOM: session prompt, then home; never a blind sleep", async () => {
  const conn = new BADRConnection();
  const sessionSel = "#connexionForm\\:sessionConnexionId";
  let sessionPolls = 0;
  const page = fakePage({
    url: "https://badr.douane.gov.ma:40444/badr/views/hab/hab_login.xhtml",
    counts: {
      [LOGIN_SEL]: 1,
      "#iframeMenu": 0,
      [sessionSel]: () => (++sessionPolls >= 3 ? 1 : 0),
    },
  });
  conn.page = page;
  const origSleep = pacing.sleep;
  const origJitter = pacing.jitterWait;
  pacing.sleep = async () => {};
  pacing.jitterWait = (ms) => ms;
  try {
    assert.equal(await conn._waitLoginOutcome(5000), "session");
    // Now simulate the redirect to the authenticated home page.
    page.setUrl("https://badr.douane.gov.ma:40444/badr/views/hab/hab_index.xhtml");
    page._state.counts[LOGIN_SEL] = 0;
    page._state.counts["#iframeMenu"] = 1;
    page._state.counts[sessionSel] = 0;
    assert.equal(await conn._waitLoginOutcome(5000), "home");
    // Stuck on the login page → timeout (caller throws, no relaunch).
    page.setUrl("https://badr.douane.gov.ma:40444/badr/views/hab/hab_login.xhtml");
    page._state.counts["#iframeMenu"] = 0;
    page._state.counts[LOGIN_SEL] = 1;
    assert.equal(await conn._waitLoginOutcome(30), "timeout");
  } finally {
    pacing.sleep = origSleep;
    pacing.jitterWait = origJitter;
  }
});

async function withoutLoginGuard(fn) {
  const orig = pacing.beforeLogin;
  pacing.beforeLogin = async () => {};
  try {
    return await fn();
  } finally {
    pacing.beforeLogin = orig;
  }
}

test("navigateAndLogin: persistent profile already on home (iframeMenu) → no form fill", async () => {
  const conn = new BADRConnection();
  conn.page = fakePage({
    url: "https://badr.douane.gov.ma:40444/badr/views/hab/hab_index.xhtml",
    counts: { [LOGIN_SEL]: 0, "#iframeMenu": 1 },
  });
  conn._fillAndVerify = async () => {
    throw new Error("must not fill the login form when already authenticated");
  };
  const ok = await withoutLoginGuard(() => conn.navigateAndLogin("test"));
  assert.equal(ok, true);
});

test("navigateAndLogin: session prompt clicked, verified home → resolves true", async () => {
  const conn = new BADRConnection();
  const page = fakePage({
    url: "https://badr.douane.gov.ma:40444/badr/views/hab/hab_login.xhtml",
    counts: {
      [LOGIN_SEL]: 1,
      "#iframeMenu": 0,
      "#connexionForm\\:sessionConnexionId": 1,
    },
  });
  conn.page = page;
  conn._fillAndVerify = async () => {};
  let polls = 0;
  conn._waitLoginOutcome = async () => (++polls === 1 ? "session" : "home");
  const ok = await withoutLoginGuard(() => conn.navigateAndLogin("test"));
  assert.equal(ok, true);
  assert.ok(page._state.clicked.includes("#connexionForm\\:login"));
  assert.ok(page._state.clicked.includes("#connexionForm\\:sessionConnexionId"));
});

test("navigateAndLogin: stuck on the login page throws badrLoginFailed (no blind retry)", async () => {
  const conn = new BADRConnection();
  const page = fakePage({
    url: "https://badr.douane.gov.ma:40444/badr/views/hab/hab_login.xhtml",
    counts: { [LOGIN_SEL]: 1, "#iframeMenu": 0 },
  });
  conn.page = page;
  conn._fillAndVerify = async () => {};
  conn._waitLoginOutcome = async () => "timeout";
  await assert.rejects(
    withoutLoginGuard(() => conn.navigateAndLogin("test")),
    (e) =>
      e.badrLoginFailed === true && /toujours sur le formulaire de connexion/.test(e.message),
  );
  assert.ok(page._state.clicked.includes("#connexionForm\\:login"));
});

test("reconnect: a page parked on the login form is re-authenticated, a verified home is kept", async () => {
  const conn = new BADRConnection();
  let logins = 0;
  conn.navigateAndLogin = async () => {
    logins++;
    return true;
  };
  conn.page = fakePage({ url: "https://badr.douane.gov.ma:40444/badr/views/hab/hab_login.xhtml" });
  await conn.reconnect();
  assert.equal(logins, 1, "login page → authenticate, not 'reconnect skipped'");
  conn.page = fakePage({
    url: "https://badr.douane.gov.ma:40444/badr/views/hab/hab_index.xhtml",
    counts: { [LOGIN_SEL]: 0, "#iframeMenu": 1 },
  });
  await conn.reconnect();
  assert.equal(logins, 1, "authenticated home → keep the session");
});

test("connect(): a failed login is NOT retried by launching a second Edge", async () => {
  const conn = new BADRConnection();
  let fresh = false;
  conn.connectToEdge = async () => {
    conn.page = fakePage({ url: "https://badr.douane.gov.ma:40444/badr/Login" });
  };
  conn.startFreshEdge = async () => {
    fresh = true;
  };
  conn.navigateAndLogin = async () => {
    throw new Error("Connexion BADR non aboutie");
  };
  conn.page = null;
  await assert.rejects(conn.connect(), /non aboutie/);
  assert.equal(fresh, false, "no blind relaunch after a failed login");
});

test("connect(): launches a fresh Edge only when no CDP endpoint is reachable", async () => {
  const conn = new BADRConnection();
  const seq = [];
  let first = true;
  conn.connectToEdge = async () => {
    if (first) {
      first = false;
      seq.push("cdp-fail");
      throw new Error("connectOverCDP: connect ECONNREFUSED");
    }
    seq.push("cdp-ok");
    conn.page = fakePage({ url: "https://badr.douane.gov.ma:40444/badr/Login" });
  };
  conn.startFreshEdge = async () => seq.push("fresh");
  conn.navigateAndLogin = async () => seq.push("login");
  conn.page = null;
  await conn.connect();
  assert.deepEqual(seq, ["cdp-fail", "fresh", "cdp-ok", "login"]);
});
