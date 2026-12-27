"use strict";
// BADR pacing: random human pauses, action cap per minute, stop when blocked,
// login guard, one item at a time — on a virtual clock (no real sleeping).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.LOGS_DIR = os.tmpdir();
const config = require("../src/config/config");
const { BADRPacing, isPausedError } = require("../src/badr/badrPacing");

/** Pacing on a virtual clock + its own shared dir; records every pause. */
function make(over = {}) {
  let t = 1_700_000_000_000;
  const pauses = [];
  const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), "badr-pacing-"));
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
    this.waits = [];
  }
  locator(sel) {
    return new Locator(sel, this.calls);
  }
  async waitForTimeout(ms) {
    this.waits.push(ms);
  }
  async goto(url) {
    this.calls.push(`goto ${url}`);
    if (this.fail) throw new Error(`page.goto: net::${this.fail} at ${url}`);
  }
  async waitForEvent(name, opts) {
    return opts;
  }
}

test("think pauses are random, within the range, never twice the same in a row", async () => {
  const { p, pauses } = make({ longPauseEvery: [1000, 1000] });
  for (let i = 0; i < 40; i++) await p.thinkPause();
  const ms = pauses.map((e) => e.ms);
  const [lo, hi] = config.badrPacing.thinkMs;
  assert.ok(ms.every((v) => v >= lo && v <= hi));
  for (let i = 1; i < ms.length; i++) assert.notEqual(ms[i], ms[i - 1]);
  assert.ok(new Set(ms).size > 30);
});

test("a long pause comes now and then (every N actions, within range)", async () => {
  const { p, pauses } = make();
  for (let i = 0; i < 100; i++) await p.thinkPause();
  const longs = pauses.filter((e) => e.kind === "long");
  const [e1, e2] = config.badrPacing.longPauseEvery;
  const [l1, l2] = config.badrPacing.longPauseMs;
  assert.ok(longs.length >= Math.floor(100 / e2) && longs.length <= Math.ceil(100 / e1) + 1, `${longs.length} long pauses`);
  assert.ok(longs.every((e) => e.ms >= l1 && e.ms <= l2));
});

test("wrapped page: clicks are paced, reads are not, fixed waits get jitter", async () => {
  const { p, pauses } = make();
  const page = p.wrap(new Page());
  const btn = page.locator("#save");
  await btn.click();
  await btn.textContent();
  await page.waitForTimeout(1000);
  await page.waitForTimeout(1000);
  assert.deepEqual(p.unwrap(page).calls, ["click #save", "read"]);
  assert.equal(pauses.filter((e) => e.kind === "think").length, 1);
  const [w1, w2] = p.unwrap(page).waits;
  assert.ok(w1 >= 900 && w1 <= 1400 && w2 >= 900 && w2 <= 1400 && w1 !== w2);
});

test("same proxy every time → page identity checks keep working", () => {
  const { p } = make();
  const raw = new Page();
  assert.equal(p.wrap(raw), p.wrap(raw));
  assert.equal(p.wrap(p.wrap(raw)), p.wrap(raw));
  assert.equal(p.unwrap(p.wrap(raw)), raw);
});

test("typing: one key at a time, 60–220 ms per key (+ after spaces)", async () => {
  const { p, now } = make();
  const page = p.wrap(new Page());
  const t0 = now();
  await page.locator("#op").pressSequentially("cie n");
  assert.deepEqual(p.unwrap(page).calls, ["key c", "key i", "key e", "key  ", "key n"]);
  const spent = now() - t0;
  assert.ok(spent >= 300 + 5 * 60 && spent <= 1000 + 5 * 220 + 250, `${spent} ms`);
});

test("max N actions per minute, shared through the state file", async () => {
  const { p, pauses } = make({ maxActionsPerMin: 3, thinkMs: [10, 20], longPauseEvery: [999, 999] });
  const page = p.wrap(new Page());
  for (let i = 0; i < 4; i++) await page.locator(`#b${i}`).click();
  const limit = pauses.filter((e) => e.kind === "rate-limit");
  assert.equal(limit.length, 1);
  assert.ok(limit[0].ms > 55000, `waited ${limit[0].ms} ms`);
});

test("waits started before a paced click get room for the pause", async () => {
  const { p } = make();
  const page = p.wrap(new Page());
  const opts = await page.waitForEvent("popup", { timeout: 20000 });
  assert.ok(opts.timeout > 20000 + 60000);
});

