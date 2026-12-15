"use strict";
// Préapurement DS verdict: sum of the BADR lots vs the LTA. Another vol can
// only ADD colis/poids → "waiting" only when both are short.
const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
process.env.LOGS_DIR = os.tmpdir();
const BADRDumNormalPartiel = require("../src/badr/badrDumNormalPartiel");
const classify = (t) => BADRDumNormalPartiel.classifyLotTotals(t);

const lots22 = [
  { serie: "18804", cle: "G", poids: 320, nbr: 22 },
  { serie: "18503", cle: "T", poids: 543.4, nbr: 30 },
  { serie: "18689", cle: "G", poids: 430, nbr: 16 },
];

test("22EME case: 68 colis > LTA 67 → rectification, not 'en attente du 4ème vol'", () => {
  const v = classify({ totalNbr: 68, totalPoids: 1293.4, expectedNbr: 67, expectedPoids: 1293.4, lots: lots22 });
  assert.equal(v.kind, "rectification");
  assert.deepEqual(v.fields, ["le nombre de colis"]);
  assert.match(v.errorMessage, /^Merci de rectifier la LTA \(le nombre de colis\)/);
  assert.match(v.errorMessage, /somme des 3 lots trouvés dans BADR = 68 colis \/ 1293\.4 kg, mais la LTA indique 67 colis \/ 1293\.4 kg/);
  assert.match(v.errorMessage, /écart colis \+1, poids 0 kg/);
  assert.match(v.errorMessage, /18503 T = 30 colis \/ 543\.4 kg/);
  assert.doesNotMatch(v.errorMessage, /vol\b.*attente|ème vol/);
});

test("colis and poids both over → rectification of both", () => {
  const v = classify({ totalNbr: 70, totalPoids: 1400, expectedNbr: 67, expectedPoids: 1300 });
  assert.equal(v.kind, "rectification");
  assert.deepEqual(v.fields, ["le nombre de colis", "le poids"]);
});

test("colis equal, poids over → rectification of the poids", () => {
  const v = classify({ totalNbr: 67, totalPoids: 1310, expectedNbr: 67, expectedPoids: 1300 });
  assert.equal(v.kind, "rectification");
  assert.deepEqual(v.fields, ["le poids"]);
});

test("colis over but poids short → rectification (another vol would add colis)", () => {
  const v = classify({ totalNbr: 70, totalPoids: 900, expectedNbr: 67, expectedPoids: 1300 });
  assert.equal(v.kind, "rectification");
});

test("colis short but poids already complete → rectification, no vol to wait for", () => {
  const v = classify({ totalNbr: 60, totalPoids: 1300.5, expectedNbr: 67, expectedPoids: 1300 });
  assert.equal(v.kind, "rectification");
  assert.match(v.errorMessage, /il ne manque pas de vol/);
});

test("colis and poids short → en attente du (N+1)ème vol", () => {
  const v = classify({ totalNbr: 52, totalPoids: 863.4, expectedNbr: 67, expectedPoids: 1293.4, lots: lots22.slice(0, 2) });
  assert.equal(v.kind, "waiting_vol");
  assert.equal(v.nextVol, 3);
  assert.match(v.errorMessage, /^En attente du 3ème vol : .* \(il manque 15 colis \/ 430 kg\)/);
});

test("colis short, LTA poids unknown → still waiting (old behaviour)", () => {
  const v = classify({ totalNbr: 52, totalPoids: 863.4, expectedNbr: 67, expectedPoids: 0 });
  assert.equal(v.kind, "waiting_vol");
});

test("colis equal, poids short → 'Poids différent' (unchanged)", () => {
  const v = classify({ totalNbr: 67, totalPoids: 1200, expectedNbr: 67, expectedPoids: 1300 });
  assert.equal(v.kind, "poids");
  assert.match(v.errorMessage, /^Poids différent/);
});

test("within 1 kg → OK", () => {
  assert.equal(classify({ totalNbr: 67, totalPoids: 1300.8, expectedNbr: 67, expectedPoids: 1300 }).mismatch, false);
  assert.equal(classify({ totalNbr: 67, totalPoids: 1299.2, expectedNbr: 67, expectedPoids: 1300 }).mismatch, false);
});
