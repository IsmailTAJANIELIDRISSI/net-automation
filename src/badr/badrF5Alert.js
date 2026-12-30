"use strict";
/**
 * F5 / BADR rejection ALERT EMAILS — one funnel for the whole app.
 *
 * The team wants to know about EVERY refusal BADR's F5 (BIG-IP ASM) serves
 * our scripts — even when the app recovers on its own (user decision 27/12):
 *   • detect — F5 answered a request with « Request Rejected » or the
 *              « Please enable JavaScript » challenge (watchF5Responses),
 *   • remedy — a recovery/remedy ran (Accueil recovery, sticky cookie clear +
 *              reload, challenge reload, login-page reload…), with its outcome,
 *   • stop   — an F5 hard stop (fuse / sticky exhausted / session / ipblock /
 *              refused login),
 *   • signal — other BADR push-backs (HTTP 429/403, connection reset, nav
 *              timeout) reported by badrPacing.reportSignal.
 *
 * Every mail names the sending app — "Portnet app" by default (config.f5.alertApp,
 * BADR_F5_ALERT_APP overrides): the team runs several apps that each send these
 * alerts, so the subject is prefixed "[Portnet app] " and the body says
 * "Application : Portnet app".
 *
 * Events are coalesced for a few seconds (one mail per burst, EVERY event
 * listed with its time, kind, source/url, support ID and context) and sent to
 * the alert recipients (config.f5.alertTo — the two MedAfrica addresses by
 * default, BADR_F5_ALERT_TO overrides). SMTP problems never propagate into
 * the BADR flow.
 *
 * Tests: _setSender(fn) / _setFlushDelay(ms) / flushNow() / _reset().
 */

const config = require("../config/config");
const { sendNotification } = require("../utils/mailer");
const { createLogger } = require("../utils/logger");

const log = createLogger("BADRF5Alert");

// The team's alert recipients (27/12): every F5 refusal / recovery / stop
// lands here, whatever EMAIL_TO says. Override: BADR_F5_ALERT_TO=a@x,b@y
const ALERT_TO = [
  "ismail.tajani@medafrica-log.com",
  "medafrica.logistics.express@gmail.com",
].join(", ");

// Which app sent the alert (user decision 29/12): the team runs several apps
// that each send F5/BADR alerts — every mail must say which one (subject +
// body). Override per app: BADR_F5_ALERT_APP=<name>.
const APP_NAME_DEFAULT = "Portnet app";

const FLUSH_DELAY_MS = 4000; // coalesce a burst of refusals into ONE mail
const MAX_EVENTS_PER_MAIL = 40;
const MAX_PENDING = 80;
const STOP_DEDUPE_MS = 120000; // same stop reported twice (conn + main) → once

const TYPE_LABEL = {
  detect: "REFUS F5",
  remedy: "RÉCUPÉRATION F5",
  stop: "ARRÊT F5",
  signal: "REJET BADR",
};

let pending = [];
let flushTimer = null;
let flushDelayMs = FLUSH_DELAY_MS;
let injectedSender = null; // test hook: (opts) => Promise
const stopDedupe = new Map(); // "kind|message" → at

const oneLine = (s, n = 200) =>
  String(s == null ? "" : s)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, n);

const stamp = (t) => new Date(t).toLocaleString("fr-FR", { hour12: false });

/** Alert recipients: config.f5.alertTo (env BADR_F5_ALERT_TO) or the team. */
function recipients() {
  const raw = String(config.f5?.alertTo || ALERT_TO).trim();
  return raw || ALERT_TO;
}

/** Sending app name: config.f5.alertApp (env BADR_F5_ALERT_APP) or "Portnet app". */
function appName() {
  const raw = String(config.f5?.alertApp || APP_NAME_DEFAULT).trim();
  return raw || APP_NAME_DEFAULT;
}

/** Subject prefix naming the app: "[Portnet app] ". */
function appPrefix() {
  return `[${appName()}] `;
}

/** Never SMTP from the test runner (tests inject a sender with _setSender). */
function isTestEnv() {
  return (
    process.env.NODE_ENV === "test" ||
    !!process.env.NODE_TEST_CONTEXT ||
    process.argv.includes("--test")
  );
}

