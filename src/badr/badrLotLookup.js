"use strict";
/**
 * BADRLotLookup – navigates the BADR left menu to open the
 * "Lot de dédouanement" popup, fills the search form, and returns:
 *
 *   {
 *     declarationRef:  '301-000-2026-0003064-A',
 *     serie:           '0003064',
 *     cle:             'A',
 *     sequenceNum:     '0003064',
 *     lieuChargement:  'ABOU DHABI INT',
 *     rowCount:        1,        // 1 = DS Combiné, 2+ = Partiel (skip)
 *     isPartiel:       false,
 *     isEmpty:         false,    // true → 0 results → email sent
 *   }
 *
 * Menu path: MISE EN DOUANE → Services (#_434) → Recherche par reference (#_435)
 *            → Lot de dédouanement (#_437)  [opens new popup window]
 */

const nodemailer = require("nodemailer");
const config = require("../config/config");
const { createLogger } = require("../utils/logger");
const pacing = require("./badrPacing");
const { acceptBadrDialogs } = require("./tabNav");
const { isF5Error, pageState } = require("./badrF5");

const log = createLogger("BADRLotLookup");

// ── BADR session-error sentinel (same contract as badrDsCombineFinalize) ─────
// Thrown when F5 refused/challenged a request of a lookup step after the
// Accueil recovery ran — the caller retries from Accueil on a fresh state.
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

const FORM = "j_id_1h"; // stable form id on the popup page

class BADRLotLookup {
  /**
   * Search periods, newest first. BADR rejects a period longer than 7 days
   * (E2800009), so each one is at most 7 days: today-6 → today, then
   * today-13 → today-6. A normal run stops at the first that finds a lot; a
   * partiel searches both (its vols can land more than a week apart).
   */
  static searchWindows({ partiel = false, now = new Date() } = {}) {
    const windowDays = Number(process.env.BADR_SEARCH_WINDOW_DAYS || 6);
    const attempts = Number(process.env.BADR_SEARCH_RETRY_ATTEMPTS || 2);
    const shiftDays = Number(
      process.env.BADR_SEARCH_RETRY_SHIFT_DAYS || windowDays,
    );
    const extraDays = Number(
      process.env.BADR_SEARCH_RETRY_START_EXTRA_DAYS || 1,
    );
    const count = partiel ? Math.max(2, attempts) : attempts;
    return Array.from({ length: count }, (_, a) =>
      BADRLotLookup.computeDateRange(
        -a * shiftDays,
        windowDays,
        a === 0 ? 0 : extraDays,
        now,
      ),
    );
  }

