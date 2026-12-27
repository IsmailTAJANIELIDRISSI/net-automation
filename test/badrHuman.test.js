"use strict";
// Human-like BADR layer (HUMAN_BEHAVIOUR_SPEC.md):
//   • human-first paced calls (CDP HumanLayer, native Playwright fallback),
//   • Python-compatible CSV action journal + F5 evidence dump,
//   • human timing helpers (humanType / humanPause / humanThink),
//   • F5 state machine basics (error types, challenge detection, block cooldown),
//   • shared one-bot run lock, declaration tab navigator, stealth source,
//   • F5-aware step guard of the DUM partiel flow.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "badr-human-"));
process.env.LOGS_DIR = path.join(TMP, "logs");
process.env.BADR_SHARED_DIR = path.join(TMP, "pacing");
process.env.BADR_LOCK_DIR = path.join(TMP, "lock");

const config = require("../src/config/config");
const pacing = require("../src/badr/badrPacing");
const { BADRPacing } = pacing;
const { logAction, dumpF5Evidence } = require("../src/badr/actionLog");
const human = require("../src/badr/human");
const f5 = require("../src/badr/badrF5");
const { lockFilePath, acquireRunLock } = require("../src/badr/runLock");
const tabNav = require("../src/badr/tabNav");
const stealth = require("../src/badr/badrStealth");
const BADRDumNormalPartiel = require("../src/badr/badrDumNormalPartiel");
const { BadrSessionError } = BADRDumNormalPartiel;
const BADRPreapurement = require("../src/badr/badrPreapurement");

/** Pacing on a virtual clock + its own shared dir; records every pause. */
function make(over = {}) {
  let t = 1_700_000_000_000;
  const pauses = [];
  const sharedDir = fs.mkdtempSync(path.join(TMP, "pace-"));
  const p = new BADRPacing({
    cfg: { ...config.badrPacing, sharedDir, ...over },
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    logActions: false,
    onEvent: (e) => e.type === "pause" && pauses.push(e),
  });
  return { p, pauses, advance: (ms) => (t += ms), now: () => t };
}