function subjectFor(events) {
  const count = (t) => events.filter((e) => e.type === t).length;
  const pre = appPrefix();
  const stopEv = events.find((e) => e.type === "stop");
  if (stopEv) {
    return oneLine(
      `${pre}BADR F5 ARRET (${stopEv.kind || "?"}) — ${stopEv.message || "arrêt F5"}`,
      160,
    );
  }
  const nD = count("detect");
  const nR = count("remedy");
  const nS = count("signal");
  const bits = [];
  if (nD) bits.push(`${nD} refus F5`);
  if (nR) bits.push(`${nR} récupération${nR > 1 ? "s" : ""}`);
  if (nS) bits.push(`${nS} rejet${nS > 1 ? "s" : ""} BADR`);
  let s = `${pre}BADR F5 — ${bits.join(" + ") || "événement"}`;
  if (nD === 1) {
    const d = events.find((e) => e.type === "detect");
    const where = d.source || d.url;
    s += ` (${d.kind || "refus"}${where ? ` — ${where}` : ""})`;
  } else if (nR === 1 && !nD) {
    const r = events.find((e) => e.type === "remedy");
    s += ` — ${r.message}`;
  }
  const sid = events.map((e) => e.supportId).find(Boolean);
  if (sid) s += ` — support ID ${sid}`;
  return oneLine(s, 170);
}

function textFor(events) {
  const app = appName();
  const lines = [
    "Bonjour,",
    "",
    `Application : ${app}`,
    "Alerte automatique BADR / F5 (badr.douane.gov.ma).",
    `L'application ${app} a rencontré un ou plusieurs refus F5 et/ou appliqué une récupération (même silencieuse) :`,
    "",
  ];
  const shown = events.slice(0, MAX_EVENTS_PER_MAIL);
  for (const e of shown) {
    lines.push(
      `[${stamp(e.at)}] ${TYPE_LABEL[e.type] || e.type}${e.kind ? ` — ${e.kind}` : ""}${e.count > 1 ? ` (×${e.count})` : ""}`,
    );
    if (e.flow) lines.push(`  contexte   : ${e.flow}`);
    if (e.source) lines.push(`  source     : ${e.source}`);
    if (e.url) lines.push(`  url        : ${e.url}`);
    if (e.supportId) lines.push(`  support ID : ${e.supportId}`);
    if (e.message) lines.push(`  message    : ${e.message}`);
    if (e.detail && e.detail !== e.message) lines.push(`  détail     : ${e.detail}`);
    if (e.cumulative) lines.push(`  refus depuis le dernier progrès : ${e.cumulative}`);
    lines.push("");
  }
  if (events.length > shown.length) {
    lines.push(`… et ${events.length - shown.length} autre(s) événement(s) sur la même période.`);
    lines.push("");
  }
  lines.push(
    "Ces alertes partent à chaque refus F5 détecté, à chaque récupération (même silencieuse) et à chaque arrêt F5.",
    "Si la récupération est OK, aucune action n'est nécessaire. Sinon, vous pouvez rafraîchir / relancer BADR à tout moment (aucun temps de blocage imposé).",
    "",
    `-- MedAfrica — ${app} — automatisation BADR --`,
  );
  return lines.join("\n");
}

/** Send everything pending as ONE mail. Returns the number of events sent. */
async function flush() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!pending.length) return 0;
  const events = pending.splice(0, pending.length);
  const opts = {
    subject: subjectFor(events),
    text: textFor(events),
    to: recipients(),
    cc: "", // alert addresses only — never the general EMAIL_CC
  };
  try {
    if (injectedSender) {
      await injectedSender(opts);
      return events.length;
    }
    if (isTestEnv()) return 0; // never SMTP from the test runner
    log.info(`Alerte F5/BADR → ${opts.to} : ${opts.subject}`);
    await sendNotification(opts);
  } catch (err) {
    log.warn(`Alerte F5/BADR non envoyée : ${String(err?.message || err).split("\n")[0]}`);
  }
  return events.length;
}

