"use strict";
// Rate caps + DUM spacing — spec API (HUMAN_BEHAVIOUR_SPEC.md §8) mapped onto
// this app's BADR pacing layer (src/badr/badrPacing.js, config.badrPacing).
//
// Why a facade and not a second limiter: in portnet-automation-playwright the
// single source of truth for how fast and how often the app touches BADR is
// badrPacing.js. Its values are STRICTER than the reference app's defaults and
// are shared across every MedAfrica app on the PC (sharedDir state.json):
//
//   reference app (badr-sign-app-2)     this app (config.badrPacing)
//   ---------------------------------   ---------------------------------------
//   40 actions/min (gap 1.27–1.88 s)    maxActionsPerMin 15 (global shared)
//   100–250 ms think before click       thinkMs 1000–2500 ms before click
//   3–6 s long pause every 40–60 acts   longPauseMs 4000–8000 every 10–15 acts
//   2–4 s between DUMs                  betweenItemsMs 8000–20000 between items
//   30 DUMs / rolling hour              maxItemsPerHour 0 = unlimited (global shared)
//   think 1.5–6 s (+2–5 s 1/6)          same (config.human.minThinkMs/maxThinkMs,
//                                       applied by badrPacing._runItemNow)
//
// Keeping the caps out of this module is deliberate (no second, looser token
// bucket running in parallel). What this module still owns is the
// Python-compatible action journal (logs/badr_actions_YYYY-MM-DD.csv) written
// BEFORE the pacing wait, exactly like the reference beforeAction():
//   - badrPacing._pacedCall() journals every paced click/type, and
//   - badrPacing._runItemNow() journals every item start.
// beforeAction()/betweenItems() are exported for callers that use the spec API
// directly (tests, future code) and just write their journal row — the wait
// itself is done by badrPacing inside the paced call.
const config = require("../config/config");
const { logAction } = require("./actionLog");

/** Journal one click/type action (kind: "click" | "type"). Returns the wait applied here (0). */
async function beforeAction(kind = "click", detail = "") {
  logAction(kind, config.badrPacing.enabled ? String(detail).slice(0, 120) : String(detail));
  return 0;
}

/** Journal one item start (kind: "item"). Returns the wait applied here (0). */
async function betweenItems(label = "", onHourlyWait) {
  logAction("item", String(label ?? ""));
  return 0;
}

/** Kept for parity with the spec/test suite — the pacing state is in badrPacing. */
function resetRateLimitForTests() {}

module.exports = { beforeAction, betweenItems, resetRateLimitForTests };
