"use strict";
/**
 * BADRDumNormalPartiel — automates the creation of a DUM Normale (Régime 085)
 * declaration in BADR for partiel LTAs (two-flight shipments).
 *
 * Usage:
 *   const dum = new BADRDumNormalPartiel(page);
 *   await dum.run(ach, badrConn);
 *
 * Where:
 *   ach      — full acheminement object (from acheminement.json)
 *   badrConn — BADRConnection instance (already logged in)
 */

const path = require("path");
const fs = require("fs");
const os = require("os");
const { createLogger } = require("../utils/logger");
const pacing = require("./badrPacing");
const { switchDeclarationTab } = require("./tabNav");
const { BadrF5Error, isF5Error, screenInfo } = require("./badrF5");
const { fetchMADRate, roundBADR } = require("../utils/exchangeRate");
const {
  compressPdfForAnnex,
  prepareManifestPartsForAnnex,
  isLikelyValidPdf,
} = require("../utils/compressPdfChain");

const log = createLogger("BADRDumNormalPartiel");

// ── BADR session-error sentinel ──────────────────────────────────────────────
// Thrown when the BADR "erreur interne" banner is detected mid-flow.
// Caught in main.js to navigate home and retry from the saved phase.
class BadrSessionError extends Error {
  constructor(msg) {
    super(msg);
    this.name = "BadrSessionError";
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function todayDDMMYYYY() {
  const d = new Date();
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${d.getFullYear()}`;
}

function sanitizeFilename(name) {
  return String(name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9.\-_]/g, "_")
    .replace(/_+/g, "_");
}

// Phases where a BADR declaration is open / was being filled — resumable
// ONLY while that declaration is still open in BADR. After an F5 recovery or
// a session error BADR is back on Accueil (declaration closed), so resuming
// them failed with "tab 'Documents' not found" / #mainTab:form7 timeout
// (26/12 runs) — the flow must restart from a new declaration instead.
// partiel_pdf_saved / partiel_done are excluded: printed/signed declarations
// must never be reopened automatically.
const MID_DECLARATION_PHASES = [
  "partiel_declaration_opened",
  "partiel_entete_saved",
  "partiel_transport_saved",
  "partiel_caution_saved",
  "partiel_preapurement_done",
  "partiel_demandes_saved",
  "partiel_articles_saved",
  "partiel_documents_saved",
];

class BADRDumNormalPartiel {
  /**
   * @param {import('playwright').Page} page - BADR main page (already logged in)
   */
  constructor(page) {
    this.page = page;
  }

  /**
   * Run the full 10-step DUM Normale Partiel flow.
   * Each step is guarded by the checkpoint phase so the flow can resume
   * from the last saved phase on restart.
   *
   * @param {object} ach      - acheminement object
   * @param {object} badrConn - BADRConnection instance
   * @param {function} updateState - callback(patch) to persist phase
   */
  /**
   * @param {object} [opts]
   * @param {object} [opts.precheck] - a successful precheckLots() result whose
   *   declaration is STILL OPEN in BADR (lots already registered in Préapurement
   *   DS, colis/poids verified). The run then continues in that declaration:
   *   Entête → Transport → Caution, and skips Step 1 and the lot registration of
   *   Step 5 (no second visit to Accueil / Préapurement DS). Only pass it right
   *   after the precheck, never on a retry (the retry path went to Accueil).
   */
  async run(ach, badrConn, updateState, opts = {}) {
    this.badrConn = badrConn || this.badrConn || null;
    const iframe = this.page.frameLocator("#iframeMenu");
    const phase = ach.automationState?.phase || "";
    let freshStart =
      !phase ||
      phase === "partiel_lots_found" ||
      phase === "partiel_waiting_lots";
    let reused =
      freshStart && opts.precheck && !opts.precheck.mismatch
        ? opts.precheck
        : null;

    // Resume guard: a mid-declaration phase is only resumable while that
    // declaration is still open in BADR. After an F5 recovery / session error
    // BADR sits on Accueil with no declaration open — restart cleanly from a
    // new declaration instead of resuming a phase that no longer exists.
    if (
      !freshStart &&
      MID_DECLARATION_PHASES.includes(phase) &&
      (await this._declarationClosed())
    ) {
      log.warn(
        `Reprise à la phase "${phase}" impossible — la déclaration n'est plus ouverte dans BADR (Accueil) — nouvelle déclaration depuis le début`,
        { phase },
      );
      updateState({ phase: "partiel_lots_found" });
      ach = {
        ...ach,
        automationState: {
          ...(ach.automationState || {}),
          phase: "partiel_lots_found",
        },
      };
      freshStart = true;
      reused = null;
    }

    log.info("Starting DUM Normale Partiel", {
      id: ach.id,
      phase,
      partiels: ach.partiels?.length,
      reusePrecheckDeclaration: !!reused,
    });

    // ── STEP 1 — Open Create Declaration ──────────────────────────────────
    if (freshStart) {
      if (reused) {
        log.info(
          "Step 1 — déclaration du pré-contrôle conservée (lots déjà en Préapurement DS) — passage direct à l'Entête",
        );
        // Lot-authoritative poids (≤ 1 kg rounding) goes straight into Entête,
        // so no later Entête correction is needed.
        if (reused.poidsAdjusted) ach = this._applyPoidsCorrection(ach, reused);
      } else {
        await this._guardStep(
          "step1_openDeclaration",
          () => this._step1_openDeclaration(iframe, badrConn),
          badrConn,
        );
      }
      updateState({ phase: "partiel_declaration_opened" });
    }

    // ── STEP 2 — Entête Tab ────────────────────────────────────────────────
    if (!this._isDone(ach, "partiel_entete_saved")) {
      ach = {
        ...ach,
        automationState: {
          ...(ach.automationState || {}),
          phase: "partiel_declaration_opened",
        },
      };
      await this._guardStep(
        "step2_entete",
        async () => {
          // The precheck left the declaration on the Préapurement DS tab.
          if (reused) await this._openEnteteTab(iframe);
          await this._step2_entete(iframe, ach);
        },
        badrConn,
      );
      updateState({ phase: "partiel_entete_saved" });
    }

    // ── STEP 3 — Moyen de Transport Tab ────────────────────────────────────
    if (!this._isDone(ach, "partiel_transport_saved")) {
      await this._guardStep(
        "step3_transport",
        () => this._step3_transport(iframe),
        badrConn,
      );
      updateState({ phase: "partiel_transport_saved" });
    }

    // ── STEP 4 — Caution Tab ───────────────────────────────────────────────
    if (!this._isDone(ach, "partiel_caution_saved")) {
      await this._guardStep(
        "step4_caution",
        () => this._step4_caution(iframe),
        badrConn,
      );
      updateState({ phase: "partiel_caution_saved" });
    }

    // ── STEP 5 — Préapurement DS Tab ───────────────────────────────────────
    if (!this._isDone(ach, "partiel_preapurement_done")) {
      if (reused) {
        // Lots were registered and colis/poids verified by the precheck, in
        // this same declaration — registering them again would duplicate them.
        log.info(
          "Step 5 — lots déjà enregistrés et vérifiés par le pré-contrôle — pas de second passage",
        );
      } else {
        const result = await this._guardStep(
          "step5_preapurement",
          () => this._step5_preapurement(iframe, ach),
          badrConn,
        );
        if (result.mismatch) {
          // waiting_vol = colis sum ≠ manifest (more flights to come);
          // poids = colis OK but weight differs. main.js reads `poidsMismatch`
          // from the state to send the right email + screenshot.
          log.warn(`Step 5 — ${result.errorMessage} (${result.kind})`);
          updateState(this.mismatchStatePatch(result));
          throw new Error(result.errorMessage);
        }
        // Rounding diff ≤ 1 kg: use lot-authoritative poids for all downstream steps.
        if (result.poidsAdjusted) {
          ach = this._applyPoidsCorrection(ach, result);
          await this._guardStep(
            "correct_entete_poids",
            () => this._correctEntePoids(iframe, result.actualPoids),
            badrConn,
          );
        }
      }
      await this._guardStep(
        "sauvegarder_after_step5",
        () => this._sauvegarder(iframe),
        badrConn,
      );
      updateState({ phase: "partiel_preapurement_done" });
    }

    // ── STEP 6 — Demandes Diverses Tab ─────────────────────────────────────
    if (!this._isDone(ach, "partiel_demandes_saved")) {
      await this._guardStep(
        "step6_demandes",
        () => this._step8_demandes(iframe, ach),
        badrConn,
      );
      updateState({ phase: "partiel_demandes_saved" });
    }

    // ── STEP 7 — Articles Tab ──────────────────────────────────────────────
    if (!this._isDone(ach, "partiel_articles_saved")) {
      await this._guardStep(
        "step7_articles",
        () => this._step9_articles(iframe, ach),
        badrConn,
      );
      updateState({ phase: "partiel_articles_saved" });
    }

    // ── STEP 8 — Documents Tab (annexes) — LAST step before printing ───────
    // Annexing comes after every other tab is filled and saved, so the
    // documents are attached to a complete declaration.
    if (!this._isDone(ach, "partiel_documents_saved")) {
      await this._guardStep(
        "step8_documents",
        () => this._step7_documents(iframe, ach),
        badrConn,
      );
      updateState({ phase: "partiel_documents_saved" });
    }

    // ── STEP 9 — Print / Download ─────────────────────────────────────────
    if (!this._isDone(ach, "partiel_pdf_saved")) {
      const result = await this._guardStep(
        "step9_print",
        () => this._step10_print(iframe, ach, updateState),
        badrConn,
      );
      updateState({
        phase: "partiel_pdf_saved",
        pdfPath: result.destPath,
        dumSerie: result.serie,
        dumCle: result.cle,
      });
      log.info("DUM Normale Partiel — PDF saved", { pdfPath: result.destPath });
      // Progress: reset the F5 fuse counter and clear any cooldown file.
      if (badrConn?.noteProgress) await badrConn.noteProgress().catch(() => {});
    }

