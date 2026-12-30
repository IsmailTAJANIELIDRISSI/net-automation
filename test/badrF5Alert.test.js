"use strict";
// F5 / BADR rejection ALERT EMAILS (badrF5Alert.js): every F5 refusal, every
// recovery (even silent) and every hard stop is emailed to the team, and the
// alert funnel is wired in the connection watcher, the recovery paths, the
// hard stops and the pacing signals.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "badr-f5alert-"));
process.env.LOGS_DIR = path.join(TMP, "logs");
process.env.BADR_SHARED_DIR = path.join(TMP, "pacing");
process.env.BADR_F5_ALERT_DISABLED = "";

const config = require("../src/config/config");
const alert = require("../src/badr/badrF5Alert");
const { BadrF5Error } = require("../src/badr/badrF5");
const BADRConnection = require("../src/badr/badrConnection");

const TEAM_TO =
  "ismail.tajani@medafrica-log.com, medafrica.logistics.express@gmail.com";

/** Fresh capture: every flush is recorded as one mail. */
function capture() {
  alert._reset();
  const mails = [];
  alert._setSender(async (o) => {
    mails.push(o);
  });
  alert._setFlushDelay(0);
  return mails;
}

test("alert recipients: the two MedAfrica addresses by default (config + module)", () => {
  assert.equal(alert.recipients(), TEAM_TO);
  assert.equal(config.f5.alertTo, TEAM_TO);
  assert.deepEqual(alert.ALERT_TO, TEAM_TO);
});

