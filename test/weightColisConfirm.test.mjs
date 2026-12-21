// ✓ confirmation of Poids total + Nb. contenant (all LTAs) and the temporary
// BADR-offline launch rules (PortNet-only mode).
import test from "node:test";
import assert from "node:assert/strict";
import {
  getUnconfirmed,
  getWeightColisUnconfirmed,
  getBadrOfflineIssue,
  poidsConfirmKey,
  colisConfirmKey,
} from "../src/ui/requiredFields.js";

const ds = { partiel: false, poidTotal: "245.50", nombreContenant: "3", sequenceNumber: "3447 U" };
const confirmed = (a) => ({
  ...a,
  poidsConfirmed: poidsConfirmKey(a),
  colisConfirmed: colisConfirmKey(a),
});

test("DS card: poids + nb colis must both be ✓", () => {
  assert.deepEqual(getUnconfirmed(ds), ["Poids total", "Nb. contenant"]);
  assert.deepEqual(getUnconfirmed(confirmed(ds)), []);
});

test("editing poids or nb colis voids only that ✓", () => {
  const ok = confirmed(ds);
  assert.deepEqual(getWeightColisUnconfirmed({ ...ok, poidTotal: "246" }), ["Poids total"]);
  assert.deepEqual(getWeightColisUnconfirmed({ ...ok, nombreContenant: "4" }), ["Nb. contenant"]);
  assert.deepEqual(getWeightColisUnconfirmed({ ...ok, colisConfirmed: null }), ["Nb. contenant"]);
});

test("an empty value can't count as confirmed", () => {
  const empty = { ...ds, poidTotal: "", nombreContenant: "" };
  assert.deepEqual(getWeightColisUnconfirmed(confirmed(empty)), ["Poids total", "Nb. contenant"]);
});

test("partiel card: poids/colis ✓ come on top of the partiel ✓s", () => {
  const u = getUnconfirmed({ ...ds, partiel: true });
  assert.deepEqual(u.slice(0, 2), ["Poids total", "Nb. contenant"]);
  assert.ok(u.includes("Expéditeur"));
});

test("BADR offline: DS needs the séquence, partiel refused; online: no rule", () => {
  assert.equal(getBadrOfflineIssue(ds, true), null);
  assert.match(getBadrOfflineIssue({ ...ds, sequenceNumber: " " }, true), /Séquence/);
  assert.match(getBadrOfflineIssue({ ...ds, partiel: true }, true), /partielle/);
  assert.equal(getBadrOfflineIssue({ ...ds, sequenceNumber: "" }, false), null);
  assert.equal(getBadrOfflineIssue({ ...ds, partiel: true }, false), null);
});

import { isResumableSubmitted } from "../src/ui/requiredFields.js";

test("restart mid follow-up: a sent, unfinished DS LTA is resumable", () => {
  const sent = (phase, extra = {}) => ({
    ...ds,
    automationState: { phase, portnetRef: "DSC-1", ...extra },
  });
  assert.equal(isResumableSubmitted(sent("portnet_submitted")), true);
  assert.equal(isResumableSubmitted(sent("portnet_sent_waiting")), true);
  assert.equal(isResumableSubmitted(sent("portnet_accepted", { badrRef: "8511X" })), true);
  assert.equal(isResumableSubmitted(sent("badr_done")), false); // finished
  assert.equal(isResumableSubmitted(sent("error")), false); // rejected / failed
  assert.equal(isResumableSubmitted({ ...ds, automationState: { phase: "badr_checked" } }), false);
  assert.equal(isResumableSubmitted({ ...sent("portnet_submitted"), partiel: true }), false);
});
