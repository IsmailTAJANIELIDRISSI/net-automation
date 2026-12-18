"use strict";
/**
 * Real BADR request rate, from the action log written by badrPacing
 * (logs/badr-actions-YYYY-MM-DD.log: one line per click/navigation/typing,
 * login, pause, blocking signal, LTA start/end).
 *
 *   npm run badr:stats              # today
 *   npm run badr:stats -- 2026-12-18
 */
const fs = require("fs");
const path = require("path");
const config = require("../src/config/config");

const day = process.argv[2] || new Date().toISOString().slice(0, 10);
const file = path.join(path.resolve(config.logsDir), `badr-actions-${day}.log`);
if (!fs.existsSync(file)) {
  console.log(`Pas de journal BADR pour ${day} (${file})`);
  process.exit(0);
}

const rows = fs
  .readFileSync(file, "utf8")
  .split(/\r?\n/)
  .filter(Boolean)
  .map((l) => {
    const [iso, pid, kind, method, target] = l.split("\t");
    return { t: Date.parse(iso), iso, pid, kind, method, target };
  });

const count = (k) => rows.filter((r) => r.kind === k).length;
const actions = rows.filter((r) => r.kind === "ACTION");
const perMinute = new Map();
const perHour = new Map();
for (const r of actions) {
  const m = r.iso.slice(0, 16);
  perMinute.set(m, (perMinute.get(m) || 0) + 1);
  const h = r.iso.slice(0, 13);
  perHour.set(h, (perHour.get(h) || 0) + 1);
}
const maxMin = [...perMinute.entries()].sort((a, b) => b[1] - a[1])[0];

console.log(`\nJournal BADR ${day} — ${file}\n`);
console.log(`Actions (clic / navigation / envoi) : ${actions.length}`);
console.log(`Saisies (fill / frappe)              : ${count("TYPE")}`);
console.log(`Connexions                           : ${count("LOGIN")}`);
console.log(`LTA traitées (items)                 : ${rows.filter((r) => r.kind === "ITEM" && r.method === "start").length}`);
console.log(`Signaux de blocage                   : ${count("SIGNAL")}`);
console.log(`Pauses BADR (blocage)                : ${count("PAUSE")}`);
console.log(`Applications (pid)                   : ${[...new Set(rows.map((r) => r.pid))].join(", ")}`);
if (maxMin) console.log(`Pic                                  : ${maxMin[1]} actions dans la minute ${maxMin[0].slice(11)}`);
console.log(`\nActions par heure :`);
for (const [h, n] of [...perHour.entries()].sort()) {
  console.log(`  ${h.slice(11)}h  ${String(n).padStart(4)}  ${"█".repeat(Math.ceil(n / 10))}`);
}
for (const r of rows.filter((x) => x.kind === "PAUSE" || x.kind === "SIGNAL")) {
  console.log(`  ${r.iso.slice(11, 19)}  ${r.kind}  ${r.method}  ${r.target || ""}`);
}
console.log("");
