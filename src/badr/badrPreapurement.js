"use strict";
/**
 * BADRPreapurement – full flow:
 *   1. Expand DEDOUANEMENT panel → click Créer une déclaration (#_2001)
 *   2. Fill Bureau/Régime/Catégorie form inside #iframeMenu → Confirmer
 *   3. Click "Préapurement DS" tab (still inside iframe) → Nouveau
 *   4. Fill Type DS / Bureau / Régime / Année / Série / Clé / Lieu chargement → OK
 *   5. Read poids_brut + nombre_contenants → return them
 *
 * Returns: { poidsBrut: '12345.67', nombreContenants: '1' }
 */

const config = require("../config/config");
const { createLogger } = require("../utils/logger");
const { switchDeclarationTab } = require("./tabNav");
const { isF5Error } = require("./badrF5");

const log = createLogger("BADRPreapurement");

const TIMEOUT = config.timeout;

// ── BADR session-error sentinel (same contract as badrDumNormalPartiel) ──────
// Thrown when F5 refused/challenged a request of the flow after the Accueil
// recovery ran — the caller restarts the flow on the recovered session.
class BadrSessionError extends Error {
  constructor(msg) {
    super(msg);
    this.name = "BadrSessionError";
  }
}

/** Hard-stop F5 kinds: the whole run must stop (cooldown persisted). */
const HARD_STOP_F5_KINDS = ["fuse", "sticky", "session", "ipblock", "login"];
const isHardStopF5 = (err) =>
  isF5Error(err) && HARD_STOP_F5_KINDS.includes(err.kind);

class BADRPreapurement {
  /**
   * @param {object} page   paced BADR page (badrConn.page)
   * @param {object} [badrConn] BADRConnection — enables the F5 guard
   *   (f5Since / recoverAfterF5 / noteF5Stop). Without it the flow runs
   *   unguarded (legacy behaviour).
   */
  constructor(page, badrConn = null) {
    this.page = page;
    this.badrConn = badrConn || null;
    this._stepStart = undefined;
  }

