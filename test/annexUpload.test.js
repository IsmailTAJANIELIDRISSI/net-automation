"use strict";
// BADR partiel annex upload: retry when the row never appears, never upload
// twice when the row shows up late, and carry BADR's own message in the error.
const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
process.env.LOGS_DIR = os.tmpdir(); // keep test log lines out of logs/
const BADRDumNormalPartiel = require("../src/badr/badrDumNormalPartiel");

/** rows: number of FACTURE rows BADR shows; uploadsOk: result of each try. */
function fake({ rowsBefore = [], uploadsOk = [], badrMsg = "" }) {
  const dum = new BADRDumNormalPartiel({ waitForTimeout: async () => {} });
  let rowCheck = 0;
  const attempts = [];
  const iframe = {
    locator: () => ({
      count: async () => rowsBefore[rowCheck++] ?? 0,
      click: async () => {},
      waitFor: async () => {},
    }),
  };
  dum._waitBadrIdle = async () => {};
  dum._readBadrMessages = async () => badrMsg;
  dum._screenshotAnnex = async () => null;
  dum._uploadPreparedDocOnce = async () => {
    attempts.push(1);
    return uploadsOk[attempts.length - 1] ?? false;
  };
  const opts = { typeLabel: "FACTURE", expectLabel: "FACTURE", expectedCount: 1 };
  return { run: () => dum._uploadPreparedDoc(iframe, opts), attempts };
}

test("first try works → one upload", async () => {
  const f = fake({ uploadsOk: [true] });
  await f.run();
  assert.equal(f.attempts.length, 1);
});

test("BADR drops the first upload → retried and passes", async () => {
  const f = fake({ uploadsOk: [false, true] });
  await f.run();
  assert.equal(f.attempts.length, 2);
});

test("row arrives late → no second upload", async () => {
  // before try 1: 0 rows; before try 2: the row is there.
  const f = fake({ rowsBefore: [0, 1], uploadsOk: [false] });
  await f.run();
  assert.equal(f.attempts.length, 1);
});

test("3 failed tries → error carries BADR's message", async () => {
  const f = fake({ uploadsOk: [false, false, false], badrMsg: "Date obligatoire" });
  await assert.rejects(f.run(), /did not appear .* 3 tentatives — BADR: Date obligatoire/);
  assert.equal(f.attempts.length, 3);
});

// ── Fields committed before the file is sent ──────────────────────────────

/** Fake form7: field values + jQuery.active sequence; records every action. */
function fakeForm({ type = "FACTURE", ref = "fac", date = "14/12/2026", active = [0] }) {
  const dum = new BADRDumNormalPartiel({ waitForTimeout: async () => {} });
  const calls = [];
  let poll = 0;
  const iframe = {
    locator: () => ({
      evaluate: async () => {
        calls.push("ajax-check");
        return active[Math.min(poll++, active.length - 1)];
      },
    }),
  };
  dum._waitBadrIdle = async () => {};
  dum._annexTypeShown = async () => type;
  dum._annexRefValue = async () => ref;
  dum._annexDateValue = async () => date;
  dum._selectAnnexType = async () => { calls.push("type"); type = "FACTURE"; };
  dum._fillAnnexReference = async () => { calls.push("ref"); ref = "fac"; return true; };
  dum._pickAnnexDate = async () => { calls.push("date"); date = "14/12/2026"; return true; };
  const run = () =>
    dum._ensureAnnexFieldsCommitted(iframe, { typeLabel: "FACTURE", reference: "fac" });
  return { dum, iframe, run, calls };
}

test("fields all set → nothing re-entered, waits for AJAX", async () => {
  const f = fakeForm({});
  await f.run();
  assert.deepEqual(f.calls.filter((c) => c !== "ajax-check"), []);
  assert.ok(f.calls.includes("ajax-check"));
});

test("BADR lost the date → date picked again before the file is sent", async () => {
  const f = fakeForm({ date: "" });
  await f.run();
  assert.deepEqual(f.calls.filter((c) => c !== "ajax-check"), ["date"]);
});

test("lost référence and type → both re-entered", async () => {
  const f = fakeForm({ type: "TITRE DE TRANSPORT", ref: "" });
  await f.run();
  assert.deepEqual(f.calls.filter((c) => c !== "ajax-check"), ["type", "ref"]);
});

test("_waitAjaxIdle waits until jQuery.active is 0 twice in a row", async () => {
  const f = fakeForm({ active: [2, 1, 0, 1, 0, 0] });
  assert.equal(await f.dum._waitAjaxIdle(f.iframe, 5000), true);
  assert.equal(f.calls.length, 6);
});