test("2 connection resets → BADR paused 45 min (cooldown enabled), no more requests, event sent", async () => {
  const CD = 45 * 60000;
  const { p, advance } = make({ blockCooldownMs: CD });
  const events = [];
  p.on("paused", (e) => events.push(e));
  const raw = new Page();
  const page = p.wrap(raw);
  raw.fail = "ERR_CONNECTION_RESET";
  await assert.rejects(page.goto("https://badr.douane.gov.ma:40444/badr"));
  assert.equal(p.isPaused(), false); // one reset may be a blip
  await assert.rejects(page.goto("https://badr.douane.gov.ma:40444/badr"));
  assert.equal(p.isPaused(), true);
  assert.equal(events.length, 1);
  raw.calls.length = 0;
  await assert.rejects(page.locator("#x").click(), (e) => isPausedError(e));
  assert.deepEqual(raw.calls, []); // nothing sent while paused
  advance(CD + 1000);
  assert.equal(p.isPaused(), false);
});

test("HTTP 429 → paused at once (cooldown enabled)", async () => {
  const { p } = make({ blockCooldownMs: 45 * 60000 });
  await p.reportSignal("http429", "429 https://badr.douane.gov.ma/x");
  assert.equal(p.isPaused(), true);
  assert.throws(() => p.assertNotPaused(), /BADR en pause jusqu'à .*trop de requêtes/);
});

test("the pause is shared: another app on the same dir sees it", async () => {
  const a = make({ blockCooldownMs: 45 * 60000 });
  const b = new BADRPacing({ cfg: a.p.cfg, now: a.now, logActions: false });
  await a.p.pauseBadr("test", 60000);
  assert.equal(b.isPaused(), true);
});

test("logins: quick second one waits 30–60 s, many logins never lock BADR out", async () => {
  const { p, pauses, advance } = make();
  await p.beforeLogin();
  assert.equal(pauses.length, 0);
  await p.beforeLogin();
  assert.ok(pauses[0].ms >= 30000 && pauses[0].ms <= 60000);
  advance(6 * 60000);
  // Several more logins in the 15-min window: the self-imposed lock-out was
  // removed, so BADR is never paused by our own login count.
  await p.beforeLogin();
  await p.beforeLogin();
  await p.beforeLogin();
  assert.equal(p.isPaused(), false);
});

test("session expired twice quickly → re-login spaced, BADR never locked out", async () => {
  const { p, pauses } = make();
  await p.beforeExpiryRelogin();
  await p.beforeExpiryRelogin();
  assert.equal(p.isPaused(), false); // no self-lock-out on re-login
  // each re-login still waits the normal 30–60 s login spacing
  const logins = pauses.filter((e) => e.kind === "login");
  assert.equal(logins.length, 2);
  assert.ok(logins.every((e) => e.ms >= 30000 && e.ms <= 60000));
});

test("resetSelfPacing: a restart clears our counters + self pause, keeps a BADR 429 pause (cooldown enabled)", async () => {
  const CD = 45 * 60000;
  const { p, advance } = make({ blockCooldownMs: CD });
  // A self-imposed pause is cleared on restart…
  await p.pauseBadr("test self", 60000, "", "self");
  assert.equal(p.isPaused(), true);
  await p.resetSelfPacing();
  assert.equal(p.isPaused(), false);
  // …but a real BADR push-back (429) survives a restart.
  await p.reportSignal("http429", "429");
  assert.equal(p.isPaused(), true);
  await p.resetSelfPacing();
  assert.equal(p.isPaused(), true);
  advance(CD + 1000);
  assert.equal(p.isPaused(), false);
});

test("block cooldown OFF by default (0): signals never pause, stored pause ignored, page keeps working", async () => {
  const { p } = make({ blockCooldownMs: 0 });
  const events = [];
  p.on("paused", (e) => events.push(e));
  // two connection resets (would trip the default 2-signal breaker) + HTTP 429
  const raw = new Page();
  const page = p.wrap(raw);
  raw.fail = "ERR_CONNECTION_RESET";
  await assert.rejects(page.goto("https://badr.douane.gov.ma:40444/badr"));
  await assert.rejects(page.goto("https://badr.douane.gov.ma:40444/badr"));
  await p.reportSignal("http429", "429 https://badr.douane.gov.ma/x");
  assert.equal(p.isPaused(), false);
  assert.equal(events.length, 0);
  // the next action still goes through (no BadrPausedError)
  raw.fail = null;
  raw.calls.length = 0;
  await page.locator("#x").click();
  assert.deepEqual(raw.calls, ["click #x"]);

  // pauseBadr is a no-op without a cooldown
  await p.pauseBadr("test", 60000, "", "badr");
  assert.equal(p._readState().blockedUntil || 0, 0);

  // a leftover pause in the shared state (previous run / other app / old
  // version) is ignored and cleared on startup
  await p._withState((st) => {
    st.blockedUntil = p.now() + 30 * 60000;
    st.blockedReason = "BADR login refused by F5";
    st.blockedKind = "badr";
  });
  assert.equal(p.pausedUntil(), 0);
  assert.equal(p.isPaused(), false);
  assert.doesNotThrow(() => p.assertNotPaused());
  await p.resetSelfPacing();
  assert.equal(p._readState().blockedUntil, 0);
});

test("items: one at a time, 8–20 s between two, nested item just runs", async () => {
  const { p, pauses } = make();
  const order = [];
  const item = (name) =>
    p.runItem(name, async () => {
      order.push(`start ${name}`);
      await p.runItem(`${name}-inner`, async () => order.push(`inner ${name}`));
      await new Promise((r) => setTimeout(r, 5));
      order.push(`end ${name}`);
    });
  await Promise.all([item("A"), item("B")]);
  assert.deepEqual(order, ["start A", "inner A", "end A", "start B", "inner B", "end B"]);
  const between = pauses.filter((e) => e.kind === "between-items");
  assert.equal(between.length, 1);
  assert.ok(between[0].ms >= 8000 && between[0].ms <= 20000);
});

test("items per hour cap waits for the oldest to be an hour old", async () => {
  const { p, pauses } = make({ maxItemsPerHour: 2 });
  for (const n of ["A", "B", "C"]) await p.runItem(n, async () => {});
  const cap = pauses.filter((e) => e.kind === "items-per-hour");
  assert.equal(cap.length, 1);
  assert.ok(cap[0].ms > 59 * 60000);
});

test("items per hour cap: 0 = unlimited — no items-per-hour pause, state not grown (27/12)", async () => {
  const { p, pauses } = make({ maxItemsPerHour: 0 });
  for (let i = 0; i < 25; i++) await p.runItem(`LTA ${i}`, async () => {});
  assert.equal(pauses.filter((e) => e.kind === "items-per-hour").length, 0);
  assert.equal((p._readState().items || []).length, 0);
  // the rest of the pacing still runs: think pauses + between-items pauses
  assert.ok(pauses.some((e) => e.kind === "think-item"));
  assert.ok(pauses.some((e) => e.kind === "between-items"));
});

test("config: the LTA/hour cap is off by default (0 = unlimited)", () => {
  // dotenv loads .env at require time — skip when the env overrides the key.
  if (process.env.BADR_MAX_ITEMS_PER_HOUR !== undefined) return;
  assert.equal(config.badrPacing.maxItemsPerHour, 0);
});

test("config: block cooldown is off by default (0 = no block time, 27/12)", () => {
  if (process.env.BADR_BLOCK_COOLDOWN_MS !== undefined) return;
  assert.equal(config.badrPacing.blockCooldownMs, 0);
});

test("keepalive only after 7–11 min without BADR action", async () => {
  const { p, advance } = make();
  p.noteKeepAlive();
  advance(6 * 60000);
  assert.equal(p.keepAliveDue(), false);
  advance(6 * 60000);
  assert.equal(p.keepAliveDue(), true);
});

test("backoff ≈ 30 s, 2 min, 5 min", () => {
  const { p } = make();
  const [a, b, c] = [1, 2, 3].map((n) => p.backoffMs(n));
  assert.ok(a >= 25000 && a <= 38000);
  assert.ok(b >= 100000 && b <= 150000);
  assert.ok(c >= 250000 && c <= 375000);
  assert.ok(p.backoffMs(9) >= 250000); // capped at the last step
});

test("BADR_PACING=off → objects are not wrapped", () => {
  const { p } = make({ enabled: false });
  const raw = new Page();
  assert.equal(p.wrap(raw), raw);
});
