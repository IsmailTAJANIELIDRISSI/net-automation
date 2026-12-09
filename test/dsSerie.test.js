"use strict";
// DS série from Portnet's "Référence DS" (30100020260008511X → 0008511X):
// used in the DS Combinée email subject/body and the PDF file name.
const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
process.env.LOGS_DIR = os.tmpdir(); // keep test log lines out of logs/
const F = require("../src/badr/badrDsCombineFinalize");

test("série + clé → 7-digit série with leading zeros + clé", () => {
  assert.equal(F.formatDsSerie("8511", "X"), "0008511X");
  assert.equal(F.formatDsSerie("18621", "b"), "0018621B");
  assert.equal(F.formatDsSerie("0008511", "X"), "0008511X");
  assert.equal(F.formatDsSerie("1234567", "A"), "1234567A");
});

test("whole stored badrRef ('8511X') works too", () => {
  assert.equal(F.formatDsSerie("8511X"), "0008511X");
});

test("matches the tail of Portnet's full Référence DS", () => {
  const full = "30100020260008511X";
  // main.js stores badrRef = tail without leading zeros, finalize splits it.
  const badrRef = full.substring(10).replace(/^0+/, "");
  assert.equal(F.formatDsSerie(badrRef.slice(0, -1), badrRef.slice(-1)), full.substring(10));
});

test("nothing usable → empty (subject/body/PDF fall back to the old text)", () => {
  assert.equal(F.formatDsSerie("", ""), "");
  assert.equal(F.formatDsSerie("8511", ""), "");
  assert.equal(F.formatDsSerie(null, null), "");
});

test("PDF name carries the DS série", () => {
  assert.equal(
    F.pdfFileName({ ltaRank: "1er", lotReference: "607-57113755", dsSerie: "0008511X" }),
    "DS_1er_acheminement_entree_marchandise_607-57113755_0008511X.pdf",
  );
  assert.equal(
    F.pdfFileName({ suggested: "DS_acheminement_entree_marchdandise.pdf", dsSerie: "0008511X" }),
    "DS_acheminement_entree_marchdandise_0008511X.pdf",
  );
  assert.equal(
    F.pdfFileName({ ltaRank: "1er", lotReference: "607-57113755", dsSerie: "" }),
    "DS_1er_acheminement_entree_marchandise_607-57113755.pdf",
  );
});