  /** Lots from several partiel searches, without the ones seen twice. */
  static mergeLots(lots, lotReference) {
    const seen = new Set();
    const unique = lots.filter((l) => {
      const key = `${l.serie}-${l.cle}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (unique.length === 0) {
      return { isEmpty: true, isPartiel: false, rowCount: 0, lotReference };
    }
    return {
      isEmpty: false,
      isPartiel: unique.length >= 2,
      rowCount: unique.length,
      lotReference,
      partiels: unique,
    };
  }

  /**
   * What a partiel run should do with a searchLot() result:
   * "waiting_manifest" (nothing yet), "lots_found" (2+ lots → continue; the
   * pré-contrôle checks they add up to the manifest) or "single_lot" (one lot
   * over both weeks → it is a DS combinée, not a partiel).
   */
  static classifyPartielResult(result) {
    if (result.isEmpty) return "waiting_manifest";
    if (result.isPartiel) return "lots_found";
    return "single_lot";
  }

  /**
   * Shown only AFTER the pré-contrôle: the single lot already holds every colis
   * of the manifest (otherwise the run waits for the next vol instead).
   * `check` = the Préapurement DS result (totals), optional.
   */
  static singleLotMessage(ref, check = null) {
    const n = (v) => (Number.isFinite(v) ? v : null);
    const nbr = n(check?.totalNbr);
    const exp = n(check?.expectedNbr);
    const detail =
      nbr !== null && exp !== null ? ` (colis du lot ${nbr} = manifeste ${exp})` : "";
    const poids =
      check?.kind === "poids" && n(check?.totalPoids) !== null
        ? ` Attention : poids du lot ${check.totalPoids} kg ≠ manifeste ${check.expectedPoids} kg.`
        : "";
    return `Un seul lot trouvé pour ${ref} et il couvre tout le manifeste${detail} — cette LTA est une DS combinée, pas une LTA partielle. Décochez « Partiel » et relancez.${poids}`;
  }

  /**
   * @param {import('playwright').Page} page – The BADR main page (already logged in)
   * @param {object} [badrConn] – BADRConnection (pacing/F5 watcher, recovery, popups)
   */
  constructor(page, badrConn = null) {
    this.page = page;
    this.badrConn = badrConn;
    this.popupPage = null;
    this._stepStart = undefined;
  }

  // ── Flow-level protections (same rules as badrDsCombineFinalize) ───────────

  /** Popup pages are fresh Pages: pace + humanise them like the main page. */
  _registerPopup(popup) {
    if (!popup) return popup;
    const raw = pacing.unwrap(popup);
    if (this.badrConn && typeof this.badrConn.registerPopup === "function") {
      return this.badrConn.registerPopup(raw);
    }
    const paced = pacing.wrap(raw);
    if (this.badrConn && typeof this.badrConn.watchF5Responses === "function") {
      try {
        this.badrConn.watchF5Responses(raw);
      } catch {
        /* watcher registration is best effort */
      }
    }
    acceptBadrDialogs(raw);
    return paced;
  }

  /**
   * Wait for a popup event, but stop at once when F5 refused the request that
   * was supposed to produce it (spec R14/R15: never wait out the stuck DOM on
   * a refused AJAX call). Throws BadrSessionError → _guardStep recovers.
   */
  async _waitEventOrF5(emitter, event, timeoutMs, sinceMs) {
    const evt = emitter.waitForEvent(event, { timeout: timeoutMs });
    const conn = this.badrConn;
    if (!conn || typeof conn.f5Since !== "function") return evt;
    let settled = false;
    evt.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    const deadline = Date.now() + timeoutMs;
    while (!settled && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      if (conn.f5Since(sinceMs)) {
        throw new BadrSessionError(`F5 abort pendant: attente ${event}`);
      }
    }
    return evt;
  }

  /**
   * Polls a DOM condition with the F5 checks: returns true as soon as
   * `check()` is true, false at timeout; aborts at once on an F5 refusal of
   * the step's requests (never wait out a refused PrimeFaces callback).
   */
  async _pollOrF5(check, label, timeoutMs = 30000) {
    const since = this._stepStart || Date.now();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.badrConn?.f5FuseTripped?.()) this.badrConn.throwIfFuse?.();
      if (this.badrConn?.f5Since?.(since)) {
        throw new BadrSessionError(`F5 abort pendant: ${label}`);
      }
      try {
        if (await check()) return true;
      } catch (e) {
        if (e instanceof BadrSessionError) throw e;
        /* not there yet */
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  }

  /**
   * Wraps a lookup step with the F5 rules (HUMAN_BEHAVIOUR_SPEC §11, R14/R15):
   *  - hard-stop F5 error (fuse / sticky / session / ipblock / login) → persist
   *    the cooldown via noteF5Stop then rethrow (the whole run stops);
   *  - the step throws OR returns while F5 refused/challenged one of its
   *    requests → ONE Accueil recovery (recoverAfterF5), then BadrSessionError;
   *  - plain errors pass through unchanged.
   */
  async _guardStep(label, stepFn) {
    const conn = this.badrConn || null;
    const stepStart = Date.now();
    const f5Hit = () =>
      !!(conn && typeof conn.f5Since === "function" && conn.f5Since(stepStart));
    const abortF5 = async (phase) => {
      log.warn(
        `F5 a refusé la requête ${phase} « ${label} » — abandon de l'étape (récupération Accueil, règles F5)…`,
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
    this._stepStart = stepStart; // poll loops compare conn.f5Since(_stepStart)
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
    // Post-step: an F5 refusal answered the AJAX call of this step → abort.
    if (f5Hit()) await abortF5("après");
    return result;
  }

  // ────────────────────────────────────────────────────────────────────────────
  //  STEP 1 – Open the popup via the left menu
  // ────────────────────────────────────────────────────────────────────────────

  /**
   * Navigate: MISE EN DOUANE → Services → Recherche par reference
   *           → Lot de dédouanement → popup
   */
  async openLotPopup() {
    return this._guardStep("lot_popup", () => this._openLotPopupImpl());
  }

  async _openLotPopupImpl() {
    const page = this.page;
    log.info("Opening Lot de dédouanement popup…");

    // 1a. Ensure MISE EN DOUANE panel is expanded.
    // Most reliable signal: #_150 aria-hidden="false" when expanded, "true" when collapsed.
    // (Checking header classes or visibility is flaky — ui-helper-hidden is present in both states.)
    const isMiseEnDouaneExpanded = () =>
      page
        .locator("#_150")
        .evaluate((el) => el.getAttribute("aria-hidden") === "false")
        .catch(() => false);

    if (!(await isMiseEnDouaneExpanded())) {
      log.info("MISE EN DOUANE collapsed – clicking header to expand…");
      await page
        .locator(".ui-panelmenu-header")
        .filter({ hasText: "MISE EN DOUANE" })
        .locator("a")
        .click();
      // Wait for aria-hidden to flip to "false" — not for visibility (ui-helper-hidden stays)
      await page.waitForFunction(
        () =>
          document.querySelector("#_150")?.getAttribute("aria-hidden") ===
          "false",
        { timeout: 10000 },
      );
      await page.waitForTimeout(300);
    } else {
      log.info("MISE EN DOUANE already expanded");
    }

    // 1b. Ensure Services (#_434) and then Recherche par reference (#_435) are expanded
    //     so that #_437 (Lot de dédouanement) becomes visible
    const lotItem = page.locator("#_437");
    const lotVisible = await lotItem.isVisible().catch(() => false);

    if (!lotVisible) {
      log.info("Services submenu not visible – clicking #_434 to expand…");
      await page.locator("#_434").first().click();
      await page.waitForTimeout(500);

      const lotVisible2 = await page
        .locator("#_437")
        .isVisible()
        .catch(() => false);
      if (!lotVisible2) {
        log.info("Recherche par reference still hidden – clicking #_435…");
        await page.locator("#_435").first().click();
        await page.waitForTimeout(400);
      }
    }

    // 1c. Wait until #_437 is clickable then open popup
    const lotLink = page.locator("#_437").first();
    await lotLink.waitFor({ state: "visible", timeout: 20000 });
    log.info('Clicking "Lot de dédouanement" – waiting for popup window…');

    const openStart = this._stepStart || Date.now();
    const [opened] = await Promise.all([
      this._waitEventOrF5(page.context(), "page", 60000, openStart),
      lotLink.click(),
    ]);

    // Popup pages are fresh Playwright Pages: pace + humanise them like the
    // main page, accept their dialogs and watch F5 answers inside them too.
    const newPage = this._registerPopup(opened);
    newPage.setDefaultTimeout(config.timeout);

    // Real completion signal: the lot-reference input of the search form —
    // never waitForLoadState('networkidle') (never settles on PrimeFaces AJAX
    // pages, spec §13). F5-aware: a refused/challenge popup document is
    // reloaded ONCE (challenge recovery), twice refused → BadrSessionError.
    await newPage.waitForLoadState("domcontentloaded").catch(() => {});
    const formInput = newPage.locator(`#${FORM}\\:j_id_1p`).first();
    let ready = false;
    let reloaded = false;
    for (let round = 0; round < 2 && !ready; round++) {
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        if (this.badrConn?.f5FuseTripped?.()) this.badrConn.throwIfFuse?.();
        if (this._stepStart && this.badrConn?.f5Since?.(this._stepStart)) {
          throw new BadrSessionError("F5 abort pendant: lot_popup_form");
        }
        if (await formInput.isVisible().catch(() => false)) {
          ready = true;
          break;
        }
        const st = await pageState(newPage).catch(() => null);
        if (st && (st.state === "rejected" || st.state === "challenge")) {
          if (reloaded) {
            throw new BadrSessionError(
              "F5: popup Lot toujours refusée après un rechargement",
            );
          }
          reloaded = true;
          log.warn(
            `Popup Lot en état F5 « ${st.state} » – un seul rechargement…`,
          );
          await newPage
            .reload({ waitUntil: "domcontentloaded" })
            .catch(() => {});
          break; // next round
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      if (!ready && round === 0 && !reloaded) {
        // Not an F5 page, just slow: same single-reload fallback as before.
        reloaded = true;
        log.warn("Form input not visible after 30 s – reloading popup page once…");
        await newPage.reload({ waitUntil: "domcontentloaded" });
      }
    }
    if (!ready) {
      throw new Error("Formulaire « Lot de dédouanement » non affiché (popup)");
    }

    this.popupPage = newPage;
    log.info("Lot de dédouanement popup opened and form ready");
    return newPage;
  }

  // ────────────────────────────────────────────────────────────────────────────
  //  STEP 2 – Fill the search form and return parsed results
  // ────────────────────────────────────────────────────────────────────────────

  /**
   * Fill all required fields and submit.
   * @param {string} lotReference – MAWB number, e.g. "607-52839835"
   */
  async searchLot(lotReference, opts = {}) {
    return this._guardStep("lot_search", () =>
      this._searchLotImpl(lotReference, opts),
    );
  }

  async _searchLotImpl(
    lotReference,
    { emailOnEmpty = true, subjectPrefix = null, partiel = false } = {},
  ) {
    const p = this.popupPage;
    const normalizedLotReference = this._normalizeLotReference(lotReference);

    const windows = BADRLotLookup.searchWindows({ partiel });

    // Opérateurs essayés dans l'ordre : RAM d'abord, puis SWIFTAIR en secours
    // si RAM ne donne aucun lot sur toutes les fenêtres de dates.
    const operateurs = [
      { query: "cie national", label: "CIE NATIONALE ROYAL AIR MAROC" },
      { query: "swiftair maroc", label: "SWIFTAIR MAROC" },
    ];

    // ── Champs statiques (indépendants de l'opérateur) — remplis une seule fois ──
    await p.fill(`#${FORM}\\:j_id_1p`, normalizedLotReference);

    // Bureau autocomplete: "301" → CASA/NOUASSER-FRET(301). pressSequentially
    // (not fill) so PrimeFaces keydown handlers fire.
    const bureauInput = p.locator(`#${FORM}\\:burCmbId_INPUT_input`);
    await bureauInput.click();
    await bureauInput.pressSequentially("301", { delay: 100 });
    // Visible suggestion ONLY — the panel keeps hidden items from earlier
    // searches, and .first() alone clicked hidden ones (26/12 incident).
    const bureauItem = p
      .locator(`#${FORM}\\:burCmbId_INPUT_panel li.ui-autocomplete-item`)
      .filter({ visible: true })
      .first();
    const bureauShown = await this._pollOrF5(
      () => bureauItem.isVisible(),
      "lot_bureau_suggestions",
      15000,
    );
    if (!bureauShown) {
      throw new Error("Suggestions bureau non affichées (15 s)");
    }
    await bureauItem.click();
    await p.waitForTimeout(300);
    log.info('Bureau "301" selected');

    // Type de déclaration: DS(01)
    await p.click(`#${FORM}\\:j_id_30 .ui-selectonemenu-trigger`);
    await p.waitForSelector('li[data-label="DS(01)"]', {
      state: "visible",
      timeout: 5000,
    });
    await p.click('li[data-label="DS(01)"]');
    log.info("Type déclaration = DS(01)");

    // Mode de transport: AERIEN(02)
    await p.click(`#${FORM}\\:j_id_36 .ui-selectonemenu-trigger`);
    await p.waitForSelector('li[data-label="AERIEN(02)"]', {
      state: "visible",
      timeout: 5000,
    });
    await p.click('li[data-label="AERIEN(02)"]');
    log.info("Mode transport = AERIEN(02)");

    let lastResult = null;
    // Partiel: lots of EVERY opérateur. A partiel's vols can be split between
    // RAM and SWIFTAIR, so both are always searched (not only when RAM is empty).
    const allPartielLots = [];

    for (let opIdx = 0; opIdx < operateurs.length; opIdx++) {
      const op = operateurs[opIdx];
      const isLastOperateur = opIdx === operateurs.length - 1;

      try {
        await this._selectOperateur(op.query, op.label);
      } catch (e) {
        // Partiel with lots already found under RAM: keep them rather than
        // failing the whole search on the SWIFTAIR fallback.
        if (partiel && allPartielLots.length) {
          log.warn(
            `Opérateur "${op.label}" non sélectionnable (${e.message}) — on garde les lots déjà trouvés`,
          );
          break;
        }
        throw e;
      }
      const partielLots = [];

      for (let attempt = 0; attempt < windows.length; attempt++) {
        const { dateDu, dateAu } = windows[attempt];

        log.info("Filling lot search form", {
          operateur: op.label,
          attempt: attempt + 1,
          retryAttempts: windows.length,
          lotReference,
          normalizedLotReference,
          dateDu,
          dateAu,
        });

        // ── Période voyage: du → au (always update per attempt) ─────────────
        await p.fill(`#${FORM}\\:j_id_1v_input`, dateDu);
        await p.press(`#${FORM}\\:j_id_1v_input`, "Tab");
        await p.fill(`#${FORM}\\:j_id_1z_input`, dateAu);
        await p.press(`#${FORM}\\:j_id_1z_input`, "Tab");

        // ── Submit ───────────────────────────────────────────────────────────
        log.info("Clicking Valider…");
        await p.locator(`#${FORM}\\:confirmButon`).first().click();

        // Wait for PrimeFaces partial update: the result count, or BADR's error
        // banner (e.g. E2800009 period too long), which never shows a count.
        // Polled with the F5 check: a refused Valider AJAX call aborts at once
        // instead of waiting out the 30 s stuck DOM (rules R14/R15).
        const resultSeen = await this._pollOrF5(
          () =>
            p.evaluate(() => {
              const panel = document.getElementById("j_id_1h:resultPanel");
              const err = [
                ...document.querySelectorAll(".ui-messages-error"),
              ].find(
                (e) => e.offsetParent !== null && e.textContent.trim(),
              );
              return (
                (panel &&
                  panel.textContent.includes("Nombre d'enregistrements")) ||
                !!err
              );
            }),
          "lot_search_result",
          30000,
        );
        if (!resultSeen) {
          throw new Error("Résultat de la recherche Lot non affiché (30 s)");
        }
        const badrError = await p
          .locator(".ui-messages-error:visible")
          .first()
          .textContent({ timeout: 500 })
          .catch(() => "");
        if (badrError.trim()) {
          throw new Error(
            `BADR a refusé la recherche (${dateDu} → ${dateAu}) : ${badrError.replace(/\s+/g, " ").trim()}`,
          );
        }
        await p.waitForTimeout(500);

        const isFinalAttempt = attempt === windows.length - 1;
        // Only send the "no result" email on the very last try (last window of
        // the last opérateur) — otherwise we'd email before trying SWIFTAIR.
        lastResult = await this._parseResults(normalizedLotReference, {
          sendNoResultEmail:
            emailOnEmpty &&
            isFinalAttempt &&
            isLastOperateur &&
            partielLots.length === 0 &&
            allPartielLots.length === 0,
          subjectPrefix,
        });

        if (partiel) {
          if (!lastResult.isEmpty) {
            partielLots.push(
              ...(lastResult.partiels || [
                {
                  serie: String(parseInt(lastResult.serie, 10)),
                  cle: lastResult.cle,
                  lieu: lastResult.lieuChargement,
                  ref: normalizedLotReference,
                },
              ]),
            );
          }
          if (!isFinalAttempt) {
            log.info(
              `Partiel — recherche aussi la semaine précédente (${attempt + 2}/${windows.length})…`,
            );
          }
          continue;
        }

        if (!lastResult?.isEmpty) return lastResult;

        if (!isFinalAttempt) {
          log.warn(
            `No result yet — retrying earlier window (attempt ${attempt + 2}/${windows.length})…`,
          );
        }
      }

      if (partiel) {
        allPartielLots.push(...partielLots);
        if (!isLastOperateur) {
          log.info(
            `Partiel — ${partielLots.length} lot(s) sous "${op.label}" — recherche aussi sous "${operateurs[opIdx + 1].label}" (un vol peut y être déclaré)…`,
          );
        } else {
          log.info(`Partiel — ${partielLots.length} lot(s) sous "${op.label}"`);
        }
        continue;
      }

      if (!isLastOperateur) {
        log.warn(
          `Aucun lot pour opérateur "${op.label}" — essai avec "${operateurs[opIdx + 1].label}"…`,
        );
      }
    }

    if (partiel && allPartielLots.length) {
      const merged = BADRLotLookup.mergeLots(
        allPartielLots,
        normalizedLotReference,
      );
      log.info(
        `Partiel — ${merged.rowCount} lot(s) sur les ${windows.length} semaines (${operateurs.map((o) => o.label).join(" + ")})`,
        merged.partiels,
      );
      return merged;
    }

    return lastResult;
  }

  /** Select an opérateur in the lot-search autocomplete (clears any previous value). */
  async _selectOperateur(query, label) {
    const p = this.popupPage;
    const opInput = p.locator(`#${FORM}\\:operateurCmbId_INPUT_input`);
    await opInput.click();
    await opInput.fill(""); // clear any previously selected opérateur
    await opInput.pressSequentially(query, { delay: 80 });
    // Visible suggestion only (the panel keeps hidden items) + F5-aware wait.
    const opItem = p
      .locator(`#${FORM}\\:operateurCmbId_INPUT_panel li.ui-autocomplete-item`)
      .filter({ visible: true })
      .first();
    const opShown = await this._pollOrF5(
      () => opItem.isVisible(),
      "lot_operateur_suggestions",
      15000,
    );
    if (!opShown) {
      throw new Error("Suggestions opérateur non affichées (15 s)");
    }
    await opItem.click();
    await p.waitForTimeout(300);
    log.info(`Opérateur "${label}" selected`);
  }

  // ────────────────────────────────────────────────────────────────────────────
  //  STEP 3 – Parse the result table
  // ────────────────────────────────────────────────────────────────────────────

  async _parseResults(
    lotReference,
    { sendNoResultEmail = true, subjectPrefix = null } = {},
  ) {
    const p = this.popupPage;

    const headerText = await p
      .locator(".ui-datatable-header")
      .textContent()
      .catch(() => "");
    const matchCount = headerText.match(/:\s*(\d+)/);
    const rowCount = matchCount ? parseInt(matchCount[1], 10) : 0;

    log.info(`Search returned ${rowCount} row(s)`);

    // ── 0 results → send email → return empty flag ────────────────────────────
    if (rowCount === 0) {
      if (sendNoResultEmail) {
        log.warn(`No lot found for "${lotReference}" – notifying by email`);
        await this._sendNoResultEmail(lotReference, subjectPrefix);
      } else {
        log.info(
          `No lot found for "${lotReference}" — email deferred until final attempt`,
        );
      }
      return { isEmpty: true, isPartiel: false, rowCount: 0, lotReference };
    }

    // ── 2+ results → DS Partiel → collect all rows ────────────────────────────
    if (rowCount >= 2) {
      log.info(`${rowCount} rows → DS Partiel — collecting all lots`);
      const partiels = [];
      const rows = p.locator("#j_id_1h\\:ListelotdataTable tbody tr");
      const count = await rows.count();
      for (let i = 0; i < count; i++) {
        const cells = rows.nth(i).locator("td");
        const lieu = (
          await cells
            .nth(1)
            .textContent()
            .catch(() => "")
        ).trim();
        const refText = (
          await cells
            .nth(2)
            .locator("a")
            .first()
            .textContent()
            .catch(() => "")
        ).trim();
        const ref = (
          await cells
            .nth(0)
            .textContent()
            .catch(() => "")
        ).trim();
        // Parse "301-000-2026-0005406-X" → serie="5406", cle="X"
        const rParts = refText.split("-");
        const rawSerie = rParts[3] || "";
        const cle = rParts[4] || "";
        const serie = String(parseInt(rawSerie, 10) || rawSerie);
        partiels.push({ serie, cle, lieu, ref });
      }
      log.info("Partiel lots collected", partiels);
      return {
        isEmpty: false,
        isPartiel: true,
        rowCount,
        lotReference,
        partiels,
      };
    }

    // ── 1 result → DS Combiné ─────────────────────────────────────────────────
    const firstRow = p.locator("#j_id_1h\\:ListelotdataTable tbody tr").first();
    const cells = firstRow.locator("td");

    // td[1] = Lieu de (dé)chargement
    const lieuChargement = (await cells.nth(1).textContent()).trim();

    // td[2] = Déclaration link + statut
    const declarationRef = (
      await cells.nth(2).locator("a").first().textContent()
    ).trim();
    const cellText = await cells.nth(2).textContent();
    const statutMatch = cellText.match(/Statut\s*:\s*(\S+)/);
    const statut = statutMatch ? statutMatch[1].trim() : "";

    // Parse "301-000-2026-0003064-A"
    const parts = declarationRef.split("-");
    const bureau = parts[0];
    const regime = parts[1];
    const annee = parts[2];
    const serie = parts[3]; // '0003064'
    const cle = parts[4]; // 'A'

    const result = {
      declarationRef,
      bureau,
      regime,
      annee,
      serie,
      cle,
      sequenceNum: serie,
      lieuChargement,
      statut,
      rowCount: 1,
      isPartiel: false,
      isEmpty: false,
      lotReference,
    };

    log.info("Lot parsed successfully", result);
    return result;
  }

  // ────────────────────────────────────────────────────────────────────────────
  //  Helpers
  // ────────────────────────────────────────────────────────────────────────────

  /** Returns { dateDu, dateAu } as DD/MM/YYYY. dateAu = today, dateDu = today-6. */
  _normalizeLotReference(lotReference) {
    const ref = String(lotReference || "").trim();
    const match = ref.match(/^(0+)(\d+)(-.+)$/);

    if (!match) return ref;

    const normalizedPrefix = String(parseInt(match[2], 10));
    return `${normalizedPrefix}${match[3]}`;
  }

  static computeDateRange(
    endOffsetDays = 0,
    windowDays = 6,
    startExtraDays = 0,
    now = new Date(),
  ) {
    const dateAu = new Date(now);
    dateAu.setDate(now.getDate() + endOffsetDays);

    const dateDu = new Date(dateAu);
    dateDu.setDate(dateAu.getDate() - windowDays - startExtraDays);

    const fmt = (d) => {
      const dd = String(d.getDate()).padStart(2, "0");
      const mm = String(d.getMonth() + 1).padStart(2, "0");
      const yyyy = d.getFullYear();
      return `${dd}/${mm}/${yyyy}`;
    };

    return { dateDu: fmt(dateDu), dateAu: fmt(dateAu) };
  }

  /** Send email notification when no result found ("Pas encore manifest").
   *  `subjectPrefix` (e.g. "3éme acheminement") identifies which acheminement. */
  async _sendNoResultEmail(lotReference, subjectPrefix = null) {
    const { email } = config;
    if (!email.enabled || !email.user || !email.to) {
      log.warn("Email notification skipped (EMAIL_ENABLED not set in .env)");
      return;
    }
    try {
      const transporter = nodemailer.createTransport({
        host: email.host,
        port: email.port,
        secure: email.port === 465,
        auth: { user: email.user, pass: email.pass },
      });

      const today = new Date().toLocaleDateString("fr-FR");
      await transporter.sendMail({
        from: email.from || email.user,
        to: email.to,
        subject: `${subjectPrefix ? `${subjectPrefix} — ` : ""}[BADR] Pas encore manifest – ${lotReference}`,
        text: [
          `Bonjour,`,
          ``,
          `La référence suivante n'a pas encore de séquence disponible dans BADR :`,
          ``,
          `  Référence LTA : ${lotReference}`,
          `  Date de recherche : ${today}`,
          ``,
          `Merci de vérifier manuellement ou de relancer l'automatisation ultérieurement.`,
          ``,
          `-- MedAfrica DS Combinée --`,
        ].join("\n"),
      });
      log.info(`Email notification sent for "${lotReference}"`);
    } catch (err) {
      log.error("Email send failed", { message: err.message });
    }
  }

  /** Close the popup page. */
  async close() {
    if (this.popupPage && !this.popupPage.isClosed()) {
      await this.popupPage.close();
      this.popupPage = null;
    }
  }
}

module.exports = BADRLotLookup;
module.exports.BadrSessionError = BadrSessionError;