// Fake Playwright classes: the wrapper recognises them by class name.
class Locator {
  constructor(selector, calls) {
    this._selector = selector;
    this.calls = calls;
  }
  async click() {
    this.calls.push(`click ${this._selector}`);
  }
  async fill(v) {
    this.calls.push(`fill ${v}`);
  }
  async type(text) {
    this.calls.push(`type ${text}`);
  }
  async textContent() {
    this.calls.push("read");
    return "x";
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
}

const today = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const journalPath = () => path.join(config.logsDir, `badr_actions_${today()}.csv`);

// ─────────────────────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────────────────────

test("config: human / f5 / busy sections match the spec contract", () => {
  assert.equal(config.human.enabled, true);
  assert.equal(config.human.stealth, true);
  assert.equal(config.human.typos, false);
  assert.ok(config.human.minActionMs > 0 && config.human.maxActionMs > config.human.minActionMs);
  assert.ok(config.human.minThinkMs >= 1000 && config.human.maxThinkMs <= 7000);
  assert.deepEqual(config.f5.backoffMs, [10000, 30000, 60000]);
  assert.equal(config.f5.maxRetriesPerDum, 3);
  assert.ok(config.f5.maxReconnectsPerRun >= 1);
  assert.ok(config.f5.maxStickyRejections >= 1);
  assert.ok(config.f5.fuseRefusals >= 1);
  // 27/12 user decision: no block time by default — the operator can refresh /
  // relaunch anytime. BADR_BLOCK_COOLDOWN_MIN / BADR_BLOCK_COOLDOWN_MS re-enable.
  if (process.env.BADR_BLOCK_COOLDOWN_MIN === undefined) {
    assert.equal(config.f5.blockCooldownMin, 0);
  }
  if (process.env.BADR_BLOCK_COOLDOWN_MS === undefined) {
    assert.equal(config.badrPacing.blockCooldownMs, 0);
  }
  assert.ok(config.busy.waitMs > 0 && config.busy.validationStuckMs > 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// Action journal + F5 evidence
// ─────────────────────────────────────────────────────────────────────────────

test("action journal: fixed CSV header, quoting, pid column", () => {
  logAction("click", 'a,b "quoted"');
  const lines = fs.readFileSync(journalPath(), "utf8").trim().split("\n");
  assert.equal(lines[0], "timestamp,seconds_since_previous,kind,detail,pid");
  const last = lines[lines.length - 1];
  assert.ok(last.includes(',"a,b ""quoted""",' + process.pid), last);
  assert.match(last, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3},/);
});

test("F5 evidence dump archives the last XHRs per frame", async () => {
  const page = {
    frames: () => [
      {
        evaluate: async () => ({
          u: "https://badr.douane.gov.ma:40444/badr/accueil",
          x: [{ t: 2, u: "/badr/x", s: 403, n: "xhr", head: "Request Rejected" }],
        }),
      },
    ],
  };
  const rel = await dumpF5Evidence(page, { supportId: "123" });
  assert.match(rel, /^logs\/badr_f5_evidence_\d{4}-\d{2}-\d{2}_\d{6}\.json$/);
  const data = JSON.parse(
    fs.readFileSync(path.join(config.logsDir, path.basename(rel)), "utf8"),
  );
  assert.equal(data.info.supportId, "123");
  assert.equal(data.page, "https://badr.douane.gov.ma:40444/badr/accueil");
  assert.equal(data.xhr.length, 1);
});

// ─────────────────────────────────────────────────────────────────────────────
// Pacing proxy + CDP HumanLayer (human first, native fallback)
// ─────────────────────────────────────────────────────────────────────────────

test("human layer handles a click first — native Playwright click is never called", async () => {
  const { p } = make();
  const seen = [];
  p.attachHuman({
    perform: async (req) => {
      seen.push(req);
      return { handled: true, value: "HUMAN_OK" };
    },
  });
  const raw = new Page();
  const page = p.wrap(raw);
  const v = await page.locator("#save").click();
  assert.equal(v, "HUMAN_OK");
  assert.deepEqual(raw.calls, []);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].cls, "Locator");
  assert.equal(seen[0].method, "click");
  assert.equal(seen[0].target._selector, "#save");
  // CSV journal row was written before the action.
  const rows = fs.readFileSync(journalPath(), "utf8").trim().split("\n");
  assert.ok(rows.some((r) => r.includes(`,click,#save,${process.pid}`)), "click journal row");
});

test("human layer returns null or throws → native Playwright fallback", async () => {
  const { p } = make();
  p.attachHuman({ perform: async () => null });
  const raw = new Page();
  assert.equal(await p.wrap(raw).locator("#a").click(), undefined);
  assert.deepEqual(raw.calls, ["click #a"]);

  p.attachHuman({
    perform: async () => {
      throw new Error("element covered");
    },
  });
  const raw2 = new Page();
  await p.wrap(raw2).locator("#b").click();
  assert.deepEqual(raw2.calls, ["click #b"]);

  p.attachHuman(null);
  assert.equal(p.getHuman(), null);
});

test("fill/type go through the human layer; plain reads do not", async () => {
  const { p } = make();
  const seen = [];
  p.attachHuman({
    perform: async (req) => {
      seen.push(req.method);
      return { handled: true, value: req.method === "fill" ? "F" : undefined };
    },
  });
  const page = p.wrap(new Page());
  assert.equal(await page.locator("#n").fill("12"), "F");
  await page.locator("#t").type("ab");
  assert.equal(await page.locator("#n").textContent(), "x");
  assert.deepEqual(seen, ["fill", "type"]);
});

test("BADR_PACING=off + layer attached: still proxied for the human layer, no pacing pauses", async () => {
  const { p, pauses } = make({ enabled: false });
  const raw = new Page();
  assert.equal(p.wrap(raw), raw); // no layer yet → untouched
  const seen = [];
  p.attachHuman({
    perform: async (req) => {
      seen.push(req.method);
      return { handled: true, value: "H" };
    },
  });
  const wrapped = p.wrap(raw);
  assert.notEqual(wrapped, raw);
  assert.equal(await wrapped.locator("#x").fill("abc"), "H");
  assert.deepEqual(seen, ["fill"]);
  assert.deepEqual(raw.calls, []);
  assert.equal(pauses.length, 0);
});

test("think pause before an item (1.5–6 s, +2–5 s occasionally) + item journal row", async () => {
  const { p, pauses } = make();
  const saved = { ...config.human };
  try {
    config.human.enabled = true;
    config.human.minThinkMs = 1500;
    config.human.maxThinkMs = 6000;
    await p.runItem("LTA think", async () => {});
    const think = pauses.filter((e) => e.kind === "think-item");
    assert.equal(think.length, 1);
    assert.ok(think[0].ms >= 1500 && think[0].ms <= 11000, `${think[0].ms} ms`);

    // HUMAN_TIMING=false → no think pause at all
    config.human.enabled = false;
    await p.runItem("LTA no-think", async () => {});
    assert.equal(pauses.filter((e) => e.kind === "think-item").length, 1);
  } finally {
    Object.assign(config.human, saved);
  }
  const rows = fs.readFileSync(journalPath(), "utf8").trim().split("\n");
  assert.ok(rows.some((r) => r.includes(`,item,LTA think,${process.pid}`)), "item journal row");
});

// ─────────────────────────────────────────────────────────────────────────────
// Human timing helpers
// ─────────────────────────────────────────────────────────────────────────────

test("rand stays in range; humanPause/humanThink are no-ops when timing is off", async () => {
  assert.equal(human.rand(5, 5), 5);
  for (let i = 0; i < 50; i++) {
    const v = human.rand(10, 20);
    assert.ok(v >= 10 && v <= 20);
  }
  const saved = { ...config.human };
  try {
    config.human.enabled = false;
    assert.equal(await human.humanThink(null), 0);
    const t0 = Date.now();
    await human.humanPause(null);
    assert.ok(Date.now() - t0 < 200);
  } finally {
    Object.assign(config.human, saved);
  }
});

test("humanType: clear + instant fill when timing is off, key-by-key when on", async () => {
  const savedHuman = { ...config.human };
  const savedEnabled = pacing.cfg.enabled;
  const savedLayer = pacing.getHuman();
  pacing.attachHuman(null);
  pacing.cfg.enabled = false; // plain (unpaced) path → legacy humanType branch
  try {
    class TypingLocator {
      constructor() {
        this.calls = [];
      }
      async fill(v) {
        this.calls.push(["fill", v]);
      }
      async click() {
        this.calls.push(["click"]);
      }
      async pressSequentially(t, o) {
        this.calls.push(["type", t, o && o.delay]);
      }
    }
    config.human.enabled = false;
    const off = new TypingLocator();
    await human.humanType(off, "301 000");
    assert.deepEqual(off.calls, [
      ["fill", ""],
      ["fill", "301 000"],
    ]);

    config.human.enabled = true;
    config.human.typeMinMs = 60;
    config.human.typeMaxMs = 180;
    const on = new TypingLocator();
    await human.humanType(on, "301 000");
    assert.deepEqual(on.calls[0], ["click"]);
    assert.deepEqual(on.calls[1], ["fill", ""]);
    assert.equal(on.calls[2][0], "type");
    assert.equal(on.calls[2][1], "301 000");
    assert.ok(on.calls[2][2] >= 60 && on.calls[2][2] <= 180);
  } finally {
    Object.assign(config.human, savedHuman);
    pacing.cfg.enabled = savedEnabled;
    pacing.attachHuman(savedLayer);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// F5 state machine basics
// ─────────────────────────────────────────────────────────────────────────────

test("F5 error types + challenge page detection", () => {
  const e = new f5.BadrF5Error("refused", { kind: "rejected", supportId: "42" });
  assert.equal(e.name, "BadrF5Error");
  assert.equal(e.kind, "rejected");
  assert.equal(e.supportId, "42");
  assert.equal(f5.isF5Error(e), true);
  assert.equal(f5.isF5Error(new Error("x")), false);
  assert.equal(f5.isBlockedError(e), false);

  assert.equal(
    f5.challengeFromText("Please enable JavaScript Support ID is: 1234567890"),
    "1234567890",
  );
  assert.equal(f5.challengeFromText("Please enable JavaScript"), "");
  assert.equal(f5.challengeFromText("Support ID is: 777"), "777");
  assert.equal(f5.challengeFromText("<html>normal page</html>"), null);
});

test("startup guard: cooldown OFF by default (no block time); when enabled active refuses; sticky/expired cleared", async () => {
  const prev = process.cwd();
  const dir = fs.mkdtempSync(path.join(TMP, "guard-"));
  process.chdir(dir);
  try {
    const file = path.join(dir, "badr_block_state.json");
    assert.equal((await f5.assertNotBlocked()).blocked, false);

    // Default config (blockCooldownMin 0): a future cooldown file never blocks
    // — it is cleared and the operator can refresh / relaunch at any moment.
    await f5.writeBlockState({ reason: "too many F5 refusals (fuse)", cooldownMin: 30 });
    assert.ok(fs.existsSync(file));
    const ignored = [];
    const r0 = await f5.assertNotBlocked((lvl, msg) => ignored.push([lvl, msg]));
    assert.equal(r0.blocked, false);
    assert.equal(fs.existsSync(file), false);
    assert.equal(ignored.length, 1);
    assert.equal(ignored[0][0], "info");

    // Cooldown explicitly enabled (BADR_BLOCK_COOLDOWN_MIN=30 or opts): an
    // active cooldown refuses to start.
    await f5.writeBlockState({ reason: "too many F5 refusals (fuse)", cooldownMin: 30 });
    assert.ok(fs.existsSync(file));
    const logs = [];
    await assert.rejects(
      f5.assertNotBlocked((lvl, msg) => logs.push([lvl, msg]), { cooldownMin: 30 }),
      (err) => f5.isBlockedError(err) && /cooldown/i.test(err.message),
    );
    assert.equal(logs.length, 1);
    assert.equal(logs[0][0], "error");

    // writeBlockState with cooldownMin 0 (or negative) never writes a block time.
    await f5.writeBlockState({ reason: "x", cooldownMin: 0 });
    assert.equal(fs.existsSync(file), false);
    await f5.writeBlockState({ reason: "old block", cooldownMin: -1 });
    assert.equal(fs.existsSync(file), false);

    // sticky login rejection: waiting never helps → cleared, not blocked
    const future = new Date(Date.now() + 10 * 60000).toISOString();
    fs.writeFileSync(
      file,
      JSON.stringify({ blocked_at: new Date().toISOString(), reason: "Request Rejected", retry_after: future }),
    );
    const r = await f5.assertNotBlocked(undefined, { cooldownMin: 30 });
    assert.equal(r.blocked, false);
    assert.equal(fs.existsSync(file), false);

    // expired cooldown (enabled mode) → cleared, not blocked
    fs.writeFileSync(
      file,
      JSON.stringify({
        blocked_at: new Date(Date.now() - 60000).toISOString(),
        reason: "old block",
        retry_after: new Date(Date.now() - 1000).toISOString(),
      }),
    );
    const r2 = await f5.assertNotBlocked(undefined, { cooldownMin: 30 });
    assert.equal(r2.blocked, false);
    assert.equal(fs.existsSync(file), false);
  } finally {
    process.chdir(prev);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Run lock (one BADR bot per PC)
// ─────────────────────────────────────────────────────────────────────────────

test("run lock path honors BADR_LOCK_DIR", () => {
  assert.equal(lockFilePath(), path.join(process.env.BADR_LOCK_DIR, "badr_bot.lock"));
});

test(
  "run lock: a second bot is refused until the first releases",
  { skip: process.platform !== "win32" },
  async () => {
    const first = await acquireRunLock();
    assert.ok(first && !first.degraded, "first lock acquired");
    const second = await acquireRunLock();
    assert.equal(second, null);
    first.release();
    let third = null;
    for (let i = 0; i < 20 && !third; i++) {
      await new Promise((r) => setTimeout(r, 250));
      third = await acquireRunLock();
    }
    assert.ok(third, "lock re-acquired after release");
    third.release();
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// Declaration tab navigator (accept confirm → wait idle → human click → verify)
// ─────────────────────────────────────────────────────────────────────────────

test("tab navigator: already visible returns true without clicking", async () => {
  const state = { visible: true, clicked: false, linkPresent: true };
  const page = makeTabPage(state);
  const ok = await tabNav.switchDeclarationTab(page, "tab7", "Documents");
  assert.equal(ok, true);
  assert.equal(state.clicked, false);
});

test("tab navigator: clicks the tab and verifies the panel becomes displayed", async () => {
  const savedEnabled = pacing.cfg.enabled;
  const savedLayer = pacing.getHuman();
  pacing.attachHuman(null);
  pacing.cfg.enabled = false;
  try {
    const state = { visible: false, clicked: false, linkPresent: true };
    const page = makeTabPage(state);
    const ok = await tabNav.switchDeclarationTab(page, "tab3", "Préapurement DS");
    assert.equal(ok, true);
    assert.equal(state.clicked, true);
  } finally {
    pacing.cfg.enabled = savedEnabled;
    pacing.attachHuman(savedLayer);
  }
});

class TabLocator {
  constructor(sel, state) {
    this._selector = sel;
    this.state = state;
  }
  first() {
    return this;
  }
  async count() {
    return this.state.linkPresent ? 1 : 0;
  }
  async scrollIntoViewIfNeeded() {}
  async click() {
    this.state.clicked = true;
    this.state.visible = true;
  }
}

function makeTabPage(state) {
  const frame = {
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes("ui-blockui")) return false; // framesBusy
      if (src.includes("getElementById(panelId)")) return state.visible; // tabPanelVisible
      if (src.includes("ui-tabs-active")) {
        return {
          url: "ded_gestion.xhtml",
          active: "tab",
          panel: state.visible ? "block" : "none",
          htmlLen: 1000,
          f5: 0,
        };
      }
      return null;
    },
    locator: (sel) => new TabLocator(sel, state),
  };
  return {
    frames: () => [frame],
    on() {},
    async waitForTimeout() {},
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Stealth script + keyboard layout
// ─────────────────────────────────────────────────────────────────────────────

test("stealth script removes automation leftovers and hides webdriver", () => {
  assert.equal(typeof stealth.STEALTH_SOURCE, "string");
  assert.ok(stealth.STEALTH_SOURCE.includes("webdriver"));
  assert.ok(stealth.STEALTH_SOURCE.includes("cdc_"));
  assert.ok(stealth.STEALTH_SOURCE.includes("__playwright__binding__"));
  assert.equal(typeof stealth.badrStealthScript, "function");
  const { minJerk } = stealth._internals;
  assert.equal(minJerk(0), 0);
  assert.equal(minJerk(1), 1);
  assert.ok(Math.abs(minJerk(0.5) - 0.5) < 1e-9);
});

test("keyboard layout maps letters/digits/space (fallback when Windows map is off)", () => {
  const kl = new stealth.KeyLayout({ useWindows: false });
  const a = kl.key("a");
  assert.equal(a.code, "KeyA");
  assert.equal(a.vk, 65);
  assert.equal(a.shift, false);
  const A = kl.key("A");
  assert.equal(A.key, "A");
  assert.equal(A.shift, true);
  const one = kl.key("1");
  assert.equal(one.code, "Digit1");
  assert.equal(one.vk, 49);
  const sp = kl.key(" ");
  assert.equal(sp.code, "Space");
  assert.equal(sp.vk, 32);
  assert.equal(kl.key("é"), null);
});

// ─────────────────────────────────────────────────────────────────────────────
// Flow step guard: F5 abort → recovery, hard stop → cooldown, normal → result
// ─────────────────────────────────────────────────────────────────────────────

function makeDum(conn) {
  const dum = Object.create(BADRDumNormalPartiel.prototype);
  dum.badrConn = conn;
  dum.page = { waitForTimeout: async () => {} };
  dum._checkBadrError = async () => false;
  return dum;
}

function makeConn(over = {}) {
  const calls = [];
  return {
    calls,
    lastF5XhrInfo: { supportId: "SID-1" },
    lastF5ChallengeInfo: null,
    lastSupportId: "SID-0",
    f5Since: () => false,
    f5ChallengeSince: () => false,
    recoverAfterF5: async (reason) => {
      calls.push(["recover", reason]);
      return {};
    },
    noteF5Stop: async (err) => {
      calls.push(["stop", err.kind]);
    },
    navigateToAccueil: async () => {
      calls.push(["accueil"]);
    },
    ...over,
  };
}

test("flow guard: step error while F5 refused the AJAX call → recovery + BadrSessionError", async () => {
  const conn = makeConn({ f5Since: () => true });
  const dum = makeDum(conn);
  await assert.rejects(
    dum._guardStep("etape_test", async () => {
      throw new Error("locator.click: Timeout 30000ms exceeded");
    }, conn),
    (e) => e instanceof BadrSessionError && /^F5 abort pendant: etape_test$/.test(e.message),
  );
  assert.deepEqual(conn.calls, [["recover", "etape_test (pendant)"]]);
});

test("flow guard: step succeeds but F5 answered its AJAX call → abort, never continue", async () => {
  let hit = false;
  const conn = makeConn({ f5Since: () => hit });
  const dum = makeDum(conn);
  await assert.rejects(
    dum._guardStep("step6_documents", async () => {
      hit = true;
      return "ok";
    }, conn),
    (e) => e instanceof BadrSessionError && /^F5 abort après: step6_documents$/.test(e.message),
  );
  assert.deepEqual(conn.calls, [["recover", "step6_documents (après)"]]);
});

test("flow guard: hard-stop F5 error records the cooldown and propagates", async () => {
  const conn = makeConn();
  const dum = makeDum(conn);
  const fuse = new f5.BadrF5Error("fuse tripped", { kind: "fuse", supportId: "SID-1" });
  await assert.rejects(
    dum._guardStep("step1", async () => {
      throw fuse;
    }, conn),
    (e) => e === fuse,
  );
  assert.deepEqual(conn.calls, [["stop", "fuse"]]);
});

test("flow guard: F5 abort during recovery rethrows a hard-stop error", async () => {
  const conn = makeConn({ f5Since: () => true });
  conn.recoverAfterF5 = async () => {
    throw new f5.BadrF5Error("max retries", { kind: "session" });
  };
  const dum = makeDum(conn);
  await assert.rejects(
    dum._guardStep("step1", async () => {
      throw new f5.BadrF5Error("refused", { kind: "rejected" });
    }, conn),
    (e) => f5.isF5Error(e) && e.kind === "session",
  );
});

test("flow guard: normal step returns its result", async () => {
  const conn = makeConn();
  const dum = makeDum(conn);
  const res = await dum._guardStep("ok_step", async () => 42, conn);
  assert.equal(res, 42);
  assert.deepEqual(conn.calls, []);
});

// ─────────────────────────────────────────────────────────────────────────────
// 26/12 incident fixes: resume guard (closed declaration), visible-only
// autocomplete, Type DS waitFor, Step 5 Nouveau row-open skip
// ─────────────────────────────────────────────────────────────────────────────

function makeFlowDum(declarationClosed) {
  const dum = Object.create(BADRDumNormalPartiel.prototype);
  const calls = [];
  dum.badrConn = null;
  dum.page = { frameLocator: () => ({}), waitForTimeout: async () => {} };
  dum.closedChecks = 0;
  dum._declarationClosed = async () => {
    dum.closedChecks++;
    return declarationClosed;
  };
  dum._guardStep = async (label, fn) => fn();
  dum._checkBadrError = async () => false;
  dum._step1_openDeclaration = async () => calls.push("step1");
  dum._step2_entete = async () => calls.push("step2");
  dum._step3_transport = async () => calls.push("step3");
  dum._step4_caution = async () => calls.push("step4");
  dum._step5_preapurement = async () => {
    calls.push("step5");
    return { mismatch: false };
  };
  dum._sauvegarder = async () => {};
  dum._step8_demandes = async () => calls.push("step6-demandes");
  dum._step9_articles = async () => calls.push("step7-articles");
  dum._step7_documents = async () => calls.push("step8-documents");
  dum._step10_print = async () => ({
    destPath: "/tmp/dum.pdf",
    serie: "S",
    cle: "K",
  });
  return { dum, calls };
}

function runFlow(dum, phase) {
  const patches = [];
  const ach = {
    id: "5EME",
    partiels: [{ ref: "72-74716574", serie: "1", cle: "F", lieu: "CASA" }],
    automationState: { phase },
  };
  const updateState = (p) => patches.push(p.phase);
  return dum.run(ach, {}, updateState).then(() => patches);
}

test("resume guard: mid-declaration phase while BADR is on Accueil → full restart from Step 1", async () => {
  const { dum, calls } = makeFlowDum(true);
  const patches = await runFlow(dum, "partiel_articles_saved");
  assert.equal(dum.closedChecks, 1);
  assert.deepEqual(calls, [
    "step1",
    "step2",
    "step3",
    "step4",
    "step5",
    "step6-demandes",
    "step7-articles",
    "step8-documents",
  ]);
  assert.deepEqual(patches, [
    "partiel_lots_found",
    "partiel_declaration_opened",
    "partiel_entete_saved",
    "partiel_transport_saved",
    "partiel_caution_saved",
    "partiel_preapurement_done",
    "partiel_demandes_saved",
    "partiel_articles_saved",
    "partiel_documents_saved",
    "partiel_pdf_saved",
  ]);
});

test("resume guard: declaration still open → resumes at the saved phase without Step 1", async () => {
  const { dum, calls } = makeFlowDum(false);
  const patches = await runFlow(dum, "partiel_articles_saved");
  assert.equal(dum.closedChecks, 1);
  assert.deepEqual(calls, ["step8-documents"]);
  assert.deepEqual(patches, ["partiel_documents_saved", "partiel_pdf_saved"]);
});

test("resume guard: printed / signed phases are never reset", async () => {
  for (const phase of ["partiel_pdf_saved", "partiel_done"]) {
    const { dum, calls } = makeFlowDum(true);
    const patches = await runFlow(dum, phase);
    assert.equal(dum.closedChecks, 0, phase);
    assert.deepEqual(calls, [], phase);
    assert.deepEqual(patches, [], phase);
  }
});

function fakeBadrPage({
  menu = true,
  decl = false,
  busy = false,
  href,
  htmlLen = 47000,
} = {}) {
  const pageHref =
    href || "https://badr.douane.gov.ma:40444/badr/views/hab/hab_index.xhtml";
  const mainFrame = {
    evaluate: async (fn, arg) => {
      if (arg === true) {
        return {
          href: pageHref,
          hidden: false,
          decl: false,
          search: false,
          busy: false,
        };
      }
      return {
        href: pageHref,
        title: "",
        body: "",
        html_len: htmlLen,
        menu,
        pwd: !menu && !href,
        sess: false,
        f5: 0,
        net: 0,
        inflight: 0,
        jq: 0,
        err: [],
        res: [],
        xhr: [],
      };
    },
  };
  const contentFrame = {
    evaluate: async () => ({
      href: "https://badr.douane.gov.ma:40444/badr/views/menu.xhtml?codeFonctionnalite=cf0",
      hidden: false,
      decl,
      search: false,
      busy,
    }),
  };
  return { mainFrame: () => mainFrame, frames: () => [mainFrame, contentFrame] };
}

test("_declarationClosed: true only on Accueil (home shell + clear iframe + idle)", async () => {
  const mk = (page) => {
    const d = Object.create(BADRDumNormalPartiel.prototype);
    d.page = page;
    return d;
  };
  assert.equal(await mk(fakeBadrPage())._declarationClosed(), true);
  assert.equal(await mk(fakeBadrPage({ decl: true }))._declarationClosed(), false);
  assert.equal(await mk(fakeBadrPage({ busy: true }))._declarationClosed(), false);
  assert.equal(
    await mk(
      fakeBadrPage({
        menu: false,
        href: "https://badr.douane.gov.ma:40444/badr/Login",
        htmlLen: 3000,
      }),
    )._declarationClosed(),
    false,
  );
  const broken = {
    mainFrame: () => {
      throw new Error("boom");
    },
  };
  assert.equal(await mk(broken)._declarationClosed(), false);
});

function fakeTypeDsIframe(visibleOnWait, opts = {}) {
  const calls = [];
  let waits = 0;
  const labelText =
    opts.labelText === undefined ? "DS(01)" : opts.labelText;
  const selectValue =
    opts.selectValue === undefined ? "01" : opts.selectValue;
  const trigger = {
    waitFor: async (o) => {
      waits++;
      calls.push(["wait", o.state, o.timeout]);
      if (!visibleOnWait(waits)) throw new Error("Timeout exceeded");
    },
    click: async (o) => calls.push(["trigger.click", o && o.timeout]),
    press: async (k) => calls.push(["trigger.press", k]),
  };
  const item = {
    filter: (f) => {
      calls.push(["item.filter", f && f.visible]);
      return item;
    },
    first: () => item,
    waitFor: async (o) => {
      calls.push(["item.waitFor", o && o.timeout]);
      if (opts.itemVisible === false) throw new Error("Timeout exceeded");
    },
    click: async (o) => calls.push(["item.click", o && o.timeout]),
  };
  const container = {
    locator: (sel) => {
      if (sel.includes("ui-selectonemenu-label")) {
        return { first: () => ({ textContent: async () => labelText }) };
      }
      return { first: () => trigger };
    },
    // What the old vacuous check read: the hidden <select> lists every
    // <option>, so its text always contains"DS(01)" whatever is selected.
    textContent: async () => "Choisir un type de DS DS(01)",
  };
  const iframe = {
    locator: (sel) => {
      if (sel.includes("typeDsId_input")) {
        return { first: () => ({ inputValue: async () => selectValue }) };
      }
      if (sel.includes("typeDsId")) return { first: () => container };
      return item;
    },
  };
  const page = {
    waitForTimeout: async () => {},
    locator: () => ({
      filter: () => ({
        first: () => ({
          waitFor: async (o) => {
            calls.push(["item.waitFor", o && o.timeout]);
            throw new Error("Timeout exceeded");
          },
        }),
      }),
    }),
    keyboard: { press: async () => {} },
  };
  return { iframe, page, calls };
}

test("_selectTypeDs: waits with waitFor (8 s then 4 s), never isVisible", async () => {
  const dum = Object.create(BADRDumNormalPartiel.prototype);
  const { iframe, page, calls } = fakeTypeDsIframe((n) => n >= 2);
  dum.page = page;
  const ok = await dum._selectTypeDs(iframe, "DS(01)");
  assert.equal(ok, true);
  assert.deepEqual(calls[0], ["wait", "visible", 8000]);
  assert.deepEqual(calls[1], ["wait", "visible", 4000]);
  assert.equal(calls.filter((c) => c[0] === "trigger.click").length, 1);
  assert.deepEqual(calls[calls.length - 1], ["item.click", 10000]);
});

test("_selectTypeDs: trigger never visible → 3 bounded waits, returns false", async () => {
  const dum = Object.create(BADRDumNormalPartiel.prototype);
  dum.page = { waitForTimeout: async () => {} };
  const { iframe, calls } = fakeTypeDsIframe(() => false);
  const ok = await dum._selectTypeDs(iframe, "DS(01)");
  assert.equal(ok, false);
  assert.deepEqual(calls, [
    ["wait", "visible", 8000],
    ["wait", "visible", 4000],
    ["wait", "visible", 4000],
  ]);
});

test("_selectTypeDs: only visible option items are targeted (hidden duplicates ignored)", async () => {
  const preap = Object.create(BADRPreapurement.prototype);
  const { iframe, page, calls } = fakeTypeDsIframe(() => true);
  preap.page = page;
  assert.equal(await preap._selectTypeDs(iframe, "DS(01)"), true);
  const filters = calls.filter((c) => c[0] === "item.filter");
  assert.equal(filters.length, 1);
  assert.deepEqual(filters[0], ["item.filter", true]);
  assert.deepEqual(
    calls.find((c) => c[0] === "item.waitFor"),
    ["item.waitFor", 5000],
  );
  assert.deepEqual(
    calls.find((c) => c[0] === "item.click"),
    ["item.click", 10000],
  );
});

test("_selectTypeDs: hidden <select> option text no longer confirms the selection (dum + preap)", async () => {
  for (const [Ctor, name] of [
    [BADRDumNormalPartiel, "dum"],
    [BADRPreapurement, "preap"],
  ]) {
    const inst = Object.create(Ctor.prototype);
    const { iframe, page, calls } = fakeTypeDsIframe(() => true, {
      labelText: "Choisir un type de DS",
      selectValue: "",
    });
    inst.page = page;
    assert.equal(
      await inst._selectTypeDs(iframe, "DS(01)"),
      false,
      `${name}: empty selection must not be confirmed by the hidden <option> text`,
    );
    assert.equal(
      calls.filter((c) => c[0] === "item.click").length,
      3,
      `${name}: all 3 attempts run when the label never shows DS(01)`,
    );
  }
});

test("_selectTypeDs: a different selected option (DS MEAD(03)) never confirms DS(01)", async () => {
  const preap = Object.create(BADRPreapurement.prototype);
  const { iframe, page, calls } = fakeTypeDsIframe(() => true, {
    labelText: "DS MEAD(03)",
    selectValue: "03",
  });
  preap.page = page;
  assert.equal(await preap._selectTypeDs(iframe, "DS(01)"), false);
  assert.equal(calls.filter((c) => c[0] === "item.click").length, 3);
});

test("_selectTypeDs: confirmation falls back to the hidden select value when the label text lags", async () => {
  const preap = Object.create(BADRPreapurement.prototype);
  const { iframe, page } = fakeTypeDsIframe(() => true, {
    labelText: "Choisir un type de DS",
    selectValue: "01",
  });
  preap.page = page;
  assert.equal(await preap._selectTypeDs(iframe, "DS(01)"), true);
});

test("_selectTypeDs: option list never visible → 3 attempts (5 s iframe + 1 s top) + Escape, returns false", async () => {
  const preap = Object.create(BADRPreapurement.prototype);
  const { iframe, page, calls } = fakeTypeDsIframe(() => true, {
    itemVisible: false,
  });
  preap.page = page;
  assert.equal(await preap._selectTypeDs(iframe, "DS(01)"), false);
  assert.equal(calls.filter((c) => c[0] === "trigger.click").length, 3);
  assert.equal(
    calls.filter((c) => c[0] === "trigger.press" && c[1] === "Escape")
      .length,
    3,
  );
  const itemWaits = calls
    .filter((c) => c[0] === "item.waitFor")
    .map((c) => c[1]);
  assert.deepEqual(itemWaits.slice(0, 2), [5000, 1000]);
});

function fakeNouveauIframe({ rowOpen, onClick }) {
  let visible = rowOpen;
  const calls = [];
  const iframe = {
    locator: (sel) =>
      sel.includes("typeDsId")
        ? { first: () => ({ isVisible: async () => visible }) }
        : {
            first: () => ({
              click: async (opts) => {
                calls.push(["click", opts && opts.timeout]);
                await onClick(() => {
                  visible = true;
                });
              },
            }),
          },
  };
  return { iframe, calls };
}

test("_clickNouveauIfClosed: row already open (Type DS visible) → no click", async () => {
  const dum = Object.create(BADRDumNormalPartiel.prototype);
  const pageCalls = [];
  dum.page = { waitForTimeout: async () => pageCalls.push("wait") };
  const { iframe, calls } = fakeNouveauIframe({
    rowOpen: true,
    onClick: async () => {},
  });
  assert.equal(await dum._clickNouveauIfClosed(iframe), "open");
  assert.deepEqual(calls, []);
  assert.deepEqual(pageCalls, []);
});

test("_clickNouveauIfClosed: row closed → click bounded to 20 s", async () => {
  const dum = Object.create(BADRDumNormalPartiel.prototype);
  const pageCalls = [];
  dum.page = { waitForTimeout: async () => pageCalls.push("wait") };
  const { iframe, calls } = fakeNouveauIframe({
    rowOpen: false,
    onClick: async (setOpen) => setOpen(),
  });
  assert.equal(await dum._clickNouveauIfClosed(iframe), "clicked");
  assert.deepEqual(calls, [["click", 20000]]);
  assert.deepEqual(pageCalls, ["wait"]);
});

test("_clickNouveauIfClosed: click times out but the row opened anyway → tolerated", async () => {
  const dum = Object.create(BADRDumNormalPartiel.prototype);
  dum.page = { waitForTimeout: async () => {} };
  const { iframe } = fakeNouveauIframe({
    rowOpen: false,
    onClick: async (setOpen) => {
      setOpen();
      throw new Error("locator.click: Timeout 20000ms exceeded");
    },
  });
  assert.equal(await dum._clickNouveauIfClosed(iframe), "clicked");
});

test("_clickNouveauIfClosed: click times out and the row is still closed → rethrown", async () => {
  const dum = Object.create(BADRDumNormalPartiel.prototype);
  dum.page = { waitForTimeout: async () => {} };
  const { iframe } = fakeNouveauIframe({
    rowOpen: false,
    onClick: async () => {
      throw new Error("locator.click: Timeout 20000ms exceeded");
    },
  });
  await assert.rejects(
    dum._clickNouveauIfClosed(iframe),
    /Timeout 20000ms exceeded/,
  );
});

test("BADRPreapurement._clickNouveauIfClosed: form still open after a Type DS failure → no click on hidden Nouveau", async () => {
  const preap = Object.create(BADRPreapurement.prototype);
  const pageCalls = [];
  preap.page = { waitForTimeout: async () => pageCalls.push("wait") };
  const { iframe, calls } = fakeNouveauIframe({
    rowOpen: true,
    onClick: async () => {},
  });
  assert.equal(await preap._clickNouveauIfClosed(iframe), "open");
  assert.deepEqual(calls, []);
  assert.deepEqual(pageCalls, []);
});

test("BADRPreapurement._clickNouveauIfClosed: form closed → click bounded to 20 s (not the 120 s timeout)", async () => {
  const preap = Object.create(BADRPreapurement.prototype);
  const pageCalls = [];
  preap.page = { waitForTimeout: async () => pageCalls.push("wait") };
  const { iframe, calls } = fakeNouveauIframe({
    rowOpen: false,
    onClick: async (setOpen) => setOpen(),
  });
  assert.equal(await preap._clickNouveauIfClosed(iframe), "clicked");
  assert.deepEqual(calls, [["click", 20000]]);
  assert.deepEqual(pageCalls, ["wait"]);
});

test("BADRPreapurement._clickNouveauIfClosed: click timeout but the form opened → tolerated; still closed → rethrown", async () => {
  const preap = Object.create(BADRPreapurement.prototype);
  preap.page = { waitForTimeout: async () => {} };
  const opened = fakeNouveauIframe({
    rowOpen: false,
    onClick: async (setOpen) => {
      setOpen();
      throw new Error("locator.click: Timeout 20000ms exceeded");
    },
  });
  assert.equal(await preap._clickNouveauIfClosed(opened.iframe), "clicked");
  const closed = fakeNouveauIframe({
    rowOpen: false,
    onClick: async () => {
      throw new Error("locator.click: Timeout 20000ms exceeded");
    },
  });
  await assert.rejects(
    preap._clickNouveauIfClosed(closed.iframe),
    /Timeout 20000ms exceeded/,
  );
});

test("badrPreapurement retry: never awaits the (hidden) Nouveau with the 120 s timeout; no vacuous container text check", () => {
  const src = fs.readFileSync(
    path.join(__dirname, "..", "src", "badr", "badrPreapurement.js"),
    "utf8",
  );
  assert.ok(
    !/btnNouveau\.waitFor/.test(src),
    "Nouveau must not be awaited: after a failed attempt the form is still open and the button hidden",
  );
  assert.ok(/this\._clickNouveauIfClosed\(iframe\)/.test(src));
  assert.ok(
    !/containerText/.test(src),
    "the hidden <select> text must never confirm Type DS",
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// badrDsCombineFinalize: F5 flow guard, popup pacing / dialog / F5 wiring
// ─────────────────────────────────────────────────────────────────────────────

const BADRDsCombineFinalize = require("../src/badr/badrDsCombineFinalize");
const FinalizeSessionError = BADRDsCombineFinalize.BadrSessionError;

function makeFinalizer(conn) {
  return new BADRDsCombineFinalize(null, null, conn);
}

test("finalize guard: step error while F5 refused the AJAX call → recovery + BadrSessionError", async () => {
  const conn = makeConn({ f5Since: () => true });
  const fin = makeFinalizer(conn);
  await assert.rejects(
    fin._guardStep("finalize_pdf", async () => {
      throw new Error("locator.click: Timeout 30000ms exceeded");
    }),
    (e) =>
      e instanceof FinalizeSessionError &&
      /^F5 abort pendant: finalize_pdf$/.test(e.message),
  );
  assert.deepEqual(conn.calls, [["recover", "finalize_pdf (pendant)"]]);
});

test("finalize guard: step succeeds but F5 answered its AJAX call → abort, never continue", async () => {
  let hit = false;
  const conn = makeConn({ f5Since: () => hit });
  const fin = makeFinalizer(conn);
  await assert.rejects(
    fin._guardStep("scelles_ds_mead", async () => {
      hit = true;
      return "ok";
    }),
    (e) =>
      e instanceof FinalizeSessionError &&
      /^F5 abort après: scelles_ds_mead$/.test(e.message),
  );
  assert.deepEqual(conn.calls, [["recover", "scelles_ds_mead (après)"]]);
});

test("finalize guard: hard-stop F5 error records the cooldown and propagates", async () => {
  const conn = makeConn();
  const fin = makeFinalizer(conn);
  const fuse = new f5.BadrF5Error("fuse tripped", { kind: "fuse", supportId: "SID-1" });
  await assert.rejects(
    fin._guardStep("print_dum", async () => {
      throw fuse;
    }),
    (e) => e === fuse,
  );
  assert.deepEqual(conn.calls, [["stop", "fuse"]]);
});

test("finalize guard: F5 abort during recovery rethrows a hard-stop error", async () => {
  const conn = makeConn({ f5Since: () => true });
  conn.recoverAfterF5 = async () => {
    throw new f5.BadrF5Error("max retries", { kind: "session" });
  };
  const fin = makeFinalizer(conn);
  await assert.rejects(
    fin._guardStep("finalize_pdf", async () => {
      throw new f5.BadrF5Error("refused", { kind: "rejected" });
    }),
    (e) => f5.isF5Error(e) && e.kind === "session",
  );
});

test("finalize guard: normal step returns its result and clears _stepStart", async () => {
  const conn = makeConn();
  const fin = makeFinalizer(conn);
  let during = null;
  const res = await fin._guardStep("finalize_pdf", async () => {
    during = fin._stepStart;
    return 42;
  });
  assert.equal(res, 42);
  assert.equal(typeof during, "number");
  assert.equal(fin._stepStart, undefined);
  assert.deepEqual(conn.calls, []);
});

test("finalize guard: _waitEventOrF5 returns the event when no F5 refusal", async () => {
  const conn = makeConn();
  const fin = makeFinalizer(conn);
  const PopupPage = class Page {
    async waitForEvent() {
      return "DL";
    }
  };
  const popup = new PopupPage();
  assert.equal(await fin._waitEventOrF5(popup, "download", 1000, Date.now()), "DL");
});

test("finalize guard: _waitEventOrF5 aborts at once when F5 refused the request", async () => {
  const conn = makeConn({ f5Since: () => true });
  const fin = makeFinalizer(conn);
  const PopupPage = class Page {
    waitForEvent() {
      return new Promise(() => {}); // download never comes
    }
  };
  const popup = new PopupPage();
  const t0 = Date.now();
  await assert.rejects(
    fin._waitEventOrF5(popup, "download", 60000, Date.now()),
    (e) => e instanceof FinalizeSessionError && /F5 abort pendant/.test(e.message),
  );
  assert.ok(Date.now() - t0 < 3000, "aborted quickly instead of waiting 60 s");
});

test("finalize _registerPopup: wraps the page, attaches dialog + F5 watcher (idempotent)", () => {
  const PopupPage = class Page {
    constructor() {
      this.dialogHandlers = 0;
    }
    on(ev) {
      if (ev === "dialog") this.dialogHandlers++;
    }
  };
  const page = new PopupPage();
  const watched = [];
  const conn = { watchF5Responses: (p) => watched.push(p) };
  const fin = makeFinalizer(conn);
  try {
    pacing.attachHuman({ perform: async () => null });
    const paced = fin._registerPopup(page);
    assert.notEqual(paced, page);
    assert.equal(pacing.unwrap(paced), page);
    assert.equal(paced, pacing.wrap(page)); // same proxy instance
    assert.equal(fin._registerPopup(paced), paced); // proxy in → same proxy out
    assert.deepEqual(watched, [page, page]); // watcher always gets the RAW page
    assert.equal(page.dialogHandlers, 1); // acceptBadrDialogs is idempotent
  } finally {
    pacing.attachHuman(null);
  }
});

test("finalize _noteProgress calls BADRConnection.noteProgress (resets the F5 fuse)", async () => {
  let n = 0;
  const fin = makeFinalizer({
    noteProgress: async () => {
      n++;
    },
  });
  await fin._noteProgress();
  assert.equal(n, 1);
  await makeFinalizer(null)._noteProgress(); // no connection → no-op
});

test("pacing proxy: a popup returned by waitForEvent is the same paced proxy as wrap(popup)", async () => {
  const { p } = make();
  p.attachHuman({
    perform: async (req) => ({ handled: true, value: `${req.cls}:${req.method}` }),
  });
  const PageClass = class Page {
    constructor() {
      this.calls = [];
      this.popup = null;
    }
    async waitForEvent() {
      return this.popup;
    }
    locator(sel) {
      return new Locator(sel, this.calls);
    }
  };
  const main = new PageClass();
  const pop = new PageClass();
  main.popup = pop;
  const pacedMain = p.wrap(main);
  const got = await pacedMain.waitForEvent("popup", { timeout: 20000 });
  assert.notEqual(got, pop);
  assert.equal(got, p.wrap(pop));
  assert.equal(await got.locator("#ok").click(), "Locator:click");
  assert.deepEqual(pop.calls, []); // human layer handled it — native click not called
});

test("BADRConnection.watchF5Responses: same page watched once (popup registration is idempotent)", () => {
  const BADRConnection = require("../src/badr/badrConnection");
  const conn = new BADRConnection();
  let handlers = 0;
  const page = {
    on(ev) {
      if (ev === "response") handlers++;
    },
  };
  conn.watchF5Responses(page);
  conn.watchF5Responses(page);
  assert.equal(handlers, 1);
});

// ─────────────────────────────────────────────────────────────────────────────
// badrDsCombineFinalize + badrLotLookup: idempotent idle wait, Accueil
// recovery, popup registration, F5 step guard, anti-pattern audit
// ─────────────────────────────────────────────────────────────────────────────

function makeIdlePage(busySeq) {
  let i = 0;
  const calls = [];
  return {
    calls,
    frames: () => [],
    locator(sel) {
      return {
        count: async () => {
          calls.push(`count ${sel}`);
          return busySeq[Math.min(i++, busySeq.length - 1)];
        },
      };
    },
    waitForTimeout: async (ms) => {
      calls.push(`wait ${ms}`);
    },
  };
}

test("finalize _waitBadrIdle: waits for the blockUI overlay to clear, then returns", async () => {
  const conn = makeConn();
  const fin = makeFinalizer(conn);
  const page = makeIdlePage([1, 0, 0]);
  await fin._waitBadrIdle(page, "recherche déclaration", 5000);
  assert.equal(page.calls[0], "count .ui-blockui-content:visible");
  assert.ok(page.calls.includes("wait 250"), "settle pause before returning");
  assert.equal(page.calls.filter((c) => c.startsWith("count")).length, 3);
});

test("finalize _waitBadrIdle: F5 refusal during the step → BadrSessionError at once", async () => {
  const fin = makeFinalizer(makeConn({ f5Since: () => true }));
  const page = makeIdlePage([0]);
  await assert.rejects(
    fin._waitBadrIdle(page, "déclaration enregistrée", 5000),
    (e) =>
      e instanceof FinalizeSessionError &&
      /^F5 abort pendant: déclaration enregistrée$/.test(e.message),
  );
  assert.equal(page.calls.length, 0, "no overlay poll after the F5 check");
});

test("finalize _waitBadrIdle: fuse tripped → hard-stop BadrF5Error (never polls)", async () => {
  const conn = makeConn({
    f5FuseTripped: () => true,
    throwIfFuse: () => {
      throw new f5.BadrF5Error("fuse tripped", { kind: "fuse" });
    },
  });
  const fin = makeFinalizer(conn);
  const page = makeIdlePage([0]);
  await assert.rejects(
    fin._waitBadrIdle(page, "x", 5000),
    (e) => f5.isF5Error(e) && e.kind === "fuse",
  );
  assert.equal(page.calls.length, 0);
});

test("finalize _recoverAccueil: Accueil via BADRConnection; without it ONE reload, never networkidle", async () => {
  const conn = makeConn();
  const fin = makeFinalizer(conn);
  const page = makeIdlePage([0, 0]);
  await fin._recoverAccueil(page);
  assert.deepEqual(conn.calls, [["accueil"]]);

  const calls = [];
  const fakePage = {
    frames: () => [],
    reload: async (opts) => calls.push(["reload", opts.waitUntil]),
    locator(sel) {
      return {
        first: () => ({
          waitFor: async (opts) => calls.push(["waitFor", sel, opts.state]),
        }),
        count: async () => 0,
      };
    },
    waitForTimeout: async (ms) => calls.push(["wait", ms]),
  };
  await makeFinalizer(null)._recoverAccueil(fakePage);
  assert.deepEqual(calls[0], ["reload", "domcontentloaded"]);
  assert.ok(
    calls.some((c) => c[0] === "waitFor" && c[1] === ".ui-panelmenu-header"),
    "waits for the shell menu after the reload",
  );
  assert.ok(!JSON.stringify(calls).includes("networkidle"));
});

test("anti-pattern audit: BADR flow files never use networkidle / force click", () => {
  const fsx = require("fs");
  const pathx = require("path");
  for (const f of [
    "badrDsCombineFinalize.js",
    "badrLotLookup.js",
    "badrDumNormalPartiel.js",
    "badrPreapurement.js",
  ]) {
    const src = fsx
      .readFileSync(pathx.join(__dirname, "..", "src", "badr", f), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "") // block comments
      .replace(/^\s*\/\/.*$/gm, "") // whole-line comments
      .replace(/[ \t]\/\/.*$/gm, ""); // trailing comments
    assert.ok(!/networkidle/.test(src), `${f}: networkidle is forbidden`);
    assert.ok(
      !/(click|fill|check|press)\([^)]*force:\s*true/.test(src),
      `${f}: force:true on an input action is forbidden`,
    );
    // isVisible({timeout}) never waits (Playwright ignores the timeout): the two
    // files hardened on 26/12 must use waitFor/poll loops instead. (Pre-existing
    // quick probes in the older flows keep their immediate-return semantics.)
    if (f === "badrDsCombineFinalize.js" || f === "badrLotLookup.js") {
      assert.ok(
        !/isVisible\(\s*\{\s*timeout/.test(src),
        `${f}: isVisible({timeout}) does not wait in Playwright`,
      );
    }
  }
});

test("BADRConnection.registerPopup: paces the popup, attaches dialog acceptor + F5 watcher (idempotent)", () => {
  const BADRConnection = require("../src/badr/badrConnection");
  const conn = new BADRConnection();
  const PopupPage = class Page {
    constructor() {
      this.dialogHandlers = 0;
      this.respHandlers = 0;
    }
    on(ev) {
      if (ev === "dialog") this.dialogHandlers++;
      if (ev === "response") this.respHandlers++;
    }
  };
  const pop = new PopupPage();
  try {
    pacing.attachHuman({ perform: async () => null });
    const paced = conn.registerPopup(pop);
    assert.notEqual(paced, pop);
    assert.equal(pacing.unwrap(paced), pop);
    assert.equal(paced, pacing.wrap(pop)); // same proxy instance
    assert.equal(conn.registerPopup(paced), paced); // proxy in → same proxy out
    assert.equal(pop.dialogHandlers, 1); // acceptBadrDialogs is idempotent
    assert.equal(pop.respHandlers, 1); // watchF5Responses is idempotent
    assert.equal(conn.registerPopup(null), null);
  } finally {
    pacing.attachHuman(null);
  }
});

const BADRLotLookup = require("../src/badr/badrLotLookup");
const LotSessionError = BADRLotLookup.BadrSessionError;

function makeLot(conn) {
  const lot = Object.create(BADRLotLookup.prototype);
  lot.badrConn = conn;
  lot._stepStart = undefined;
  lot.page = { waitForTimeout: async () => {} };
  lot.popupPage = null;
  return lot;
}

test("lotLookup constructor: optional BADRConnection (F5 watcher / recovery / popups)", () => {
  const page = { name: "page" };
  const conn = { name: "conn" };
  const lot = new BADRLotLookup(page, conn);
  assert.equal(lot.page, page);
  assert.equal(lot.badrConn, conn);
  assert.equal(lot.popupPage, null);
  assert.equal(new BADRLotLookup(page).badrConn, null);
  assert.equal(typeof LotSessionError, "function");
});

test("lotLookup guard: step error while F5 refused the AJAX call → recovery + BadrSessionError", async () => {
  const conn = makeConn({ f5Since: () => true });
  const lot = makeLot(conn);
  await assert.rejects(
    lot._guardStep("lot_search", async () => {
      throw new Error("locator.click: Timeout 30000ms exceeded");
    }),
    (e) =>
      e instanceof LotSessionError &&
      /^F5 abort pendant: lot_search$/.test(e.message),
  );
  assert.deepEqual(conn.calls, [["recover", "lot_search (pendant)"]]);
  assert.equal(lot._stepStart, undefined);
});

test("lotLookup guard: step succeeds but F5 answered its AJAX call → abort, never continue", async () => {
  let hit = false;
  const conn = makeConn({ f5Since: () => hit });
  const lot = makeLot(conn);
  await assert.rejects(
    lot._guardStep("lot_popup", async () => {
      hit = true;
      return "ok";
    }),
    (e) =>
      e instanceof LotSessionError &&
      /^F5 abort après: lot_popup$/.test(e.message),
  );
  assert.deepEqual(conn.calls, [["recover", "lot_popup (après)"]]);
});

test("lotLookup guard: hard-stop F5 error records the cooldown and propagates", async () => {
  const conn = makeConn();
  const lot = makeLot(conn);
  const fuse = new f5.BadrF5Error("fuse tripped", { kind: "fuse", supportId: "SID-1" });
  await assert.rejects(
    lot._guardStep("lot_search", async () => {
      throw fuse;
    }),
    (e) => e === fuse,
  );
  assert.deepEqual(conn.calls, [["stop", "fuse"]]);
});

test("lotLookup guard: normal step returns its result, sets then restores _stepStart", async () => {
  const conn = makeConn();
  const lot = makeLot(conn);
  let during = null;
  const res = await lot._guardStep("lot_search", async () => {
    during = lot._stepStart;
    return 7;
  });
  assert.equal(res, 7);
  assert.equal(typeof during, "number");
  assert.equal(lot._stepStart, undefined);
  assert.deepEqual(conn.calls, []);
});

test("lotLookup guard: plain error (no F5) passes through without recovery", async () => {
  const conn = makeConn();
  const lot = makeLot(conn);
  await assert.rejects(
    lot._guardStep("lot_search", async () => {
      throw new Error("BADR a refusé la recherche");
    }),
    /BADR a refusé la recherche/,
  );
  assert.deepEqual(conn.calls, []);
});

test("lotLookup _waitEventOrF5 aborts at once when F5 refused the popup request", async () => {
  const conn = makeConn({ f5Since: () => true });
  const lot = makeLot(conn);
  const emitter = {
    waitForEvent: () => new Promise(() => {}),
  };
  const t0 = Date.now();
  await assert.rejects(
    lot._waitEventOrF5(emitter, "page", 60000, Date.now()),
    (e) => e instanceof LotSessionError && /F5 abort pendant: attente page/.test(e.message),
  );
  assert.ok(Date.now() - t0 < 3000, "aborted quickly instead of waiting 60 s");
});

test("lotLookup _registerPopup delegates to BADRConnection.registerPopup (paced popup)", () => {
  const seen = [];
  const conn = {
    registerPopup: (p) => {
      seen.push(p);
      return "PACED";
    },
  };
  const lot = makeLot(conn);
  const raw = { on() {} };
  assert.equal(lot._registerPopup(raw), "PACED");
  assert.deepEqual(seen, [raw]);
  assert.equal(lot._registerPopup(null), null);
});

test("lotLookup _pollOrF5: returns false at timeout when check stays false", async () => {
  const lot = makeLot(null);
  const ok = await lot._pollOrF5(async () => false, "lot_x", 50);
  assert.equal(ok, false);
});

test("lotLookup _pollOrF5: F5 refusal of the step aborts instead of polling to timeout", async () => {
  const lot = makeLot(makeConn({ f5Since: () => true }));
  lot._stepStart = Date.now();
  const t0 = Date.now();
  await assert.rejects(
    lot._pollOrF5(async () => false, "lot_search_result", 30000),
    (e) => e instanceof LotSessionError && /F5 abort pendant: lot_search_result/.test(e.message),
  );
  assert.ok(Date.now() - t0 < 2000);
});

// ─────────────────────────────────────────────────────────────────────────────
// badrPreapurement: F5 guard (challenge on PrimeFaces XHR → BlockUI stuck),
// _waitVisibleOrF5, retry loop in main.js, navigateToAccueil domcontentloaded
// ─────────────────────────────────────────────────────────────────────────────

const PreapSessionError = BADRPreapurement.BadrSessionError;

test("preapurement guard: F5 refusal during the step → ONE Accueil recovery + BadrSessionError", async () => {
  const conn = makeConn({ f5Since: () => true });
  const preap = new BADRPreapurement(null, conn);
  await assert.rejects(
    preap._guardStep("preapurement_ds", async () => {
      throw new Error("locator.waitFor: Timeout 120000ms exceeded");
    }),
    (e) =>
      e instanceof PreapSessionError &&
      /^F5 abort pendant: preapurement_ds$/.test(e.message),
  );
  assert.deepEqual(conn.calls, [["recover", "preapurement_ds (pendant)"]]);
  assert.equal(preap._stepStart, undefined, "guard clears _stepStart");
});

test("preapurement guard: step succeeds but F5 challenged its XHR → abort après, never continue", async () => {
  let hit = false;
  const conn = makeConn({ f5Since: () => hit });
  const preap = new BADRPreapurement(null, conn);
  await assert.rejects(
    preap._guardStep("preapurement_ds", async () => {
      hit = true;
      return { poidsBrut: "10" };
    }),
    (e) =>
      e instanceof PreapSessionError &&
      /^F5 abort après: preapurement_ds$/.test(e.message),
  );
  assert.deepEqual(conn.calls, [["recover", "preapurement_ds (après)"]]);
});

test("preapurement guard: hard-stop F5 error records the stop then propagates", async () => {
  const conn = makeConn();
  const preap = new BADRPreapurement(null, conn);
  const fuse = new f5.BadrF5Error("fuse tripped", { kind: "fuse" });
  await assert.rejects(
    preap._guardStep("preapurement_ds", async () => {
      throw fuse;
    }),
    (e) => e === fuse,
  );
  assert.deepEqual(conn.calls, [["stop", "fuse"]]);
});

test("preapurement guard: plain error without F5 signal passes through unchanged", async () => {
  const conn = makeConn();
  const preap = new BADRPreapurement(null, conn);
  const boom = new Error("boom");
  await assert.rejects(
    preap._guardStep("preapurement_ds", async () => {
      throw boom;
    }),
    (e) => e === boom,
  );
  assert.deepEqual(conn.calls, []);
});

test("preapurement _f5Hit: false without connection or guarded step start (never f5Since(0))", () => {
  let asked = null;
  const conn = makeConn({
    f5Since: (since) => {
      asked = since;
      return true;
    },
  });
  const bare = Object.create(BADRPreapurement.prototype); // legacy instance
  assert.equal(bare._f5Hit(), false);
  const preap = new BADRPreapurement(null, conn);
  assert.equal(preap._f5Hit(), false); // outside a guarded step
  assert.equal(asked, null, "f5Since(0) would always be true — never call it");
  preap._stepStart = Date.now();
  assert.equal(preap._f5Hit(), true);
  assert.equal(typeof asked, "number");
});

test("preapurement _waitVisibleOrF5: visible → true; F5 refusal → false at once (no 120 s hang)", async () => {
  const preap = new BADRPreapurement(
    { waitForTimeout: async () => {} },
    makeConn(),
  );
  assert.equal(
    await preap._waitVisibleOrF5({ isVisible: async () => true }, 120000),
    true,
  );
  preap._stepStart = Date.now();
  preap.badrConn = makeConn({ f5Since: () => true });
  const t0 = Date.now();
  assert.equal(
    await preap._waitVisibleOrF5({ isVisible: async () => false }, 120000),
    false,
  );
  assert.ok(Date.now() - t0 < 1000, "aborted on the F5 signal instead of waiting");
});

test("preapurement _waitVisibleOrF5: timeout without F5 → false (caller throws the clear message)", async () => {
  const preap = new BADRPreapurement(
    { waitForTimeout: async () => {} },
    makeConn(),
  );
  preap._stepStart = Date.now();
  assert.equal(
    await preap._waitVisibleOrF5({ isVisible: async () => false }, 30),
    false,
  );
});

test("preapurement _selectTypeDs: F5 refusal during the flow → returns false without clicking the dead form", async () => {
  const preap = new BADRPreapurement(
    { waitForTimeout: async () => {} },
    makeConn({ f5Since: () => true }),
  );
  preap._stepStart = Date.now();
  const { iframe, calls } = fakeTypeDsIframe(() => true);
  assert.equal(await preap._selectTypeDs(iframe, "DS(01)"), false);
  assert.equal(calls.filter((c) => c[0] === "trigger.click").length, 0);
});

test("badrPreapurement source: guarded flow, F5-aware waits, no blind poidsBrutEl.waitFor", () => {
  const src = fs.readFileSync(
    path.join(__dirname, "..", "src", "badr", "badrPreapurement.js"),
    "utf8",
  );
  assert.ok(/getPoidsBrut[\s\S]*?_guardStep\("preapurement_ds"/.test(src));
  assert.ok(/this\._waitVisibleOrF5\(\s*poidsBrutEl/.test(src));
  assert.ok(!/poidsBrutEl\.waitFor\(/.test(src), "the 120 s blind wait is gone");
  assert.ok(/module\.exports\.BadrSessionError = BadrSessionError/.test(src));
});

test("main.js: préapurement F5 abort restarts the flow (3 attempts, conn passed) + hard-stop returns f5Stopped", () => {
  const srcMain = fs.readFileSync(
    path.join(__dirname, "..", "electron", "main.js"),
    "utf8",
  );
  assert.ok(/new BADRPreapurement\(badrConn\.page, badrConn\)/.test(srcMain));
  assert.ok(
    !/new BADRPreapurement\(badrConn\.page\)/.test(srcMain),
    "the preapurement flow must receive the BADRConnection (F5 guard)",
  );
  assert.ok(/BadrSessionError: PreapSessionError/.test(srcMain));
  assert.ok(/MAX_PREAP_RETRIES = 3/.test(srcMain));
  assert.ok(/F5 a refusé une requête pendant le préapurement/.test(srcMain));
  assert.ok(/f5Stopped: true/.test(srcMain));
  const srcMain2 = fs.readFileSync(
    path.join(__dirname, "..", "electron", "main of new pc.js"),
    "utf8",
  );
  assert.ok(/new BADRPreapurement\(badrConn\.page, badrConn\)/.test(srcMain2));
});

test("navigateToAccueil: unknown shell after the settle wait → waits domcontentloaded before giving up", () => {
  const src = fs.readFileSync(
    path.join(__dirname, "..", "src", "badr", "badrConnection.js"),
    "utf8",
  );
  assert.ok(
    /waitForLoadState\("domcontentloaded", \{ timeout: 20000 \}\)/.test(src),
  );
});