test("every alert names the sending app: Portnet app (default) in subject + body", () => {
  assert.equal(alert.appName(), "Portnet app");
  assert.equal(alert.APP_NAME_DEFAULT, "Portnet app");
  assert.equal(config.f5.alertApp, "Portnet app");
  const subject = alert.subjectFor([
    { type: "signal", kind: "http429", detail: "429 x" },
  ]);
  assert.ok(subject.startsWith("[Portnet app] BADR F5 — "), subject);
  const body = alert.textFor([
    { at: Date.now(), type: "signal", kind: "http429", detail: "429 x" },
  ]);
  assert.match(body, /^Application : Portnet app$/m);
  assert.match(body, /L'application Portnet app a rencontré/);

  // Per-app override (BADR_F5_ALERT_APP) — restored right after.
  const prev = config.f5.alertApp;
  try {
    config.f5.alertApp = "Sign app";
    assert.ok(alert.subjectFor([{ type: "signal", kind: "http429" }]).startsWith("[Sign app] "));
    assert.match(alert.textFor([{ at: Date.now(), type: "signal", kind: "http429" }]), /^Application : Sign app$/m);
  } finally {
    config.f5.alertApp = prev;
  }
});

test("detect + remedy + stop coalesce into ONE mail listing EVERY event", async () => {
  const mails = capture();
  alert.detect(
    {
      at: 1_700_000_000_000,
      kind: "challenge",
      url: "/badr/views/menu.xhtml?codeFonctionnalite=cf0",
      source: "mainTab:form3:lieuChargCmb_INPUT",
      supportId: "6961270207318888956",
    },
    { count: 3 },
  );
  alert.remedy(
    "Récupération après refus F5 — retour Accueil (bouton Accueil / 1 reload)",
    "OK (shell=home, onAccueil=true)",
    { kind: "challenge", supportId: "6961270207318888956", flow: "preapurement_ds (avant clic OK)" },
  );
  alert.stop(
    new BadrF5Error("BADR login refused by F5 (support ID 424242)", {
      kind: "login",
      supportId: "424242",
    }),
  );
  assert.equal(alert._pendingCount(), 3);
  await alert.flushNow();

  assert.equal(mails.length, 1, "one mail for the whole burst");
  const m = mails[0];
  assert.equal(m.to, TEAM_TO, "the two alert addresses only");
  assert.equal(m.cc, "", "no EMAIL_CC copy on alerts");
  assert.match(m.subject, /^\[Portnet app\] BADR F5 ARRET \(login\) — BADR login refused by F5/);
  assert.match(m.text, /^Application : Portnet app$/m, "the mail names the sending app");
  assert.match(m.text, /L'application Portnet app a rencontré/);
  assert.match(m.text, /-- MedAfrica — Portnet app — automatisation BADR --/);
  assert.match(m.text, /REFUS F5 — challenge/);
  assert.match(m.text, /source     : mainTab:form3:lieuChargCmb_INPUT/);
  assert.match(m.text, /support ID : 6961270207318888956/);
  assert.match(m.text, /refus depuis le dernier progrès : 3/);
  assert.match(m.text, /RÉCUPÉRATION F5 — challenge/);
  assert.match(m.text, /contexte   : preapurement_ds \(avant clic OK\)/);
  assert.match(m.text, /ARRÊT F5 — login/);
  assert.match(m.text, /message    : BADR login refused by F5 \(support ID 424242\)/);
  assert.match(m.text, /Ces alertes partent à chaque refus F5 détecté/);
  assert.equal(alert._pendingCount(), 0);
});

test("detect-only mail: readable subject with kind + source + support ID", async () => {
  const mails = capture();
  alert.detect({
    at: 1_700_000_000_000,
    kind: "rejected",
    url: "/badr/views/xhtml",
    source: "mainTab:form3:btnRefPreapOk",
    supportId: "777",
  });
  await alert.flushNow();
  assert.equal(mails.length, 1);
  assert.equal(
    mails[0].subject,
    "[Portnet app] BADR F5 — 1 refus F5 (rejected — mainTab:form3:btnRefPreapOk) — support ID 777",
  );
  assert.match(mails[0].text, /REFUS F5 — rejected/);
  assert.match(mails[0].text, /Page F5 « Request Rejected »/);
});

test("remedy-only mail: subject carries the remedy and outcome", async () => {
  const mails = capture();
  alert.remedy(
    "Rejet F5 « Request Rejected » (sticky) — cookies du profil effacés + 1 reload (page login)",
    "OK (état=login)",
    { kind: "sticky", flow: "Accueil demandé (rejet tardif)" },
  );
  await alert.flushNow();
  assert.equal(mails.length, 1);
  assert.match(mails[0].subject, /^\[Portnet app\] BADR F5 — 1 récupération — Rejet F5/);
  assert.match(mails[0].text, /RÉCUPÉRATION F5 — sticky/);
  assert.match(mails[0].text, /→ OK \(état=login\)/);
  assert.match(mails[0].text, /contexte   : Accueil demandé \(rejet tardif\)/);
});

test("the same hard stop reported twice (connection + main) is emailed ONCE", async () => {
  const mails = capture();
  const err = new BadrF5Error("F5 STOP — fuse (support ID 999)", {
    kind: "fuse",
    supportId: "999",
  });
  alert.stop(err);
  alert.stop(err); // main.js noteF5HardStop for the same error
  await alert.flushNow();
  assert.equal(mails.length, 1);
  assert.equal((mails[0].text.match(/ARRÊT F5 — fuse/g) || []).length, 1);

  // A different stop is never deduplicated away.
  alert.stop(new BadrF5Error("F5 STOP — sticky (support ID 1000)", { kind: "sticky" }));
  await alert.flushNow();
  assert.equal(mails.length, 2);
  assert.match(mails[1].text, /ARRÊT F5 — sticky/);
});

test("repeated identical signals are counted (×N) instead of flooding", async () => {
  const mails = capture();
  alert.signal("http429", "429 https://badr.douane.gov.ma:40444/badr/views/xhtml");
  alert.signal("http429", "429 https://badr.douane.gov.ma:40444/badr/views/xhtml");
  alert.signal("http429", "429 https://badr.douane.gov.ma:40444/badr/views/xhtml");
  alert.signal("ERR_CONNECTION_RESET", "net::ERR_CONNECTION_RESET xhtml");
  assert.equal(alert._pendingCount(), 2);
  await alert.flushNow();
  assert.equal(mails.length, 1);
  assert.match(mails[0].text, /REJET BADR — http429 \(×3\)/);
  assert.match(mails[0].text, /REJET BADR — ERR_CONNECTION_RESET/);
  assert.match(mails[0].subject, /2 rejets BADR/);
});

test("watchF5Responses: an F5 challenge XHR is detected AND emailed automatically", async () => {
  const mails = capture();
  const conn = new BADRConnection();
  const page = new EventEmitter();
  page.frames = () => [];
  conn.watchF5Responses(page);
  page.emit("response", {
    url: () => "https://badr.douane.gov.ma:40444/badr/views/menu.xhtml?codeFonctionnalite=cf0",
    headers: () => ({ "content-type": "text/html; charset=utf-8" }),
    text: async () =>
      "<html><body>Please enable JavaScript to view the page content. Your support ID is: 6961270207318889308</body></html>",
    request: () => ({
      resourceType: () => "xhr",
      postData: () => "javax.faces.partial.ajax=true&javax.faces.source=mainTab%3Aform3%3AbtnRefPreapOk&x=1",
    }),
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(conn.f5Refusals, 1);
  assert.equal(conn.lastF5ChallengeInfo.supportId, "6961270207318889308");
  assert.equal(conn.lastF5ChallengeInfo.source, "mainTab:form3:btnRefPreapOk");
  await alert.flushNow();
  assert.equal(mails.length, 1);
  assert.match(mails[0].subject, /1 refus F5 \(challenge — mainTab:form3:btnRefPreapOk\) — support ID 6961270207318889308/);
  assert.match(mails[0].text, /REFUS F5 — challenge/);
  assert.match(mails[0].text, /refus depuis le dernier progrès : 1/);
});

test("connection hard stops: _f5Stop + throwIfFuse + noteF5Stop email the stop once", async () => {
  const mails = capture();
  const conn = new BADRConnection();
  conn.f5FuseAt = Date.now();
  conn.f5RefusalsSinceProgress = 8;
  conn.f5LastInfo = { supportId: "S-FUSE-1" };
  assert.throws(
    () => conn.throwIfFuse(),
    (e) => e instanceof BadrF5Error && e.kind === "fuse",
  );
  const err = conn._f5Stop("F5 STOP sticky (support ID S-STICKY-2)", "sticky", "S-STICKY-2");
  await conn.noteF5Stop(err);
  alert.stop(err); // main.js noteF5HardStop for the same error
  await alert.flushNow();
  assert.equal(mails.length, 1);
  assert.match(mails[0].text, /ARRÊT F5 — fuse/);
  assert.match(mails[0].text, /support ID : S-FUSE-1/);
  assert.match(mails[0].text, /ARRÊT F5 — sticky/);
  assert.match(mails[0].text, /support ID : S-STICKY-2/);
  assert.equal((mails[0].text.match(/ARRÊT F5 — sticky/g) || []).length, 1);
});

test("badrF5Alert: alert problems never throw into the caller (disabled flag + bad sender)", async () => {
  alert._reset();
  alert._setSender(async () => {
    throw new Error("SMTP down");
  });
  alert._setFlushDelay(0);
  alert.detect({ kind: "rejected", supportId: "1" });
  await assert.doesNotReject(() => alert.flushNow());
  alert._reset();
});

test("wiring: watcher detect, recovery/remedy, _f5Stop, noteF5Stop, main.js and pacing signal", () => {
  const connSrc = fs.readFileSync(
    path.join(__dirname, "..", "src", "badr", "badrConnection.js"),
    "utf8",
  );
  assert.ok(/f5Alert\.detect\(info, \{ count: this\.f5RefusalsSinceProgress \}\)/.test(connSrc));
  assert.ok(/f5Alert\.remedy\(/.test(connSrc), "recoveries are emailed");
  assert.ok(/_f5Stop\(message, kind, supportId = ""\)[\s\S]*?f5Alert\.stop\(err\)/.test(connSrc));
  assert.ok(/async noteF5Stop\(err\)[\s\S]*?f5Alert\.stop\(err\)/.test(connSrc));
  assert.ok(/Récupération après refus F5 — retour Accueil \(bouton Accueil \/ 1 reload\)/.test(connSrc));
  assert.ok(/Rejet F5 « Request Rejected » \(sticky\) — cookies du profil effacés/.test(connSrc));
  const mainSrc = fs.readFileSync(path.join(__dirname, "..", "electron", "main.js"), "utf8");
  assert.ok(/require\("\.\.\/src\/badr\/badrF5Alert"\)/.test(mainSrc));
  assert.ok(/async function noteF5HardStop\(err, login = false\) \{[\s\S]*?f5Alert\.stop\(err\)/.test(mainSrc));
  const pacingSrc = fs.readFileSync(
    path.join(__dirname, "..", "src", "badr", "badrPacing.js"),
    "utf8",
  );
  assert.ok(/f5Alert\.signal\(kind, detail\)/.test(pacingSrc));
  const mailerSrc = fs.readFileSync(
    path.join(__dirname, "..", "src", "utils", "mailer.js"),
    "utf8",
  );
  assert.ok(/async function sendNotification\(\{ subject, text, attachments = \[\], to, cc \}\)/.test(mailerSrc));
});