  // ──────────────────────────────────────────────────────────────────────────
  //  PUBLIC API — called from main.js
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Complete weight-check flow.
   * @param {object} lotInfo — from BADRLotLookup (has .serie .cle .annee .lieuChargement)
   * @returns {{ poidsBrut: string, nombreContenants: string }}
   */
  async getPoidsBrut(lotInfo, refNumber) {
    log.info("Starting Préapurement DS flow…", {
      ref: lotInfo.declarationRef,
      mawb: refNumber,
    });

    // One guarded step: an F5 refusal/challenge on any XHR of the flow (27/12
    // 16:44: 'Please enable JavaScript' on lieuChargCmb_INPUT / btnRefPreapOk
    // → BlockUI stuck) aborts at once, ONE Accueil recovery refreshes the
    // TSPD cookie, then BadrSessionError tells the caller to restart the flow
    // on the recovered session.
    return await this._guardStep("preapurement_ds", async () => {
      // Step 1 — DEDOUANEMENT → Créer une déclaration → loads form in #iframeMenu
      const iframe = await this._openCreateDeclaration();

      // Step 2 — Fill Bureau/Régime/Catégorie inside iframe and confirm
      await this._fillCreateDeclarationForm(iframe);

      // Step 3 — Navigate to Préapurement DS tab (still in iframe after confirm)
      // Step 4 — Fill form and click OK
      return await this._fillPreapurementAndRead(iframe, lotInfo, refNumber);
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  //  F5 GUARD (HUMAN_BEHAVIOUR_SPEC §11, rules R14/R15)
  // ──────────────────────────────────────────────────────────────────────────

  /** True when F5 refused/challenged a request since the guarded step began. */
  _f5Hit() {
    const conn = this.badrConn;
    const since = this._stepStart;
    if (!conn || typeof conn.f5Since !== "function" || !(since > 0)) {
      return false; // no connection / outside a guarded step: never f5Since(0)
    }
    return !!conn.f5Since(since);
  }

  /**
   * Wraps a flow step with the F5 rules (same contract as
   * badrDumNormalPartiel._guardStep):
   *  - hard-stop F5 error (fuse / sticky / session / ipblock / login) → persist
   *    the cooldown via noteF5Stop then rethrow (the whole run stops);
   *  - the step throws OR returns while F5 refused/challenged one of its
   *    requests → ONE Accueil recovery (recoverAfterF5), then BadrSessionError —
   *    never retry on the stuck DOM (the PrimeFaces callback never fired and
   *    the BlockUI veil stays up);
   *  - plain errors pass through unchanged.
   */
  async _guardStep(label, stepFn) {
    const conn = this.badrConn || null;
    const stepStart = Date.now();
    const f5Hit = () =>
      !!(conn && typeof conn.f5Since === "function" && conn.f5Since(stepStart));
    const abortF5 = async (phase) => {
      log.warn(
        `F5 a refusé la requête ${phase} « ${label} » — abandon de l'étape (récupération Accueil / reload, règles F5)…`,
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
          if (isHardStopF5(recErr)) throw recErr;
          log.warn("F5 recovery could not reach Accueil — aborting the step", {
            error: String(recErr?.message || recErr).split("\n")[0],
          });
        }
      }
      throw new BadrSessionError(`F5 abort ${phase}: ${label}`);
    };
    let result;
    const prevStepStart = this._stepStart;
    this._stepStart = stepStart; // inner checks compare conn.f5Since(this._stepStart)
    try {
      result = await stepFn();
    } catch (err) {
      if (isHardStopF5(err)) {
        if (conn && typeof conn.noteF5Stop === "function") {
          await conn.noteF5Stop(err).catch(() => {});
        }
        throw err;
      }
      if (isF5Error(err) || f5Hit()) await abortF5("pendant");
      throw err;
    } finally {
      this._stepStart = prevStepStart;
    }
    // Post-step: an F5 refusal answered the AJAX call of this step (the
    // PrimeFaces callback never fired) → abort, never continue.
    if (f5Hit()) await abortF5("après");
    return result;
  }

  /**
   * Waits until `locator` becomes visible, polling every ~400 ms and aborting
   * at once when F5 refused/challenged a request since the guarded step began
   * (27/12 16:44: the 'Please enable JavaScript' challenge answered the
   * PrimeFaces XHR → BlockUI stuck → the old waitFor(120 s) just hung).
   * Returns true when visible, false on F5 hit or timeout (caller decides).
   */
  async _waitVisibleOrF5(locator, timeoutMs) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    for (;;) {
      if (await locator.isVisible().catch(() => false)) return true;
      if (this._f5Hit()) return false;
      if (Date.now() >= deadline) return false;
      await this.page.waitForTimeout(400);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  //  STEP 1 — DEDOUANEMENT → Créer une déclaration
  // ──────────────────────────────────────────────────────────────────────────

  async _openCreateDeclaration() {
    const page = this.page;
    log.info("Expanding DEDOUANEMENT panel…");

    // The panel header is <h3> containing <a>DEDOUANEMENT</a>
    // Clicking the <a> link inside the header toggles the panel
    const dedouanementHeader = page
      .locator("#leftMenuId .ui-panelmenu-header a")
      .filter({ hasText: "DEDOUANEMENT" });
    const dedouanementContent = page.locator("#_2000");

    const isOpen = await dedouanementContent.isVisible().catch(() => false);
    if (!isOpen) {
      await dedouanementHeader.click();
      await page.waitForSelector("#_2000", {
        state: "visible",
        timeout: 10000,
      });
      await page.waitForTimeout(400);
    }

    log.info("Clicking Créer une déclaration (#_2001)…");
    await page.click("#_2001");

    // Wait for the iframe to load the creation form (F5-aware: a challenged
    // menu XHR leaves the content iframe empty — abort instead of 120 s).
    const iframe = page.frameLocator("#iframeMenu");
    const formShown = await this._waitVisibleOrF5(
      iframe.locator("#rootForm\\:btnConfirmer"),
      TIMEOUT,
    );
    if (!formShown) {
      if (this._f5Hit()) {
        throw new BadrSessionError(
          "F5 abort pendant: preapurement_ds (formulaire création)",
        );
      }
      throw new Error(
        "Formulaire « Créer une déclaration » non chargé dans l'iframe (délai dépassé)",
      );
    }
    log.info("Create declaration form loaded in iframe");
    return iframe;
  }

  // ──────────────────────────────────────────────────────────────────────────
  //  STEP 2 — Fill Bureau + Régime + Catégorie inside iframe → Confirmer
  // ──────────────────────────────────────────────────────────────────────────

  async _fillCreateDeclarationForm(iframe) {
    log.info(
      "Filling create declaration form (Bureau=301, Régime=010, Normale)…",
    );

    // PrimeFaces autocomplete REQUIRES pressSequentially — fill() doesn't fire keydown
    const inputs = iframe.locator(
      'input.ui-autocomplete-input[role="textbox"]',
    );

    // Bureau: 301
    const bureauInput = inputs.nth(0);
    await bureauInput.click();
    await bureauInput.pressSequentially(config.badr.bureauCode, { delay: 80 });
    // Hidden autocomplete panels from other inputs stay in the DOM — only
    // match visible items (26/12: 24 × hidden li[data-item-label="…-FRET(301)"]).
    const bureauItem = iframe
      .locator("li.ui-autocomplete-item")
      .filter({ visible: true })
      .first();
    await bureauItem.waitFor({ state: "visible", timeout: 10000 });
    await bureauItem.click();
    await iframe.locator("body").click(); // dismiss
    await this.page.waitForTimeout(300);

    // Régime: 010
    const regimeInput = inputs.nth(1);
    await regimeInput.click();
    await regimeInput.pressSequentially("010", { delay: 80 });
    const regimeItem = iframe
      .locator("li.ui-autocomplete-item")
      .filter({ visible: true })
      .first();
    await regimeItem.waitFor({ state: "visible", timeout: 10000 });
    await regimeItem.click();
    await this.page.waitForTimeout(300);

    // Radio: formulaire vierge (usually already selected by default)
    await iframe
      .locator("#rootForm\\:modeTransport_radioId1\\:0")
      .check()
      .catch(() => {});

    // Catégorie: Normale
    await iframe.locator("div.ui-selectonemenu-trigger").first().click();
    await iframe
      .locator('li[data-label="Normale"]')
      .waitFor({ state: "visible", timeout: 5000 });
    await iframe.locator('li[data-label="Normale"]').click();
    await this.page.waitForTimeout(300);

    // Confirm — this navigates the iframe to the declaration editing form
    log.info("Clicking Confirmer…");
    await iframe.locator("#rootForm\\:btnConfirmer").click();

    // Wait for the declaration tabs to appear inside the iframe (F5-aware: a
    // challenged Confirmer XHR keeps the veil up — abort instead of 120 s).
    const tabsShown = await this._waitVisibleOrF5(
      iframe.locator("a[href='#mainTab\\:tab3']"),
      TIMEOUT,
    );
    if (!tabsShown) {
      if (this._f5Hit()) {
        throw new BadrSessionError(
          "F5 abort pendant: preapurement_ds (onglets déclaration)",
        );
      }
      throw new Error(
        "Onglets de déclaration non affichés après Confirmer (délai dépassé)",
      );
    }
    log.info("Declaration created — tabs visible");
  }

  // ──────────────────────────────────────────────────────────────────────────
  //  STEP 3+4 — Préapurement DS tab → Nouveau → fill form → OK → read result
  // ──────────────────────────────────────────────────────────────────────────

  async _fillPreapurementAndRead(iframe, lotInfo, refNumber) {
    const normalizedRefNumber = this._normalizeLotReference(refNumber);

    log.info("Clicking Préapurement DS tab…");
    // Human tab navigator (accept confirm → wait idle → human click → verify the
    // panel is displayed), plain locator click as fallback.
    let tabOk = false;
    try {
      tabOk = await switchDeclarationTab(this.page, "tab3", "Préapurement DS");
    } catch (tabErr) {
      log.warn(`Onglet Préapurement DS — navigation humaine en échec: ${tabErr.message}`);
    }
    if (!tabOk) await iframe.locator("a[href='#mainTab\\:tab3']").click();
    await this.page.waitForTimeout(800);

    // Série: strip leading zeros → plain number (e.g. '0003064' → '3064')
    const serieNum = String(parseInt(lotInfo.serie, 10));

    // Fill the lot fields, verifying each one actually stuck before clicking
    // OK — BADR's panels can render slowly (slow network/AJAX), so a plain
    // fill can silently land on nothing. Retry the whole lot (fresh
    // "Nouveau") up to 3 times rather than clicking OK with blanks.
    const maxAttempts = 3;
    let filled = false;
    let lastFailReason = "";

    for (let attempt = 1; attempt <= maxAttempts && !filled; attempt++) {
      if (attempt > 1) {
        log.warn(
          `Nouvelle tentative ${attempt}/${maxAttempts} (${lastFailReason})`,
        );
      }

      // F5 refused/challenged an earlier XHR of this flow → stop filling the
      // dead form (the guard recovers to Accueil, the caller restarts).
      if (this._f5Hit()) {
        throw new BadrSessionError(
          "F5 abort pendant: preapurement_ds (ligne préapurement)",
        );
      }

      // Click "Nouveau" — unless the lot row is still open from the previous
      // attempt (a failed Type DS leaves the form open and Nouveau hidden, so
      // waiting on it hung for the full 120 s timeout — 27/12 log).
      const nouveauState = await this._clickNouveauIfClosed(iframe);
      log.info(
        nouveauState === "open"
          ? "Préapurement DS — ligne déjà ouverte (Type DS visible) — pas de clic sur Nouveau"
          : "Préapurement DS form opened",
      );

      // Type DS: DS(01) — verify it stuck, or BADR rejects the lot with
      // "E13532: Type DS: Information obligatoire".
      const typeDsOk = await this._selectTypeDs(iframe, "DS(01)");
      if (this._f5Hit()) {
        throw new BadrSessionError(
          "F5 abort pendant: preapurement_ds (Type DS)",
        );
      }
      if (!typeDsOk) {
        lastFailReason = "Type DS non sélectionné";
        continue;
      }

      const fields = [
        { selector: "input[id*='bureauId']", value: lotInfo.bureau, label: "Bureau" },
        { selector: "input[id*='regimeId']", value: lotInfo.regime, label: "Régime" },
        { selector: "input[id*='anneeId']", value: lotInfo.annee, label: "Année" },
        { selector: "input[id*='serieId']", value: serieNum, label: "Série" },
        { selector: "input[id*='cleId']", value: lotInfo.cle, label: "Clé" },
      ];

      let allFilled = true;
      for (const f of fields) {
        const ok = await this._fillAndVerify(iframe, f.selector, f.value, f.label);
        if (!ok) {
          lastFailReason = `champ "${f.label}" vide/non confirmé`;
          allFilled = false;
          break;
        }
      }
      if (!allFilled) continue;

      // Lieu de chargement — autocomplete; type the value from the lot search result
      if (lotInfo.lieuChargement) {
        const lieuInput = iframe.locator(
          "input[id*='lieuChargCmb'][role='textbox']",
        );
        await lieuInput.click();
        await lieuInput.fill("").catch(() => {});
        await lieuInput.pressSequentially(lotInfo.lieuChargement, {
          delay: 60,
        });
        // wait for suggestion and select first match
        const suggPanel = iframe.locator(
          ".ui-autocomplete-panel li.ui-autocomplete-item",
        );
        const hasSugg = await suggPanel
          .first()
          .waitFor({ timeout: 6000 })
          .then(() => true)
          .catch(() => false);
        if (hasSugg) {
          await suggPanel.first().click();
          log.info(`Lieu de chargement selected: ${lotInfo.lieuChargement}`);
        } else {
          log.warn(
            `No autocomplete suggestion for lieu "${lotInfo.lieuChargement}" — leaving typed value`,
          );
        }
        await this.page.waitForTimeout(300);
        const lieuVal = await lieuInput.inputValue().catch(() => "");
        if (!lieuVal.trim()) {
          lastFailReason = "lieu de chargement vide après sélection";
          continue;
        }
      }

      // Référence lot — the MAWB/LTA reference number
      // Field id: mainTab:form3:preapurement_ref_lot
      if (normalizedRefNumber) {
        const refLotInput = iframe.locator(
          "input[id*='preapurement_ref_lot']",
        );
        const refLotExists = await refLotInput
          .count()
          .then((n) => n > 0)
          .catch(() => false);
        if (refLotExists) {
          const refOk = await this._fillAndVerify(
            iframe,
            "input[id*='preapurement_ref_lot']",
            normalizedRefNumber,
            "Référence lot",
          );
          if (!refOk) {
            lastFailReason = `champ "Référence lot" vide/non confirmé`;
            continue;
          }
          log.info(`Référence lot filled: ${normalizedRefNumber}`);
        } else {
          log.warn(
            `Référence lot field not found — skipping (MAWB: ${normalizedRefNumber})`,
          );
        }
      }

      filled = true;
    }

    if (!filled) {
      throw new Error(
        `Préapurement DS: impossible de remplir les champs après ${maxAttempts} tentatives (${lastFailReason}) — abandon (réseau lent ou BADR instable)`,
      );
    }

    // F5 refusal/challenge on any XHR of the filled form (27/12 16:44:
    // lieuChargCmb_INPUT answered by 'Please enable JavaScript') → the OK AJAX
    // would be challenged too and the BlockUI would stay up: abort before OK.
    if (this._f5Hit()) {
      throw new BadrSessionError(
        "F5 abort pendant: preapurement_ds (avant OK)",
      );
    }

    // Click OK
    log.info("Clicking OK to load poids brut…");
    await iframe.locator("button[id*='btnRefPreapOk']").click();
    await this.page.waitForTimeout(2000);
    if (this._f5Hit()) {
      throw new BadrSessionError("F5 abort pendant: preapurement_ds (OK)");
    }

    // Don't let a blank/rejected lot fall through to a confusing "element not
    // found" error — check BADR's error banner first.
    if (await this._checkBadrError()) {
      const errText = await this.page
        .locator("#rapportMsgForm .ui-messages-error")
        .textContent()
        .catch(() => "");
      throw new Error(
        `Préapurement DS: BADR a renvoyé une erreur après clic OK ("${(errText || "").trim() || "message vide"}")`,
      );
    }

    // Read results
    const poidsBrutEl = iframe.locator("#mainTab\\:form3\\:poidLotId");
    const nombreContenantsEl = iframe.locator(
      "#mainTab\\:form3\\:nbrContenantLotId",
    );

    const resultShown = await this._waitVisibleOrF5(poidsBrutEl, TIMEOUT);
    if (!resultShown) {
      if (this._f5Hit()) {
        throw new BadrSessionError(
          "F5 abort pendant: preapurement_ds (résultat poids)",
        );
      }
      throw new Error(
        "Préapurement DS: résultat poids brut non affiché après clic OK (délai dépassé)",
      );
    }

    const poidsBrut = (await poidsBrutEl.textContent()).trim();
    const nombreContenants = (
      await nombreContenantsEl.textContent().catch(() => "")
    ).trim();

    log.info("Préapurement result", { poidsBrut, nombreContenants });
    return { poidsBrut, nombreContenants };
  }

  /**
   * Returns true if BADR's error banner is currently visible.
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
   * Clicks "Nouveau" to open a fresh Préapurement DS form — unless the lot
   * row is already open (Type DS trigger visible = edit mode): a failed
   * attempt leaves the form open and the Nouveau button hidden, so waiting
   * on it would hang until the 120 s timeout. Mirrors
   * badrDumNormalPartiel._clickNouveauIfClosed: bounded 20 s click, tolerated
   * when the form opened anyway.
   * @returns {Promise<"open"|"clicked">}
   */
  async _clickNouveauIfClosed(iframe) {
    const typeDsTrigger = iframe
      .locator("div#mainTab\\:form3\\:typeDsId .ui-selectonemenu-trigger")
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
        "Préapurement DS — clic Nouveau en échec mais le formulaire est ouvert — on continue",
      );
    });
    await this.page.waitForTimeout(500);
    return "clicked";
  }

