"use strict";
// Human-like timing helpers (CommonJS port of badr-sign-app-2 server/human.js).
//
// These do NOT disguise the browser (the app drives a real Microsoft Edge with
// a real user profile). Their only job is to make the WORK RHYTHM look natural
// to BADR: random pauses instead of a fixed cadence, char-by-char typing
// instead of instant field fills, and a variable "think time" before each item.
//
// All of it is a no-op when config.human.enabled is false (HUMAN_TIMING=false),
// so the old deterministic timing can be restored instantly if ever needed.
//
// NOTE (portnet-automation-playwright): global pacing / rate caps live in
// badrPacing.js (config.badrPacing) — stricter than the reference app's
// defaults and shared across the apps on the PC. This module only owns the
// DUM-level think/pause helpers and the humanType entry point.
const config = require("../config/config");
const pacing = require("./badrPacing");
const { humanPerform } = require("./humanLayer");
const { logAction } = require("./actionLog");

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** Random integer in [min, max] (inclusive). */
const rand = (min, max) => {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.floor(lo + Math.random() * (hi - lo + 1));
};

/**
 * Pause a random time in [min, max] ms. With no range given, uses the small
 * per-action range from config. Does nothing when human timing is disabled.
 */
const humanPause = async (page, min, max) => {
  if (!config.human.enabled) return;
  const lo = min ?? config.human.minActionMs;
  const hi = max ?? config.human.maxActionMs;
  const ms = rand(lo, hi);
  if (ms <= 0) return;
  await sleep(ms);
};

/**
 * "Think time" before a DUM — the main thing that breaks an even cadence.
 * Occasionally (1 in 6) a longer pause, like a person glancing away.
 * Returns the pause applied (ms).
 */
const humanThink = async (page) => {
  if (!config.human.enabled) return 0;
  let ms = rand(config.human.minThinkMs, config.human.maxThinkMs);
  if (Math.random() < 1 / 6) ms += rand(2000, 5000);
  if (ms > 0) await sleep(ms);
  return ms;
};

/**
 * Type a value into a field like a person: clear it, then press the keys one
 * by one with a small random delay. Falls back to instant fill when human
 * timing is off or the element can't be typed into. Returns true on success.
 *
 * When the locator is a BADR pacing proxy locator (the normal case inside the
 * flows) the call goes through paced.fill(): think pause + CSV journal + CDP
 * human typing first, native Playwright fill as fallback.
 */
const humanType = async (locator, value) => {
  const text = String(value);
  const raw = pacing.unwrap(locator);
  const paced = pacing.wrap(raw);
  if (paced !== raw) {
    await paced.fill(text); // journal row ("type") is written by _pacedCall
    return true;
  }
  // Journal only (kind "type" is not counted as an action, like the Python app).
  logAction("type", String(locator).slice(0, 80));
  if (!config.human.enabled) {
    await raw.fill("");
    await raw.fill(text);
    return true;
  }
  // CDP human layer first: real click to focus, Ctrl+A + Backspace, then real
  // key events (Windows keyboard layout, human rhythm). Returns null when the
  // layer is off or the element is not safely editable → legacy path below.
  const human = await humanPerform(raw, "Locator", "fill", [text]);
  if (human && human.handled) return true;
  await raw.click({ timeout: 8000 }).catch(() => {});
  await raw.fill("").catch(() => {});
  try {
    await raw.pressSequentially(text, {
      delay: rand(config.human.typeMinMs, config.human.typeMaxMs),
      timeout: 15000,
    });
  } catch {
    // Some PrimeFaces inputs reject key events — fall back to a plain fill.
    await raw.fill(text);
  }
  return true;
};

module.exports = { rand, humanPause, humanThink, humanType };
