// Fields every LTA must have filled before it can be launched (individually or
// in a batch). Used by AcheminementCard (to disable "Lancer") and App.handleRunAll
// (to skip incomplete LTAs) so the rule lives in one place.

export const REQUIRED_FIELDS = [
  ["scelle1", "Scellé #1"],
  ["scelle2", "Scellé #2"],
  ["nombreContenant", "Nb. contenant"],
  ["poidTotal", "Poids total"],
  ["totalValue", "Valeur totale"],
];

/**
 * Returns the labels of the required fields that are empty on this acheminement.
 * An empty array means the LTA has all obligatory info and can be launched.
 * Partiel LTAs additionally require "Valeur fret MAWB" — it's only auto-filled
 * when the MAWB Total Prepaid was confidently reconciled; otherwise the operator
 * must type it (a customs figure we won't guess).
 */
export function getMissingRequiredFields(ach) {
  const fields = [...REQUIRED_FIELDS];
  if (ach?.partiel) fields.push(["fretValue", "Valeur fret MAWB"]);
  return fields.filter(([key]) => {
    const v = ach?.[key];
    return v === undefined || v === null || String(v).trim() === "";
  }).map(([, label]) => label);
}

// ── Partiel: operator must confirm (✓) the amounts and their currencies ────────
// A confirmation stores a snapshot of what was confirmed ("MAD|266766.85"), so it
// only counts while the values still match: any edit or MAWB re-scan that
// changes the amount or the currency voids it automatically.
const norm = (v) => String(v ?? "").trim();
export const valueConfirmKey = (ach) =>
  `${norm(ach?.currency || "MAD").toUpperCase()}|${norm(ach?.totalValue)}`;
export const fretConfirmKey = (ach) =>
  `${norm(ach?.mawbCurrency).toUpperCase()}|${norm(ach?.fretValue)}`;
export const shipperConfirmKey = (ach) => norm(ach?.shipperName).toUpperCase();
export const isValueConfirmed = (ach) =>
  ach?.valueConfirmed === valueConfirmKey(ach);
export const isFretConfirmed = (ach) =>
  ach?.fretConfirmed === fretConfirmKey(ach);
export const isShipperConfirmed = (ach) =>
  !!norm(ach?.shipperName) && ach?.shipperConfirmed === shipperConfirmKey(ach);
export const qteConfirmKey = (ach) => norm(ach?.qteFacturee);
export const isQteConfirmed = (ach) =>
  !!norm(ach?.qteFacturee) && ach?.qteConfirmed === qteConfirmKey(ach);

// ── Every LTA: ✓ on Poids total and Nb. contenant ──────────────────────────────
// Same snapshot rule: editing the value voids its ✓; an empty value never counts.
// (Needed now that BADR is down and no poids/colis is checked against BADR.)
export const poidsConfirmKey = (ach) => norm(ach?.poidTotal).replace(",", ".");
export const colisConfirmKey = (ach) => norm(ach?.nombreContenant);
export const isPoidsConfirmed = (ach) =>
  !!norm(ach?.poidTotal) && ach?.poidsConfirmed === poidsConfirmKey(ach);
export const isColisConfirmed = (ach) =>
  !!norm(ach?.nombreContenant) && ach?.colisConfirmed === colisConfirmKey(ach);

/** Labels of the poids / nb colis still to confirm (all LTAs); [] = OK. */
export function getWeightColisUnconfirmed(ach) {
  const out = [];
  if (!isPoidsConfirmed(ach)) out.push("Poids total");
  if (!isColisConfirmed(ach)) out.push("Nb. contenant");
  return out;
}

/** Everything still to confirm before launching (poids/colis + partiel ✓s). */
export function getUnconfirmed(ach) {
  return [...getWeightColisUnconfirmed(ach), ...getPartielUnconfirmed(ach)];
}

/**
 * TEMPORARY (BADR down, PortNet-only mode): why this LTA can't be launched
 * while BADR is disabled, or null. Partiel = 100 % BADR → refused; DS Combinée
 * needs the manifest séquence typed on the card (no BADR lot lookup).
 */
export function getBadrOfflineIssue(ach, badrOffline) {
  if (!badrOffline) return null;
  if (ach?.partiel) return "LTA partielle impossible (BADR désactivé) — à traiter manuellement sur BADR";
  if (!norm(ach?.sequenceNumber)) return "Séquence manifeste obligatoire (BADR désactivé)";
  return null;
}

/**
 * Already sent to PortNet but not finished (e.g. the PC was switched off while
 * the app followed the request): launching it only resumes the PortNet status
 * follow-up (and the "acceptée" step) — nothing is re-submitted, so the
 * field / ✓ checks don't apply. A rejected/failed one (phase "error") is not.
 */
export function isResumableSubmitted(ach) {
  const st = ach?.automationState;
  if (!st?.portnetRef || ach?.partiel) return false;
  return !["badr_done", "partiel_done", "error"].includes(st.phase);
}

/** Labels of what a partiel LTA still needs confirmed; [] = OK (or not partiel). */
export function getPartielUnconfirmed(ach) {
  if (!ach?.partiel) return [];
  const out = [];
  if (!isShipperConfirmed(ach)) out.push("Expéditeur");
  if (!isValueConfirmed(ach)) out.push("Valeur totale + devise");
  if (!isFretConfirmed(ach)) out.push("Valeur fret + devise MAWB");
  if (!isQteConfirmed(ach)) out.push("Quantité facturée");
  return out;
}

// Sanity bounds for the declared "Valeur totale", by currency. A value outside
// the range (often a bad manifest read) must be confirmed by the operator before
// the LTA is processed — for both DS Combinée and Partiel LTAs. No bounds for
// other currencies (e.g. EUR) → no check.
export const VALUE_RANGE_LIMITS = {
  MAD: { min: 150000, max: 450000 },
  USD: { min: 4000, max: 40000 },
};

function parseAmount(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return NaN;
  return Number(String(raw).replace(/\s/g, "").replace(",", "."));
}

/**
 * Returns an issue descriptor when the acheminement's Valeur totale is outside
 * the expected range for its currency, or null when it's fine / uncheckable.
 * The operator can override it (see `valueRangeAck`).
 */
export function getValueRangeIssue(ach) {
  const currency = String(ach?.currency || "MAD").toUpperCase();
  const limits = VALUE_RANGE_LIMITS[currency];
  if (!limits) return null; // currency without defined bounds → skip
  const value = parseAmount(ach?.totalValue);
  if (!Number.isFinite(value)) return null;
  if (value >= limits.min && value <= limits.max) return null;

  const fmt = (n) => n.toLocaleString("fr-FR");
  const tooLow = value < limits.min;
  return {
    currency,
    value,
    min: limits.min,
    max: limits.max,
    tooLow,
    message: `Valeur totale ${fmt(value)} ${currency} ${
      tooLow ? "inférieure au minimum" : "supérieure au maximum"
    } attendu (plage ${fmt(limits.min)} – ${fmt(limits.max)} ${currency}).`,
  };
}
