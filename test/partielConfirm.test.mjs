// Partiel ✓ confirmation of Valeur totale+devise and Valeur fret+devise MAWB.
import test from "node:test";
import assert from "node:assert/strict";
import {
  getPartielUnconfirmed,
  valueConfirmKey,
  fretConfirmKey,
  shipperConfirmKey,
  qteConfirmKey,
} from "../src/ui/requiredFields.js";

const base = {
  partiel: true,
  shipperName: "SHANGHAI FIXLINK CO LTD",
  currency: "MAD",
  totalValue: "266766.85",
  fretValue: "36289.45",
  mawbCurrency: "MYR",
  qteFacturee: "1618",
};
const confirmed = (a) => ({
  ...a,
  valueConfirmed: valueConfirmKey(a),
  fretConfirmed: fretConfirmKey(a),
  shipperConfirmed: shipperConfirmKey(a),
  qteConfirmed: qteConfirmKey(a),
});

test("partiel: nothing confirmed → all four listed, LTA can't start", () => {
  assert.deepEqual(getPartielUnconfirmed(base), [
    "Expéditeur",
    "Valeur totale + devise",
    "Valeur fret + devise MAWB",
    "Quantité facturée",
  ]);
});

test("Quantité facturée: edit voids its ✓; empty can't count as confirmed", () => {
  const ok = confirmed(base);
  assert.deepEqual(getPartielUnconfirmed({ ...ok, qteFacturee: "1619" }), ["Quantité facturée"]);
  assert.deepEqual(getPartielUnconfirmed(confirmed({ ...base, qteFacturee: "" })), [
    "Quantité facturée",
  ]);
});

test("Expéditeur: edit voids its ✓; an empty name can't count as confirmed", () => {
  const ok = confirmed(base);
  assert.deepEqual(getPartielUnconfirmed({ ...ok, shipperName: "OTHER CO" }), ["Expéditeur"]);
  const empty = { ...base, shipperName: "" };
  assert.deepEqual(getPartielUnconfirmed(confirmed(empty)), ["Expéditeur"]);
});

test("partiel: all ✓ → can start", () => {
  assert.deepEqual(getPartielUnconfirmed(confirmed(base)), []);
});

test("changing an amount or a currency after ✓ voids that confirmation only", () => {
  const ok = confirmed(base);
  assert.deepEqual(getPartielUnconfirmed({ ...ok, currency: "USD" }), ["Valeur totale + devise"]);
  assert.deepEqual(getPartielUnconfirmed({ ...ok, totalValue: "266766.8" }), ["Valeur totale + devise"]);
  assert.deepEqual(getPartielUnconfirmed({ ...ok, mawbCurrency: "USD" }), ["Valeur fret + devise MAWB"]);
  assert.deepEqual(getPartielUnconfirmed({ ...ok, fretValue: "1" }), ["Valeur fret + devise MAWB"]);
});

test("un-ticking (null) → unconfirmed again", () => {
  assert.deepEqual(
    getPartielUnconfirmed({ ...confirmed(base), fretConfirmed: null }),
    ["Valeur fret + devise MAWB"],
  );
});

test("non-partiel LTA: no confirmation needed (flow unchanged)", () => {
  assert.deepEqual(getPartielUnconfirmed({ ...base, partiel: false }), []);
});
