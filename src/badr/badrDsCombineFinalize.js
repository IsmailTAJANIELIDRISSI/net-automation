const { createLogger } = require("../utils/logger");
const pacing = require("./badrPacing");
const config = require("../config/config");
const path = require("path");
const fs = require("fs");
const os = require("os");

const log = createLogger("BADRDsCombineFinalize");

/** Retry n (1-based) of a BADR request → wait ≈30 s, 2 min, 5 min first. */
async function backoff(page, attempt, what) {
  const ms = pacing.backoffMs(attempt);
  log.warn(`${what} — nouvel essai dans ${Math.round(ms / 1000)} s`);
  await pacing.unwrap(page).waitForTimeout(ms);
}

class BADRDsCombineFinalize {
  constructor(page, tempDownloadDir, badrConn = null) {
    this.page = page;
    // Useful if we need an explicit path to save the PDF
    this.tempDownloadDir = tempDownloadDir;
    // Optional BADRConnection reference — used to reconnect if popup fails
    this.badrConn = badrConn;
  }

  /**
   * Finalize the procedure by:
   * 1. Downloading the Autorisation d'Entree PDF
   * 2. Declaring Scelles
   */
  /**
   * DS série as shown in Portnet's "Référence DS" after acceptance: the part
   * after "3010002026" — série padded to 7 digits + clé.
   * ("8511", "X") or ("8511X") → "0008511X". Returns "" when nothing usable.
   */
  static formatDsSerie(serie, cle) {
    let s = String(serie ?? "").trim();
    let c = String(cle ?? "").trim();
    if (!c) {
      const m = s.match(/^(\d+)\s*([A-Za-z])$/); // whole badrRef "8511X"
      if (m) [, s, c] = m;
    }
    const digits = s.replace(/\D/g, "");
    if (!digits || !/^[A-Za-z]$/.test(c)) return "";
    return `${digits.padStart(7, "0")}${c.toUpperCase()}`;
  }

  // DS_[rank]_acheminement_entree_marchandise_[lotReference]_[dsSerie].pdf
  static pdfFileName({ suggested, ltaRank, lotReference, dsSerie }) {
    const tail = dsSerie ? `_${dsSerie}` : "";
    if (ltaRank && lotReference) {
      return `DS_${ltaRank}_acheminement_entree_marchandise_${lotReference}${tail}.pdf`;
    }
    const base = String(suggested || "DS_acheminement_entree_marchandise.pdf");
    return base.replace(/(\.pdf)?$/i, `${tail}.pdf`);
  }

  async processFinalization(
    bureau,
    regime,
    serie,
    cle,
    scelle1,
    scelle2,
    ltaRank = "",
    lotReference = "",
  ) {
    const annee = new Date().getFullYear().toString();

    // PHASE 1: PDF Download
    const pdfPath = await this.downloadAutorisationEntree(
      bureau,
      regime,
      annee,
      serie,
      cle,
      ltaRank,
      lotReference,
    );

    // Simulate Emailing (will be implemented later)
    log.info(`Ready to email PDF from ${pdfPath} (Mailing feature pending...)`);

    // PHASE 2: Declare Scelles
    await this.declarerScelles(
      bureau,
      regime,
      annee,
      serie,
      cle,
      scelle1,
      scelle2,
    );

    return pdfPath;
  }

