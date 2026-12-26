"use strict";
// Glue between portnet-automation-playwright (BADR parts) and the BADR
// human-emulation layer (src/badr/badrStealth.js — CommonJS port of the layer
// validated in badr-sign-app-2, itself the ESM port of the portnet/Python
// layer). See ai-docs/HUMAN_BEHAVIOUR_SPEC.md / HUMAN_LIKE_PLAYWRIGHT_AUTOMATION_SPEC.md.
//
// The layer drives the REAL Microsoft Edge over CDP and sends real input events
// (Input.dispatchMouseEvent / Input.dispatchKeyEvent / mouseWheel, native file
// chooser) instead of Playwright's synthetic ones, plus the anti-remnant script
// (navigator.webdriver=false, cdc_* scrubbed) on every new document.
//
// In this app every BADR Page/Frame/Locator the flows use is wrapped by the BADR
// pacing proxy (badrPacing.wrap → badrConnection). _pacedCall() therefore asks
// the installed HumanLayer (pacing.attachHuman) to perform click / fill / type /
// press / setInputFiles with real CDP input first and falls back to the native
// Playwright call when the layer refuses (best-effort, rule R22). clickHuman /
// fillHuman below are the single entry points for the modules that talk to the
// page directly (tabNav.js, badrF5.js, badrConnection.js): they route through
// the same paced path, so pacing + rate cap + action journal + CDP input all
// apply in one place.
//
// Toggle: HUMAN_TIMING=false disables everything (old deterministic timing),
//         HUMAN_STEALTH=false keeps the pacing helpers but skips the CDP layer.
const config = require("../config/config");
const { createLogger } = require("../utils/logger");
const stealth = require("./badrStealth");
const pacing = require("./badrPacing");

const logger = createLogger("BADRHuman");

const describeLocator = (loc) => {
  try {
    const s = String(loc);
    return s.length > 120 ? s.slice(0, 120) : s;
  } catch {
    return "?";
  }
};

let layer = null;

const getHumanLayer = () => layer;

/**
 * Install the stealth script on the (raw) Edge context and build its
 * HumanLayer. Called from BADRConnection.connectToEdge() right after
 * connectOverCDP. Returns the layer, or null when disabled / failed.
 * Also attaches the layer to the BADR pacing proxy (pacing.attachHuman) so
 * every paced click/fill of the existing flows uses the CDP human path first.
 */
async function installHumanLayer(rawContext) {
  if (!config.human.enabled || config.human.stealth === false) {
    detachHumanLayer(); // never leave a previous layer active
    logger.info(
      config.human.enabled
        ? "BADR human layer disabled (HUMAN_STEALTH=false) — plain Playwright input"
        : "BADR human layer disabled (HUMAN_TIMING=false) — plain Playwright input",
    );
    return null;
  }
  try {
    layer = await stealth.install(rawContext, {
      enabled: true,
      typos: config.human.typos === true,
    });
    if (!layer || !layer.enabled) {
      layer = null;
      pacing.attachHuman(null);
      return null;
    }
    pacing.attachHuman(layer);
    logger.info(
      `BADR human layer active (keyboard layout on first use, speed ${layer.speed})`,
    );
    return layer;
  } catch (e) {
    layer = null;
    pacing.attachHuman(null);
    logger.warn("BADR human layer not installed — plain Playwright fallback", {
      message: e.message,
    });
    return null;
  }
}

function detachHumanLayer() {
  if (layer) {
    try {
      layer.stop();
    } catch {
      /* ignore */
    }
  }
  layer = null;
  pacing.attachHuman(null);
}

/** Low-level: let the human layer handle a Locator/Page method, or null. */
async function humanPerform(target, cls, method, args = []) {
  if (!layer || !config.human.enabled) return null;
  try {
    return await layer.perform({
      target: pacing.unwrap(target),
      cls,
      method,
      args: args.map((a) => pacing.unwrap(a)),
    });
  } catch (e) {
    logger.debug(`human ${method} error — native fallback`, { message: e.message });
    return null;
  }
}

/**
 * Click a locator like a human (Bézier mouse path, hover dwell, press dwell)
 * when the layer can do it safely; native Playwright click otherwise.
 * Routed through the BADR pacing proxy when available: pacing (think pause +
 * rate cap + CSV journal) → CDP human click → native Playwright fallback.
 * @returns {Promise<"human"|"native">}
 */
async function clickHuman(locator, opts = {}) {
  const raw = pacing.unwrap(locator);
  const paced = pacing.wrap(raw);
  if (paced !== raw) {
    const before = layer ? layer.stats.clicks : 0;
    await paced.click(opts);
    return layer && layer.stats.clicks > before ? "human" : "native";
  }
  const r = await humanPerform(raw, "Locator", "click", [opts]);
  if (r && r.handled) return "human";
  await raw.click(opts);
  return "native";
}

/** Fill a field like a human (click, Ctrl+A, key-by-key typing); native fallback. */
async function fillHuman(locator, value, opts = {}) {
  const text = String(value ?? "");
  const raw = pacing.unwrap(locator);
  const paced = pacing.wrap(raw);
  if (paced !== raw) {
    const before = layer ? layer.stats.clicks + layer.stats.keys + layer.stats.fallbacks : 0;
    await paced.fill(text, opts);
    const after = layer ? layer.stats.clicks + layer.stats.keys + layer.stats.fallbacks : 0;
    return after > before ? "human" : "native";
  }
  const r = await humanPerform(raw, "Locator", "fill", [text, opts]);
  if (r && r.handled) return "human";
  await raw.fill(text, opts);
  return "native";
}

/** Useful for logs: current tally of the human layer (clicks, keys, fallbacks…). */
function humanStats() {
  return layer ? { ...layer.stats } : null;
}

module.exports = {
  getHumanLayer,
  installHumanLayer,
  detachHumanLayer,
  humanPerform,
  clickHuman,
  fillHuman,
  humanStats,
  describeLocator,
};