  /**
   * Selects a PrimeFaces selectonemenu option (Type DS = "DS(01)") and
   * verifies the label actually shows it afterwards. See
   * badrDumNormalPartiel.js's _selectTypeDs for the full rationale (slow
   * BADR AJAX renders can leave Type DS unset, which BADR then rejects with
   * "E13532: Type DS: Information obligatoire").
   *
   * 27/12 (user log + DOM): (1) the selectonemenu container holds a hidden
   * <select> whose <option> texts include "DS(01)" — container.textContent()
   * therefore always contained the label and confirmed a selection that
   * never happened. The rendered state is the .ui-selectonemenu-label text
   * (label#mainTab:form3:typeDsId_label), and the hidden select's value
   * ("01" for DS(01)) as fallback. (2) Hidden/stale panels keep
   * li[data-label='DS(01)'] nodes in the DOM, so .first() could target an
   * invisible duplicate and time out ("Liste Type DS non ouverte") — only
   * visible items count. (3) Trigger click failures are logged instead of
   * being swallowed.
   */
  async _selectTypeDs(iframe, label) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (this._f5Hit()) return false; // dead form after an F5 refusal
      const container = iframe
        .locator("div#mainTab\\:form3\\:typeDsId")
        .first();
      const trigger = container.locator(".ui-selectonemenu-trigger").first();
      // isVisible() ignores its timeout and answers at once — the Type DS
      // panel is still re-rendering right after "Nouveau", so wait for the
      // trigger instead of burning all 3 attempts in <2 s (26/12 log).
      const visible = await trigger
        .waitFor({ state: "visible", timeout: attempt === 1 ? 8000 : 4000 })
        .then(() => true)
        .catch(() => false);
      if (!visible) {
        log.warn(`Type DS trigger non visible (tentative ${attempt}/3)`);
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
          `Type DS trigger clic en échec (tentative ${attempt}/3): ${clickErr}`,
        );
      }
      // PrimeFaces renders the option list in the iframe body; a panel
      // rendered in the top document is accepted too (1 s). Visible only.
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
          `Liste Type DS non ouverte (tentative ${attempt}/3${clickErr ? ` — trigger: ${clickErr}` : ""})`,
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
        `Type DS non confirmé après sélection (tentative ${attempt}/3${itemErr ? ` — ${itemErr}` : ""})`,
      );
      if (itemErr) await trigger.press("Escape").catch(() => {});
      await this.page.waitForTimeout(500);
    }
    return false;
  }

  /**
   * True only when Type DS actually shows `label`: the rendered
   * .ui-selectonemenu-label text, or (fallback) the hidden <select>'s value
   * matching the option code in parentheses ("DS(01)" → "01"). Never reads
   * container.textContent() — the hidden <select> lists every <option>.
   */
  async _typeDsConfirmed(iframe, label) {
    const container = iframe
      .locator("div#mainTab\\:form3\\:typeDsId")
      .first();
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
      .locator("select[id='mainTab\\:form3\\:typeDsId_input']")
      .first()
      .inputValue({ timeout: 3000 })
      .then((v) => String(v || "").trim())
      .catch(() => "");
    return value === code;
  }

  /**
   * Fills a field then reads the value BACK to confirm it actually stuck,
   * retrying a few times. See badrDumNormalPartiel.js's _fillAndVerify for
   * the full rationale (slow BADR AJAX renders can make a plain .fill()
   * silently land on nothing).
   */
  async _fillAndVerify(iframe, selector, value, label) {
    const want = String(value ?? "").trim();
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (this._f5Hit()) {
        throw new BadrSessionError(
          "F5 abort pendant: preapurement_ds (saisie champs)",
        );
      }
      const el = iframe.locator(selector).first();
      // isVisible({timeout}) does not wait (Playwright ignores the timeout):
      // waitFor actually gives slow BADR panels time to render the field.
      const visible = await el
        .waitFor({ state: "visible", timeout: 3000 })
        .then(() => true)
        .catch(() => false);
      if (!visible) {
        log.warn(`Champ "${label}" non visible (tentative ${attempt}/3)`);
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
        `Champ "${label}" non confirmé ("${actual}" ≠ "${want}"), tentative ${attempt}/3`,
      );
      await this.page.waitForTimeout(500);
    }
    return false;
  }

  _normalizeLotReference(lotReference) {
    const ref = String(lotReference || "").trim();
    const match = ref.match(/^(0+)(\d+)(-.+)$/);

    if (!match) return ref;

    const normalizedPrefix = String(parseInt(match[2], 10));
    return `${normalizedPrefix}${match[3]}`;
  }
}

module.exports = BADRPreapurement;
module.exports.BadrSessionError = BadrSessionError;