  // 1. Download Autorisation d'Entree
  async downloadAutorisationEntree(
    bureau,
    regime,
    annee,
    serie,
    cle,
    ltaRank = "",
    lotReference = "",
  ) {
    log.info(`Navigating to MISE EN DOUANE -> Déclaration to find the DS...`);
    const page = this.page;

    const expandMenuNode = async (anchorLocator, label) => {
      const nestedList = anchorLocator.locator(
        "xpath=following-sibling::ul[1]",
      );
      const isExpanded = await nestedList
        .evaluate((el) => window.getComputedStyle(el).display !== "none")
        .catch(() => false);

      if (!isExpanded) {
        log.info(`${label} collapsed – clicking to expand…`);
        await anchorLocator.click();
        await page.waitForTimeout(400);
      }
    };

    // Expand MISE EN DOUANE if collapsed.
    // Reliable signal: h3 has 'ui-state-active' when expanded, not when collapsed.
    const miseEnDouaneHeader = page
      .locator(".ui-panelmenu-header")
      .filter({ hasText: "MISE EN DOUANE" });
    const isMiseExpanded = await miseEnDouaneHeader
      .evaluate((el) => el.classList.contains("ui-state-active"))
      .catch(() => false);
    if (!isMiseExpanded) {
      log.info("MISE EN DOUANE collapsed – clicking header to expand…");
      await miseEnDouaneHeader.locator("a").click();
      await page.waitForSelector("#_150", { state: "visible", timeout: 10000 });
      await page.waitForTimeout(500);
    } else {
      log.info("MISE EN DOUANE already expanded");
    }

    // Expand Services -> Recherche par reference before clicking Déclaration
    const servicesLink = page.locator("a#_434").first();
    await servicesLink.waitFor({ state: "visible", timeout: 10000 });
    await expandMenuNode(servicesLink, "Services");

    const searchByRefLink = page.locator("a#_435").first();
    await searchByRefLink.waitFor({ state: "visible", timeout: 10000 });
    await expandMenuNode(searchByRefLink, "Recherche par reference");

    // Then click Déclaration
    const declarationLink = page
      .locator('a#_436, a[href*="med_rech_ref_dec.xhtml"]')
      .first();

    // Wait for the link to be visible + settle time for BADR menu animation
    await declarationLink.waitFor({ state: "visible", timeout: 10000 });
    await page.waitForTimeout(800);

    // Retry popup up to 3× with 20s each — avoids the outer 120s timeout on transient BADR UI flakiness
    let popup = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        [popup] = await Promise.all([
          page.waitForEvent("popup", { timeout: 20000 }),
          declarationLink.click(),
        ]);
        break;
      } catch {
        log.warn(
          `Déclaration popup attempt ${attempt}/3 failed`,
        );
        if (attempt < 3) await backoff(page, attempt, "Popup Déclaration");
      }
    }
    if (!popup) {
      // Popup never opened — BADR tab may have gone stale. Reconnect before outer retry.
      if (this.badrConn) {
        log.warn(
          "Déclaration popup failed — attempting BADR session reconnect…",
        );
        try {
          await this.badrConn.navigateToAccueil();
          log.info(
            "BADR session soft-reconnect (navigateToAccueil) succeeded.",
          );
        } catch {
          log.warn("navigateToAccueil failed — doing full BADR re-login…");
          await this.badrConn.navigateAndLogin();
          await this.badrConn.navigateToAccueil();
          log.info("BADR session full re-login succeeded.");
        }
        this.page = this.badrConn.page; // update page ref for subsequent steps
      }
      throw new Error(
        "Déclaration popup failed to open after 3 attempts (BADR reconnected — will retry)",
      );
    }

    // A popup page is a fresh Playwright Page — it does NOT inherit
    // setDefaultTimeout(config.timeout) from `this.page`; without this it silently
    // falls back to Playwright's built-in 30s default, which is too short for a
    // slow BADR server-side render (see the download retry below).
    popup.setDefaultTimeout(config.timeout);
    await popup.waitForLoadState("domcontentloaded");
    log.info("Opened Déclaration search popup.");

    // Fill form in popup
    await popup.locator("input#form\\:medRechRefdecId_bureauId").fill(bureau);
    await popup.locator("input#form\\:medRechRefdecId_regimeId").fill(regime);
    await popup.locator("input#form\\:medRechRefdecId_anneeId").fill(annee);
    await popup.locator("input#form\\:medRechRefdecId_serieId").fill(serie);
    await popup.locator("input#form\\:medRechRefdecId_cleId").fill(cle);

    // Click Valider
    await popup.locator("button#form\\:btnConfirmer").click();

    // Wait for table to update.
    await popup.waitForSelector("div#form\\:ListelotdataTable", {
      state: "visible",
      timeout: 15000,
    });
    await popup.waitForTimeout(2000); // let animations settle

    log.info("Searching for MED AFRICA LOGISTICS row...");

    // We want to find the row with "MED AFRICA LOGISTICS" AND "DS MEAD combinee (AERIEN)"
    const tableBody = popup.locator("tbody#form\\:ListelotdataTable_data");
    const rows = tableBody.locator("tr.ui-widget-content");
    const count = await rows.count();

    let targetRow = null;
    let targetLink = null;

    for (let i = 0; i < count; i++) {
      const rowText = await rows.nth(i).innerText();
      if (
        rowText.includes("MED AFRICA LOGISTICS") &&
        rowText.includes("DS MEAD combinee")
      ) {
        targetRow = rows.nth(i);
        // find the link containing our ref
        targetLink = targetRow.locator("a.ui-commandlink").first();
        break;
      }
    }

    if (!targetLink) {
      log.error(
        "Could not find MED AFRICA LOGISTICS - DS MEAD combinee in the table.",
      );
      throw new Error("Row not found in Déclaration list for given reference");
    }

    log.info("Row found! Clicking declaration link...");

    // Click the link triggers another popup?
    // "what we do hereif we found this we click on the link ... to go to the declaration so when clicking a new popup appear"
    const [detailPopup] = await Promise.all([
      popup.waitForEvent("popup"),
      targetLink.click(),
    ]);

    detailPopup.setDefaultTimeout(config.timeout); // see popup.setDefaultTimeout above
    await detailPopup.waitForLoadState("domcontentloaded");
    await detailPopup.waitForTimeout(2000);
    log.info("Opened Declaration détail popup.");

    // Expand Consultations with retry logic for render issues
    log.info("Expanding Consultations with retry logic...");
    const consultationsLink = detailPopup.locator(
      'a[tabindex="-1"]:has-text("Consultations")',
    );

    const imprimerButton = detailPopup.locator(
      "a#imprimerDSMeadCombineeAutorisationEntreeMarchandise",
    );

    let imprimerVisible = await imprimerButton.isVisible().catch(() => false);
    let retries = 0;
    const maxRetries = 3;

    while (!imprimerVisible && retries < maxRetries) {
      log.info(
        `Imprimer button not visible (retry ${retries + 1}/${maxRetries}). Expanding Consultations...`,
      );

      if (await consultationsLink.isVisible()) {
        await consultationsLink.click();
        await detailPopup.waitForTimeout(600);
      }

      imprimerVisible = await imprimerButton.isVisible().catch(() => false);
      retries++;
    }

    if (!imprimerVisible) {
      log.warn(
        "Imprimer button not found after retries. Attempting direct click anyway...",
      );
    }

    // Now click 'Imprimer autorisation entrée marchandise' and handle download.
    // Retry a few times with a generous per-attempt timeout: BADR occasionally
    // takes a while to render the PDF server-side, or a click gets swallowed by a
    // PrimeFaces redraw. Re-clicking is safe — it just re-triggers the same print,
    // no declaration state changes.
    log.info(
      "Clicking 'Imprimer autorisation entrée marchandise' and intercepting download...",
    );
    const DOWNLOAD_TIMEOUT_MS = 90_000;
    const MAX_DOWNLOAD_ATTEMPTS = 3;
    let download = null;
    for (let attempt = 1; attempt <= MAX_DOWNLOAD_ATTEMPTS; attempt++) {
      try {
        [download] = await Promise.all([
          detailPopup.waitForEvent("download", { timeout: DOWNLOAD_TIMEOUT_MS }),
          imprimerButton.click(),
        ]);
        break;
      } catch (err) {
        if (attempt >= MAX_DOWNLOAD_ATTEMPTS) throw err;
        log.warn(
          `Téléchargement non reçu (tentative ${attempt}/${MAX_DOWNLOAD_ATTEMPTS}): ${err.message} — nouvel essai…`,
        );
        await backoff(detailPopup, attempt, "Téléchargement de l'autorisation");
      }
    }

    // Rename PDF with LTA rank, lot reference and the DS série Portnet gave on
    // acceptance (e.g. "0008511X").
    const pdfFileName = BADRDsCombineFinalize.pdfFileName({
      suggested: download.suggestedFilename(), // "DS_acheminement_entree_marchdandise.pdf"
      ltaRank,
      lotReference,
      dsSerie: BADRDsCombineFinalize.formatDsSerie(serie, cle),
    });
    log.info(`PDF name: ${pdfFileName}`);

    const downloadPath = this.tempDownloadDir
      ? path.join(this.tempDownloadDir, pdfFileName)
      : path.join(__dirname, "..", "..", "temp", pdfFileName);

    // ensure dir exists
    const dir = path.dirname(downloadPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    await download.saveAs(downloadPath);
    log.info(`PDF successfully saved to ${downloadPath}`);

    // Also save to system Downloads folder
    const systemDownloadsDir = path.join(os.homedir(), "Downloads");
    if (!fs.existsSync(systemDownloadsDir)) {
      fs.mkdirSync(systemDownloadsDir, { recursive: true });
    }
    const systemDownloadPath = path.join(systemDownloadsDir, pdfFileName);
    fs.copyFileSync(downloadPath, systemDownloadPath);
    log.info(`PDF also saved to system Downloads: ${systemDownloadPath}`);

    // Close popups
    await detailPopup.close().catch(() => {});
    await popup.close().catch(() => {});

    return downloadPath;
  }

  // 2. Declare Scelles
  async declarerScelles(bureau, regime, annee, serie, cle, scelle1, scelle2) {
    const page = this.page;
    if (!scelle1 || !scelle2) {
      log.warn(
        "Scellé 1 or Scellé 2 is missing. Skipping Scellés declaration.",
      );
      return;
    }

    log.info("Restarting with DEDOUANEMENT to declare Scellés...");

    // Go back to main BADR window
    await page.bringToFront();

    // Expand DEDOUANEMENT → DS MEAD COMBINEE → Déclarer scellés, with retry on
    // hidden-element timeouts (PrimeFaces menu can render items as hidden after
    // a previous popup closes). On failure, refresh Accueil and re-expand.
    const MAX_MENU_RETRIES = 3;
    for (let menuAttempt = 1; menuAttempt <= MAX_MENU_RETRIES; menuAttempt++) {
      try {
        // Expand "DEDOUANEMENT"
        const dedouanementPanel = page.locator(
          'h3.ui-panelmenu-header:has-text("DEDOUANEMENT")',
        );
        const isExpanded =
          (await dedouanementPanel.getAttribute("aria-expanded")) === "true";
        if (!isExpanded) {
          log.info("Clicking DEDOUANEMENT to expand...");
          await dedouanementPanel.click();
          await page.waitForTimeout(700);
        }

        // Expand "DS MEAD COMBINEE"
        log.info("Expanding DS MEAD COMBINEE...");
        const dsMeadCombineeNode = page
          .locator(
            'a#_205151, a.ui-menuitem-link:has(span.ui-menuitem-text:text-is("DS MEAD COMBINEE"))',
          )
          .first();
        await dsMeadCombineeNode.waitFor({ state: "visible", timeout: 15000 });
        await dsMeadCombineeNode.click();
        await page.waitForTimeout(700);

        // Click "Déclarer scellés DS MEAD combinée"
        log.info("Clicking Déclarer scellés...");
        const declarerLink = page
          .locator(
            'a#_12251, a[title*="codeFonctionnalite=cf12251"], a[href*="dsMeadCombineeScelle.xhtml"]',
          )
          .first();
        await declarerLink.waitFor({ state: "visible", timeout: 15000 });
        await declarerLink.click();

        break; // menu navigation succeeded — exit retry loop
      } catch (menuErr) {
        if (menuAttempt >= MAX_MENU_RETRIES) throw menuErr;
        log.warn(
          `DEDOUANEMENT menu stuck (attempt ${menuAttempt}/${MAX_MENU_RETRIES}): ${menuErr.message}. Refreshing BADR Accueil and retrying...`,
        );
        await backoff(page, menuAttempt, "Menu DEDOUANEMENT");
        if (this.badrConn) {
          await this.badrConn.navigateToAccueil();
        } else {
          await page.reload({ waitUntil: "networkidle" });
          await page.waitForTimeout(2000);
        }
      }
    }

    await this._fillScellesForm(
      page,
      bureau,
      regime,
      annee,
      serie,
      cle,
      scelle1,
      scelle2,
    );
  }

  // 3. Declare Scellés for DUM Normale Partiel
  //    Path: DEDOUANEMENT → Déclarer scellés  (a#_1225)
  //    instead of: DEDOUANEMENT → DS MEAD COMBINEE → Déclarer scellés DS MEAD combinée
  async declarerScellesPartiel(bureau, regime, serie, cle, scelle1, scelle2) {
    const page = this.page;
    const annee = new Date().getFullYear().toString();

    if (!scelle1 || !scelle2) {
      log.warn(
        "Scellé 1 or Scellé 2 is missing. Skipping Scellés declaration (partiel).",
      );
      return;
    }

    log.info("Declaring Scellés for DUM Normale Partiel…");
    await page.bringToFront();

    const MAX_MENU_RETRIES = 3;
    for (let menuAttempt = 1; menuAttempt <= MAX_MENU_RETRIES; menuAttempt++) {
      try {
        // Expand "DEDOUANEMENT"
        const dedouanementPanel = page.locator(
          'h3.ui-panelmenu-header:has-text("DEDOUANEMENT")',
        );
        const isExpanded =
          (await dedouanementPanel.getAttribute("aria-expanded")) === "true";
        if (!isExpanded) {
          log.info("Clicking DEDOUANEMENT to expand…");
          await dedouanementPanel.click();
          await page.waitForTimeout(700);
        }

        // Click "Déclarer scellés" directly — id=_1225, cf1225
        // (NOT the DS MEAD COMBINEE child which is _12251 / cf12251)
        log.info("Clicking Déclarer scellés (partiel)…");
        const declarerLink = page
          .locator(
            'a#_1225, a[title*="codeFonctionnalite=cf1225"]:not([title*="cf12251"])',
          )
          .first();
        await declarerLink.waitFor({ state: "visible", timeout: 15000 });
        await declarerLink.click();

        break;
      } catch (menuErr) {
        if (menuAttempt >= MAX_MENU_RETRIES) throw menuErr;
        log.warn(
          `DEDOUANEMENT menu stuck (attempt ${menuAttempt}/${MAX_MENU_RETRIES}): ${menuErr.message}. Refreshing BADR Accueil and retrying…`,
        );
        await backoff(page, menuAttempt, "Menu DEDOUANEMENT");
        if (this.badrConn) {
          await this.badrConn.navigateToAccueil();
        } else {
          await page.reload({ waitUntil: "networkidle" });
          await page.waitForTimeout(2000);
        }
      }
    }

    await this._fillScellesForm(
      page,
      bureau,
      regime,
      annee,
      serie,
      cle,
      scelle1,
      scelle2,
    );
  }

  // ── Fetch & print the REGISTERED (signed) DUM PDF ────────────────────────────
  // DEDOUANEMENT → Services → "Rechercher par référence" (popup) → fill
  // bureau/régime/année/série/clé + tick "Déclaration enregistrée" → Valider →
  // IMPRIMER → capture the download. Returns the saved path.
  //
  // Used AFTER the operator signs the DUM manually: the PDF saved during the run
  // is only provisional (pre-signature); this pulls the real registered document
  // for the email.
  async printRegisteredDumByRef(
    bureau,
    regime,
    annee,
    serie,
    cle,
    { saveDir, saveName },
  ) {
    const page = this.page;
    log.info(
      `Impression du DUM enregistré par référence: ${bureau}/${regime}/${annee}/${serie}/${cle}`,
    );
    await page.bringToFront();

    // Expand DEDOUANEMENT → Services, then open the "Rechercher par référence"
    // window (retry-refreshing Accueil if the PrimeFaces menu is stuck).
    let popup = null;
    const MAX_MENU_RETRIES = 3;
    for (let attempt = 1; attempt <= MAX_MENU_RETRIES; attempt++) {
      try {
        const dedPanel = page.locator(
          'h3.ui-panelmenu-header:has-text("DEDOUANEMENT")',
        );
        const dedExpanded =
          (await dedPanel.getAttribute("aria-expanded")) === "true";
        if (!dedExpanded) {
          await dedPanel.click();
          await page.waitForTimeout(700);
        }

        // "Services" is a nested parent menu (id _2051) — expand if its sub-list
        // is hidden.
        const servicesLink = page.locator("a#_2051").first();
        await servicesLink.waitFor({ state: "visible", timeout: 15000 });
        const nested = servicesLink.locator("xpath=following-sibling::ul[1]");
        const svcOpen = await nested
          .evaluate((el) => window.getComputedStyle(el).display !== "none")
          .catch(() => false);
        if (!svcOpen) {
          await servicesLink.click();
          await page.waitForTimeout(500);
        }

        // "Rechercher par référence" (id _2052 / cf2052) opens a new window.
        const rechLink = page
          .locator('a#_2052, a[title*="codeFonctionnalite=cf2052"]')
          .first();
        await rechLink.waitFor({ state: "visible", timeout: 15000 });
        [popup] = await Promise.all([
          page.waitForEvent("popup", { timeout: 20000 }),
          rechLink.click(),
        ]);
        break;
      } catch (menuErr) {
        if (attempt >= MAX_MENU_RETRIES) throw menuErr;
        log.warn(
          `Menu "Rechercher par référence" bloqué (tentative ${attempt}/${MAX_MENU_RETRIES}): ${menuErr.message} — rafraîchissement Accueil…`,
        );
        await backoff(page, attempt, "Menu Rechercher par référence");
        if (this.badrConn) {
          await this.badrConn.navigateToAccueil();
          this.page = this.badrConn.page;
        }
      }
    }
    if (!popup) throw new Error("Popup 'Rechercher par référence' non ouverte");
    popup.setDefaultTimeout(config.timeout); // see the other popup.setDefaultTimeout above
    await popup.waitForLoadState("domcontentloaded");
    log.info("Popup 'Rechercher par référence' ouverte.");

    // Fill the reference search form (fixed bureau/régime; année/série/clé vary).
    await popup.locator("input#rootForm\\:_bureauId").fill(bureau);
    await popup.locator("input#rootForm\\:_regimeId").fill(regime);
    await popup.locator("input#rootForm\\:_anneeId").fill(annee);
    await popup.locator("input#rootForm\\:_serieId").fill(serie);
    await popup.locator("input#rootForm\\:_cleId").fill(cle);

    // Tick "Déclaration enregistrée" (PrimeFaces styled checkbox → click the box).
    const chkInput = popup.locator("#rootForm\\:selectcheckbxDecEnreg_input");
    const alreadyChecked = await chkInput.isChecked().catch(() => false);
    if (!alreadyChecked) {
      await popup
        .locator("#rootForm\\:selectcheckbxDecEnreg .ui-chkbox-box")
        .click();
      await popup.waitForTimeout(300);
    }

    // Valider → BADR opens the registered declaration in the popup.
    await popup.locator("button#rootForm\\:btnConfirmer").click();
    await popup.waitForTimeout(2000);

    // Find IMPRIMER (may render inside an iframe of the popup).
    const findImprimer = async (timeout = 30000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        for (const ctx of [popup, ...popup.frames()]) {
          const btn = ctx
            .locator("a#secure_imprimer, a[id='secure_imprimer']")
            .first();
          if (await btn.isVisible().catch(() => false)) return btn;
        }
        await popup.waitForTimeout(300);
      }
      throw new Error("Bouton IMPRIMER introuvable sur la déclaration");
    };
    const printBtn = await findImprimer();

    log.info("Impression de la déclaration enregistrée…");
    const [download] = await Promise.all([
      popup.waitForEvent("download", { timeout: 60000 }),
      printBtn.click(),
    ]);

    const destPath = path.join(saveDir, `${saveName}.pdf`);
    await download.saveAs(destPath);
    log.info(`DUM enregistré (signé) sauvegardé: ${destPath}`);

    // Copy to system Downloads too (non-fatal).
    try {
      const dlDir = path.join(os.homedir(), "Downloads");
      if (!fs.existsSync(dlDir)) fs.mkdirSync(dlDir, { recursive: true });
      fs.copyFileSync(destPath, path.join(dlDir, `${saveName}.pdf`));
    } catch (e) {
      log.warn(`Copie vers Downloads échouée: ${e.message}`);
    }

    await popup.close().catch(() => {});
    await page.bringToFront().catch(() => {});
    return destPath;
  }

  // ── Shared form-filling used by both declarerScelles and declarerScellesPartiel ──
  async _fillScellesForm(
    page,
    bureau,
    regime,
    annee,
    serie,
    cle,
    scelle1,
    scelle2,
  ) {
    const resolveVisibleLocator = async (
      contexts,
      selectors,
      timeoutMs = 20000,
    ) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        for (const ctx of contexts) {
          for (const selector of selectors) {
            const candidate = ctx.locator(selector).first();
            const visible = await candidate.isVisible().catch(() => false);
            if (visible) {
              return { ctx, locator: candidate, selector };
            }
          }
        }
        await page.waitForTimeout(300);
      }

      throw new Error(
        `Scellés form not visible after clicking Déclarer scellés. Tried selectors: ${selectors.join(", ")}`,
      );
    };

    const contexts = [page, ...page.frames()];

    // Wait for form to load (main page or iframe, flexible IDs)
    const bureauField = await resolveVisibleLocator(contexts, [
      "input#rootForm\\:_bureauId",
      "input[id$=':_bureauId']",
      "input[id$=':bureauId']",
    ]);
    const formCtx = bureauField.ctx;

    // Fill search criteria
    await bureauField.locator.fill(bureau);
    await formCtx
      .locator(
        "input#rootForm\\:_regimeId, input[id$=':_regimeId'], input[id$=':regimeId']",
      )
      .first()
      .fill(regime);
    await formCtx
      .locator(
        "input#rootForm\\:_anneeId, input[id$=':_anneeId'], input[id$=':anneeId']",
      )
      .first()
      .fill(annee);
    await formCtx
      .locator(
        "input#rootForm\\:_serieId, input[id$=':_serieId'], input[id$=':serieId']",
      )
      .first()
      .fill(serie);
    await formCtx
      .locator(
        "input#rootForm\\:_cleId, input[id$=':_cleId'], input[id$=':cleId']",
      )
      .first()
      .fill(cle);

    log.info("Validating reference...");
    await formCtx
      .locator("button#rootForm\\:btnConfirmer, button[id$=':btnConfirmer']")
      .first()
      .click();

    // Wait for the Scellés section to appear (wait for #eciMain\:scelle1)
    await resolveVisibleLocator(
      [formCtx, page, ...page.frames()],
      ["input#eciMain\\:scelle1", "input[id$=':scelle1']"],
    );
    await page.waitForTimeout(1000);

    log.info("Scellés input form ready. Filling numeric data...");

    // Calculate prince number. "06+07" (last two digits)
    const p1 = scelle1.slice(-2);
    const p2 = scelle2.slice(-2);
    const princeStr = `${p1}-${p2}`;

    // Fill "Numéro Pince" and "Nombre de Scellés".
    // BADR markup uses <td> text cells (not <label>), with dynamic input ids.
    const pinceInputLocator = formCtx
      .locator(
        'xpath=//tr[td[contains(normalize-space(.),"Numéro Pince")]]/td[contains(normalize-space(.),"Numéro Pince")]/following-sibling::td[1]//input[@type="text"]',
      )
      .first();
    await pinceInputLocator.waitFor({ state: "visible", timeout: 15000 });
    await pinceInputLocator.fill(princeStr);

    const nombreInputLocator = formCtx
      .locator(
        'xpath=//tr[td[contains(normalize-space(.),"Nombre de Scellés")]]/td[contains(normalize-space(.),"Nombre de Scellés")]/following-sibling::td[1]//input[@type="text"]',
      )
      .first();
    await nombreInputLocator.waitFor({ state: "visible", timeout: 15000 });
    await nombreInputLocator.fill("2");

    // Count the scellés currently in the result list.
    const listOptionCount = () =>
      formCtx
        .locator(
          "#eciMain\\:listPinces1_input option, select[id$=':listPinces1_input'] option",
        )
        .count();

    // Add one scellé and WAIT for the list to actually grow before continuing.
    // PrimeFaces re-renders the whole panel after every "+" click, so fixed
    // timeouts race the AJAX refresh and can silently drop the 2nd entry. We
    // poll the list count and retry the add if it didn't register.
    const addScelle = async (value, expectedCount) => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const field = formCtx
          .locator("input#eciMain\\:scelle1, input[id$=':scelle1']")
          .first();
        await field.waitFor({ state: "visible", timeout: 15000 });
        await field.fill("");
        await field.fill(value);
        await formCtx
          .locator(
            "button#eciMain\\:btn_add_pince1, button[id$=':btn_add_pince1']",
          )
          .first()
          .click();

        // Wait up to 8 s for the list to reach the expected size.
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          if ((await listOptionCount()) >= expectedCount) return;
          await page.waitForTimeout(250);
        }
        log.warn(
          `Scellé "${value}" non ajouté à la liste (tentative ${attempt}/3) — réessai...`,
        );
      }
      throw new Error(
        `Impossible d'ajouter le scellé "${value}" à la liste après 3 tentatives.`,
      );
    };

    log.info(`Adding Scellé 1: ${scelle1}`);
    await addScelle(scelle1, 1);
    log.info(`Adding Scellé 2: ${scelle2}`);
    await addScelle(scelle2, 2);

    // Set "Nombre de Scellés" to the ACTUAL list size after both adds, so the
    // value the form validates against always matches the list (avoids the
    // "nombre de scellés saisis ne correspond pas" error).
    const listCount = await listOptionCount();
    await formCtx
      .locator(
        'xpath=//tr[td[contains(normalize-space(.),"Nombre de Scellés")]]/td[contains(normalize-space(.),"Nombre de Scellés")]/following-sibling::td[1]//input[@type="text"]',
      )
      .first()
      .fill(String(listCount));

    if (listCount !== 2) {
      log.warn(
        `Expected 2 scelles in list, found ${listCount}. Ensure they were not duplicates or rejected.`,
      );
    }

    log.info("Clicking final CONFIRMER for Scellés...");
    // A tag with id="secure_10", fallback to text if id is dynamic
    const btnConfirmer = formCtx
      .locator('a#secure_10, a:has-text("Confirmer")')
      .first();
    await btnConfirmer.click();

    // Check for success message
    await formCtx
      .waitForSelector("#form1\\:messages", {
        state: "visible",
        timeout: 20000,
      })
      .catch(() => log.warn("Timeout waiting for message box."));

    const msgBlock = await formCtx
      .locator("#form1\\:messages")
      .innerText()
      .catch(() => "");
    if (msgBlock.includes("Opération effectuée avec succès")) {
      log.info("SUCCESS: Opération effectuée avec succès (Scellés declared)!");
    } else {
      log.error(
        `Possible error in Scellés declaration. Message Box Text:\n${msgBlock}`,
      );
      throw new Error("Scellés declaration failed. Check log.");
    }

    // Cleanup: close any remaining popups from the scellés form
    const allPages = page.context().pages();
    for (const p of allPages) {
      if (p !== page && !p.isClosed()) {
        log.info("Closing scellés form popup after finalization");
        await p.close().catch(() => {});
      }
    }

    // Bring main page back to front and stabilize
    await page.bringToFront().catch(() => {});
    await page.waitForTimeout(500);
  } // end _fillScellesForm
}

module.exports = BADRDsCombineFinalize;
