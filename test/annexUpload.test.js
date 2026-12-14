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
