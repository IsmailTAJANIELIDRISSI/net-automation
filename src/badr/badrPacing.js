"use strict";
/**
 * BADR pacing — the ONE place that decides how fast and how often the app
 * touches BADR (badr.douane.gov.ma). Goal: behave like a careful operator and
 * never trigger the customs rate limiting / firewall.
 *
 * Every BADR page the app uses is wrapped (wrap()) by BADRConnection, so all
 * clicks / fills / navigations of every BADR module go through here:
 *   - think pause before each click / navigation (random 1–2.5 s), and now and
 *     then a longer pause (4–8 s, about every 10–15 actions);
 *   - focus pause before filling a field; existing key-by-key typing
 *     (pressSequentially) gets a random 60–220 ms per key;
 *   - every fixed waitForTimeout(ms) gets a random factor (no fixed sleeps);
 *   - global cap of N page actions per minute (shared by every app on the PC);
 *   - one LTA ("item") at a time across apps, a pause between two items and an
 *     optional cap of items per hour, disabled by default (runItem);
 *   - login guard: pause before a re-login, a re-login after a session expiry
 *     at most once per 10 min, at most 3 logins per 15 min;
 *   - circuit breaker (OPTIONAL, OFF by default — blockCooldownMs 0 = "no
 *     block time", user decision 27/12): on signs of blocking (connection
 *     reset/refused, HTTP 429/403, navigation timeouts) ALL BADR activity used
 *     to stop for 45 min (event "paused", state shared with the other apps).
 *     With the default 0, signals are only journaled: no timed pause, the
 *     operator can refresh / relaunch at any moment (BADR_BLOCK_COOLDOWN_MS
 *     re-enables it);
 *   - every BADR action is logged with a timestamp (logs/badr-actions-*.log)
 *     and to the Python-compatible CSV journal (logs/badr_actions_*.csv).
 *
 * Human layer (HUMAN_BEHAVIOUR_SPEC.md): when the CDP human-emulation layer is
 * attached (humanLayer.installHumanLayer → attachHuman(layer)), every paced
 * click / fill / type / press / setInputFiles is offered to HumanLayer.perform()
 * first — real CDP mouse & keyboard input, see badrStealth.js — and falls back
 * to the native Playwright call when the layer refuses (best effort; the flows
 * keep working). No user-agent / fingerprint change, no proxy, no captcha
 * handling: only HOW the input is sent, HOW FAST and HOW OFTEN.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const EventEmitter = require("events");
const { AsyncLocalStorage } = require("async_hooks");
const config = require("../config/config");
const { createLogger } = require("../utils/logger");
const { logAction } = require("./actionLog");
const f5Alert = require("./badrF5Alert");

const log = createLogger("BADRPacing");

class BadrPausedError extends Error {
  constructor(message, { until = null, reason = "" } = {}) {
    super(message);
    this.name = "BadrPausedError";
    this.until = until;
    this.reason = reason;
  }
}

// Methods that send something to BADR (or may): think pause + rate limit.
const SERVER_ACTIONS = new Set([
  "click", "dblclick", "tap", "check", "uncheck", "setChecked", "selectOption",
  "setInputFiles", "press", "goto", "reload", "goBack", "goForward",
]);
// Local typing: focus pause, not rate-limited.
const TYPING_ACTIONS = new Set(["fill", "clear", "pressSequentially", "type", "insertText"]);
// Methods the CDP HumanLayer can perform with real input (badrStealth.js
// HUMAN_METHODS). Anything else stays on the native Playwright path.
const HUMAN_METHODS = new Set([
  "click", "dblclick", "fill", "clear", "pressSequentially", "type", "press", "setInputFiles",
]);
// Waits started BEFORE a paced click (Promise.all([waitForEvent, click])) get
// the pacing time added, so the pause can't make them time out.
const EVENT_WAITS = new Set([
  "waitForEvent", "waitForURL", "waitForNavigation", "waitForRequest", "waitForResponse",
]);
const WRAPPED_CLASSES = new Set([
  "Page", "BrowserContext", "Frame", "FrameLocator", "Locator", "ElementHandle",
  "Keyboard", "Mouse",
]);
const NETWORK_ERROR =
  /ERR_CONNECTION_(RESET|REFUSED|CLOSED|ABORTED|TIMED_OUT)|ERR_TIMED_OUT|ERR_EMPTY_RESPONSE|ERR_SOCKET_NOT_CONNECTED|ECONNRESET|ECONNREFUSED/i;
const BADR_HOST = /(^|\.)douane\.gov\.ma$/i;
const SIGNAL_WINDOW_MS = 5 * 60000;

const realSleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

class BADRPacing extends EventEmitter {
  /**
   * @param {object} [o]
   * @param {object} [o.cfg]   pacing config (default: config.badrPacing)
   * @param {() => number} [o.now]
   * @param {(ms:number) => Promise<void>} [o.sleep]
   * @param {() => number} [o.random]
   * @param {boolean} [o.logActions] write logs/badr-actions-*.log
   * @param {(e:object) => void} [o.onEvent] timeline hook (dry run)
   */
  constructor({
    cfg = config.badrPacing,
    now = Date.now,
    sleep = realSleep,
    random = Math.random,
    logActions = true,
    onEvent = null,
  } = {}) {
    super();
    this.cfg = cfg;
    this.now = now;
    this.sleep = sleep;
    this.random = random;
    this.logActions = logActions;
    this.onEvent = onEvent;
    this._last = {}; // kind → last delay (never the same twice in a row)
    this._untilLong = this._int(cfg.longPauseEvery);
    this._proxies = new WeakMap(); // raw → proxy
    this._raw = new WeakMap(); // proxy → raw
    this._signals = [];
    this._lastActionAt = 0;
    this._nextKeepAliveGap = this._ms("keepAlive", cfg.keepAliveMs);
    this._als = new AsyncLocalStorage();
    this._itemChain = Promise.resolve();
    this._itemsRunning = 0;
    this._stateChain = Promise.resolve();
    this._holdingItemLock = false;
    this._lastHeartbeat = 0;
    this._limitLogged = 0;
    this._human = null; // CDP HumanLayer attached by humanLayer.installHumanLayer()
  }

  /** Attach (or detach with null) the CDP HumanLayer used by _pacedCall. */
  attachHuman(layer) {
    this._human = layer || null;
  }

  /** The attached CDP HumanLayer, or null. */
  getHuman() {
    return this._human;
  }

  // ── Random delays ───────────────────────────────────────────────────────

  /** Bell-shaped random value in [min, max] (mean of two uniforms). */
  _between([min, max]) {
    return min + ((this.random() + this.random()) / 2) * (max - min);
  }

  _int(range) {
    return Math.round(this._between(range));
  }

  /** Random ms in range, never the same value twice in a row for one kind. */
  _ms(kind, range) {
    let v = Math.round(this._between(range));
    for (let i = 0; i < 5 && v === this._last[kind] && range[1] > range[0]; i++) {
      v = Math.round(this._between(range));
    }
    if (v === this._last[kind] && range[1] > range[0]) v += v < range[1] ? 1 : -1;
    this._last[kind] = v;
    return v;
  }

  async _pause(kind, ms, what = "") {
    if (ms <= 0) return;
    this.onEvent?.({ t: this.now(), type: "pause", kind, ms, what });
    await this.sleep(ms);
  }

  /** Before each meaningful action; sometimes followed by a longer pause. */
  async thinkPause(what = "") {
    await this._pause("think", this._ms("think", this.cfg.thinkMs), what);
    if (--this._untilLong <= 0) {
      this._untilLong = this._int(this.cfg.longPauseEvery);
      await this._pause("long", this._ms("long", this.cfg.longPauseMs), what);
    }
  }

  async focusPause(what = "") {
    await this._pause("focus", this._ms("focus", this.cfg.focusMs), what);
  }

  betweenItemsMs() {
    return this._ms("item", this.cfg.itemPauseMs);
  }

  /** Per-key delay; a bit longer after spaces and punctuation. */
  keyDelay(ch) {
    const base = this._ms("key", this.cfg.keyMs);
    return /[\s.,;:!?/\-]/.test(ch) ? base + this._ms("keyExtra", [80, 250]) : base;
  }

  /** Existing fixed waits get a fresh random factor each time. */
  jitterWait(ms) {
    if (!this.cfg.enabled || !(ms > 0)) return ms;
    return this._ms("wait", [ms * this.cfg.waitJitter[0], ms * this.cfg.waitJitter[1]]);
  }

  /** Retry n (1-based) → 30 s, 2 min, 5 min (± jitter by default). */
  backoffMs(attempt) {
    const s = this.cfg.retryBackoffMs.length ? this.cfg.retryBackoffMs : [30000];
    const base = s[Math.min(Math.max(attempt, 1), s.length) - 1];
    return this._ms("backoff", [base * 0.85, base * 1.25]);
  }

  /** Type character by character with human per-key timing. */
  async humanType(locator, text, opts = {}) {
    const raw = this.unwrap(locator);
    await this.focusPause("typing");
    for (const ch of String(text)) {
      await raw.pressSequentially(ch, { ...opts, delay: 0 });
      await this.sleep(this.keyDelay(ch));
    }
  }

  // ── Shared state (all apps on this PC / share) ──────────────────────────

  _file(name) {
    return path.join(this.cfg.sharedDir, name);
  }

  _readState() {
    try {
      return JSON.parse(fs.readFileSync(this._file("state.json"), "utf8"));
    } catch {
      return {};
    }
  }

  /** Read-modify-write of state.json under a short cross-process lock. */
  _withState(fn) {
    const run = this._stateChain.then(async () => {
      fs.mkdirSync(this.cfg.sharedDir, { recursive: true });
      const lockDir = this._file("state.lock");
      for (let i = 0; ; i++) {
        try {
          fs.mkdirSync(lockDir);
          break;
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
          const age = Date.now() - (fs.statSync(lockDir, { throwIfNoEntry: false })?.mtimeMs ?? 0);
          if (age > 10000 || i > 200) fs.rmSync(lockDir, { recursive: true, force: true });
          await realSleep(20 + Math.random() * 60);
        }
      }
      try {
        const st = this._readState();
        const res = await fn(st);
        fs.writeFileSync(this._file("state.json"), JSON.stringify(st));
        return res;
      } finally {
        fs.rmSync(lockDir, { recursive: true, force: true });
      }
    });
    this._stateChain = run.catch(() => {});
    return run;
  }

  // ── Circuit breaker ("stop when blocked") ───────────────────────────────

  /** Paused until (ms epoch), or 0. Shared with the other apps. */
  pausedUntil() {
    // Circuit breaker OFF (blockCooldownMs 0 = default, "no block time"): any
    // stored pause (leftover state file, another app) is ignored — the
    // operator can refresh / relaunch at any moment.
    if (!(Number(this.cfg.blockCooldownMs) > 0)) return 0;
    const st = this._readState();
    return st.blockedUntil > this.now() ? st.blockedUntil : 0;
  }

  isPaused() {
    return this.pausedUntil() > 0;
  }

  /** Throws BadrPausedError while BADR activity is paused. */
  assertNotPaused() {
    if (!(Number(this.cfg.blockCooldownMs) > 0)) return;
    const st = this._readState();
    if (st.blockedUntil > this.now()) {
      const at = new Date(st.blockedUntil).toLocaleTimeString("fr-FR", {
        hour: "2-digit",
        minute: "2-digit",
      });
      throw new BadrPausedError(
        `BADR en pause jusqu'à ${at} — ${st.blockedReason || "blocage détecté"}. Aucune requête BADR avant cette heure.`,
        { until: st.blockedUntil, reason: st.blockedReason },
      );
    }
  }

  /** Stop ALL BADR activity for `ms` (every app), log it and notify. */
  async pauseBadr(reason, ms = this.cfg.blockCooldownMs, detail = "", kind = "badr") {
    // Circuit breaker OFF (blockCooldownMs 0 = default, "no block time"):
    // never write a timed pause — BADR can be refreshed / retried at once.
    if (!(Number(this.cfg.blockCooldownMs) > 0) || !(Number(ms) > 0)) {
      log.warn(
        `Pause BADR ignorée (BADR_BLOCK_COOLDOWN_MS=0, aucune attente imposée) — ${reason}${detail ? ` (${detail})` : ""}`,
      );
      return;
    }
    const until = this.now() + ms;
    let isNew = false;
    await this._withState((st) => {
      if (!(st.blockedUntil > until)) {
        isNew = !(st.blockedUntil > this.now());
        st.blockedUntil = until;
        st.blockedReason = reason;
        st.blockedAt = this.now();
        st.blockedDetail = String(detail).slice(0, 300);
        // "badr" = BADR itself pushed back (429/refused) → survives a restart.
        // "self" = our own throttle → cleared on the next app start (resetSelfPacing).
        st.blockedKind = kind;
      }
    });
    this._logLine("PAUSE", reason, `${Math.round(ms / 60000)} min | ${detail}`);
    if (isNew) {
      log.error(
        `BADR en pause ${Math.round(ms / 60000)} min — ${reason}${detail ? ` (${detail})` : ""}`,
      );
      this.emit("paused", { reason, until, detail, at: this.now() });
    }
  }

  /** One sign of blocking. 429 / "too many" stop at once; others after N in 5 min. */
  async reportSignal(kind, detail = "") {
    const now = this.now();
    this._signals = this._signals.filter((t) => now - t < SIGNAL_WINDOW_MS);
    this._signals.push(now);
    this._logLine("SIGNAL", kind, detail);
    // Team alert: EVERY BADR push-back (429/403, connection reset, navigation
    // timeout) is emailed to the F5 alert recipients — even when no pause is
    // applied (blockCooldownMs 0 = no block time).
    f5Alert.signal(kind, detail);
    // Circuit breaker OFF (blockCooldownMs 0 = default, "no block time"):
    // journal the signal only, never pause.
    if (!(Number(this.cfg.blockCooldownMs) > 0)) {
      this._signals = [];
      log.warn(
        `Signal BADR « ${kind} » (${detail || "?"}) — aucune pause automatique (BADR_BLOCK_COOLDOWN_MS=0)`,
      );
      return;
    }
    const immediate = kind === "http429" || kind === "too-many-requests";
    if (immediate || this._signals.length >= this.cfg.blockSignals) {
      this._signals = [];
      await this.pauseBadr(
        immediate
          ? "BADR répond « trop de requêtes » (429)"
          : `connexion BADR refusée/coupée (${kind})`,
        this.cfg.blockCooldownMs,
        detail,
        "badr",
      );
    }
  }

  /**
   * Clear OUR OWN pacing accumulators so a restart never inherits a lock-out.
   * Wipes the login / item counters and any self-imposed pause. A pause set
   * because BADR itself pushed back (blockedKind "badr": a real 429 / refusal)
   * is kept ONLY when the circuit breaker is enabled (blockCooldownMs > 0);
   * with the default 0 ("no block time") every stored pause is cleared so the
   * operator can refresh / relaunch at any moment. Call once at startup.
   */
  async resetSelfPacing() {
    return this._withState((st) => {
      st.logins = [];
      st.items = [];
      st.lastExpiryRelogin = 0;
      st.lastItemEndAt = 0;
      const keepBlock = Number(this.cfg.blockCooldownMs) > 0 && st.blockedKind === "badr";
      if (st.blockedUntil > 0 && !keepBlock) {
        st.blockedUntil = 0;
        st.blockedReason = "";
        st.blockedAt = 0;
        st.blockedDetail = "";
        st.blockedKind = "";
      }
    });
  }

  /** Error thrown by a page action: is it a sign of blocking? */
  async inspectError(err, method) {
    const msg = String(err?.message || err);
    if (err instanceof BadrPausedError) return;
    if (NETWORK_ERROR.test(msg)) {
      await this.reportSignal(msg.match(NETWORK_ERROR)[0], `${method}: ${msg.split("\n")[0]}`);
    } else if (/^(goto|reload|goBack|goForward)$/.test(method) && /Timeout \d+ms exceeded/i.test(msg)) {
      await this.reportSignal("navigation-timeout", `${method}: ${msg.split("\n")[0]}`);
    }
  }

  /** Watch BADR responses / failed requests of a context (and its popups). */
  attachBlockDetection(context) {
    const raw = this.unwrap(context);
    if (!raw || raw.__badrPacingWatched) return;
    raw.__badrPacingWatched = true;
    const isBadr = (url) => {
      try {
        return BADR_HOST.test(new URL(url).hostname);
      } catch {
        return false;
      }
    };
    const watched = new Set(["document", "xhr", "fetch"]);
    raw.on("requestfailed", (req) => {
      const err = req.failure()?.errorText || "";
      if (isBadr(req.url()) && watched.has(req.resourceType()) && NETWORK_ERROR.test(err)) {
        this.reportSignal(err, req.url().split("?")[0]).catch(() => {});
      }
    });
    raw.on("response", (res) => {
      const st = res.status();
      if ((st === 429 || st === 403) && isBadr(res.url()) && watched.has(res.request().resourceType())) {
        this.reportSignal(st === 429 ? "http429" : "http403", `${st} ${res.url().split("?")[0]}`).catch(() => {});
      }
    });
  }

  // ── Rate limit + action log ─────────────────────────────────────────────

  /** Waits until fewer than maxActionsPerMin actions happened in the last minute. */
  async rateLimit(what = "") {
    const max = this.cfg.maxActionsPerMin;
    if (!(max > 0)) return;
    for (;;) {
      const wait = await this._withState((st) => {
        const now = this.now();
        st.actions = (st.actions || []).filter((t) => now - t < 60000);
        if (st.actions.length < max) {
          st.actions.push(now);
          return 0;
        }
        return st.actions[0] + 60000 - now + this._ms("limit", [200, 1500]);
      });
      if (wait <= 0) return;
      if (this.now() - this._limitLogged > 60000) {
        this._limitLogged = this.now();
        log.info(`Plafond ${max} actions BADR/min atteint — attente ${Math.ceil(wait / 1000)} s`);
      }
      await this._pause("rate-limit", wait, what);
    }
  }

  _logLine(kind, method, target = "") {
    if (!this.logActions) return;
    try {
      const dir = path.resolve(config.logsDir);
      fs.mkdirSync(dir, { recursive: true });
      const iso = new Date(this.now()).toISOString();
      fs.appendFileSync(
        path.join(dir, `badr-actions-${iso.slice(0, 10)}.log`),
        `${iso}\t${process.pid}\t${kind}\t${method}\t${String(target).replace(/\s+/g, " ").slice(0, 160)}\n`,
      );
    } catch {
      /* logging must never break a run */
    }
  }

  // ── Keepalive ───────────────────────────────────────────────────────────

  /** True once BADR has been idle (no action) for a random 7–11 min. */
  keepAliveDue() {
    return this.now() - this._lastActionAt >= this._nextKeepAliveGap;
  }

  noteKeepAlive() {
    this._lastActionAt = this.now();
    this._nextKeepAliveGap = this._ms("keepAlive", this.cfg.keepAliveMs);
  }

  // ── Logins ──────────────────────────────────────────────────────────────

  /**
   * Before every login. A quick second login just waits 30–60 s so two logins
   * aren't back-to-back. The old "max N logins per 15 min" HARD LOCK-OUT was
   * removed: it survived restarts and blocked the operator after a few app
   * restarts. We no longer self-block on login count — only a real BADR
   * push-back (429 / refused, via reportSignal) pauses BADR.
   */
  async beforeLogin(reason = "connexion") {
    this.assertNotPaused();
    const verdict = await this._withState((st) => {
      const now = this.now();
      st.logins = (st.logins || []).filter((t) => now - t < 15 * 60000);
      const last = st.logins[st.logins.length - 1] || 0;
      st.logins.push(now);
      return now - last < 5 * 60000 ? "recent" : "ok";
    });
    if (verdict === "recent") {
      const ms = this._ms("login", this.cfg.loginPauseMs);
      log.info(`Nouvelle connexion BADR (${reason}) — pause ${Math.round(ms / 1000)} s avant`);
      await this._pause("login", ms, reason);
    }
    this._logLine("LOGIN", reason);
  }

  /**
   * Session expired → re-login. Two expiries close together used to HARD-PAUSE
   * BADR (lock-out); that is gone so the operator is never blocked. We just note
   * it and keep the normal 30–60 s spacing before the re-login.
   */
  async beforeExpiryRelogin() {
    this.assertNotPaused();
    await this._withState((st) => {
      st.lastExpiryRelogin = this.now();
    });
    await this._pause("login", this._ms("login", this.cfg.loginPauseMs), "re-login");
  }

  // ── Items (one LTA's BADR work) ─────────────────────────────────────────

  itemActive() {
    return this._itemsRunning > 0;
  }

  /**
   * Run one item's BADR work: one item at a time (this app and every app
   * sharing sharedDir), a pause after the previous item, a per-hour cap.
   * Re-entrant: an item started inside an item just runs.
   */
  async runItem(label, fn) {
    if (!this.cfg.enabled || this._als.getStore()?.item) return fn();
    const run = this._itemChain.then(() => this._runItemNow(label, fn));
    this._itemChain = run.catch(() => {});
    return run;
  }

  async _runItemNow(label, fn) {
    this.assertNotPaused();
    await this._acquireItemLock(label);
    this._itemsRunning++;
    try {
      // Human "think time" before the item (HUMAN_BEHAVIOUR_SPEC.md R9):
      // 1.5–6 s, 1/6 chance of +2–5 s — then the pause after the previous item.
      await this._humanThinkPause(label);
      // Pause after the previous item, then the per-hour cap. maxItemsPerHour
      // 0 (default) = unlimited: no cap on LTAs per hour (user decision
      // 27/12) — the per-minute action cap, think pauses and the between-items
      // pause still apply.
      const lastEnd = this._readState().lastItemEndAt || 0;
      if (this.now() - lastEnd < 5 * 60000) {
        await this._pause("between-items", this.betweenItemsMs(), label);
      }
      if (Number(this.cfg.maxItemsPerHour) > 0) {
        for (;;) {
          const wait = await this._withState((st) => {
            const now = this.now();
            st.items = (st.items || []).filter((t) => now - t < 3600000);
            if (st.items.length < this.cfg.maxItemsPerHour) {
              st.items.push(now);
              return 0;
            }
            return st.items[0] + 3600000 - now + this._ms("limit", [1000, 5000]);
          });
          if (wait <= 0) break;
          log.warn(
            `Plafond ${this.cfg.maxItemsPerHour} LTA/heure sur BADR atteint — "${label}" attend ${Math.ceil(wait / 60000)} min`,
          );
          await this._pause("items-per-hour", wait, label);
        }
      }
      this.assertNotPaused();
      this._logLine("ITEM", "start", label);
      // Python-compatible journal: one "item" row per item start (badr_actions CSV).
      if (this.cfg.enabled) {
        try {
          logAction("item", label);
        } catch {
          /* the journal must never break a run */
        }
      }
      return await this._als.run({ item: label }, fn);
    } finally {
      this._itemsRunning--;
      this._logLine("ITEM", "end", label);
      await this._withState((st) => {
        st.lastItemEndAt = this.now();
      }).catch(() => {});
      this._releaseItemLock();
    }
  }

  /** Variable think time before an item: U(1.5–6 s) + 1/6 chance of +2–5 s. */
  async _humanThinkPause(label = "") {
    const h = config.human || {};
    if (h.enabled === false) return 0;
    const lo = h.minThinkMs ?? 1500;
    const hi = h.maxThinkMs ?? 6000;
    let ms = Math.round(lo + this.random() * (hi - lo));
    if (this.random() < 1 / 6) ms += Math.round(2000 + this.random() * 3000);
    await this._pause("think-item", ms, label);
    return ms;
  }

  async _acquireItemLock(label) {
    const file = this._file("item.lock");
    fs.mkdirSync(this.cfg.sharedDir, { recursive: true });
    const me = { pid: process.pid, host: os.hostname() };
    let logged = false;
    for (;;) {
      try {
        fs.writeFileSync(file, JSON.stringify({ ...me, label, heartbeatAt: Date.now() }), { flag: "wx" });
        this._holdingItemLock = true;
        return;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      let cur = {};
      try {
        cur = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        /* half-written: treat as stale below if old */
      }
      const stale =
        Date.now() - (cur.heartbeatAt || 0) > this.cfg.itemLockStaleMs ||
        (cur.host === me.host && cur.pid && !pidAlive(cur.pid));
      if (stale || (cur.host === me.host && cur.pid === me.pid)) {
        fs.rmSync(file, { force: true });
        continue;
      }
      if (!logged) {
        logged = true;
        log.warn(
          `Une autre application traite déjà BADR (${cur.host || "?"} / pid ${cur.pid || "?"} : "${cur.label || "?"}") — "${label}" attend son tour`,
        );
      }
      await realSleep(5000 + Math.random() * 5000);
    }
  }

  _releaseItemLock() {
    if (!this._holdingItemLock) return;
    this._holdingItemLock = false;
    fs.rmSync(this._file("item.lock"), { force: true });
  }

  _heartbeat() {
    if (!this._holdingItemLock || Date.now() - this._lastHeartbeat < 30000) return;
    this._lastHeartbeat = Date.now();
    try {
      const file = this._file("item.lock");
      const cur = JSON.parse(fs.readFileSync(file, "utf8"));
      cur.heartbeatAt = Date.now();
      fs.writeFileSync(file, JSON.stringify(cur));
    } catch {
      /* ignore */
    }
  }

  // ── Wrapping Playwright objects ─────────────────────────────────────────

  /** Pacing proxy for a Playwright Page/Context/Frame/Locator/…; same proxy each time. */
  wrap(obj) {
    if ((!this.cfg.enabled && !this._human) || !obj || typeof obj !== "object") return obj;
    if (this._raw.has(obj)) return obj;
    if (!WRAPPED_CLASSES.has(obj.constructor?.name)) return obj;
    let proxy = this._proxies.get(obj);
    if (proxy) return proxy;
    const self = this;
    const cls = obj.constructor.name;
    proxy = new Proxy(obj, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== "function" || typeof prop !== "string" || prop === "constructor") {
          return v;
        }
        return function paced(...args) {
          return self._invoke(target, cls, prop, v, args);
        };
      },
    });
    this._proxies.set(obj, proxy);
    this._raw.set(proxy, obj);
    return proxy;
  }

  unwrap(x) {
    return (x && this._raw.get(x)) || x;
  }

  _unwrapArg(a) {
    if (!a || typeof a !== "object") return a;
    if (this._raw.has(a)) return this._raw.get(a);
    if (Array.isArray(a)) return a.map((x) => this.unwrap(x));
    if (a.has || a.hasNot) {
      return { ...a, has: this.unwrap(a.has), hasNot: this.unwrap(a.hasNot) };
    }
    return a;
  }

  _wrapValue(v) {
    if (Array.isArray(v)) return v.map((x) => this.wrap(x));
    return this.wrap(v);
  }

  _invoke(target, cls, method, fn, args) {
    const a = args.map((x) => this._unwrapArg(x));
    if (method === "waitForTimeout") {
      return fn.call(target, this.jitterWait(Number(a[0]) || 0));
    }
    if (EVENT_WAITS.has(method)) this._extendTimeout(a);
    if (SERVER_ACTIONS.has(method) || TYPING_ACTIONS.has(method)) {
      return this._pacedCall(target, cls, method, fn, a);
    }
    const res = fn.apply(target, a);
    if (res && typeof res.then === "function") return res.then((v) => this._wrapValue(v));
    return this._wrapValue(res);
  }

  /** Room for the pacing pause in waits started before a paced action. */
  _extendTimeout(a) {
    const extra = this.cfg.thinkMs[1] + this.cfg.longPauseMs[1] + 60000;
    const i = a.length > 1 ? 1 : -1;
    if (i === 1 && a[1] && typeof a[1] === "object" && a[1].timeout > 0) {
      a[1] = { ...a[1], timeout: a[1].timeout + extra };
    } else if (a[0] && typeof a[0] === "object" && a[0].timeout > 0) {
      a[0] = { ...a[0], timeout: a[0].timeout + extra };
    }
  }

  async _pacedCall(target, cls, method, fn, args) {
    this.assertNotPaused();
    const what = describe(target, cls, method, args);
    const server = SERVER_ACTIONS.has(method);
    // Python-compatible action journal (logs/badr_actions_YYYY-MM-DD.csv) —
    // written BEFORE the pacing wait, best-effort (never breaks a run).
    // kind "click" = paced action, kind "type" = typing (journal only).
    if (this.cfg.enabled || this._human) {
      try {
        logAction(server ? "click" : "type", what.slice(0, server ? 120 : 80));
      } catch {
        /* ignore */
      }
    }
    if (this.cfg.enabled) {
      if (server) {
        await this.thinkPause(what);
        await this.rateLimit(what);
        this.assertNotPaused(); // may have tripped during the pause
      } else {
        await this.focusPause(what);
      }
    }
    this._lastActionAt = this.now();
    this._heartbeat();
    this._logLine(server ? "ACTION" : "TYPE", method, what);
    this.onEvent?.({ t: this.now(), type: "action", method, what });
    try {
      // CDP human layer first (real mouse/keyboard input); null → native path.
      if (this._human && HUMAN_METHODS.has(method)) {
        let handled = null;
        try {
          handled = await this._human.perform({ target, cls, method, args });
        } catch (e) {
          log.debug(`human ${method} failed — native Playwright fallback`, {
            message: e.message,
          });
        }
        if (handled) return handled.value;
      }
      if ((method === "pressSequentially" || method === "type") && typeof args[0] === "string") {
        const opts = args[1] && typeof args[1] === "object" ? args[1] : {};
        for (const ch of args[0]) {
          await fn.call(target, ch, { ...opts, delay: 0 });
          await this.sleep(this.keyDelay(ch));
        }
        return undefined;
      }
      const res = await fn.apply(target, args);
      return this._wrapValue(res);
    } catch (err) {
      await this.inspectError(err, method).catch(() => {});
      throw err;
    }
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function describe(target, cls, method, args) {
  if (typeof args[0] === "string" && (cls === "Page" || cls === "Frame")) {
    return method === "goto" ? args[0].split("?")[0] : args[0];
  }
  if (method === "goto" || method === "reload") return target.url?.() || "";
  const sel = target._selector || "";
  return sel || cls;
}

const pacing = new BADRPacing();

module.exports = pacing;
module.exports.BADRPacing = BADRPacing;
module.exports.BadrPausedError = BadrPausedError;
module.exports.isPausedError = (e) => e instanceof BadrPausedError || e?.name === "BadrPausedError";
