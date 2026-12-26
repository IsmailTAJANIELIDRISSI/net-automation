"use strict";
// Action log + F5 evidence — same files as the Python app and badr-sign-app-2
// (human_pacing.py: log_action / _f5_evidence), so every bot on the PC can be
// compared on equal terms:
//   logs/badr_actions_YYYY-MM-DD.csv              (one row per action, same header)
//   logs/badr_f5_evidence_YYYY-MM-DD_HHMMSS.json  (last XHRs when F5 refuses)
//
// The CSV header is fixed: timestamp,seconds_since_previous,kind,detail,pid
// Never change it or the column order (the Python analysis script reads both).
const fs = require("fs");
const path = require("path");
const config = require("../config/config");

const state = { path: null, day: "", lastSec: 0 };

const pad = (n, w = 2) => String(n).padStart(w, "0");
const dateStr = (d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const csvCell = (v) => {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const logsDir = () => path.resolve(config.logsDir);

/**
 * Append one row to logs/badr_actions_YYYY-MM-DD.csv
 * Header (same as Python): timestamp,seconds_since_previous,kind,detail,pid
 * Best-effort: the journal must never break a run.
 */
function logAction(kind, detail = "") {
  const nowSec = Date.now() / 1000;
  const since = state.lastSec ? (nowSec - state.lastSec).toFixed(2) : "0.00";
  state.lastSec = nowSec;
  try {
    const dir = logsDir();
    const d = new Date();
    const day = dateStr(d);
    if (!state.path || state.day !== day) {
      fs.mkdirSync(dir, { recursive: true });
      state.day = day;
      state.path = path.join(dir, `badr_actions_${day}.csv`);
      if (!fs.existsSync(state.path)) {
        fs.writeFileSync(
          state.path,
          "timestamp,seconds_since_previous,kind,detail,pid\n",
          "utf8",
        );
      }
    }
    const ts =
      `${day}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
      `.${pad(d.getMilliseconds(), 3)}`;
    const row = [
      ts,
      since,
      String(kind),
      String(detail ?? "").slice(0, 160),
      process.pid,
    ]
      .map(csvCell)
      .join(",");
    fs.appendFileSync(state.path, row + "\n", "utf8");
  } catch {
    /* the journal must never break a run */
  }
}

let lastEvidenceAt = 0;

/**
 * Archive the last XHRs (window.__badrXhr of every frame, merged, last 150)
 * to logs/badr_f5_evidence_YYYY-MM-DD_HHMMSS.json — Python _f5_evidence().
 * Throttled: one file per refusal burst (5 s). Returns the relative path or "".
 */
async function dumpF5Evidence(page, info = {}) {
  const now = Date.now();
  if (now - lastEvidenceAt < 5000) return "";
  lastEvidenceAt = now;
  try {
    let href = "";
    const xs = [];
    for (const frame of page.frames()) {
      const data = await frame
        .evaluate(() => ({
          u: String(location.href || ""),
          x: Array.isArray(window.__badrXhr) ? window.__badrXhr : [],
        }))
        .catch(() => null);
      if (!data) continue;
      if (!href && /badr\.douane\.gov\.ma/i.test(data.u)) href = data.u;
      if (Array.isArray(data.x)) xs.push(...data.x);
    }
    xs.sort((a, b) => (a && a.t ? a.t : 0) - (b && b.t ? b.t : 0));
    const last = xs.slice(-150);
    const d = new Date();
    const name =
      `badr_f5_evidence_${dateStr(d)}_` +
      `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.json`;
    const dir = logsDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, name),
      JSON.stringify({ at: d.toISOString(), page: href, info, xhr: last }, null, 1),
      "utf8",
    );
    return `logs/${name}`;
  } catch {
    return "";
  }
}

module.exports = { logAction, dumpF5Evidence };