    // ── Scellés are NOT declared here automatically ────────────────────────
    // After printing the DUM, the user must manually sign the declaration in
    // BADR (this is a critical human-verification step).  The automation
    // stops at "partiel_pdf_saved" and waits for the user to:
    //   1. Go to BADR, sign the printed serie manually.
    //   2. Come back to the app, confirm/enter the signed serie.
    //   3. Click "Déclarer scellés" — which triggers automation:declare-scelles-partiel IPC.
    log.info(
      "DUM Normale Partiel — PDF printed. Waiting for manual signature before declaring scellés.",
    );
  }

  // ── BADR error detection & recovery ──────────────────────────────────────

  /**
   * Returns true if the BADR "erreur interne" banner is currently visible.
   * Selector: form#rapportMsgForm with a visible .ui-messages-error child.
   */
  async _checkBadrError() {
    try {
      return await this.page
        .locator("#rapportMsgForm .ui-messages-error")
        .isVisible({ timeout: 1500 });
    } catch {
      return false;
    }
  }

  /**
   * Wraps a step function with BADR error detection.
   * - If the step throws AND the error banner is visible → navigate to Accueil
   *   and throw BadrSessionError (caught by the retry loop in main.js).
   * - If the step throws for a different reason → re-throw as-is.
   * - After a successful step → also check for the banner (it can appear
   *   immediately after an action without throwing).
   * Returns whatever the step function returns.
   */
  /**
   * Verdict on the Préapurement DS totals (sum of the lots found in BADR) vs the
   * LTA (manifest colis / poids). Waiting for another vol can only ADD colis and
   * poids, so:
   *  - colis short AND poids short (or poids unknown)  → "waiting_vol"
   *  - anything OVER the LTA, or colis short while the poids is already
   *    complete                                         → "rectification"
   *  - colis equal, poids short                         → "poids"
   *  - all within tolerance (poids ±1 kg)               → no mismatch
   * `lots` = [{ serie, cle, poids, nbr }] (optional, for the message only).
   */
  static classifyLotTotals({
    totalPoids,
    totalNbr,
    expectedPoids,
    expectedNbr,
    lots = [],
  }) {
    const TOL = 1; // kg
    const kg = (v) => `${+Number(v || 0).toFixed(2)} kg`;
    const signed = (v, unit = "") =>
      `${v > 0 ? "+" : ""}${+Number(v).toFixed(2)}${unit}`;
    const n = lots.length;
    const hasNbr = expectedNbr > 0;
    const hasPoids = expectedPoids > 0;
    const dNbr = hasNbr ? totalNbr - expectedNbr : 0;
    const dPoids = hasPoids ? totalPoids - expectedPoids : 0;
    const colisOver = dNbr > 0;
    const colisShort = dNbr < 0;
    const poidsOver = dPoids > TOL;
    const poidsShort = dPoids < -TOL;

    const lotsWord =
      n === 1 ? "du lot trouvé" : n > 1 ? `des ${n} lots trouvés` : "des lots trouvés";
    const badrSide = `la somme ${lotsWord} dans BADR = ${totalNbr} colis / ${kg(totalPoids)}`;
    const ltaSide = `la LTA indique ${hasNbr ? expectedNbr : "?"} colis / ${hasPoids ? kg(expectedPoids) : "? kg"}`;
    const lotList = lots.length
      ? ` Lots : ${lots.map((l) => `${l.serie}${l.cle ? ` ${l.cle}` : ""} = ${l.nbr} colis / ${kg(l.poids)}`).join(" ; ")}.`
      : "";

    if (colisOver || poidsOver || (colisShort && hasPoids && !poidsShort)) {
      const fields = [];
      if (dNbr !== 0) fields.push("le nombre de colis");
      if (Math.abs(dPoids) > TOL) fields.push("le poids");
      const why =
        colisOver || poidsOver
          ? `Les lots BADR dépassent déjà la LTA (${[colisOver && "colis", poidsOver && "poids"].filter(Boolean).join(" et ")}) — un autre vol ne peut pas combler cet écart.`
          : `Le poids des lots est déjà complet — il ne manque pas de vol, c'est le nombre de colis de la LTA qui diffère.`;
      return {
        mismatch: true,
        kind: "rectification",
        fields,
        errorMessage:
          `Merci de rectifier la LTA (${fields.join(" et ") || "poids / nombre de colis"}) : ${badrSide}, mais ${ltaSide} ` +
          `(écart colis ${signed(dNbr)}, poids ${signed(dPoids, " kg")}). ${why}${lotList}`,
      };
    }
    if (colisShort) {
      const nextVol = n + 1;
      return {
        mismatch: true,
        kind: "waiting_vol",
        nextVol,
        errorMessage:
          `En attente du ${nextVol}ème vol : ${badrSide}, ${ltaSide} ` +
          `(il manque ${-dNbr} colis${hasPoids ? ` / ${kg(-dPoids)}` : ""}).${lotList}`,
      };
    }
    if (poidsShort) {
      return {
        mismatch: true,
        kind: "poids",
        errorMessage:
          `Poids différent : ${badrSide}, ${ltaSide} (colis identiques, écart poids ${signed(dPoids, " kg")}).${lotList}`,
      };
    }
    return { mismatch: false };
  }

  // Checkpoint patch for a Step 5 mismatch result. main.js reads `poidsMismatch`
  // from the state to send the right email/badge. Shared by run() and the early
  // precheck so both produce the exact same state.
  mismatchStatePatch(result) {
    return {
      phase:
        result.kind === "waiting_vol"
          ? "partiel_waiting_lots"
          : "partiel_poids_mismatch",
      errorMessage: result.errorMessage,
      nextVol: result.nextVol ?? null,
      poidsMismatch: {
        kind: result.kind,
        nextVol: result.nextVol ?? null,
        totalPoids: result.totalPoids,
        totalNbr: result.totalNbr,
        expectedPoids: result.expectedPoids,
        expectedNbr: result.expectedNbr,
        fields: result.fields ?? null,
        lots: result.lots ?? null,
        screenshotPath: result.screenshotPath ?? null,
      },
    };
  }

  /**
   * EARLY pré-apurement check — run BEFORE the real declaration is filled.
   *
   * Two or more lots in BADR do not mean the LTA is complete (it may be a 3-, 4-,
   * 5-vol partiel whose next flight isn't registered yet). Rather than filling
   * Entête / Transport / Caution and only discovering that at Step 5, open a
   * throw-away declaration, register every lot in Préapurement DS (the exact Step
   * 5 code) and compare the summed colis / poids with the manifest.
   *
   * Nothing is saved: the declaration is abandoned, the real run starts a fresh
   * one. Returns Step 5's result ({ mismatch: false, ... } or { mismatch: true,
   * kind: "waiting_vol" | "poids", ... }). Throws on BADR/selector problems — the
   * caller treats that as "check unavailable" and carries on with the normal flow.
   */
  async precheckLots(ach, badrConn) {
    this.badrConn = badrConn || this.badrConn || null;
    const iframe = this.page.frameLocator("#iframeMenu");
    await this._guardStep(
      "precheck_open_declaration",
      () => this._step1_openDeclaration(iframe, badrConn),
      badrConn,
    );
    return await this._guardStep(
      "precheck_preapurement",
      () => this._step5_preapurement(iframe, ach),
      badrConn,
    );
  }

  async _guardStep(label, stepFn, badrConn) {
    const conn = badrConn || this.badrConn || null;
    const stepStart = Date.now();
    const f5Hit = () =>
      !!(conn && typeof conn.f5Since === "function" && conn.f5Since(stepStart));
    const hardStopF5 = (err) =>
      isF5Error(err) &&
      ["fuse", "sticky", "session", "ipblock", "login"].includes(err.kind);
    const abortF5 = async (phase) => {
      log.warn(
        `F5 a refusé la requête ${phase} "${label}" — abandon de l'étape (récupération Accueil / reload, règles F5)…`,
        {
          supportId:
            conn?.lastF5ChallengeInfo?.supportId ||
            conn?.lastF5XhrInfo?.supportId ||
            conn?.lastSupportId ||
            "?",
        },
      );
      if (conn && typeof conn.recoverAfterF5 === "function") {
        try {
          await conn.recoverAfterF5(`${label} (${phase})`);
        } catch (recErr) {
          if (hardStopF5(recErr)) throw recErr;
          log.warn("F5 recovery could not reach Accueil — aborting the step", {
            error: String(recErr?.message || recErr).split("\n")[0],
          });
        }
      }
      throw new BadrSessionError(`F5 abort ${phase}: ${label}`);
    };
    let result;
    try {
      result = await stepFn();
    } catch (err) {
      // Hard-stop F5 errors (fuse / sticky exhausted / reconnect spent / IP
      // block / refused login) abort the whole run — persist the IP cooldown
      // first (badr_block_state.json) so the next launch is refused until it
      // expires.
      if (hardStopF5(err)) {
        if (conn && typeof conn.noteF5Stop === "function") {
          await conn.noteF5Stop(err).catch(() => {});
        }
        throw err;
      }
      // F5 refusal / JS challenge answered a request of this step (rule R14:
      // abort at once, never retry on the stuck DOM) → one reload recovery.
      if (isF5Error(err) || f5Hit()) await abortF5("pendant");
      if (await this._checkBadrError()) {
        log.warn(
          `BADR erreur interne pendant "${label}" — récupération vers Accueil…`,
        );
        await badrConn.navigateToAccueil().catch(() => {});
        await this.page.waitForTimeout(2000);
        throw new BadrSessionError(`BADR session error during: ${label}`);
      }
      throw err;
    }
    // Post-step: an F5 refusal answered the AJAX call of this step (the
    // PrimeFaces callback never fired; the veil may still be up) → abort.
    if (f5Hit()) await abortF5("après");
    // Post-step check: banner can appear after a successful action
    if (await this._checkBadrError()) {
      log.warn(
        `BADR erreur interne après "${label}" — récupération vers Accueil…`,
      );
      await badrConn.navigateToAccueil().catch(() => {});
      await this.page.waitForTimeout(2000);
      throw new BadrSessionError(`BADR session error after: ${label}`);
    }
    return result;
  }

  /**
   * Activate a declaration tab the way the human tab navigator (tabNav.js)
   * does: accept confirm() → wait idle → human click → verify the panel is
   * really displayed (retries ×3). Falls back to the plain locator click when
   * the navigator cannot run. Never throws.
   */
  async _openTab(iframe, tabId, label = "") {
    let ok = false;
    try {
      ok = await switchDeclarationTab(this.page, tabId, label || tabId);
    } catch (err) {
      log.warn(`Onglet ${label || tabId} — navigation humaine en échec, clic direct`, {
        error: String(err?.message || err).split("\n")[0],
      });
    }
    if (!ok) {
      await iframe
        .locator(`a[href='#mainTab:${tabId}']`)
        .click()
        .catch(() => {});
    }
    return ok;
  }

  // ── Phase guard ──────────────────────────────────────────────────────────

  _isDone(ach, targetPhase) {
    const order = [
      "partiel_declaration_opened",
      "partiel_entete_saved",
      "partiel_transport_saved",
      "partiel_caution_saved",
      "partiel_preapurement_done",
      "partiel_demandes_saved",
      "partiel_articles_saved",
      "partiel_documents_saved", // annexes: last tab before printing
      "partiel_pdf_saved", // PDF downloaded; dumSerie/dumCle persisted in state
      "partiel_done", // scelles declared
    ];
    const current = ach.automationState?.phase || "";
    const currentIdx = order.indexOf(current);
    const targetIdx = order.indexOf(targetPhase);
    return currentIdx >= targetIdx && targetIdx >= 0;
  }

  /**
   * True when BADR sits on the Accueil screen with NO declaration open.
   * screenInfo() reads the shell state and every content iframe; "onAccueil"
   * is the app's own definition (shell home AND content iframe clear — no
   * #quitter / SIGNER, no search form, no BlockUI veil). Any failure → false
   * (never reset the resume phase on uncertainty).
   */
  async _declarationClosed() {
    try {
      const raw = pacing.unwrap(this.page);
      const si = await screenInfo(raw);
      return !!(si && si.shell === "home" && si.onAccueil && !si.decl);
    } catch {
      return false;
    }
  }

  // ── STEP 1 — Open Create Declaration ────────────────────────────────────

  async _step1_openDeclaration(iframe, badrConn) {
    const page = this.page;
    log.info("Step 1 — Opening Créer une déclaration…");

    // Expand DEDOUANEMENT panel
    const dedHeader = page
      .locator("#leftMenuId .ui-panelmenu-header a")
      .filter({ hasText: "DEDOUANEMENT" });
    // If a declaration is still open (e.g. the early pré-contrôle's throw-away, or
    // a previous failed run), BADR shows the declaration menu instead and the
    // DEDOUANEMENT menu doesn't exist → go back to Accueil first (otherwise the
    // click below waits until it times out).
    if (!(await dedHeader.isVisible().catch(() => false)) && badrConn) {
      log.warn(
        "Step 1 — menu DEDOUANEMENT introuvable (déclaration encore ouverte ?) — retour à l'Accueil…",
      );
      await badrConn.navigateToAccueil({ force: true });
    }
    const dedContent = page.locator("#_2000");
    const isOpen = await dedContent.isVisible().catch(() => false);
    if (!isOpen) {
      await dedHeader.click();
      await page.waitForSelector("#_2000", {
        state: "visible",
        timeout: 10000,
      });
      await page.waitForTimeout(400);
    }
    await page.click("#_2001");

    // Wait for iframe to load the creation form
    await page.waitForSelector("#iframeMenu", { timeout: 15000 });
    await iframe.locator("form").first().waitFor({ timeout: 20000 });

    // Wait for the form's Confirmer button — same reliable anchor used by BADRPreapurement
    await iframe
      .locator("#rootForm\\:btnConfirmer")
      .waitFor({ timeout: 30000 });
    log.info("Step 1 — Filling declaration creation form…");

    // PrimeFaces autocomplete inputs: use class selector (stable across pages).
    // nth(0) = Bureau, nth(1) = Régime — same order as in BADRPreapurement.
    const inputs = iframe.locator(
      'input.ui-autocomplete-input[role="textbox"]',
    );

    // Bureau = 301
    const bureauInput = inputs.nth(0);
    await bureauInput.click();
    await bureauInput.pressSequentially("301", { delay: 80 });
    // Hidden autocomplete panels from other inputs stay in the DOM — only
    // match visible items (26/12: 24 × hidden li[data-item-label="…-FRET(301)"]).
    const bureauItem = iframe
      .locator("li.ui-autocomplete-item")
      .filter({ visible: true })
      .first();
    await bureauItem.waitFor({ state: "visible", timeout: 10000 });
    await bureauItem.click();
    await iframe.locator("body").click(); // dismiss dropdown
    await page.waitForTimeout(300);

    // Régime = 085
    const regimeInput = inputs.nth(1);
    await regimeInput.click();
    await regimeInput.pressSequentially("085", { delay: 80 });
    const regimeItem = iframe
      .locator("li.ui-autocomplete-item")
      .filter({ visible: true })
      .first();
    await regimeItem.waitFor({ state: "visible", timeout: 10000 });
    await regimeItem.click();
    await page.waitForTimeout(300);

    // Catégorie = Normale (first selectonemenu trigger on the form)
    await iframe.locator("div.ui-selectonemenu-trigger").first().click();
    await iframe
      .locator("li[data-label='Normale']")
      .waitFor({ state: "visible", timeout: 5000 });
    await iframe.locator("li[data-label='Normale']").click();
    await page.waitForTimeout(200);

    // Radio: "Création à partir d'une déclaration existante"
    // The <input> is inside ui-helper-hidden-accessible — must click the
    // visual .ui-radiobutton-box inside table#rootForm:modeTransport_radioId2.
    await iframe
      .locator("table#rootForm\\:modeTransport_radioId2 .ui-radiobutton-box")
      .click();

    // Wait for AJAX to populate rootForm:panelRefDecExistante with reference fields
    await iframe
      .locator("#rootForm\\:panelRefDecExistante input:not([type='hidden'])")
      .first()
      .waitFor({ state: "visible", timeout: 8000 })
      .catch(() => {});
    await page.waitForTimeout(300);

    // Fill reference fields using exact IDs from live DOM.
    // Régime (rootForm:refExist_regimeId) is readonly with value 085 — skip.
    await iframe.locator("#rootForm\\:refExist_bureauId").fill("301");
    await iframe.locator("#rootForm\\:refExist_anneeId").fill("2026");
    await iframe.locator("#rootForm\\:refExist_serieId").fill("1");
    await iframe.locator("#rootForm\\:refExist_cleId").fill("F");
    await page.waitForTimeout(200);

    // Checkbox "Déclaration enregistrée" — ID from live DOM: rootForm:cbxdedDecEnreg
    const enregBox = iframe.locator(
      "#rootForm\\:cbxdedDecEnreg .ui-chkbox-box",
    );
    if (await enregBox.isVisible({ timeout: 3000 }).catch(() => false)) {
      const isChecked = await enregBox
        .evaluate((el) => el.classList.contains("ui-state-active"))
        .catch(() => false);
      if (!isChecked) await enregBox.click();
      await page.waitForTimeout(200);
    }

    // Confirmer
    await iframe.locator("#rootForm\\:btnConfirmer").click();

    // Wait for declaration tabs
    await iframe.locator("a[href='#mainTab:tab3']").waitFor({ timeout: 30000 });
    log.info("Step 1 — Declaration opened, tabs loaded");
  }

  // USD→MAD rate (MAD per 1 USD): prefer BADR's own taux (#id_tauxChange lives in
  // the Entête tab but stays in the DOM from any tab — read its text directly, no
  // visibility check, so the Articles tab uses the same rate), else the live rate,
  // else 10.
  async _getUsdMadRate(iframe) {
    const tauxText = await iframe
      .locator("#mainTab\\:form0\\:id_tauxChange")
      .textContent({ timeout: 2000 })
      .catch(() => "");
    // BADR renders this field as "<label>: 9.75440" — strip everything up to and
    // including the colon (BUG FIXED 2026-10-14: parseFloat(": 9.75440") is NaN,
    // so the leading ": " silently made this ALWAYS fail and fall through to the
    // live fetch below, even though BADR's own rate was right there in the DOM).
    const numericPart = String(tauxText).replace(/^[^0-9-]*/, "");
    const tauxNum = parseFloat(numericPart.replace(",", "."));
    if (tauxNum > 0) {
      log.info(
        `Taux USD→MAD: ${tauxNum} (source: BADR — champ taux de change affiché à l'écran)`,
      );
      return tauxNum;
    }
    try {
      // fetchMADRate logs its own provider (BAM / frankfurter / openexchangerates).
      return await fetchMADRate("USD");
    } catch (e) {
      log.warn("Could not fetch USD rate — using fallback 10", e.message);
      return 10;
    }
  }

  // ── STEP 2 — Entête Tab ──────────────────────────────────────────────────

  async _step2_entete(iframe, ach) {
    log.info("Step 2 — Filling Entête tab…");
    const page = this.page;

    // Expéditeur
    await iframe
      .locator("#mainTab\\:form0\\:nomOperateurExpediteur")
      .fill(ach.shipperName || "");

    // Poids brut total
    await this._fillClearType(
      iframe,
      "#mainTab\\:form0\\:poidBrutTotal_input",
      String(ach.poidTotal || ""),
    );

    // totalValue → montantTotal
    // If manifest currency is already USD, use totalValue as-is (no conversion).
    // Otherwise, convert via USD exchange rate.
    const manifestCurrency = (ach.currency || "").toUpperCase().trim();
    let montantTotal;
    if (manifestCurrency === "USD") {
      // Manifest is already in USD — use totalValue directly
      montantTotal = roundBADR(parseFloat(ach.totalValue || "0"));
      log.info(
        `Manifest currency is USD — using totalValue as-is: ${montantTotal}`,
      );
    } else {
      // Manifest is in another currency (e.g. MAD) — convert to USD via tauxChange
      const tauxChange = await this._getUsdMadRate(iframe);
      montantTotal = roundBADR(parseFloat(ach.totalValue || "0") / tauxChange);
      log.info(
        `Manifest currency is ${manifestCurrency || "unknown"} — converted via USD rate ${tauxChange}: ${montantTotal}`,
      );
    }
    await this._fillClearType(
      iframe,
      "#mainTab\\:form0\\:montTotalNumber_input",
      String(montantTotal),
    );

    // Date de voyage
    await this._fillInputIfVisible(
      iframe,
      "#mainTab\\:form0\\:dateVoyage_input",
      todayDDMMYYYY(),
    );
    await iframe
      .locator("#mainTab\\:form0\\:dateVoyage_input")
      .press("Tab")
      .catch(() => {});

    await this._sauvegarder(iframe);
    await page.waitForTimeout(1000);
    log.info("Step 2 — Entête saved");
  }

  // ── STEP 3 — Moyen de Transport Tab ─────────────────────────────────────

  async _step3_transport(iframe) {
    log.info("Step 3 — Filling Moyen de Transport tab…");
    await this._openTab(iframe, "tab11", "Transport");
    await iframe.locator("#mainTab\\:form11").waitFor({ timeout: 10000 });

    // Check "Sans moyen de transport"
    const chkBox = iframe
      .locator(
        "#mainTab\\:form11\\:checkBoxSansMTId .ui-chkbox-box, [id*='checkBoxSansMT'] .ui-chkbox-box",
      )
      .first();
    if (await chkBox.isVisible().catch(() => false)) {
      const isChecked = await chkBox
        .evaluate((el) => el.classList.contains("ui-state-active"))
        .catch(() => false);
      if (!isChecked) await chkBox.click();
    }

    await this._sauvegarder(iframe);
    await this.page.waitForTimeout(800);
    log.info("Step 3 — Transport saved");
  }

  // ── STEP 4 — Caution Tab ────────────────────────────────────────────────

  async _step4_caution(iframe) {
    log.info("Step 4 — Filling Caution tab…");
    await this._openTab(iframe, "tab2", "Caution");
    await iframe.locator("#mainTab\\:form2").waitFor({ timeout: 10000 });

    // Numéro décision selectonemenu
    const trigger = iframe
      .locator(
        "#mainTab\\:form2\\:numDecisionId .ui-selectonemenu-trigger, [id*='numDecision'] .ui-selectonemenu-trigger",
      )
      .first();
    if (await trigger.isVisible().catch(() => false)) {
      await trigger.click();
      await iframe
        .locator("li[data-label='S2021000002']")
        .waitFor({ state: "visible", timeout: 8000 });
      await iframe.locator("li[data-label='S2021000002']").click();
      await this.page.waitForTimeout(300);
    }

    await this._sauvegarder(iframe);
    await this.page.waitForTimeout(800);
    log.info("Step 4 — Caution saved");
  }

  // ── STEP 5 — Préapurement DS Tab ─────────────────────────────────────────

  async _step5_preapurement(iframe, ach) {
    log.info("Step 5 — Filling Préapurement DS tab…");
    await this._openTab(iframe, "tab3", "Préapurement DS");
    await iframe.locator("#mainTab\\:form3").waitFor({ timeout: 10000 });
    await this.page.waitForTimeout(500);

    const partiels = ach.partiels || [];
    const weightReadings = [];

    for (let i = 0; i < partiels.length; i++) {
      const p = partiels[i];
      log.info(`Step 5 — Adding lot ${i + 1}/${partiels.length}`, p);

      // Référence lot — strip scraped whitespace/ETAT lines, keep first line only
      const refClean = String(p.ref || "")
        .split(/[\r\n]/)[0]
        .trim();

      // Fill the lot fields, verifying each one actually stuck before clicking
      // OK. BADR's panels can render slowly (slow network/AJAX), so a plain
      // fill can silently land on nothing — retry the WHOLE lot (fresh
      // "Nouveau") up to 3 times rather than clicking OK with blanks.
      const maxLotAttempts = 3;
      let lotFilled = false;
      let lastFailReason = "";

      for (
        let lotAttempt = 1;
        lotAttempt <= maxLotAttempts && !lotFilled;
        lotAttempt++
      ) {
        if (lotAttempt > 1) {
          log.warn(
            `Step 5 — Lot ${i + 1}: nouvelle tentative ${lotAttempt}/${maxLotAttempts} (${lastFailReason})`,
          );
        }

        // Click Nouveau — unless the lot row is still open from the previous
        // attempt (see _clickNouveauIfClosed).
        if ((await this._clickNouveauIfClosed(iframe)) === "open") {
          log.info(
            "Step 5 — ligne du lot déjà ouverte (Type DS visible) — pas de clic sur Nouveau",
          );
        }

        // Type DS = DS(01) — BADR rejects the lot with "E13532: Type DS:
        // Information obligatoire" if this doesn't stick, so verify it.
        const typeDsOk = await this._selectTypeDs(iframe, "DS(01)");
        if (!typeDsOk) {
          lastFailReason = `Type DS non sélectionné`;
          continue;
        }

        const fields = [
          {
            selector: "input[id*='referencePreap_bureauId']",
            value: "301",
            label: "Bureau",
          },
          {
            selector: "input[id*='referencePreap_regimeId']",
            value: "000",
            label: "Régime",
          },
          {
            selector: "input[id*='referencePreap_anneeId']",
            value: "2026",
            label: "Année",
          },
          {
            selector: "input[id*='referencePreap_serieId']",
            value: p.serie,
            label: "Série",
          },
          {
            selector: "input[id*='referencePreap_cleId']",
            value: p.cle,
            label: "Clé",
          },
        ];

        let allFilled = true;
        for (const f of fields) {
          const ok = await this._fillAndVerify(
            iframe,
            f.selector,
            f.value,
            f.label,
          );
          if (!ok) {
            lastFailReason = `champ "${f.label}" vide/non confirmé`;
            allFilled = false;
            break;
          }
        }
        if (!allFilled) continue;

        // Lieu de chargement autocomplete
        const lieuInput = iframe
          .locator("input[id*='lieuChargCmb_INPUT_input']")
          .first();
        if (await lieuInput.isVisible().catch(() => false)) {
          await lieuInput.click();
          await lieuInput.fill("").catch(() => {});
          await lieuInput.pressSequentially(p.lieu || "", { delay: 80 });
          // Wait for the dropdown panel to appear, then pick the item whose
          // label contains p.lieu (avoids selecting a wrong airport code).
          const lieuItem = iframe
            .locator("li.ui-autocomplete-item")
            .filter({ visible: true })
            .filter({ hasText: p.lieu });
          const lieuAppeared = await lieuItem
            .first()
            .waitFor({ state: "visible", timeout: 10000 })
            .then(() => true)
            .catch(() => false);
          if (!lieuAppeared) {
            lastFailReason = "lieu de chargement non trouvé dans la liste";
            continue;
          }
          await lieuItem.first().click();
          await this.page.waitForTimeout(400);
          const lieuVal = await lieuInput.inputValue().catch(() => "");
          if (!lieuVal.trim()) {
            lastFailReason = "lieu de chargement vide après sélection";
            continue;
          }
        }

        const refOk = await this._fillAndVerify(
          iframe,
          "input[id*='preapurement_ref_lot']",
          refClean,
          "Référence lot",
        );
        if (!refOk) {
          lastFailReason = `champ "Référence lot" vide/non confirmé`;
          continue;
        }

        lotFilled = true;
      }

      if (!lotFilled) {
        throw new Error(
          `Step 5 — Lot ${i + 1}/${partiels.length}: impossible de remplir les champs après ${maxLotAttempts} tentatives (${lastFailReason}) — abandon (réseau lent ou BADR instable)`,
        );
      }

      // Click OK
      const okBtn = iframe.locator("button[id*='btnRefPreapOk']").first();
      await okBtn.click();
      await this.page.waitForTimeout(2000);

      // Don't silently accept poids=0/nbrContenant=0 as if it were a valid
      // reading — if BADR shows its error banner here, the lot was rejected
      // (e.g. fields that looked filled but didn't match a real lot).
      if (await this._checkBadrError()) {
        const errText = await this.page
          .locator("#rapportMsgForm .ui-messages-error")
          .textContent()
          .catch(() => "");
        throw new Error(
          `Step 5 — Lot ${i + 1}/${partiels.length}: BADR a renvoyé une erreur après clic OK ("${(errText || "").trim() || "message vide"}")`,
        );
      }

      // Read poids + nbrContenant
      const poidsText = await iframe
        .locator("#mainTab\\:form3\\:poidLotId")
        .textContent()
        .catch(() => "");
      const nbrText = await iframe
        .locator("#mainTab\\:form3\\:nbrContenantLotId")
        .textContent()
        .catch(() => "");
      const poidsVal =
        parseFloat(
          String(poidsText)
            .replace(/[^\d.,]/g, "")
            .replace(",", "."),
        ) || 0;
      const nbrVal = parseInt(String(nbrText).replace(/[^\d]/g, ""), 10) || 0;
      weightReadings.push({
        poids: poidsVal,
        nbr: nbrVal,
        serie: p.serie,
        cle: p.cle,
      });
      log.info(
        `Step 5 — Lot ${i + 1} poids=${poidsVal} nbrContenant=${nbrVal}`,
      );

      // Confirmer
      const confirmerBtn = iframe
        .locator(
          "button#mainTab\\:form3\\:btnConfirmerPreap, button[id*='btnConfirmerPreap']",
        )
        .first();
      await confirmerBtn.click();
      await this.page.waitForTimeout(2000);
    }

    // ── Validate totals ──────────────────────────────────────────────────
    const totalPoids = weightReadings.reduce((s, r) => s + r.poids, 0);
    const totalNbr = weightReadings.reduce((s, r) => s + r.nbr, 0);
    const expectedPoids = parseFloat(
      String(ach.poidTotal || "0").replace(",", "."),
    );
    const expectedNbr = parseInt(String(ach.nombreContenant || "0"), 10);
    const poidsDiff = Math.abs(totalPoids - expectedPoids);
    const totals = { totalPoids, totalNbr, expectedPoids, expectedNbr };

    const verdict = BADRDumNormalPartiel.classifyLotTotals({
      ...totals,
      lots: weightReadings,
    });
    if (verdict.mismatch) {
      if (verdict.kind === "waiting_vol") log.warn(`Step 5 — ${verdict.errorMessage}`);
      else log.error(`Step 5 — ${verdict.errorMessage}`);
      const screenshotPath = await this._screenshotLots(iframe, ach);
      return {
        ...verdict,
        screenshotPath,
        actualPoids: totalPoids,
        lots: weightReadings,
        ...totals,
      };
    }

    const poidsAdjusted = poidsDiff > 0;
    if (poidsAdjusted) {
      log.info(
        `Step 5 — Poids rounding correction: ${expectedPoids} → ${totalPoids.toFixed(2)} kg`,
      );
    }
    log.info("Step 5 — Préapurement complete, totals OK", {
      totalPoids,
      totalNbr,
    });
    return { mismatch: false, actualPoids: totalPoids, poidsAdjusted, ...totals };
  }

  // Screenshot the préapurement lots section to the LTA folder
  // ("screenshot-LTA-<ref>-Probleme-Poid.png") and a copy in Downloads.
  // Screenshots the iframe ELEMENT (full BADR content, no left clip). Returns
  // the LTA-folder path (else the Downloads path), or null.
  async _screenshotLots(iframe, ach) {
    const ref = String(ach.refNumber || ach.id || "lots").replace(
      /[\\/:*?"<>|]/g,
      "_",
    );
    const fileName = `screenshot-LTA-${ref}-Probleme-Poid.png`;
    const dlDir = path.join(os.homedir(), "Downloads");
    const targets = [];
    if (ach.folderPath && fs.existsSync(ach.folderPath)) {
      targets.push(path.join(ach.folderPath, fileName));
    }
    try {
      if (!fs.existsSync(dlDir)) fs.mkdirSync(dlDir, { recursive: true });
      targets.push(path.join(dlDir, fileName));
    } catch {}
    if (targets.length === 0) return null;

    const primary = targets[0];
    const capture = async (dest) => {
      const panel = this.page.locator("#iframeMenu").first();
      if (await panel.isVisible().catch(() => false)) {
        await panel.screenshot({ path: dest });
      } else {
        await this.page.screenshot({ path: dest });
      }
    };
    try {
      await capture(primary);
    } catch (e) {
      log.warn(`Capture lots échouée: ${e.message}`);
      try {
        await this.page.screenshot({ path: primary });
      } catch {
        return null;
      }
    }
    // Copy to the remaining targets (Downloads).
    for (const t of targets.slice(1)) {
      try {
        fs.copyFileSync(primary, t);
      } catch {}
    }
    log.info(`Capture lots enregistrée: ${primary}`);
    return primary;
  }

  // ── STEP 6 (6) — Documents Tab ───────────────────────────────────────────

  async _step7_documents(iframe, ach) {
    log.info("Step 6 — Uploading documents…");
    this._annexShotDir = ach.folderPath || null; // failure screenshots
    // The Articles save just before can still be processing in BADR: wait until
    // it is idle, or the annex upload is processed against a busy view and
    // dropped (seen 11/12 + 14/12 — a manual retry later always worked).
    await this._waitBadrIdle(iframe, "avant l'onglet Documents");
    await this._openTab(iframe, "tab7", "Documents");
    await iframe.locator("#mainTab\\:form7").waitFor({ timeout: 10000 });
    await this.page.waitForTimeout(500);
    await this._waitBadrIdle(iframe, "onglet Documents");

    // ── Document 1: FACTURE (manifest PDF) — split into ≤2 MB parts if needed ──
    await this._addManifestFacture(iframe, ach);

    // ── Document 2: TITRE DE TRANSPORT (MAWB PDF) ────────────────────────
    await this._addDocument(iframe, ach, {
      typeLabel: "TITRE DE PROPRIÉTÉ ET/OU DE TRANSPORT",
      reference: "LTA",
      pdfFilename: ach.mawb,
      expectLabel: "TITRE DE PROPRIÉTÉ",
    });

    await this._sauvegarder(iframe);
    await this.page.waitForTimeout(1000);
    log.info("Step 6 — Documents saved");
  }

  // Upload the manifest as FACTURE — re-saved/compressed to ≤ 2 MB, and split
  // into multiple FACTURE rows when a single ≤ 2 MB file isn't possible (BADR's
  // annexe is a multi-row table). Replaces the old single-file upload that, after
  // first/last-page truncation was removed, fell back to the oversized original.
  async _addManifestFacture(iframe, ach) {
    if (!ach.manifeste) {
      log.warn("Skipping FACTURE — no manifest PDF");
      return;
    }
    const manifestPath = path.join(ach.folderPath, ach.manifeste);
    if (!fs.existsSync(manifestPath)) {
      log.warn(`Manifest not found: ${manifestPath}`);
      return;
    }

    // Cache prepared parts in <LTA>/compress/ and reuse them on a retry (same as
    // the non-partiel DS Combiné flow) — avoids re-saving/re-compressing and
    // burning Gemini/iLovePDF quota every run.
    const MAX = 2 * 1024 * 1024;
    const compressDir = path.join(ach.folderPath, "compress");
    const base = path.parse(ach.manifeste).name;
    const partRe = new RegExp(
      `^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(-part-\\d+)?\\.pdf$`,
      "i",
    );
    const srcMtime = fs.statSync(manifestPath).mtimeMs;
    const isFresh = (p) => {
      try {
        const st = fs.statSync(p);
        return st.size <= MAX && st.mtimeMs >= srcMtime && isLikelyValidPdf(p);
      } catch {
        return false;
      }
    };
    const partNum = (n) =>
      parseInt((n.match(/-part-(\d+)/) || [])[1] || "0", 10);

    let parts = null;
    if (fs.existsSync(compressDir)) {
      const cached = fs
        .readdirSync(compressDir)
        .filter((n) => partRe.test(n))
        .sort((a, b) => partNum(a) - partNum(b));
      if (
        cached.length > 0 &&
        cached.every((n) => isFresh(path.join(compressDir, n)))
      ) {
        parts = cached.map((n) => ({
          name: n,
          path: path.join(compressDir, n),
        }));
        log.info(`Réutilisation de ${parts.length} partie(s) FACTURE en cache`);
      }
    }

    if (!parts) {
      // Clear any stale cached parts for this manifest, then prepare fresh.
      if (fs.existsSync(compressDir)) {
        for (const n of fs.readdirSync(compressDir)) {
          if (partRe.test(n)) {
            try {
              fs.unlinkSync(path.join(compressDir, n));
            } catch {}
          }
        }
      }
      let prepared;
      try {
        prepared = await prepareManifestPartsForAnnex(manifestPath, log);
      } catch (e) {
        throw new Error(`Préparation FACTURE (manifeste) échouée: ${e.message}`);
      }
      fs.mkdirSync(compressDir, { recursive: true });
      parts = [];
      for (const p of prepared) {
        const dest = path.join(compressDir, p.name);
        fs.copyFileSync(p.uploadPath, dest);
        // Remove temp split/re-saved files (never the original manifest).
        if (p.uploadPath !== manifestPath && p.mode !== "original") {
          try {
            fs.unlinkSync(p.uploadPath);
          } catch {}
        }
        parts.push({ name: p.name, path: dest });
      }
      log.info(
        `FACTURE préparée en ${parts.length} partie(s) dans "${compressDir}"`,
      );
    }

    let factureCount = 0;
    for (const part of parts) {
      factureCount += 1;
      await this._uploadPreparedDoc(iframe, {
        typeLabel: "FACTURE",
        reference: "fac",
        expectLabel: "FACTURE",
        filePath: part.path,
        displayName: part.name,
        expectedCount: factureCount,
      });
    }
    log.info(`FACTURE uploaded as ${factureCount} document(s)`);
  }

  // Single-file annexe (e.g. MAWB / TITRE). Compresses to ≤ 2 MB if oversized.
  async _addDocument(
    iframe,
    ach,
    { typeLabel, reference, pdfFilename, expectLabel },
  ) {
    if (!pdfFilename) {
      log.warn(`Skipping document ${typeLabel} — no PDF file`);
      return;
    }
    const rawPath = path.join(ach.folderPath, pdfFilename);
    if (!fs.existsSync(rawPath)) {
      log.warn(`Document file not found: ${rawPath}`);
      return;
    }

    let filePath = rawPath;
    let temp = null;
    const MAX_SIZE = 2 * 1024 * 1024;
    if (fs.statSync(rawPath).size > MAX_SIZE) {
      try {
        const { uploadPath } = await compressPdfForAnnex(rawPath, log);
        filePath = uploadPath;
        if (uploadPath !== rawPath) temp = uploadPath;
      } catch (e) {
        log.warn(
          `Compression failed for ${pdfFilename}: ${e.message} — uploading original (may exceed 2 MB).`,
        );
      }
    }

    try {
      await this._uploadPreparedDoc(iframe, {
        typeLabel,
        reference,
        expectLabel,
        filePath,
        displayName: pdfFilename,
        expectedCount: 1,
      });
    } finally {
      if (temp) {
        try {
          fs.unlinkSync(temp);
        } catch {}
      }
    }
  }

  // Waits until no BADR "Traitement en cours…" overlay is visible, in the iframe
  // AND in the main page (Sauvegarder / tab AJAX). Never throws: after maxMs it
  // logs and lets the caller go on (the upload check still catches a failure).
  async _waitBadrIdle(iframe, label, maxMs = 60000) {
    const busy = async () =>
      (await iframe.locator(".ui-blockui-content:visible").count().catch(() => 0)) +
      (await this.page.locator(".ui-blockui-content:visible").count().catch(() => 0));
    const deadline = Date.now() + maxMs;
    let logged = false;
    const f5Since = Date.now() - 2000;
    while (Date.now() < deadline) {
      // F5 refused the AJAX call we are waiting on (or tripped the fuse): the
      // PrimeFaces callback will never fire and the overlay will never clear —
      // stop waiting at once so _guardStep runs the F5 recovery.
      if (this.badrConn?.f5FuseTripped?.()) this.badrConn.throwIfFuse?.();
      if (this.badrConn?.f5Since?.(f5Since)) {
        const challenge = !!this.badrConn.f5ChallengeSince?.(f5Since);
        const info =
          (challenge
            ? this.badrConn.lastF5ChallengeInfo
            : this.badrConn.lastF5XhrInfo) || {};
        throw new BadrF5Error(
          `F5 ${challenge ? "challenge" : "Request Rejected"} pendant l'attente BADR (${label}) — support ID ${info.supportId || "?"}`,
          {
            kind: challenge ? "challenge" : "rejected",
            supportId: info.supportId || "",
          },
        );
      }
      if ((await busy()) === 0) {
        // Stay idle a moment: chained AJAX calls show the spinner again.
        await this.page.waitForTimeout(800);
        if ((await busy()) === 0) return;
      }
      if (!logged) {
        log.info(`BADR occupé (${label}) — attente de la fin du traitement…`);
        logged = true;
      }
      await this.page.waitForTimeout(1000);
    }
    log.warn(`BADR toujours occupé après ${maxMs / 1000}s (${label}) — on continue`);
  }

  // BADR's own message after a failed action. It is shown in the MAIN page
  // (#rapportMsgForm), outside #iframeMenu, so it must be read from there too.
  async _readBadrMessages(iframe) {
    const sel =
      "#rapportMsgForm .ui-messages-error, #rapportMsgForm .ui-messages-warn, " +
      "#rapportMsgForm .ui-messages-info, .ui-growl-message, .ui-messages-error";
    const texts = [];
    for (const scope of [this.page, iframe]) {
      const loc = scope.locator(sel);
      const n = await loc.count().catch(() => 0);
      for (let i = 0; i < n; i++) {
        const el = loc.nth(i);
        if (!(await el.isVisible().catch(() => false))) continue;
        const t = (await el.textContent().catch(() => "")).replace(/\s+/g, " ").trim();
        if (t && !texts.includes(t)) texts.push(t);
      }
    }
    // PrimeFaces file-upload errors are rendered inside the upload widget.
    const fu = iframe.locator("#mainTab\\:form7\\:comp2 .files tr, #mainTab\\:form7\\:comp2 .ui-messages-error");
    const fn = await fu.count().catch(() => 0);
    for (let i = 0; i < fn; i++) {
      const t = (await fu.nth(i).textContent().catch(() => "")).replace(/\s+/g, " ").trim();
      if (t && !texts.includes(t)) texts.push(t);
    }
    return texts.join(" | ");
  }

  async _screenshotAnnex(typeLabel, attempt) {
    const dir = this._annexShotDir;
    if (!dir || !fs.existsSync(dir)) return null;
    const dest = path.join(
      dir,
      `screenshot-annexe-${sanitizeFilename(typeLabel)}-tentative-${attempt}.png`,
    );
    try {
      await this.page.screenshot({ path: dest, fullPage: false });
      return dest;
    } catch {
      return null;
    }
  }

  // Upload ONE prepared file as an annexe row, with retries: BADR sometimes
  // drops the upload (row never appears) while a manual retry works. Before a
  // retry the row count is re-checked, so a late row is never uploaded twice.
  async _uploadPreparedDoc(iframe, opts) {
    const { typeLabel, expectLabel, expectedCount } = opts;
    const MAX_ATTEMPTS = 3;
    const rowsForLabel = iframe.locator(
      `#mainTab\\:form7\\:listFichiersAnnexeDT_data tr:has-text("${expectLabel}")`,
    );
    let lastMsg = "";
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await this._waitBadrIdle(iframe, `upload ${typeLabel}`);
      if ((await rowsForLabel.count().catch(() => 0)) >= expectedCount) {
        log.info(`Document ${typeLabel} présent dans la liste (arrivé en retard) ✓`);
        return;
      }
      if (attempt > 1) {
        // Back off before re-sending (≈30 s, then ≈2 min) — never retry at once.
        const backoff = pacing.backoffMs(attempt - 1);
        log.warn(
          `Upload ${typeLabel}: nouvelle tentative ${attempt}/${MAX_ATTEMPTS} dans ${Math.round(backoff / 1000)} s${lastMsg ? ` (BADR: ${lastMsg})` : ""}`,
        );
        await pacing.unwrap(this.page).waitForTimeout(backoff);
        // Re-open the Documents tab so the annex form is fresh.
        await this._openTab(iframe, "tab7", "Documents (retry)").catch(() => {});
        await iframe.locator("#mainTab\\:form7").waitFor({ timeout: 10000 }).catch(() => {});
        await this._waitBadrIdle(iframe, `onglet Documents (tentative ${attempt})`);
      }
      const ok = await this._uploadPreparedDocOnce(iframe, opts);
      if (ok) return;
      lastMsg = await this._readBadrMessages(iframe);
      const shot = await this._screenshotAnnex(typeLabel, attempt);
      log.warn(
        `Upload ${typeLabel} absent de la liste après la tentative ${attempt}/${MAX_ATTEMPTS}` +
          `${lastMsg ? ` — message BADR: ${lastMsg}` : " — aucun message BADR visible"}` +
          `${shot ? ` — capture: ${shot}` : ""}`,
      );
    }
    throw new Error(
      `Upload of ${typeLabel} did not appear in the document list after ${MAX_ATTEMPTS} tentatives` +
        (lastMsg ? ` — BADR: ${lastMsg}` : ""),
    );
  }

  // Perform the BADR annexe UI steps for ONE prepared file, then verify that the
  // number of rows for expectLabel has reached expectedCount. Returns true/false.
  async _uploadPreparedDocOnce(
    iframe,
    { typeLabel, reference, expectLabel, filePath, displayName, expectedCount },
  ) {
    await this._selectAnnexType(iframe, typeLabel);
    await this._waitAjaxIdle(iframe);
    if (!(await this._fillAnnexReference(iframe, reference))) {
      throw new Error("Impossible de saisir la référence du document annexe");
    }
    await this._waitAjaxIdle(iframe);
    await this._pickAnnexDate(iframe);

    // BADR saves Type / Référence / Date through its own AJAX calls. A file sent
    // before those finish is ignored (row never appears, no message) — the only
    // difference with a manual upload is the delay. Make sure all three are set
    // and BADR is idle before sending the file.
    await this._ensureAnnexFieldsCommitted(iframe, { typeLabel, reference });

    // Upload from a buffer with a clean, original-based name. setInputFiles(path)
    // would send the temp file's name (e.g. "manifest_resaved_<ts>_…"), and BADR
    // rejects filenames > 50 chars. Keep the original name, clamped to 50 chars.
    let uploadName = displayName || path.basename(filePath);
    if (uploadName.length > 50) {
      const ext = path.extname(uploadName) || ".pdf";
      const stem = uploadName.slice(0, uploadName.length - ext.length);
      uploadName = stem.slice(0, 50 - ext.length) + ext;
    }
    log.info(
      `Uploading ${typeLabel} "${uploadName}" (${(fs.statSync(filePath).size / 1024).toFixed(0)} KB)…`,
    );
    const fileInput = iframe
      .locator("#mainTab\\:form7\\:comp2_input, input[id*='annexeFile']")
      .first();
    await fileInput.setInputFiles({
      name: uploadName,
      mimeType: "application/pdf",
      buffer: fs.readFileSync(filePath),
    });
    await this.page.waitForTimeout(500);
    return await this._waitAnnexRow(iframe, { typeLabel, expectLabel, expectedCount });
  }

  // ── Annex form helpers ───────────────────────────────────────────────────

  async _selectAnnexType(iframe, typeLabel) {
    const typeTrigger = iframe
      .locator("#mainTab\\:form7\\:comp1 .ui-selectonemenu-trigger")
      .first();
    if (await typeTrigger.isVisible().catch(() => false)) {
      await typeTrigger.click();
      const typeItem = iframe.locator(`li[data-label="${typeLabel}"]`);
      await typeItem.waitFor({ state: "visible", timeout: 8000 });
      await typeItem.click();
      await this.page.waitForTimeout(300);
    }
  }

  async _annexTypeShown(iframe) {
    return (
      await iframe
        .locator("#mainTab\\:form7\\:comp1_label")
        .textContent()
        .catch(() => "")
    ).trim();
  }

  // Waits until the iframe has no AJAX in flight (jQuery + PrimeFaces queue),
  // twice in a row. Never throws: after maxMs it logs and goes on.
  async _waitAjaxIdle(iframe, maxMs = 20000) {
    const pending = () =>
      iframe
        .locator("body")
        .evaluate(() => {
          const jq = window.jQuery ? window.jQuery.active || 0 : 0;
          const q = window.PrimeFaces?.ajax?.Queue?.requests;
          return jq + (Array.isArray(q) ? q.length : 0);
        })
        .catch(() => 0);
    const deadline = Date.now() + maxMs;
    let idleChecks = 0;
    while (Date.now() < deadline) {
      if ((await pending()) === 0) {
        if (++idleChecks >= 2) return true;
      } else {
        idleChecks = 0;
      }
      await this.page.waitForTimeout(300);
    }
    log.warn(`Requêtes AJAX BADR encore en cours après ${maxMs / 1000}s — on continue`);
    return false;
  }

  // Reference — REQUIRED by BADR ("Veuillez saisir la référence du document
  // annexe"). Mirrors the proven Selenium approach for this exact form: type
  // with real keystrokes (PrimeFaces captures the value live), verify it stuck,
  // and retry up to 3× re-locating the field. The JSF id is dynamic and other
  // tabs also render a "Référence" label, so the locators are scoped to the
  // annexe form (mainTab:form7) / the maxlength=10 reference input.
  static ANNEX_REF_SELECTORS = [
    'xpath=//*[@id="mainTab:form7"]//tr[td//label[contains(normalize-space(),"Référence")]]//input[@type="text" and @maxlength="10"]',
    'xpath=//label[contains(text(),"Référence")]/parent::td/following-sibling::td//input[@type="text" and @maxlength="10"]',
    'xpath=//input[contains(@id,"mainTab:form7:j_id") and @type="text" and @maxlength="10" and not(@disabled)]',
  ];

  async _annexRefValue(iframe) {
    for (const sel of BADRDumNormalPartiel.ANNEX_REF_SELECTORS) {
      const el = iframe.locator(sel).first();
      if (await el.isVisible().catch(() => false)) {
        return (await el.inputValue().catch(() => "")).trim();
      }
    }
    return "";
  }

  async _fillAnnexReference(iframe, reference) {
    const refSelectors = BADRDumNormalPartiel.ANNEX_REF_SELECTORS;
    let refOk = false;
    for (let attempt = 1; attempt <= 3 && !refOk; attempt++) {
      for (const sel of refSelectors) {
        const refInput = iframe.locator(sel).first();
        if (!(await refInput.isVisible().catch(() => false))) continue;
        try {
          await refInput.fill(""); // focuses + clears (no click → no scroll-loop)
          await refInput.pressSequentially(reference, { delay: 60 });
          // Commit: real typing fires key events; also dispatch change + blur so
          // PrimeFaces persists the value before the auto-upload re-renders.
          await refInput
            .evaluate((el) => {
              el.dispatchEvent(new Event("change", { bubbles: true }));
              el.blur();
            })
            .catch(() => {});
          const got = await refInput.inputValue().catch(() => "");
          if (got === reference) {
            log.info(`Référence annexe = "${got}"`);
            refOk = true;
            break;
          }
          log.warn(
            `Référence non enregistrée (tentative ${attempt}) — valeur="${got}"`,
          );
        } catch (e) {
          log.warn(`Référence tentative ${attempt} échouée: ${e.message}`);
        }
      }
      if (!refOk) await this.page.waitForTimeout(800);
    }
    if (refOk) await this.page.waitForTimeout(500);
    return refOk;
  }

  async _annexDateValue(iframe) {
    return (
      await iframe
        .locator("#mainTab\\:form7\\:dateannexe_input")
        .inputValue()
        .catch(() => "")
    ).trim();
  }

  // Date — jQuery UI datepicker ignores .fill(); must click through calendar UI.
  // Fallback when the calendar does not open: type today's date (dd/mm/yyyy)
  // and fire change/blur so BADR's "validerDate" handler saves it.
  async _pickAnnexDate(iframe) {
    const calTrigger = iframe.locator(
      "#mainTab\\:form7\\:dateannexe .ui-datepicker-trigger",
    );
    await calTrigger
      .waitFor({ state: "visible", timeout: 5000 })
      .catch(() => {});
    if (await calTrigger.isVisible().catch(() => false)) {
      try {
        await calTrigger.click();
        const calDiv = iframe.locator("#ui-datepicker-div");
        await calDiv.waitFor({ state: "visible", timeout: 5000 });
        const todayCell = iframe.locator(
          "#ui-datepicker-div td.ui-datepicker-today a",
        );
        await todayCell.waitFor({ state: "visible", timeout: 3000 });
        await todayCell.click();
        await this.page.waitForTimeout(300);
      } catch (e) {
        log.warn(`Calendrier de la date annexe: ${e.message}`);
      }
    }
    if (await this._annexDateValue(iframe)) return true;

    const d = new Date();
    const today = `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
    const dateInput = iframe.locator("#mainTab\\:form7\\:dateannexe_input");
    if (!(await dateInput.isVisible().catch(() => false))) return false;
    await dateInput.fill(today).catch(() => {});
    await dateInput
      .evaluate((el) => {
        el.dispatchEvent(new Event("change", { bubbles: true }));
        el.blur();
      })
      .catch(() => {});
    await this.page.waitForTimeout(300);
    return !!(await this._annexDateValue(iframe));
  }

  // Right before the file is sent: blur the current field, make sure Type,
  // Référence and Date are all set (re-enter the ones BADR lost), wait for every
  // AJAX request to finish, then 1 s. Same fix as the other BADR app
  // (_ensure_annex_fields_committed).
  async _ensureAnnexFieldsCommitted(iframe, { typeLabel, reference }) {
    await iframe
      .locator("body")
      .evaluate(() => {
        const el = document.activeElement;
        if (el && el !== document.body && typeof el.blur === "function") el.blur();
      })
      .catch(() => {});
    await this._waitAjaxIdle(iframe);

    const redone = [];
    const shownType = await this._annexTypeShown(iframe);
    if (shownType && !shownType.includes(typeLabel)) {
      redone.push(`type ("${shownType}")`);
      await this._selectAnnexType(iframe, typeLabel);
      await this._waitAjaxIdle(iframe);
    }
    if ((await this._annexRefValue(iframe)) !== reference) {
      redone.push("référence");
      await this._fillAnnexReference(iframe, reference);
      await this._waitAjaxIdle(iframe);
    }
    if (!(await this._annexDateValue(iframe))) {
      redone.push("date");
      await this._pickAnnexDate(iframe);
      await this._waitAjaxIdle(iframe);
    }
    if (redone.length) {
      log.warn(`Champs annexe perdus puis ressaisis avant l'envoi : ${redone.join(", ")}`);
    }
    await this._waitBadrIdle(iframe, "avant l'envoi du fichier annexe");
    await this._waitAjaxIdle(iframe);
    await this.page.waitForTimeout(1000);
    log.info(
      `Annexe prête : type="${await this._annexTypeShown(iframe)}", référence="${await this._annexRefValue(iframe)}", date="${await this._annexDateValue(iframe)}"`,
    );
  }

  // After setInputFiles: wait for the upload spinner to clear, then for the row.
  async _waitAnnexRow(iframe, { typeLabel, expectLabel, expectedCount }) {
    // The upload runs an AJAX "Traitement en cours…" spinner (PrimeFaces blockUI).
    // BADR can be slow — WAIT FOR THE SPINNER TO ACTUALLY CLEAR before deciding,
    // rather than a short fixed timeout. Target only the VISIBLE blockUI: there are
    // several ".ui-blockui-content" nodes, so ".first()" often matched an already-
    // hidden one and returned instantly → the old false "upload failed" while the
    // real spinner was still processing a large file on a slow BADR.
    const spinner = iframe.locator(".ui-blockui-content:visible");
    const blockDeadline = Date.now() + 180000; // patient: up to 3 min for slow BADR
    let loggedWait = false;
    while (Date.now() < blockDeadline) {
      if ((await spinner.count().catch(() => 0)) === 0) break;
      if (!loggedWait) {
        log.info(
          `Traitement BADR en cours (spinner actif) — attente de la fin de l'upload ${typeLabel}…`,
        );
        loggedWait = true;
      }
      await this.page.waitForTimeout(1000);
    }
    if ((await spinner.count().catch(() => 0)) > 0) {
      throw new Error(
        `BADR toujours en traitement (spinner actif) après 3 min pour l'upload ${typeLabel} — système lent/indisponible, réessayez plus tard`,
      );
    }

    // Spinner cleared → NOW verify: rows for this label reached expectedCount
    // (handles multiple FACTURE rows).
    const rowsForLabel = iframe.locator(
      `#mainTab\\:form7\\:listFichiersAnnexeDT_data tr:has-text("${expectLabel}")`,
    );
    const deadline = Date.now() + 30000;
    let ok = false;
    while (Date.now() < deadline) {
      if ((await rowsForLabel.count().catch(() => 0)) >= expectedCount) {
        ok = true;
        break;
      }
      // If BADR kicked off another AJAX spinner, keep waiting for it too.
      if ((await spinner.count().catch(() => 0)) > 0) {
        await this.page.waitForTimeout(500);
        continue;
      }
      await this.page.waitForTimeout(500);
    }
    if (!ok) return false;
    log.info(`Document ${typeLabel} uploaded successfully`);
    return true;
  }

  // ── STEP 7 (8) — Demandes Diverses Tab ──────────────────────────────────

  async _step8_demandes(iframe, ach) {
    log.info("Step 7 — Updating Demandes diverses…");
    await this._openTab(iframe, "tab4", "Demandes diverses");
    await iframe.locator("#mainTab\\:form4").waitFor({ timeout: 10000 });
    await this.page.waitForTimeout(500);

    // Click Autre(01) link
    const autreLink = iframe
      .locator(
        "a[id*='form4'][id*='j_id_3p_1km'][id*='j_id_3p_1ko'], #mainTab\\:form4 a:has-text('Autre')",
      )
      .first();
    await autreLink.click();

    // Wait for detail panel
    await iframe
      .locator("#mainTab\\:form4\\:dmd_details, [id*='dmd_details']")
      .waitFor({ timeout: 8000 });
    await this.page.waitForTimeout(300);

    // Edit the scellés textarea
    const textarea = iframe
      .locator("#mainTab\\:form4\\:j_id_3p_1ll, [id*='form4'] textarea")
      .first();
    if (await textarea.isVisible().catch(() => false)) {
      const current = await textarea.inputValue().catch(() => "");
      // Replace only the scellés numbers (everything after "Scellés N°")
      const prefix = current.replace(/Scell[eé]s\s+N°.*/i, "").trim();
      const newText = `${prefix} / Scellés N°${ach.scelle1}-${ach.scelle2}`;
      await textarea.fill(newText);
    }

    // Confirmer
    const confirmerBtn = iframe
      .locator(
        "button#mainTab\\:form4\\:btnConfirmerDmd, button[id*='btnConfirmerDmd']",
      )
      .first();
    await confirmerBtn.click();
    await this.page.waitForTimeout(800);

    await this._sauvegarder(iframe);
    await this.page.waitForTimeout(800);
    log.info("Step 7 — Demandes saved");
  }

  // ── STEP 8 (9) — Articles Tab ────────────────────────────────────────────

  async _step9_articles(iframe, ach) {
    log.info("Step 8 — Filling Articles tab…");
    await this._openTab(iframe, "tab1", "Articles");
    await iframe.locator("#mainTab\\:form1").waitFor({ timeout: 10000 });
    await this.page.waitForTimeout(500);

    // Click article "1" link
    const articleLink = iframe
      .locator(
        "a#mainTab\\:form1\\:j_id_3p_zn\\:0\\:cmdLinkEditArticle, #mainTab\\:form1 a[id*='cmdLinkEditArticle']",
      )
      .first();
    await articleLink.click();

    // Wait for the article detail panel to open. Key off a STABLE, named field
    // (the first one we fill) rather than a PrimeFaces auto-generated id — those
    // "j_id_*" ids change per session/DUM version, so the old wait matched nothing
    // and timed out. nbrContenantsId only exists once the detail panel is open.
    await iframe
      .locator("#mainTab\\:form1\\:nbrContenantsId")
      .waitFor({ state: "visible", timeout: 15000 });
    await this.page.waitForTimeout(500);

    // Nombre contenants
    await this._fillClearType(
      iframe,
      "#mainTab\\:form1\\:nbrContenantsId",
      String(ach.nombreContenant || ""),
    );

    // Marques
    await this._fillClearType(
      iframe,
      "#mainTab\\:form1\\:marqueContenants",
      `LTA ${ach.refNumber || ""}`.trim(),
    );

    // Poids net
    await this._fillClearType(
      iframe,
      "#mainTab\\:form1\\:poidNetNumber_input",
      String(ach.poidTotal || ""),
    );

    // Quantité normalisée
    await this._fillClearType(
      iframe,
      "#mainTab\\:form1\\:qteNormaliseeNumber_input",
      String(ach.poidTotal || ""),
    );

    // Quantité facturée
    await this._fillClearType(
      iframe,
      "#mainTab\\:form1\\:qteNumber_input",
      String(ach.qteFacturee || ""),
    );

    // Valeur déclarée (MAD) = fret converti en MAD + valeur totale du manifeste
    // convertie en MAD. The manifest totalValue is in the MANIFEST currency: if USD,
    // convert to MAD (× BADR taux); if already MAD, use as-is. (Previously totalValue
    // was added as-is — mixing USD into a MAD total when the manifest was in USD.)
    let valDec = 0;
    try {
      // Fret conversion ALWAYS uses a live fetch (never BADR's on-screen taux —
      // that field is about the manifest total in Entête, a separate rate query).
      log.info(
        `Récupération du taux ${ach.mawbCurrency || "USD"}→MAD pour le fret…`,
      );
      const fretRate = await fetchMADRate(ach.mawbCurrency || "USD");
      const fretMAD = parseFloat(ach.fretValue || "0") * fretRate;

      const totalValueNum = parseFloat(
        String(ach.totalValue || "0").replace(",", "."),
      );
      const manifestCurrency = (ach.currency || "").toUpperCase().trim();
      let manifValMAD = totalValueNum; // already MAD
      if (manifestCurrency === "USD") {
        const tauxChange = await this._getUsdMadRate(iframe);
        manifValMAD = totalValueNum * tauxChange;
        log.info(
          `Manifest en USD — valeur totale ${totalValueNum} USD × ${tauxChange} = ${manifValMAD.toFixed(2)} MAD`,
        );
      }

      valDec = roundBADR(fretMAD + manifValMAD);
      log.info(
        `Valeur déclarée = fret ${fretMAD.toFixed(2)} MAD + total ${manifValMAD.toFixed(2)} MAD = ${valDec} MAD`,
      );
    } catch (e) {
      log.error("Exchange rate fetch failed for Articles tab:", e.message);
      throw e;
    }
    await this._fillClearType(
      iframe,
      "#mainTab\\:form1\\:valDecNumber_input",
      String(valDec),
    );

    // Confirmer
    const confirmerBtn = iframe
      .locator(
        "button#mainTab\\:form1\\:btnConfirmerArticle, button[id*='btnConfirmerArticle']",
      )
      .first();
    await confirmerBtn.click();
    await this.page.waitForTimeout(1000);

    await this._sauvegarder(iframe);
    await this.page.waitForTimeout(1000);
    log.info("Step 8 — Articles saved");
  }

  // ── STEP 9 (10) — Print ──────────────────────────────────────────────────

  async _step10_print(iframe, ach, updateState) {
    log.info("Step 9 — Reading declaration reference before print…");

    // Navigate to Entête tab so the reference table is in the DOM
    await this._openTab(iframe, "tab0", "Entête").catch(() => {});
    await this.page.waitForTimeout(600);

    const dumRefParts = await this._readDumRef(iframe);
    if (dumRefParts) {
      log.info(`Step 9 — DUM ref: ${dumRefParts.ref}`);
      updateState({ dumRef: dumRefParts.ref });
    }

    log.info("Step 9 — Printing declaration…");
    const printBtn = iframe.locator(
      "a#secure_imprimer, a[id='secure_imprimer']",
    );
    await printBtn.waitFor({ timeout: 15000 });

    const [download] = await Promise.all([
      this.page.waitForEvent("download", { timeout: 30000 }),
      printBtn.click(),
    ]);

    const refPart = dumRefParts ? `-${sanitizeFilename(dumRefParts.ref)}` : "";
    const safeName =
      sanitizeFilename(`${ach.name}-DUM-NORMAL-${ach.refNumber}`) + refPart;
    const destPath = path.join(ach.folderPath, `${safeName}.pdf`);
    await download.saveAs(destPath);
    log.info("Step 9 — PDF saved", { destPath });

    // Also copy to the system Downloads folder so the user can find it easily.
    try {
      const downloadsDir = path.join(os.homedir(), "Downloads");
      const downloadsCopy = path.join(downloadsDir, `${safeName}.pdf`);
      fs.copyFileSync(destPath, downloadsCopy);
      log.info("Step 9 — PDF copied to Downloads", { downloadsCopy });
    } catch (copyErr) {
      log.warn("Step 9 — Could not copy PDF to Downloads folder", {
        error: copyErr.message,
      });
    }

    return {
      destPath,
      serie: dumRefParts?.serie ?? null,
      cle: dumRefParts?.cle ?? null,
    };
  }

  /**
   * Read the assigned declaration reference from the Entête reference table.
   * Returns { ref: "2880 K", serie: "2880", cle: "K" }, or null if not found.
   * serie/cle are used by declarerScellesPartiel to fill the search form.
   */
  async _readDumRef(iframe) {
    try {
      const table = iframe.locator("#mainTab\\:form0\\:j_id_3p_d");
      await table.waitFor({ state: "visible", timeout: 5000 });
      const rows = table.locator("tbody tr");
      // Row 0 = headers (Bureau, Régime, Année, Série, Clé)
      // Row 1 = values
      const dataRow = rows.nth(1);
      const cells = dataRow.locator("td");
      const serie = (
        await cells
          .nth(3)
          .textContent()
          .catch(() => "")
      ).trim();
      const cle = (
        await cells
          .nth(4)
          .textContent()
          .catch(() => "")
      ).trim();
      if (!serie) return null;
      // Strip leading zeros from serie: "0002880" → "2880"
      const serieNum = String(parseInt(serie, 10) || serie);
      return {
        ref: cle ? `${serieNum} ${cle}` : serieNum,
        serie: serieNum,
        cle,
      };
    } catch {
      log.warn("Could not read DUM reference table — skipping");
      return null;
    }
  }

  // ── Shared helpers ───────────────────────────────────────────────────────

  // Use the lots' summed poids (rounding diff ≤ 1 kg) for every later step and
  // persist it to acheminement.json so re-runs don't re-correct.
  _applyPoidsCorrection(ach, result) {
    log.info(
      `Poids correction: ${ach.poidTotal} → ${result.actualPoids} kg (rounding ≤ 1 kg)`,
    );
    const next = { ...ach, poidTotal: String(result.actualPoids) };
    if (next.folderPath) {
      try {
        const achFile = path.join(next.folderPath, "acheminement.json");
        const saved = JSON.parse(fs.readFileSync(achFile, "utf8"));
        saved.poidTotal = String(result.actualPoids);
        fs.writeFileSync(achFile, JSON.stringify(saved, null, 2), "utf8");
        log.info(
          `Persisted corrected poidTotal=${result.actualPoids} to acheminement.json`,
        );
      } catch (e) {
        log.warn(`Could not persist poidTotal correction: ${e.message}`);
      }
    }
    return next;
  }

  // Precheck path: the declaration is open on the Préapurement DS tab → show
  // the Entête tab so Step 2's fields are visible/editable.
  async _openEnteteTab(iframe) {
    log.info("Step 2 — Ouverture de l'onglet Entête…");
    await this._openTab(iframe, "tab0", "Entête");
    await iframe
      .locator("#mainTab\\:form0\\:nomOperateurExpediteur")
      .waitFor({ state: "visible", timeout: 10000 });
    await this.page.waitForTimeout(400);
  }

  // Re-fill Entête poids brut after Step 5 rounding correction.
  // Called only when actualPoids differs from manifest by ≤ 1 kg.
  async _correctEntePoids(iframe, poids) {
    log.info(`Correcting Entête poids brut → ${poids} kg…`);
    await this._openTab(iframe, "tab0", "Entête").catch(() => {});
    await iframe.locator("#mainTab\\:form0").waitFor({ timeout: 10000 });
    await this._fillClearType(
      iframe,
      "#mainTab\\:form0\\:poidBrutTotal_input",
      String(poids),
    );
    await this._sauvegarder(iframe);
    await this.page.waitForTimeout(500);
    log.info("Entête poids brut corrected");
  }

  async _sauvegarder(iframe) {
    const saveBtn = iframe.locator("a#secure__2002, a[id='secure__2002']");
    if (await saveBtn.isVisible().catch(() => false)) {
      await saveBtn.click();
      await this.page.waitForTimeout(1500);
    }
  }

  async _fillInputIfVisible(iframe, selector, value) {
    const selectors = selector.split(", ").map((s) => s.trim());
    for (const sel of selectors) {
      try {
        const el = iframe.locator(sel).first();
        if (await el.isVisible({ timeout: 2000 }).catch(() => false)) {
          await el.fill(value);
          return;
        }
      } catch {
        // try next
      }
    }
  }

  /**
   * Clicks "Nouveau" to open a fresh lot row in Préapurement DS — unless the
   * row is already open (Type DS trigger visible = edit mode), because
   * clicking Nouveau then waits on a hidden button until the 120 s timeout
   * (seen 26/12: "Lot 1: nouvelle tentative 2/3" → click timeout). The click
   * is bounded to 20 s and tolerated when the row opened anyway.
   * @returns {Promise<"open"|"clicked">}
   */
  async _clickNouveauIfClosed(iframe) {
    const typeDsTrigger = iframe
      .locator("[id*='typeDsId'] .ui-selectonemenu-trigger")
      .first();
    if (await typeDsTrigger.isVisible().catch(() => false)) return "open";
    const nouveauBtn = iframe
      .locator(
        "button[name*='btnNouveauPreap'], button[id*='btnNouveauPreap']",
      )
      .first();
    await nouveauBtn.click({ timeout: 20000 }).catch(async (err) => {
      const opened = await typeDsTrigger.isVisible().catch(() => false);
      if (!opened) throw err;
      log.warn(
        "Step 5 — clic Nouveau en échec mais la ligne du lot est ouverte — on continue",
      );
    });
    await this.page.waitForTimeout(500);
    return "clicked";
  }

  /**
   * Selects a PrimeFaces selectonemenu option (e.g. Type DS = "DS(01)") and
   * verifies the label actually shows it afterwards — the trigger can be
   * unclickable or the dropdown item can fail to register a click while
   * BADR's panel is still re-rendering (same slow-AJAX issue as the plain
   * inputs), which previously left Type DS unset and got the whole lot
   * rejected by BADR with "E13532: Type DS: Information obligatoire".
   *
   * 27/12 (aligned with badrPreapurement.js): only visible option items
   * count — hidden/stale panels keep li[data-label='DS(01)'] nodes in the
   * DOM and .first() could target an invisible duplicate; and the
   * confirmation reads the rendered .ui-selectonemenu-label text (or the
   * hidden select's value), never container.textContent() which always
   * contains every <option> text.
   */
  async _selectTypeDs(iframe, label) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const container = iframe.locator("[id*='typeDsId']").first();
      const trigger = container.locator(".ui-selectonemenu-trigger").first();
      // isVisible() ignores its timeout and answers at once — the Type DS
      // panel is still re-rendering right after "Nouveau", so wait for the
      // trigger instead of burning all 3 attempts in <2 s (26/12 log).
      const visible = await trigger
        .waitFor({ state: "visible", timeout: attempt === 1 ? 8000 : 4000 })
        .then(() => true)
        .catch(() => false);
      if (!visible) {
        log.warn(
          `Step 5 — Type DS trigger non visible (tentative ${attempt}/3)`,
        );
        await this.page.waitForTimeout(500);
        continue;
      }
      let clickErr = "";
      await trigger.click({ timeout: 10000 }).catch((err) => {
        clickErr =
          (err && err.message ? err.message.split("\n")[0] : String(err));
      });
      if (clickErr) {
        log.warn(
          `Step 5 — Type DS trigger clic en échec (tentative ${attempt}/3): ${clickErr}`,
        );
      }
      let item = null;
      for (const [scope, waitMs] of [
        [iframe, 5000],
        [this.page, 1000],
      ]) {
        if (!scope) continue;
        const candidate = scope
          .locator(`li[data-label='${label}']`)
          .filter({ visible: true })
          .first();
        const appeared = await candidate
          .waitFor({ state: "visible", timeout: waitMs })
          .then(() => true)
          .catch(() => false);
        if (appeared) {
          item = candidate;
          break;
        }
      }
      if (!item) {
        log.warn(
          `Step 5 — liste Type DS non ouverte (tentative ${attempt}/3${clickErr ? ` — trigger: ${clickErr}` : ""})`,
        );
        await trigger.press("Escape").catch(() => {});
        await this.page.waitForTimeout(500);
        continue;
      }
      let itemErr = "";
      await item.click({ timeout: 10000 }).catch((err) => {
        itemErr =
          (err && err.message ? err.message.split("\n")[0] : String(err));
      });
      await this.page.waitForTimeout(300);
      if (!itemErr && (await this._typeDsConfirmed(iframe, label))) {
        return true;
      }
      log.warn(
        `Step 5 — Type DS non confirmé après sélection (tentative ${attempt}/3${itemErr ? ` — ${itemErr}` : ""})`,
      );
      if (itemErr) await trigger.press("Escape").catch(() => {});
      await this.page.waitForTimeout(500);
    }
    return false;
  }

  /**
   * True only when Type DS actually shows `label`: rendered
   * .ui-selectonemenu-label text, or (fallback) the hidden <select>'s value
   * matching the option code ("DS(01)" → "01"). Never container.textContent().
   */
  async _typeDsConfirmed(iframe, label) {
    const container = iframe.locator("[id*='typeDsId']").first();
    const shown = await container
      .locator(".ui-selectonemenu-label")
      .first()
      .textContent({ timeout: 3000 })
      .then((t) => String(t || "").trim())
      .catch(() => "");
    if (shown === label) return true;
    const code = (String(label).match(/\(([^()]+)\)\s*$/) || [])[1] || "";
    if (!code) return false;
    const value = await iframe
      .locator("select[id$='typeDsId_input']")
      .first()
      .inputValue({ timeout: 3000 })
      .then((v) => String(v || "").trim())
      .catch(() => "");
    return value === code;
  }

  /**
   * Stricter fill for Step 5's lot fields: waits for the field, fills it, then
   * reads the value BACK and confirms it stuck before returning true. BADR's
   * PrimeFaces panels sometimes render slowly (slow network / AJAX re-render),
   * so a plain `.fill()` can silently land on nothing — this is what let the
   * code click "OK" with blank Série/Clé/Référence and get a blank BADR error.
   * Retries a few times instead of giving up after one attempt.
   */
  async _fillAndVerify(iframe, selector, value, label) {
    const want = String(value ?? "").trim();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const el = iframe.locator(selector).first();
      // isVisible({timeout}) does not wait (Playwright ignores the timeout):
      // waitFor actually gives slow BADR panels time to render the field.
      const visible = await el
        .waitFor({ state: "visible", timeout: 3000 })
        .then(() => true)
        .catch(() => false);
      if (!visible) {
        log.warn(`Step 5 — champ "${label}" non visible (tentative ${attempt}/3)`);
        await this.page.waitForTimeout(500);
        continue;
      }
      await el.fill(want).catch(() => {});
      const actual = await el
        .inputValue()
        .then((v) => String(v).trim())
        .catch(() => "");
      if (actual === want) return true;
      log.warn(
        `Step 5 — champ "${label}" non confirmé ("${actual}" ≠ "${want}"), tentative ${attempt}/3`,
      );
      await this.page.waitForTimeout(500);
    }
    return false;
  }

  async _fillClearType(iframe, selector, value) {
    const el = iframe.locator(selector).first();
    await el.click().catch(() => {});
    await el.selectText().catch(() => el.fill("").catch(() => {}));
    await el.fill(value);
  }
}

module.exports = BADRDumNormalPartiel;
module.exports.BadrSessionError = BadrSessionError;