/** Queue one alert event; a short coalescing timer sends the batch. */
function notify(evt) {
  if (!evt || !evt.type) return false;
  if (process.env.BADR_F5_ALERT_DISABLED === "true") return false;
  const e = {
    at: Number(evt.at) || Date.now(),
    type: String(evt.type),
    kind: evt.kind ? String(evt.kind) : "",
    message: oneLine(evt.message, 400),
    detail: oneLine(evt.detail, 300),
    url: oneLine(evt.url, 240),
    source: oneLine(evt.source, 120),
    supportId: evt.supportId ? String(evt.supportId) : "",
    flow: evt.flow ? oneLine(evt.flow, 200) : "",
    cumulative: Number(evt.cumulative) > 0 ? Number(evt.cumulative) : 0,
    count: Number(evt.count) > 1 ? Number(evt.count) : 1,
  };
  if (e.type === "stop") {
    // The same hard stop is often reported twice (connection + main process):
    // one mail entry is enough. A different stop (kind/message) is never lost.
    const key = `${e.kind}|${e.message}`;
    const seenAt = stopDedupe.get(key) || 0;
    if (e.at - seenAt < STOP_DEDUPE_MS) return false;
    stopDedupe.set(key, e.at);
    if (stopDedupe.size > 100) {
      for (const [k, v] of stopDedupe) if (e.at - v >= STOP_DEDUPE_MS) stopDedupe.delete(k);
    }
  }
  if (e.type === "signal") {
    const dup = pending.find(
      (p) => p.type === "signal" && p.kind === e.kind && p.detail === e.detail,
    );
    if (dup) {
      dup.count += 1;
      return true;
    }
  }
  pending.push(e);
  while (pending.length > MAX_PENDING) pending.shift();
  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush().catch(() => {});
    }, Math.max(0, flushDelayMs));
    if (typeof flushTimer.unref === "function") flushTimer.unref();
  }
  return true;
}

// ── Event helpers used by the BADR modules ─────────────────────────────────

/** F5 answered a request (watchF5Responses): every refusal is emailed. */
function detect(info = {}, extra = {}) {
  const kind = info.kind || "rejected";
  return notify({
    at: info.at,
    type: "detect",
    kind,
    url: info.url || "",
    source: info.source || "",
    supportId: info.supportId || "",
    message:
      extra.message ||
      (kind === "challenge"
        ? "Page challenge F5 « Please enable JavaScript » servie en réponse à une requête"
        : "Page F5 « Request Rejected » servie en réponse à une requête"),
    flow: extra.flow || "",
    cumulative: extra.count || 0,
  });
}

/** A recovery / remedy ran (silent or not) — with its outcome. */
function remedy(what, outcome = "", extra = {}) {
  return notify({
    type: "remedy",
    kind: extra.kind || "",
    message: outcome ? `${what} → ${outcome}` : what,
    detail: extra.detail || "",
    supportId: extra.supportId || "",
    flow: extra.flow || "",
  });
}

/** F5 hard stop (fuse / sticky / session / ipblock / login / failed recovery). */
function stop(errOrInfo, extra = {}) {
  const e = errOrInfo || {};
  return notify({
    type: "stop",
    kind: e.kind || extra.kind || "",
    message: e.message || extra.message || "arrêt F5",
    supportId: e.supportId || extra.supportId || "",
    flow: extra.flow || e.flow || "",
  });
}

/** Other BADR push-back (429/403, connection reset, navigation timeout…). */
function signal(kind, detail = "") {
  return notify({
    type: "signal",
    kind: String(kind || ""),
    detail,
    message: `${kind || "signal"}${detail ? ` — ${detail}` : ""}`,
  });
}

// ── Test hooks ─────────────────────────────────────────────────────────────

function _setSender(fn) {
  injectedSender = typeof fn === "function" ? fn : null;
}
function _setFlushDelay(ms) {
  flushDelayMs = Number(ms) >= 0 ? Number(ms) : FLUSH_DELAY_MS;
}
async function flushNow() {
  return flush();
}
function _reset() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  pending = [];
  stopDedupe.clear();
  injectedSender = null;
  flushDelayMs = FLUSH_DELAY_MS;
}
function _pendingCount() {
  return pending.length;
}

module.exports = {
  ALERT_TO,
  APP_NAME_DEFAULT,
  APP_NAME: APP_NAME_DEFAULT,
  appName,
  notify,
  detect,
  remedy,
  stop,
  signal,
  flush,
  flushNow,
  recipients,
  subjectFor,
  textFor,
  _setSender,
  _setFlushDelay,
  _reset,
  _pendingCount,
};
