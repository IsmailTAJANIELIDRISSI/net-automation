# PROGRESS.md — Change Log

_Append-only. Each entry = problem solved + decision made + files changed._
_Format: `## YYYY-MM-DD — <title>`_

---

## 2026-12-30 — Alerte F5/BADR : chaque email nomme l'application (« Portnet app »)

**Demande (utilisateur, 30/12) :** « when alert is sent please mention "Portnet app" because i have more apps and each one has this notf » — plusieurs applications envoient ces alertes, il faut savoir laquelle a écrit.

**Décision / réalisation :**
- `src/badr/badrF5Alert.js` : `appName()` (config.f5.alertApp, défaut « Portnet app ») ; **sujet** préfixé `[Portnet app] BADR F5 …` (tous types : refus, récupération, arrêt, rejet BADR) ; **corps** : ligne `Application : Portnet app` en tête, phrase « L'application Portnet app a rencontré… » et pied de page `-- MedAfrica — Portnet app — automatisation BADR --`. Export `APP_NAME_DEFAULT` / `appName()`.
- `src/config/config.js` : `f5.alertApp` (défaut « Portnet app », surcharge `BADR_F5_ALERT_APP=<nom>` pour une autre app).
- `.env.example` : option `BADR_F5_ALERT_APP` documentée.
- Tests : `test/badrF5Alert.test.js` (+1 test : préfixe sujet + ligne corps + surcharge config ; sujets existants mis à jour) → `npm test` 175/175.
- Vérifié en réel : email TEST envoyé via le vrai entonnoir (detect + remedy → flushNow → SMTP), sujet reçu `[Portnet app] BADR F5 — 1 refus F5 + 1 récupération (challenge — EMAIL TEST (aucun refus réel)) — support ID TEST-PORTNET-APP`.

**Files changed:** `src/badr/badrF5Alert.js`, `src/config/config.js`, `.env.example`, `test/badrF5Alert.test.js`, `ai-docs/PROGRESS.md`

---

## 2026-12-29 — BADR F5/rejet : email d'alerte à CHAQUE refus, récupération (même silencieuse) et arrêt

**Demande (utilisateur, 29/12) :** « even the app face f5 rejection and recovery it and remedy i wont know about it … we want to be know about every rejection faces our scripts … so every remedy or something about detection send me mail in "ismail.tajani@medafrica-log.com and medafrica.logistics.express@gmail.com" … in all the app ».

**Décision / réalisation :**
- `src/badr/badrF5Alert.js` (nouveau) : entonnoir unique d'alertes, 4 types — `detect` (refus F5 : Request Rejected / challenge JS), `remedy` (récupération exécutée + résultat, même silencieuse), `stop` (arrêt F5 fuse/sticky/session/ipblock/login, dédoublonné 2 min quand connection + main signalent la même erreur), `signal` (rejets BADR 429/403, connexion coupée, timeout de navigation, keepalive en échec ; identiques comptés ×N). Regroupement 4 s → 1 mail par rafale, chaque événement listé (heure, type, source/url, support ID, contexte, refus depuis le dernier progrès). Destinataires : `config.f5.alertTo` = les 2 adresses MedAfrica (surcharge `BADR_F5_ALERT_TO`), `cc: ""` (jamais EMAIL_CC). SMTP via `sendNotification({ to, cc })` (mailer.js accepte désormais to/cc par appel). Les erreurs SMTP n'atteignent jamais le flux BADR ; aucun envoi depuis le runner de tests (NODE_TEST_CONTEXT).
- `src/badr/badrConnection.js` : `f5Alert.detect(info)` dans `watchF5Responses` (chaque refus, y compris popups via `registerPopup`) ; `_f5Stop(message, kind, supportId)` = créer l'erreur BadrF5Error + `f5Alert.stop(err)` (utilisé par throwIfFuse, gotoLoginPage/ipblock, ensureSession/session, recoverStickyRejection, navigateAndLogin sticky/login, navigateToAccueil sticky/rejected) ; `noteF5Stop` → `f5Alert.stop(err)` ; `recoverAfterF5` → `f5Alert.remedy(« Récupération après refus F5 — retour Accueil … », OK/ÉCHEC, {kind, supportId, flow: reason})` ; `recoverStickyRejection` → remedy (sticky + challenge) ; `navigateAndLogin` → remedy (cookies+reload login, challenge login) ; `navigateToAccueil` → remedy (challenge reload).
- `src/badr/badrPacing.js` : `reportSignal` → `f5Alert.signal(kind, detail)` (429/403, reset, timeout…) même sans pause (blockCooldownMs 0).
- `electron/main.js` : `noteF5HardStop` → `f5Alert.stop(err)` (dédoublonné) ; `badrKeepAliveOnce` reload échoué → `f5Alert.signal("keepalive_reload_failed", …)`.
- `src/config/config.js` : `f5.alertTo` (défaut = les 2 adresses, env `BADR_F5_ALERT_TO`). `.env.example` documenté.
- Tests : `test/badrF5Alert.test.js` (nouveau, 10 tests : destinataires, coalescence detect+remedy+stop, sujets, dédoublonnage des stops, signaux ×N, `watchF5Responses` → vrai mail, `_f5Stop`/`throwIfFuse`/`noteF5Stop`, erreurs SMTP avalées, câblage statique). `npm test` 174/174.

**Files changed:** `src/badr/badrF5Alert.js` (new), `src/badr/badrConnection.js`, `src/badr/badrPacing.js`, `src/utils/mailer.js`, `src/config/config.js`, `electron/main.js`, `.env.example`, `test/badrF5Alert.test.js` (new), `ai-docs/PROGRESS.md`

---

## 2026-12-27 — BADR Préapurement DS: F5 challenge mid-flow (BlockUI stuck) → abort, Accueil recovery, restart

**Problem (user log 16:44):** the Type DS step passed this run (`Préapurement DS form opened` 16:44:14 → `Lieu de chargement selected: ISTAMBOUL ATATUR` 16:44:43), then F5 answered the PrimeFaces XHRs with the JS challenge page: `F5 'Please enable JavaScript' challenge page served to an XHR (BlockUI will stay up)` on `mainTab:form3:lieuChargCmb_INPUT` (16:44:44 and 16:44:46) then on `mainTab:form3:btnRefPreapOk` (16:44:55, supportId 6961270207318889308). `badrPreapurement.js` had no F5 guard at all (no `badrConn`, no `f5Since`): it kept filling the dead form, clicked OK on a challenged session (more refusals), then sat on `poidsBrutEl.waitFor({ timeout: TIMEOUT })` for 120 s and failed with a generic timeout → `prepareLotAndWeightCheck failed`.

**Decision / fixes:**
- `src/badr/badrPreapurement.js`:
  - constructor `(page, badrConn = null)`; `BadrSessionError` exported; `_guardStep(label, stepFn)` (same contract as DUM/finalize: hard-stop kinds → `noteF5Stop` + rethrow; F5 refusal/challenge during or after the step → ONE `recoverAfterF5`, then `BadrSessionError("F5 abort <phase>: preapurement_ds")`); `_f5Hit()` compares `conn.f5Since(this._stepStart)` only while a guarded step runs (`_stepStart > 0` — never `f5Since(0)`).
  - `getPoidsBrut` wraps the whole flow (Steps 1–4) in one `_guardStep("preapurement_ds", …)`.
  - `_waitVisibleOrF5(locator, ms)`: 400 ms poll of `isVisible()` that returns false at once on `_f5Hit()` — replaces the blind `waitFor({ timeout: TIMEOUT })` for the creation form (`#rootForm:btnConfirmer`), the declaration tabs (`a[href='#mainTab:tab3']`) and the OK result (`poidLotId`); the three throws now carry a clear message (or `BadrSessionError` when F5 hit).
  - Early aborts inside the flow: top of `_fillPreapurementAndRead`'s attempt loop, after `_selectTypeDs`, before the OK click (a challenge on `lieuChargCmb_INPUT` aborts BEFORE clicking OK → one refusal fewer), after the OK click; `_selectTypeDs` stops at once (`return false`) and `_fillAndVerify` throws `BadrSessionError` when `_f5Hit()`.
- `electron/main.js`: `new BADRPreapurement(badrConn.page, badrConn)`; retry loop `MAX_PREAP_RETRIES = 3` around `getPoidsBrut` (on `PreapSessionError`: `badrPacing.backoffMs(attempt)` ≈30 s then ≈2 min, fresh instance on the recovered session, `badrConn.throwIfFuse()` first); `prepareLotAndWeightCheckImpl` catch handles F5 hard-stop kinds (`noteF5HardStop` + `{ success: false, f5Stopped: true }`).
- `electron/main of new pc.js`: same retry loop (old copy: `setTimeout` 30 s) + `new BADRPreapurement(badrConn.page, badrConn)`; `index.js`: conn passed too.
- `src/badr/badrConnection.js` `navigateToAccueil`: when the shell is still `unknown` after the 8 s settle (keepalive `page.reload` timed out at 30 s — log 16:25:09 → 16:25:18 `état stabilisé {shell:unknown}` → thrown `rejected`), wait `domcontentloaded` (20 s) then re-poll the shell 8 × 500 ms before concluding the state is lost.
- Tests (`test/badrHuman.test.js`): +11 (preapurement guard pendant / après / hard-stop / plain error, `_f5Hit` needs conn + step start, `_waitVisibleOrF5` visible / F5 / timeout, `_selectTypeDs` stops on F5, main.js retry-loop static guard, no blind `poidsBrutEl.waitFor`, `navigateToAccueil` domcontentloaded wait).

**Files changed:** `src/badr/badrPreapurement.js`, `electron/main.js`, `electron/main of new pc.js`, `index.js`, `src/badr/badrConnection.js`, `test/badrHuman.test.js`, `ai-docs/PROGRESS.md`

---

## 2026-12-27 — BADR: time-based block cooldown removed ("no block time")

**Problem (user):** the app showed `⚠ BADR block cooldown active until 2026-12-27T12:27:53.408Z (~19 min) — reason: BADR login refused by F5 (support ID 6961270207318403033)` — the operator was locked out until the `retry_after` time. User: "why this and please dont let the blocik until ... let user refresh anytime 'no block time'".

**Cause:** `BADRConnection.connect()` received an F5 refusal answer on the login POST → `BadrF5Error kind "login"` → the `ensureBadrSession` catch wrote `badr_block_state.json` with `retry_after = now + config.f5.blockCooldownMin` (30 min) → `assertNotBlocked()` threw `BadrBlockedError` on every start until that time. A second, independent mechanism (`badrPacing` circuit breaker: 2 network signals / HTTP 429 → shared `blockedUntil` = now + `blockCooldownMs` 45 min) also paused BADR for 45 min.

**Decision / fix — both time-based blocks are OFF by default (0 = no block time):**
- `src/config/config.js`: `f5.blockCooldownMin` default 30 → **0** (`BADR_BLOCK_COOLDOWN_MIN` env re-enables); `badrPacing.blockCooldownMs` default 45 min → **0** (`BADR_BLOCK_COOLDOWN_MS` re-enables).
- `src/badr/badrF5.js`: `writeBlockState` with `cooldownMin <= 0` clears any old `badr_block_state.json` and writes nothing; `assertNotBlocked(log, opts)` returns `{blocked:false}` (clearing a leftover file with an info log) when the effective cooldown is 0 — a stale/leftover file never blocks a refresh/relaunch.
- `src/badr/badrConnection.js` `noteF5Stop`: only writes the cooldown file when `blockCooldownMin > 0`; otherwise clears it and logs "⛔ F5 — arrêt (aucune attente imposée : rafraîchir / relancer à tout moment)".
- `electron/main.js`: new `noteF5HardStop(err, login)` used by `ensureBadrSession` (login refusal) and the 3 F5 hard-stop catch blocks (finalize DS, Préapurement/DUM, scellés): cooldown file only when enabled, clear message either way ("aucune attente imposée : vous pouvez rafraîchir / relancer à tout moment").
- `src/badr/badrPacing.js`: with `blockCooldownMs <= 0`, `reportSignal` only journals the signal (warn "aucune pause automatique"), `pauseBadr` is a no-op, `pausedUntil`/`assertNotPaused` ignore any stored pause, and `resetSelfPacing` clears every stored pause (even `blockedKind "badr"`) — old state files / other apps can no longer pause BADR.
- `.env.example`: `BADR_BLOCK_COOLDOWN_MS=0` and `BADR_BLOCK_COOLDOWN_MIN=0` documented as defaults (uncomment with a value to re-enable).
- Tests: `test/badrHuman.test.js` config defaults + startup guard updated (default 0 never blocks and clears a leftover file; enabled mode still refuses; sticky/expired cleared); `test/badrPacing.test.js` pause tests pass `blockCooldownMs` explicitly + new test: cooldown 0 never pauses on resets/429, ignores a leftover state pause, `pauseBadr` no-op, `resetSelfPacing` clears it.

**Kept:** F5 budget guards (fuse, reconnect budget), pacing (think pauses, 15 actions/min, 8–20 s between LTAs), login spacing. Only the timed block is gone — an F5 stop still ends the current run with a clear message, but the operator can refresh / relaunch immediately.

**Files changed:** `src/config/config.js`, `src/badr/badrF5.js`, `src/badr/badrConnection.js`, `src/badr/badrPacing.js`, `electron/main.js`, `.env.example`, `test/badrHuman.test.js`, `test/badrPacing.test.js`, `ai-docs/PROGRESS.md`

## 2026-12-27 — BADR pacing: LTA/hour cap removed (unlimited)

**Problem (user):** 12:39 log `WARN [BADRPacing] Plafond 12 LTA/heure sur BADR atteint — "5EME … (finalisation DS)" attend 5 min` — the user does not want any hourly LTA cap on BADR ("i want it unlimited").

**Decision / fix:**
- `src/config/config.js`: `badrPacing.maxItemsPerHour` default 12 → **0 = unlimited** (`BADR_MAX_ITEMS_PER_HOUR` env still honoured: any value > 0 puts a cap back).
- `src/badr/badrPacing.js` `_runItemNow`: the per-hour item window (`st.items`, `items-per-hour` pause + "Plafond … LTA/heure" warning) only runs when `maxItemsPerHour > 0`. With 0 it is skipped entirely and `state.items` is no longer written. Everything else stays unchanged: 15 actions/min cap, 1–2.5 s think before each action (+1/6 chance of a long pause), human think 1.5–6 s per item, 8–20 s between two items, login guard, 45 min block cooldown, F5 fuse.
- `.env.example` comment, `scripts/badr-pacing-dryrun.js` output ("aucun plafond LTA/h (illimité)"), `src/badr/rateLimit.js` comment aligned.
- Tests (`test/badrPacing.test.js`): +2 — 25 items with `maxItemsPerHour: 0` → no `items-per-hour` pause, `state.items` empty, think + between-items pauses still applied; default config value is 0.

**Note:** the between-items pause (8–20 s) and human think (1.5–6 s) per LTA remain, so LTAs are still spaced — only the hard 12/h window is gone.

**Files changed:** `src/config/config.js`, `src/badr/badrPacing.js`, `src/badr/rateLimit.js`, `scripts/badr-pacing-dryrun.js`, `.env.example`, `test/badrPacing.test.js`, `ai-docs/PROGRESS.md`

## 2026-12-27 — BADR Préapurement DS: Type DS never selected + 120 s hang on retry

**Problem (user log + DOM of `mainTab:form3:typeDsId`):** every lot logged `Préapurement DS form opened` then 3× `WARN Liste Type DS non ouverte` → `Nouvelle tentative 2/3 (Type DS non sélectionné)` → `ERROR … waiting for locator('#iframeMenu').contentFrame().locator('button[name*="btnNouveauPreap"]') to be visible (120000ms)`. Causes found in `badrPreapurement.js`:
- `_selectTypeDs` matched `iframe.locator("li[data-label='DS(01)']").first()` — hidden/stale PrimeFaces panels leave invisible duplicates in the DOM, so `.first()` could be an invisible node and the 5 s `waitFor(visible)` timed out; the trigger click was `.catch(() => {})` (errors swallowed).
- The confirmation `container.textContent().includes(label)` was vacuous: the container holds the hidden `<select id="mainTab:form3:typeDsId_input">` listing every `<option>` (`DS(01)`, `DS MEAD(03)`…), so it contained "DS(01)" even when the visible label still showed "Choisir un type de DS". Same bug in `badrDumNormalPartiel._selectTypeDs`.
- After a Type DS failure the form stays open (`btnNouveauPreap` hidden); the retry loop always ran `btnNouveau.waitFor({ timeout: TIMEOUT })` (120 s) → the hang. `badrDumNormalPartiel` already had `_clickNouveauIfClosed`; `badrPreapurement` did not.

**Decision / fixes (`src/badr/badrPreapurement.js`):**
- New `_clickNouveauIfClosed(iframe)` (same contract as DUM): Type DS trigger visible → `"open"` (no click); else bounded `click({ timeout: 20000 })`, tolerated if the trigger appeared anyway; retry loop uses it instead of `btnNouveau.waitFor(120 s)` + click. Selector widened to `button[name*='btnNouveauPreap'], button[id*='btnNouveauPreap']`.
- `_selectTypeDs`: trigger `click({ timeout: 10000 })` errors are logged (`Type DS trigger clic en échec…`), option lookup is `li[data-label='…'].filter({ visible: true }).first()` — iframe body 5 s, top-document fallback 1 s; option click bounded to 10 s and errors logged; Escape closes a half-open panel before retrying.
- New `_typeDsConfirmed(iframe, label)`: true only if the rendered `.ui-selectonemenu-label` text equals the label, or (fallback) the hidden `<select id="mainTab:form3:typeDsId_input">` value equals the option code (`DS(01)` → `01`). `container.textContent()` is never used again.
- `src/badr/badrDumNormalPartiel.js`: `_selectTypeDs` aligned with the same visible-only option lookup + `_typeDsConfirmed` check (its `_clickNouveauIfClosed` was already there).
- Tests (`test/badrHuman.test.js`): +9 (visible filter, vacuous hidden-option text rejected for both classes, wrong option never confirms, select-value fallback, Escape on never-opened list, `BADRPreapurement._clickNouveauIfClosed` ×3, static guard: no `btnNouveau.waitFor` / `containerText` in `badrPreapurement.js`); `npm test` 149/149.

**Files changed:** `src/badr/badrPreapurement.js`, `src/badr/badrDumNormalPartiel.js`, `test/badrHuman.test.js`, `ai-docs/PROGRESS.md`

## 2026-12-26 — "LTA done" emails: add the Lieu de chargement

**Need:** the email sent when an LTA is handled (with the DS ref) must also carry the LTA's lieu from `acheminement.json` (e.g. "JEDDAH K/ABDUL A") — in the subject and in the content.

**Done (`electron/main.js`):** `getLieuChargementForEmail` (card `lieuChargement` → `lotInfo.lieuChargement`, whitespace cleaned, "" if unknown). Added to both DS Combinée "done" mails:
- finalize mail (with the DS PDF): subject `… - 0008972S - JEDDAH K/ABDUL A`, body line `Lieu de chargement : …`;
- PortNet-only acceptance mail (BADR_OFFLINE): subject `… — Réf DS … — <lieu> — scellés à déclarer sur BADR`, same body line.
Nothing is added when the lieu is empty. The field is `lieuChargement` (the card label is "Lieu de chargement"); the JSON has no separate "déchargement" field.

## 2026-12-26 — BADR finalize + lot lookup: the rest of the humanisation missed by e3cc64c (idle waits, Accueil recovery, popups, F5 guard)

**Problem (user check on commit e3cc64c):** `e3cc64c` (16 files, 5040 insertions) did NOT touch `src/badr/badrDsCombineFinalize.js` nor `src/badr/badrLotLookup.js`; `db972bd` ("scelles f5") only added the popup pacing wrap + F5 guards to the finalize flow. Still missing after `db972bd`:
- `badrDsCombineFinalize.js`: two `page.reload({ waitUntil: "networkidle" })` fallbacks (spec §13 anti-pattern — networkidle never settles on PrimeFaces AJAX pages); no AJAX-idle wait (fixed `waitForTimeout(2000)` after each Valider instead of the real "traitement en cours" overlay signal).
- `badrLotLookup.js`: zero humanisation — popup opened with `page.click("#_437")` + `context().waitForEvent("page")` without F5 abort, never registered (no dialog acceptor, no F5 watcher), `newPage.waitForLoadState("networkidle")`, `newPage.reload()` fallback blind to F5, autocomplete `.first()` on hidden panel items (same 26/12 bug), no F5 step guard at all.

**Decision / fixes:**
- `badrConnection.js`: new `registerPopup(popup)` — one place that makes a popup a first-class BADR page: `pacing.wrap(raw)` + `acceptBadrDialogs(raw)` + `watchF5Responses(raw)` (idempotent; returns the paced proxy).
- `badrDsCombineFinalize.js`:
  - `_waitBadrIdle(ctx, label)` (same contract as `badrDumNormalPartiel._waitBadrIdle`): polls `.ui-blockui-content:visible` in the page + its frames, settle 250 ms, aborts at once on `f5FuseTripped()` / `f5Since()`; replaces the four fixed 2000/1000 ms "animations settle" sleeps after Valider (popup recherche, détail popup, popup enregistrement, formulaire scellés).
  - `_recoverAccueil(page)`: `badrConn.navigateToAccueil()` when connected; without a connection ONE `reload({ waitUntil: "domcontentloaded" })` + shell menu wait — no `networkidle`, no reload loop (used by both "menu DEDOUANEMENT stuck" retry loops).
  - `_registerPopup` delegates to `badrConn.registerPopup(raw)` (fallback kept for partial mocks).
  - `resolveVisibleLocator` + `findImprimer` poll loops: `f5FuseTripped() → throwIfFuse()` before the `f5Since()` check.
- `badrLotLookup.js`:
  - constructor `(page, badrConn = null)`; `_registerPopup` (via `conn.registerPopup`), `_waitEventOrF5`, `_pollOrF5` (F5-aware DOM poll), `_guardStep` (same contract as finalize: hard-stop → `noteF5Stop` + rethrow; F5 refusal during/after → ONE `recoverAfterF5` + `BadrSessionError`), exported `BadrSessionError`.
  - `openLotPopup` → guarded step; popup opening via `_waitEventOrF5(page.context(), "page", …)` + `locator("#_437").click()`; popup registered (paced, dialogs accepted, F5 watched) + `setDefaultTimeout(config.timeout)`; form ready = lot-reference input visible, polled with `pageState()` (a rejected/challenge popup is reloaded ONCE = challenge recovery, twice → `BadrSessionError`) — `networkidle` gone.
  - `searchLot` → guarded step; Valider via locator click + F5-aware poll of `resultPanel` count/error (was `waitForFunction` 30 s blind to F5).
  - Bureau + opérateur autocompletes: `.filter({ visible: true }).first()` with `_pollOrF5(…, 15000)` (hidden panel items ignored, F5 abort).
- `electron/main.js` + `electron/main of new pc.js`: `new BADRLotLookup(badrConn.page, badrConn)` (2 sites each).
- Tests: `test/badrHuman.test.js` +16 (idle wait clear/F5/fuse, `_recoverAccueil`, anti-pattern audit, `registerPopup`, lotLookup guard ×5, `_waitEventOrF5`, `_registerPopup`, `_pollOrF5` ×2); `npm test` 140/140.

**Files changed:** `src/badr/badrDsCombineFinalize.js`, `src/badr/badrLotLookup.js`, `src/badr/badrConnection.js`, `electron/main.js`, `electron/main of new pc.js`, `test/badrHuman.test.js`

## 2026-12-26 — BADR finalize flow (badrDsCombineFinalize.js): popups humanised + F5 guard + progress resets

**Problem (check after commit e3cc64c):** `e3cc64c` (16 files) humanised every BADR flow except `src/badr/badrDsCombineFinalize.js`. `badrConn.page` is the pacing proxy, so the token clicks/fills of the finalize flow were paced/human-first — but the popups it opens (`waitForEvent("popup")`) had no dialog acceptor, no F5 response watcher, no F5 flow guard, the flow never called `noteProgress()` (fuse never reset) and mid-flow F5 refusals waited out long timeouts / retried on the stuck DOM.

**Decision / fixes:**
- `badrDsCombineFinalize.js`:
  - `_registerPopup(popup)`: popup/detail pages go through `pacing.wrap()` (think pauses, rate cap, CSV journal, CDP human input) + `acceptBadrDialogs` + `badrConn.watchF5Responses(raw)`.
  - `_guardStep(label, stepFn)` (same contract as `badrDumNormalPartiel._guardStep`): hard-stop F5 error → `noteF5Stop` + rethrow; F5 refusal during/after a step → ONE `recoverAfterF5` + `BadrSessionError`; plain errors unchanged.
  - Every public flow is guarded once (`downloadAutorisationEntree` → `finalize_pdf`, `declarerScelles` → `scelles_ds_mead`, `declarerScellesPartiel` → `scelles_partiel`, `printRegisteredDumByRef` → `print_dum`).
  - `_waitEventOrF5()`: waitForEvent popup/download polling `conn.f5Since(stepStart)` every 500 ms → abort at once instead of waiting 60–90 s.
  - Inner poll loops (`resolveVisibleLocator`, `addScelle`, `findImprimer`, menu retry loops) stop on `f5Since(stepStart)`; `noteProgress()` after each printed DS PDF, declared scellés and signed DUM.
  - `BadrSessionError` exported (`module.exports.BadrSessionError`).
- `badrConnection.js`: `watchF5Responses(page)` idempotent via `_f5WatchedPages` WeakSet (popups register there too).
- `electron/main.js`: F5 hard stops in `finalizeAcceptedOnBadrImpl` + `declareScellesPartielFlowImpl` persist the cooldown and return `f5Stopped: true`; `retryFailedFinalizations` never auto-retries an F5 stop; the `printErr` catch rethrows hard-stop F5 errors.
- Tests: `test/badrHuman.test.js` +11 (guard recovery/post-check/hard-stop, `_waitEventOrF5`, `_registerPopup`, `_noteProgress`, popup pacing proxy, `watchF5Responses` idempotence); `npm test` 124/124.

**Files changed:** `src/badr/badrDsCombineFinalize.js`, `src/badr/badrConnection.js`, `electron/main.js`, `test/badrHuman.test.js`

## 2026-12-26 — BADR run log 26/12: F5 mid-documents → broken resume, Type DS fast-fail, hidden autocomplete items

**Problem (logs/automation-2026-12-26.log, LTA 5EME 13504817-13504818):**
- 03:19 precheck: `li.ui-autocomplete-item.first()` resolved 24× to a HIDDEN item from another input's panel → 10 s timeout → precheck lost.
- 03:23 Step 5: `Type DS trigger non visible` ×3 in <2 s (`isVisible({timeout})` does NOT wait in Playwright) → retry 2/3 clicked "Nouveau" on a hidden button → 120 s click timeout → Partiel flow failed.
- 03:36 F5 challenge on the FACTURE upload XHR → recovery to Accueil (correct). Retry resumed at `partiel_articles_saved` and ran the Documents step on the CLOSED declaration → `tab 'Documents' not found` ×3 → `#mainTab:form7` timeout → flow failed.
- 03:49 the app was closed mid Step 8 (Articles) — no error in the log (not a code fault).

**Decision / fixes:**
- `badrDumNormalPartiel.js`:
  - Resume guard in `run()`: mid-declaration phases (`MID_DECLARATION_PHASES`) are resumable only while the declaration is still open; `_declarationClosed()` uses `screenInfo()` (shell home + onAccueil, no BlockUI) → resets the phase to `partiel_lots_found` and restarts from Step 1 (`partiel_pdf_saved` / `partiel_done` are never reset).
  - Autocomplete (bureau/régime + lieu de chargement): `filter({ visible: true })` so hidden panels are ignored (same fix in `badrPreapurement.js`).
  - `_selectTypeDs`: `trigger.waitFor({ state: "visible", timeout: 8000 | 4000 })` instead of the no-op `isVisible({ timeout })` (+ same fix in `badrPreapurement.js`).
  - Step 5 "Nouveau": new `_clickNouveauIfClosed()` — skips the click when the lot row is already open (Type DS trigger visible), click bounded to 20 s and tolerated when the row opened anyway.
  - `_fillAndVerify`: `el.waitFor({ state: "visible", timeout: 3000 })` instead of the no-op `isVisible({ timeout })` (+ same fix in `badrPreapurement.js`).
- Tests: `test/badrHuman.test.js` +10 (resume guard, `_declarationClosed`, `_selectTypeDs`, `_clickNouveauIfClosed`); `npm test` 113/113.

**Files changed:** `src/badr/badrDumNormalPartiel.js`, `src/badr/badrPreapurement.js`, `test/badrHuman.test.js`

## 2026-12-25 — BADR human-like layer (HUMAN_BEHAVIOUR_SPEC + badr-sign-app-2 contract)

**Need:** make the BADR parts of the app behave like a human operator (human mouse/keyboard, human timing, F5 BIG-IP ASM rules, rate caps, one BADR bot per PC) following the attached `HUMAN_BEHAVIOUR_SPEC.md` / `HUMAN_LIKE_PLAYWRIGHT_AUTOMATION_SPEC.md`, without changing how the existing BADR flows work.

**Decision:** port the reference modules (badr-sign-app-2/server) to CommonJS in `src/badr/` and plug them into the existing flows through the BADR pacing proxy: every paced call now tries the CDP HumanLayer first and falls back to the native Playwright call when the layer cannot act (best-effort — flows unchanged). The existing `badrPacing` stays the single source of truth for rate caps (stricter than the reference app, shared across apps on the PC).

**What changed:**
- New: `src/badr/badrStealth.js` (CDP human mouse/keyboard/wheel/file chooser + anti-remnant script), `humanLayer.js` (install/attach/detach, clickHuman/fillHuman), `human.js` (humanPause/humanThink/humanType), `actionLog.js` (`logs/badr_actions_YYYY-MM-DD.csv` + F5 evidence dump), `rateLimit.js` (spec facade → journal), `badrF5.js` (F5 net hook/watcher, challenge + Request Rejected classification, one-reload recovery, fuse + `badr_block_state.json`, `assertNotBlocked`), `tabNav.js` (accept confirm → wait idle → human click → verify panel), `runLock.js` (`%LOCALAPPDATA%\MedAfrica\badr_bot.lock`, shared with the sign app).
- `badrPacing.js`: `attachHuman`, human-first `_pacedCall`, CSV journal written before each paced action, think time before each item; `wrap()` still proxies when `BADR_PACING=off` but the human layer is attached.
- `badrConnection.js`: Edge launch flags, 127.0.0.1 CDP probe/attach, install order (stealth → human layer → pacing wrap → F5 net hook → F5 watcher → dialog acceptor), login typed for real + outcome polling, Accueil via the Accueil button / one reload (no `goto(hab_index)`), F5 fuse/budgets, `recoverAfterF5`.
- `badrDumNormalPartiel.js`: all tab clicks via `switchDeclarationTab` (plain click fallback), F5-aware `_guardStep` (abort step → recover to Accueil → BadrSessionError; hard stops persist the cooldown), `_waitBadrIdle` stops at once when F5 refused the awaited AJAX call.
- `badrPreapurement.js`: Préapurement DS tab via `switchDeclarationTab` (plain click fallback).
- `electron/main.js`: single-instance lock, BADR run lock acquired in `ensureBadrSession` (released on close), `assertNotBlocked` startup guard, F5 hard stops write the cooldown and stop the LTA with a clear message.
- Config: new `human`, `f5`, `busy` sections (`src/config/config.js`); strictly additive defaults (human layer on, stealth on, typos off).
- Tests: `test/badrHuman.test.js` (23 tests: human-first + fallback, CSV journal, human helpers, F5 errors/guard/cooldown, run lock, tab navigator, stealth, `_guardStep`); `npm test` 102/102.

**Files changed:** `src/badr/*`, `src/config/config.js`, `electron/main.js`, `test/badrHuman.test.js`

## 2026-12-25 — brahim: BADR back on (PortNet-only mode off by default)

**Need:** BADR is back; the app must use BADR again (lot lookup, poids check, keepalive, finalization/scellés, partiel).

**Decision:** `config.badr.offline` now defaults to **off**. The PortNet-only mode is kept as a switch: `BADR_OFFLINE=on` in `.env` (or default back to "on") pauses BADR again. No other code changed. LTAs already finished in PortNet-only mode stay `badr_done` + `badrManual` and are never re-finalized on BADR.

**Files changed:** `src/config/config.js`

## 2026-12-21 — brahim: resume PortNet follow-up after a restart; ✓ kept; Réf DS in the email

**Problem:** the PC was switched off while the app followed a sent LTA. After restart the card showed "Déjà envoyé" with a disabled "En cours…" button, all ✓ were unticked, and "Tout lancer" skipped it ("à confirmer (✓)") — the LTA was stuck.

**Causes / fixes:**
- `scanSingleAcheminement` never returned the saved ✓ snapshots (value/fret/shipper/qte/poids/colis) → every ✓ was lost on restart (partiel ones too). Now returned.
- A "running" status from the checkpoint (portnet-submitted…) kept the card in "En cours…" with nothing running. The card is now "running" only while the app really runs.
- `isResumableSubmitted` (requiredFields.js): sent to PortNet, not finished, not rejected. Such an LTA skips the field/✓ checks (nothing is re-sent), its button reads "↻ Reprendre le suivi PortNet", and opening the folder resumes its follow-up automatically (`startBatch`, extracted from "Tout lancer").
- Acceptance email (BADR offline): "Réf DS 0008511X" in the subject and "Référence DS : …" in the body; saved as `dsSerie`.
- Card (for AnyDesk mobile use): mini copy buttons on Réf LTA, Scellé #1, Scellé #2 (clickable even when the card is Terminé/disabled) and a read-only "Réf DS (acceptée PortNet)" input above Valeur totale, format "8511 X", with its own copy button. Copy goes through main (`clipboard:write` IPC).

**Files changed:** `electron/main.js`, `src/ui/requiredFields.js`, `src/ui/App.jsx`, `src/ui/components/AcheminementCard.jsx`, `test/weightColisConfirm.test.mjs`

## 2026-12-21 — brahim: BADR down → PortNet-only mode + ✓ on Poids / Nb. contenant

**Need:** BADR is down. The app must not go to BADR at all (no lot lookup, no poids check, no keepalive, no finalization). The operator fills the card (séquence manifeste, poids, nb colis, …), the app fills and sends PortNet, follows the status and emails when the LTA is accepted; the operator declares the scellés on BADR by hand. Nothing deleted — BADR logic is only skipped.

**Switch:** `config.badr.offline` (`BADR_OFFLINE`, default **on** in brahim until 2026-12-25, now **off**). Back to normal: `BADR_OFFLINE=off` in `.env` (or flip the default) — every BADR path is still there.

**When on (`electron/main.js`, all marked "BADR_OFFLINE"):**
- `prepareLotAndWeightCheckImpl` → `prepareFromCardBadrOffline`: lotInfo built from the card (séquence + clé required, poids and nb colis required, no BADR check); the card's poids goes to PortNet.
- `finalizeAcceptedOnBadr` → `notifyAcceptedBadrOffline`: on PortNet "Acceptée", email "DS Combinée acceptée … — scellés à déclarer sur BADR" (DS série + scellés) and phase `badr_done` + `badrManual: true` (so it is never finalized on BADR later).
- `runPartielDumFlow` / `declareScellesPartielFlow` refused (partiel is 100 % BADR).
- No pacing item, `ensureBadrSession` throws, no keepalive, no manifest watcher / automatic manifest re-check, Tout lancer never opens BADR.

**UI:** ✓ buttons next to Poids total and Nb. contenant on every card (snapshot rule like the partiel ✓s; required before Lancer / Tout lancer). In offline mode: banner, séquence required on DS cards, partiel cards can't launch, done cards say "déclarez les scellés manuellement sur BADR".

**Files changed:** `src/config/config.js`, `electron/main.js`, `electron/preload.js`, `src/ui/requiredFields.js`, `src/ui/App.jsx`, `src/ui/components/AcheminementCard.jsx`, `test/weightColisConfirm.test.mjs` (new)

## 2026-12-18 — BADR pacing tuned: +2–5 min per LTA

**Need:** the first defaults added about 5–6 min per LTA. The target is +2–5 min.

**Measured before (local logs):** DS combinée lot + poids, median 32 s (43 runs); DS finalization, median 20 s (21 runs); partiel with 3 lots, about 3 min (estimate: June run plus the 12/12 lot search and precheck).

**Change (`config.badrPacing` defaults, `.env.example`):**
- think pause: 1–4 s → **1–2.5 s**;
- longer pause: 5–10 s every 8–12 actions → **4–8 s every 10–15 actions**;
- focus pause: 0.3–1 s → **0.2–0.6 s**;
- cap: 10 → **15 actions/min**.

Everything else is unchanged: one LTA at a time, 8–20 s between LTAs, 12 LTAs/h, keepalive after 7–11 min, login guard, 45 min pause when blocked, 30 s / 2 min / 5 min backoff.

**Result (simulation with BADR's measured response time):** DS combinée 52 s → ≈ 4 min 20 s (**+3.5 min**); partiel with 3 lots ≈ 3 min → ≈ 6 min 40 s (**+3.6 min**). The old defaults gave +5.7 and +6.1 min.

**Files changed:** `src/config/config.js`, `.env.example`, `src/badr/badrPacing.js` (comment), `test/badrPacing.test.js` (ranges read from the config)

## 2026-12-18 — BADR pacing: human pace, fewer requests, stop when blocked

**Problem:** the customs firewall started blocking our public IP (ERR_CONNECTION_RESET on every douane.gov.ma host). Biggest load found:
- the BADR keepalive reloaded BADR **every 45 s**, both in the idle manifest watcher and in the Tout lancer monitor: about 80 full page loads per hour per PC, for hours, while LTAs wait for their manifest;
- clicks and fills ran back to back with no cap (a partiel run is about 88 clicks/navigations plus 30 fills);
- retries were near-instant (3 s, 1.5 s, 2 s, 60 s);
- unlimited re-logins on session expiry. Two apps on the same account kick each other out, so that can loop;
- nothing stopped the app when BADR refused connections.

**Change:** one module, `src/badr/badrPacing.js`, configured in `config.badrPacing` (env `BADR_*`, see `.env.example`).
- `BADRConnection` wraps its context/page with `pacing.wrap()`: every click, navigation, fill and typing of every BADR module goes through it, including popups (same proxy each time, so `context.pages()` identity checks still work). It adds:
  - a think pause of 1–4 s before each click/navigation, and a 5–10 s pause about every 8–12 actions;
  - a focus pause of 0.3–1 s before a fill; key-by-key typing at 60–220 ms per key;
  - a random factor on every existing `waitForTimeout`;
  - a cap of **10 actions/min**, shared by every app on the PC;
  - a log line per action in `logs/badr-actions-YYYY-MM-DD.log`.
- `runItem` makes one LTA's BADR work an item (lot + poids, partiel, finalisation DS, scellés):
  - one item at a time across apps (lock file in `BADR_SHARED_DIR`);
  - 8–20 s between two items;
  - at most **12 items/hour**.
- Keepalive: BADR is reloaded only after **7–11 min** without any BADR action (session expires after ~15 min), never during an item or a pause.
- Logins:
  - a quick second login waits 30–60 s;
  - more than 3 logins in 15 min → pause 15 min;
  - a re-login after a session expiry happens at most once per 10 min. A second expiry that soon pauses BADR (another session is probably using the account).
- Stop when blocked: 2 network errors in 5 min (connection reset/refused/closed/timed-out, navigation timeout, HTTP 403), or one HTTP 429, trigger:
  - **all BADR activity paused 45 min**, shared with the other apps and kept across a restart;
  - an app log line and an email with the time and the error;
  - no request at all until the pause ends. LTAs keep their state (a waiting-manifest LTA keeps waiting).
- Retries back off at ≈30 s / 2 min / 5 min (± jitter): partiel BADR-session retry, annex upload, DS finalization (popup, PDF download, menus) and the automatic re-finalization.
- Unchanged: what is filled and submitted, the flow order and PortNet (not touched). `fill()` stays `fill()`: turning it into keystrokes could trigger extra AJAX on autocomplete fields and alter masked date/number fields. Fills get the focus pause instead.
- Tools:
  - `npm run badr:dry-run` (`--profile=ds|partiel|batch`, `--verbose`) prints the pacing timeline on a virtual clock, without BADR;
  - `npm run badr:stats [date]` prints the real rate from the action log.

**Duration (dry run, time added by pacing):** DS combinée ≈ +6.5 min (lot + poids ≈ 3.5 min, finalization ≈ 3 min); partiel with 3 lots ≈ +8.7 min; a day of 3 DS + 1 partiel ≈ +29 min. Part of the rate-limit wait overlaps BADR's own response time, so the real increase is a bit lower.

**Tests:** `test/badrPacing.test.js` (17). Also checked the wrapper on a real Chromium page: frames, popups, `context.pages()` identity, `filter({ has })`, ElementHandle, keyboard.

**Files changed:** `src/badr/badrPacing.js` (new), `src/config/config.js`, `src/badr/badrConnection.js`, `src/badr/badrDumNormalPartiel.js`, `src/badr/badrDsCombineFinalize.js`, `electron/main.js`, `scripts/badr-pacing-dryrun.js` (new), `scripts/badr-action-stats.js` (new), `package.json`, `.env.example`, `test/badrPacing.test.js` (new)

## 2026-12-15 — Lancer re-checks only the clicked LTA; Lancer clicks run one after the other

**Problem (log 15/12, 3 LTAs waiting for their manifest):** clicking Lancer on one LTA also re-checked every other waiting LTA, instead of leaving them to their 1 h interval. This happened on two paths:
- no batch running: after the clicked LTA, `sweepManifestWatchExcept` re-ran all the others ("1 autre(s) LTA(s) en attente également re-vérifiée(s)");
- during Tout lancer's monitoring: `drainInjectionQueue` called `retryWaitingManifest(force=true)`, forcing every waiting LTA. The clicked one was then checked a **second** time by the queue loop (1ER: checks 13 and 14 in the same pass).

Also, a Lancer click while another single Lancer was running started at once, **in parallel** on the same BADR page. 2EME and 7EME (then 1ER, from the sweep) closed each other's lot-search popup: "Target page, context or browser has been closed".

**Change (`electron/main.js`):**
- `sweepManifestWatchExcept` is removed. Lancer checks only the clicked LTA.
- `retryWaitingManifest` loses its `force` param and always respects the interval. `drainInjectionQueue` checks only the queued LTAs (once). A queued LTA still without a manifest is added to `manifestRetry`, so the monitor re-checks it every interval.
- `automation:run` runs single Lancer clicks one after the other (promise chain). A click during a run logs "en file — lancé dès que le LTA en cours est terminé". `appBusy` is counted from the click, so the background watcher can't slip in between. Tout lancer during a single run answers "busy" instead of running in parallel.
- `App.jsx`: a "busy" answer shows the backend's message.
- Unchanged: Tout lancer checks every LTA it's given. The other LTAs are re-checked when their 1 h is up, or when clicked.

**Files changed:** `electron/main.js`, `src/ui/App.jsx`

## 2026-12-15 — Partiel: SWIFTAIR always searched; lots over the LTA → "Merci de rectifier la LTA"

**Problem 1:** for a partiel, the lot search tried SWIFTAIR only when RAM found **no** lot. A vol declared under SWIFTAIR was never found once RAM had another vol of the same LTA.

**Problem 2:** 22EME 13504655-13504656 (12/12). The 3 lots in BADR = 68 colis vs LTA 67, and the app said "en attente du 4ème vol". Any colis difference was read as a missing vol. But another vol can only **add** colis and poids, so an excess never resolves by waiting.

**Change:**
- `badrLotLookup.searchLot` (partiel only): searches RAM **and** SWIFTAIR, both weeks each (4 searches), and merges the lots. If SWIFTAIR can't be selected, the RAM lots are kept. The "pas encore manifest" email goes out only after the very last search. Non-partiel is unchanged (SWIFTAIR only when RAM is empty).
- `BADRDumNormalPartiel.classifyLotTotals` (pure, used by Step 5 / the pré-contrôle):
  - colis short **and** poids short (or LTA poids unknown) → `waiting_vol` "En attente du Nème vol" (message now gives BADR vs LTA and what's missing);
  - anything **over** the LTA, or colis short while the poids is already complete → new kind `rectification`: "Merci de rectifier la LTA (le nombre de colis / le poids) : la somme des N lots trouvés dans BADR = X colis / Y kg, mais la LTA indique … (écart …)", plus the detail per lot;
  - colis equal, poids short → "Poids différent", as before. Tolerance is still ±1 kg.
- `electron/main.js`:
  - A `rectification` from the pré-contrôle stops the run, also for a single lot. Email "Merci de rectifier la LTA N° … (…)" with the BADR sum, the LTA, the detail per lot and the screenshot. The card badge is "Écart poids".
  - A `partiel_poids_mismatch` LTA is re-checked on Lancer once its colis or poids on the card differ from the values that were checked (before, it stayed stopped for good).
  - Bug fixed: `poidsMismatch` from an earlier run was never cleared, so any later error in a partiel run was reported (and emailed) as the old vol/poids mismatch. It is now cleared at the start of each partiel run.

**Tests:** `test/lotTotals.test.js` (new, 9 tests, including the 22EME case). `test/partielLotSearch.test.js` has 4 new SWIFTAIR tests, and the "both weeks" test now expects 4 searches.

**Files changed:** `src/badr/badrLotLookup.js`, `src/badr/badrDumNormalPartiel.js`, `electron/main.js`, `test/lotTotals.test.js`, `test/partielLotSearch.test.js`

## 2026-12-14 — Partiel annex upload: fields committed (AJAX idle) before the file is sent

**Problem:** FACTURE still not uploaded after the retry fix: attempt 1/3 failed again with no BADR message. BADR saves Type / Référence / Date through its own AJAX calls, and those don't always show the "Traitement en cours…" overlay. The file was sent 0.5 s after the date was picked; if BADR was slower, the file arrived first and was ignored, and the form came back empty. The other BADR app had the same bug and fixed it with `_ensure_annex_fields_committed`.

**Change (`src/badr/badrDumNormalPartiel.js`):**
- `_waitAjaxIdle`: waits until `jQuery.active` + the PrimeFaces AJAX queue are 0 (2 checks in a row, 20 s max, never throws). It runs after the type, after the référence and after the date.
- `_ensureAnnexFieldsCommitted` runs right before `setInputFiles`. It blurs the current field and waits for AJAX. It then checks the Type, Référence and Date and re-enters any value BADR lost (logged as "Champs annexe perdus puis ressaisis"). It waits for the overlay and AJAX again, then 1 s, and logs the three values sent with the file.
- `_pickAnnexDate`: if the calendar didn't fill the date, it types today (dd/mm/yyyy) and fires change/blur.
- `_uploadPreparedDocOnce` is split into helpers (`_selectAnnexType`, `_fillAnnexReference`, `_pickAnnexDate`, `_waitAnnexRow`). There is no behaviour change apart from the waits above.

**Tests:** `test/annexUpload.test.js` has 4 new tests: nothing re-entered when the fields are set, the date re-picked when lost, type and référence re-entered, and the AJAX wait needing 0 twice.

**Files changed:** `src/badr/badrDumNormalPartiel.js`, `test/annexUpload.test.js`

## 2026-12-14 — Partiel card: lots found in BADR shown in the Vol inputs

**Problem:** lots found by the BADR lot search were shown in a separate read-only "Séquences trouvées dans BADR — Part 1 / Part 2" list, below the "Vol 1 / Vol 2" inputs, which were left empty. That's the same information twice.

**Change:**
- `AcheminementCard.jsx`: the "Part" list is removed. Each lot found in BADR is shown in its Vol input (Vol 1 … Vol N, green, "BADR" tag), and "Nombre de lots" follows the number of lots (more than 5 if BADR found more). The found values are **not saved as typed séquences**, so every launch still searches BADR and can find a later vol (3-vol partiel, or 1 of 2 still waiting). Editing a Vol input or the count takes over: the shown values become typed séquences. Clearing them all goes back to the BADR values.
- `electron/main.js`: typed séquences with an empty Lieu now use the lieu of the lots found in BADR.
- Non-partiel is unchanged: the lot found already fills the single "Séquence" input.

**Files changed:** `src/ui/components/AcheminementCard.jsx`, `electron/main.js`

## 2026-12-14 — Partiel annex upload: wait for BADR, retry, report BADR's message

**Problem:** "Upload of FACTURE did not appear in the document list" on 11/12 (part 2 of 2) and 14/12 (a single 1.5 MB part). BADR's spinner ran a few seconds, then the annex form was reset (Référence and Date empty) with no row added. The operator's manual upload on the same declaration worked a bit later. Both failures came after the 27/11 change that runs Documents right after the Articles save. Likely cause: the upload is sent while BADR is still busy with the previous save. BADR's own message was never captured: it is shown in the main page (`#rapportMsgForm`), outside `#iframeMenu`.

**Change (`src/badr/badrDumNormalPartiel.js`):**
- `_waitBadrIdle`: waits until no "Traitement en cours…" overlay is visible, in the iframe and in the main page. It runs before opening the Documents tab, after opening it, and before each upload.
- `_uploadPreparedDoc` retries up to 3 times (re-opening the Documents tab). Before each retry it re-counts the rows, so a row that arrives late is never uploaded twice. The old single try is now `_uploadPreparedDocOnce`, unchanged apart from returning true/false.
- On each failed try it logs BADR's message (main page + iframe + upload widget) and saves `screenshot-annexe-<TYPE>-tentative-<n>.png` in the LTA folder. The final error includes BADR's message.
- Tests: `test/annexUpload.test.js`.

**Not verified live.** If it still fails, the log line "message BADR: …" and the screenshot will show why.

**Files changed:** `src/badr/badrDumNormalPartiel.js`, `test/annexUpload.test.js`

## 2026-12-09 — Partiel card: ✓ confirm amounts + currencies before launch

**Problem:** on partiel LTAs the operator sometimes launched without checking Valeur totale + devise or Valeur fret MAWB + devise MAWB. MAWB extraction can misread them (e.g. MYR).

**Change:**

- `AcheminementCard.jsx`: on partiel cards there is a small icon-only ✓ button next to Valeur totale (currency + amount) and next to Devise MAWB (fret + devise). "Lancer" stays disabled, with "⚠ À confirmer (✓) : …", until both are green. The séquence hint text was removed to save space.
- `requiredFields.js`: `getPartielUnconfirmed`. A ✓ stores a snapshot such as `MAD|266766.85`, so changing the amount or currency (by hand, re-scan or Rescan MAWB) un-confirms it automatically. Non-partiel cards need no confirmation.
- `App.jsx`: "Tout lancer" skips unconfirmed partiels and logs why. The refresh merge keeps the snapshots.
- `electron/main.js`: `valueConfirmed` / `fretConfirmed` are in SAVED_FIELDS and the scan result, so they survive restarts.
- Tests: `test/partielConfirm.test.mjs` (`npm test` now also runs `*.test.mjs`).

**Files changed:** `src/ui/components/AcheminementCard.jsx`, `src/ui/requiredFields.js`, `src/ui/App.jsx`, `electron/main.js`, `package.json`, `test/partielConfirm.test.mjs`

## 2026-12-10 — Partiel: one lot is judged by colis/poids, not by the lot count

**Problem:** LTA 72-73788746, a real partiel, stopped with "Un seul lot trouvé … cette LTA est une DS combinée" because its 2nd vol was not in BADR yet. Since 2026-11-26, one lot over the 2 weeks meant "DS combinée" without any check. That was the trade-off noted then.

**Change:**

- `electron/main.js` `runPartielDumFlow`: a single lot now goes through the same pré-contrôle (Préapurement DS) as 2+ lots.
  - Lot colis < manifest → `partiel_waiting_lots` "En attente du 2ème vol", with the same email, screenshot and badge as Step 5.
  - Lot colis = manifest → stop with the DS combinée message, which now shows the colis it compared (and a weight gap if any).
  - Pré-contrôle failed → stop "vérification impossible, relancez". A one-lot DUM Normale is never built on a guess.
- `badrLotLookup.js` `singleLotMessage(ref, check)` takes the pré-contrôle totals. `badrDumNormalPartiel.js` `_step5_preapurement` also returns the totals when OK.

**Files changed:** `electron/main.js`, `src/badr/badrLotLookup.js`, `src/badr/badrDumNormalPartiel.js`, `test/partielLotSearch.test.js`

## 2026-12-09 — DS Combinée email + PDF carry the DS série from Portnet

**Problem:** once Portnet accepts the DS Combinée, the Consultation row's "Référence DS" (e.g. `30100020260008511X`) holds the DS série `0008511X`. It is empty until acceptance. The email and the PDF only showed the LTA.

**Change:**

- `badrDsCombineFinalize.js`: new static `formatDsSerie(serie, cle)` turns the stored `badrRef` (`8511X`) back into `0008511X` (série padded to 7 digits + clé), and `pdfFileName(...)` builds the name. The PDF is now `DS_1er_acheminement_entree_marchandise_607-57113755_0008511X.pdf`.
- `electron/main.js` `finalizeAcceptedOnBadr`: the subject is `1er acheminement DS Combinée LTA N° 607-57113755 - 0008511X` and the body adds `Réf. DS série : 0008511X`. Every finalize path (first try, retries, resume) goes through here. If the série can't be formatted, the old subject, body and name are kept.
- Tests: `test/dsSerie.test.js`.

**Files changed:** `src/badr/badrDsCombineFinalize.js`, `electron/main.js`, `test/dsSerie.test.js`

## 2026-11-27 — Partiel: one declaration instead of two; documents annexed last

**Problem:** a partiel run opened a throw-away declaration for the pré-contrôle (Préapurement DS + colis/poids check). It then went back to Accueil, opened a second declaration and registered the same lots in Préapurement DS again. In both flows the documents were annexed in the middle of the declaration: in BADR partiel before Demandes/Articles, and in Portnet DS Combinée before Demandes diverses.

**Change:**

- `badrDumNormalPartiel.js` `run(ach, conn, updateState, { precheck })`: a successful pré-contrôle result means its declaration is still open with the lots registered. The run skips Step 1, opens the Entête tab (`_openEnteteTab`) and fills Entête → Transport → Caution. It skips the lot registration of Step 5 but still saves. A ≤ 1 kg rounding (`_applyPoidsCorrection`, the old inline code) goes straight into Entête. Without a precheck the flow is unchanged.
- New BADR partiel order: Entête → Transport → Caution → Préapurement → Demandes → Articles → **Documents** → Print. The phase order in `_isDone` follows. `main.js` always resets the phase to `partiel_lots_found` before a run, so old saved phases can't skip a step.
- `electron/main.js` `runPartielDumFlow`: it goes back to Accueil after the pré-contrôle only on a mismatch or a failed check, which then runs the full flow as before. The kept precheck is passed only to retry attempt 1: a BADR session error goes to Accueil, which closes the declaration, so attempt 2+ use the full Step 5.
- `portnetDsCombine.js` `fillEntete` (non-partiel): Demandes diverses → **Annexe**, then submit. The navigation and every other section are unchanged. The annexe debug stop still returns its flag.
- Tests: `test/declarationOrder.test.js` (10 tests, steps stubbed) covers the step order of both flows, no second Créer/Préapurement after the precheck, the rounding, mismatch, resume, retry and Portnet annexe-last.

**Not verified live:** BADR saving the precheck's lots with the first Sauvegarder (Entête). Before, the lots were added after Caution and then saved. If the lots are missing from the printed DUM, that is where to look.

**Files changed:** `src/badr/badrDumNormalPartiel.js`, `electron/main.js`, `src/portnet/portnetDsCombine.js`, `test/declarationOrder.test.js`, `ai-docs/PREAPUREMENT-FLOW.md`

## 2026-11-26 — Partiel: search lots over 14 days; one lot means DS combinée

**Problem:** for a partiel LTA the lot search covered only today-6 → today (e.g. 20/11–26/11). It stops at the first window that returns anything, so with one lot found it never looked further back, and the run said "en attente du 2ème vol" while the 2nd lot existed on 18/11.

**Change:**

- `badrLotLookup.js`: `searchLot(ref, { partiel: true })` searches both weeks (today-6 → today, then today-13 → today-6) and combines the lots, without counting twice a lot seen in both. Non-partiel is unchanged: it stops at the first week that finds a lot. New static helpers `searchWindows`, `mergeLots`, `classifyPartielResult` and `singleLotMessage`. `computeDateRange` is now static and takes `now`, so it can be tested.
- **Fix after the first live run:** the first version searched one 14-day period, and BADR refused it with "E2800009 - La période ne doit pas excéder [7] jours". No count ever appeared, so the run failed after a 30 s timeout. Every search is now at most 7 days. A visible BADR error banner after Valider now fails right away with BADR's own message instead of timing out.
- `electron/main.js` `runPartielDumFlow`: 2+ lots → continue as before (the pré-contrôle still checks colis/poids against the manifest). One lot over the 14 days → stop with an error: "cette LTA est une DS combinée, pas une LTA partielle. Décochez « Partiel » et relancez." No lot → waiting_manifest, unchanged.
- The later "en attente du Nème vol" (2+ lots whose colis don't add up to the manifest) is unchanged.
- First automated tests: `test/partielLotSearch.test.js`, run with `npm test` (Node's built-in runner, no new dependency). 12 tests cover the four scenarios, the 7-day limit on every period, month, year and leap-year boundaries, and the `searchLot` loop against a fake BADR page (both weeks searched, lots combined, BADR refusal reported).

**Trade-off:** a real partiel whose 2nd vol hasn't landed yet now stops as "DS combinée" instead of waiting. The operator relaunches it when the 2nd vol arrives.

**Verified live:** the older-week period (e.g. 30/10 → 06/11, an 8-day span counting both ends) has already been accepted by BADR in earlier runs.

**Files changed:** `src/badr/badrLotLookup.js`, `electron/main.js`, `test/partielLotSearch.test.js`, `package.json`

## 2026-11-26 — Partiel: operator can type one séquence per vol (2–5)

**Problem:** the card had a single "Séquence (optionnel)" input, used only by the DS Combinée flow. For a partiel LTA (several vols) the operator sometimes already knows every séquence, but there was nowhere to enter them, and `runPartielDumFlow` always searched BADR.

**Change:**

- `AcheminementCard.jsx`: partiel cards show a "Nombre de lots" select (2–5) and that many séquence inputs, stored as `partielSequences` (array). Non-partiel cards keep the single field. Lieu de chargement stays one field shared by all vols, labelled "requis" once séquences are typed. Lots found in BADR are still shown read-only below.
- `electron/main.js` `runPartielDumFlow`: all séquences filled → partiels built from them (`serie`, `clé`, shared `lieu`, `ref` = LTA ref) and the BADR lot search is skipped; all empty → BADR search as before. Some empty, a bad format (must be number + clé, e.g. `15403 R`) or no lieu → clear error, nothing done. The existing pré-contrôle still checks the lots' summed colis/poids against the manifest, so a wrong séquence or a missing vol is caught before the declaration is filled.
- `partielSequences` added to `SAVED_FIELDS`, the scan, and the refresh merge in `App.jsx`.

**Note:** Step 5 picks the lieu from BADR's autocomplete by text match, so the typed lieu must be part of BADR's label (e.g. `ISTAMBOUL`).

**Files changed:** `src/ui/components/AcheminementCard.jsx`, `src/ui/App.jsx`, `electron/main.js`

## 2026-11-01 — Portnet: start Edge as a normal browser so the manual reCAPTCHA stops looping

**Problem:** in the Portnet window, reCAPTCHA kept serving image rounds and "invalide, veuillez réessayer" even with correct answers, while a normal Edge window passed in 2-3 steps. A slow CAPTCHA also killed the whole batch at the 180 s limit (`page.waitForURL: Timeout 180000ms exceeded`; 8 such failures in the logs).

**Likely cause:** `launchPersistentContext` adds `--enable-automation`, so `navigator.webdriver` was `true` and the browser announced itself as automated. BADR's Edge never had this: it is spawned normally and Playwright attaches over CDP. Measured with real Edge: old launch `webdriver=true`, new launch `webdriver=false`. Whether this shortens the real CAPTCHA still has to be confirmed by an operator.

**Fix (`src/portnet/portnetLogin.js`):**

- Spawn Edge ourselves on its own port (`PORTNET_CDP_PORT`, default 9223, BADR uses 9222) and attach with `connectOverCDP`. An already-open Portnet Edge is reused. Same profile, so existing saved logins keep working. Only the Playwright default switches the run depends on are kept (popup blocking off, no background throttling while the window is covered, etc.).
- The CAPTCHA is still solved by a person. No stealth patches or solving services.
- CAPTCHA wait raised from 3 to 15 min, `waitUntil: "commit"` so a slow page load can't use up the timeout, and a readable French error if it does expire.
- `close()` now sends CDP `Browser.close` (a normal Edge shutdown). `browser.close()` only disconnects from an attached Edge, and killing the process could lose the saved login.

**`electron/main.js` `before-quit`:** Electron doesn't wait for async handlers, and Edge no longer exits with the app, so the quit is now held until Portnet's Edge has closed (5 s max). BADR's quit path is deliberately unchanged: its cleanup finished in only 2 of 117 launches, so its Edge normally stays open between runs, and making it reliable could add USB-code prompts.

**Why the saved session isn't always reused:** not a code bug on this evidence. The login is a `token` in the site's localStorage (the only `cargo.portnet.ma` cookie is `cookiesession1`, not a login cookie). On the dev PC, reuse worked 24 h after a login and failed 7 days after, so the token expires on the server somewhere in between. A CAPTCHA is still expected after that, and on a brand-new login.

**Verified:** 15/15 checks through the real module with real Edge and a throwaway profile: login form, zoom and Click2Connect scripts, reCAPTCHA present, viewport, attach to open Edge, clean shutdown, storage survives restart, `setInputFiles` upload. Real `electron/main.js` quit tested with and without a Portnet session (app exits, Edge closed).

**Follow-up same day:** first run on the production PC failed with `page.goto ... interrupted by another navigation to https://ntp.msn.com/...`, before the login form was reached. The app was driving Edge's startup tab, which was still loading its new-tab page. The first test used an empty profile and a PC where Edge attaches more slowly, so it missed the race. Fix: never use the startup tab. The app opens its own tab, or reuses a Portnet tab of a window left open, and closes the startup tab only when it started Edge itself. Forcing the same navigation on a copy of a real profile: old code 0/3 reached the login form, fixed code 5/5, and an operator's other tab survives a reattach. The reCAPTCHA checkbox renders in the new tab with the tab visible and focused.

**Files changed:** `src/portnet/portnetLogin.js`, `src/config/config.js`, `electron/main.js`, `.env.example`, `ai-docs/STACK.md`

---

## 2026-10-20 — Startup check: surface missing/incomplete .env loudly instead of a buried warning

A second PC silently lost email notifications ("Email skipped (EMAIL_ENABLED/USER/TO not configured)") even though it had worked there before. `.env` is gitignored (never travels with `git pull`/clone — only `.env.example` is tracked), so a reinstall/update on any machine can leave `.env` missing or incomplete with no obvious signal — the only trace was that one buried mailer warning line mid-run.

**Fix (`electron/main.js`):** added `checkEnvConfig()`, run once right after the renderer's log listener attaches (`did-finish-load`), so it reaches both the terminal/log file (via the logger, always) and the app's own log pane. It checks: `.env` exists at all; `EMAIL_ENABLED`/`EMAIL_USER`/`EMAIL_TO` (the exact gap that caused this); `BADR_USERNAME`/`BADR_PASSWORD`; `PORTNET_USERNAME`/`PORTNET_PASSWORD` — logging a clear `error`/`warn` line per missing piece at launch instead of only failing later, confusingly, deep in a run.

## 2026-10-15 — Préapurement DS: detect blank-fields-then-OK instead of hanging until restart

User-reported bug: in the partiel DUM flow's Step 5 (Préapurement DS), on slow network/BADR AJAX re-renders, the lot form sometimes clicked "OK" with blank Série/Clé/Référence — BADR then showed its error banner (`#rapportMsgForm .ui-messages-error`, empty detail text) but the app never detected it: `poidLotId`/`nbrContenantLotId` were read as empty → parsed as `0`/`0` via `|| 0` fallback → silently accepted as a "valid" lot, and the run got stuck requiring a full app restart.

**Root cause:** `_fillInputIfVisible()` silently does nothing (no throw, no log) if its selector doesn't become visible within a 2s timeout — exactly what a slow PrimeFaces re-render triggers. Nothing downstream ever checked whether the fields that were supposedly just filled actually held a value before clicking OK, and nothing checked for BADR's error banner after OK either (the existing `_checkBadrError()`/`_guardStep()` only wraps whole top-level steps, not each lot inside Step 5's loop).

**Fix (`src/badr/badrDumNormalPartiel.js` `_step5_preapurement`):** added `_fillAndVerify()` — fills a field then reads its value back, retrying up to 3× if it doesn't match what was intended. Each lot's fields (Bureau/Régime/Année/Série/Clé/Lieu/Référence) are now verified before "OK" is clicked; if any field won't stick after 3 attempts, the whole lot (fresh "Nouveau") is retried up to 3×. If BADR's error banner appears right after clicking OK, the code now throws immediately instead of reading poids=0 as valid — this propagates to the existing `_guardStep`/`BadrSessionError` recovery path, so `main.js`'s retry loop can recover automatically instead of the app hanging.

**Also applied to DS Combinée** (`src/badr/badrPreapurement.js` `_fillPreapurementAndRead`), which had the exact same shape of bug (plain `.fill()` with no verification, no error-banner check after OK) even though the user hadn't observed it there yet — same `_fillAndVerify`/`_checkBadrError`/retry-the-lot pattern, adapted to its single-lot (non-loop) structure.

**Follow-up same day:** a live run still hit `E13532: Type DS: Information obligatoire, non communiquée!` — the Bureau/Régime/etc. fields above were covered by `_fillAndVerify`, but the Type DS _selectonemenu_ (PrimeFaces dropdown, not a plain input) was still a single unguarded `isVisible().catch(() => false)` + click + click, with no wait and no check that the selection actually landed. Added `_selectTypeDs(iframe, label)` in both files: waits for the trigger (retried), opens the dropdown, clicks "DS(01)", then reads the container's text back to confirm it actually shows "DS(01)" before returning — retried up to 3× like the other fields, and wired into the same per-lot retry loop (a failed Type DS selection now retries the whole lot instead of clicking OK with it unset).

---

## 2026-10-14 — CRITICAL fix: BADR's own taux de change was NEVER actually used (always silently fell back to live fetch)

Found immediately via the new source-logging below: the log showed `[ExchangeRate] ... (source: BAM officiel...)` with **no** `(source: BADR — champ affiché à l'écran)` line — meaning `_getUsdMadRate()` was ALWAYS falling through to the live fetch, never BADR's own rate, contradicting the requirement that the taux MUST come from BADR.

**Root cause:** BADR renders `#mainTab:form0:id_tauxChange` as `": 9.75440"` (leading colon + space, confirmed from the live DOM). The code did `parseFloat(tauxText)` directly — `parseFloat(": 9.75440")` is `NaN` (a string can't start with `:` and parse as a number) — so `tauxNum > 0` was always `false`, and it silently fell through to `fetchMADRate("USD")` on every single run. The two rates only _looked_ consistent in the log because BAM's rate happened to match BADR's that day — this would silently diverge on a day they don't.

**Fix (`src/badr/badrDumNormalPartiel.js` `_getUsdMadRate`):** strip everything before the first digit (`/^[^0-9-]*/`) before parsing, so `": 9.75440"` → `9.75440` correctly. Verified against the exact BADR text, a comma-decimal variant, and the empty/unreadable case (still correctly falls through to fetch).

**Files changed:** `src/badr/badrDumNormalPartiel.js`

---

## 2026-10-14 — Log the source of every USD/MAD exchange rate used (BADR screen vs. live fetch)

Operators asking "where did this fret/montant number come from" couldn't tell from the log whether a rate came from BADR's own on-screen taux or a live fetch — `fetchMADRate()` was silent about which of its 3 providers answered, and `_getUsdMadRate()` didn't log which of its 2 sources (BADR span vs. fetch fallback) it used.

- `src/utils/exchangeRate.js`: `fetchMADRate()` now logs one line per successful lookup — `Taux <CUR>→MAD: <rate> (source: BAM officiel, via frankfurter.dev, <date>)`, or the `frankfurter.dev marché` / `openexchangerates.org` fallback equivalents.
- `src/badr/badrDumNormalPartiel.js` `_getUsdMadRate()`: logs `Taux USD→MAD: <rate> (source: BADR — champ taux de change affiché à l'écran)` when it successfully reads BADR's own span (no network call in that case); otherwise falls through to `fetchMADRate`'s own log line.
- Step 8's fret conversion (`fretRate = await fetchMADRate(ach.mawbCurrency)`) always goes straight to the live-fetch chain (never BADR's screen) — added a short "Récupération du taux … pour le fret…" line right before it, since Step 8 can also separately call `_getUsdMadRate` for the manifest-total conversion (when the manifest is in USD) and the two would otherwise look identical in the log.

Verified live: `fetchMADRate("USD")` → `Taux USD→MAD: 9.7544 (source: BAM officiel, via frankfurter.dev, 2026-10-13)`.

**Files changed:** `src/utils/exchangeRate.js`, `src/badr/badrDumNormalPartiel.js`

---

## 2026-10-01 — Manifest re-check: never give up automatically + a manual click sweeps ALL waiting LTAs

Follow-up to the same-day "Ajouter au traitement silently did nothing" fix (below) — the log from that fix working (`forceManifestRecheck`) also showed a SEPARATE problem: after `MAX_MANIFEST_CHECKS = 3` checks, both the monitor (`retryWaitingManifest`) and the idle background watcher (`manifestWatchTick`) dropped the LTA entirely — `"manifeste toujours absent après N vérifications — arrêt du suivi"` — even while OTHER LTAs in the same batch were still being actively polled for "Acceptée" on Portnet. From then on nothing re-checked it automatically; it needed a fresh manual relaunch.

**Fix — never give up (`electron/main.js`):**

- Removed the `manifestCheckCount >= MAX_MANIFEST_CHECKS` drop from `retryWaitingManifest()` (monitor) and `manifestWatchTick()` (idle watcher). A waiting-manifest LTA is now re-checked every `MANIFEST_CHECK_INTERVAL_MS` (1 h) for as long as the app runs — never auto-dropped (only removed when it actually progresses, is deleted, or the folder is gone). Removed the now-unused `MAX_MANIFEST_CHECKS` constant.
- `MANIFEST_ONLY_MAX_CYCLES` (the monitor's own idle-loop lifetime cap, previously derived from `MAX_MANIFEST_CHECKS` ≈ 3 h) is now a flat, generous crash-safety backstop (~30 days of 1-min cycles) that should never fire in normal use — not a deliberate give-up point.

**Also — one manual click now sweeps every waiting-manifest LTA, not just the one clicked** (per the user's explicit ask): `retryWaitingManifest(force = false)` — when `force` is true it bypasses the interval for every item in `manifestRetry`, and the inner `runAutomationTask` call now also receives `forceManifestRecheck: force` (needed — its own independent throttle guard would otherwise silently re-block it). `drainInjectionQueue()` calls `retryWaitingManifest(true)` whenever the operator has just queued anything via Lancer / Tout lancer / Ajouter au traitement, covering the "a batch/monitor is already running" case. For the no-batch case, new `sweepManifestWatchExcept(excludeFolderPath)` sweeps every OTHER entry in the idle watcher's `manifestWatch` registry; wired into the `automation:run` IPC right after the single Lancer's own run.

**Files changed:** `electron/main.js`

---

## 2026-10-01 — Fix: "Ajouter au traitement" silently did nothing for a waiting-manifest LTA

**Bug (from the log):** with 3 LTAs sitting at `waiting_manifest` (manifest re-check interval 1 h), the operator clicked "Ajouter au traitement" / "Tout lancer" to force an immediate re-check. The log showed `Starting automation for: 2EME …` — the very first line inside `runAutomationTask` — then nothing: no BADR activity, no error, no further log line. The card just stayed on "waiting-manifest". From the operator's side, the click visibly did nothing.

**Root cause:** `runAutomationTask`'s own manifest-recheck throttle (`manifestCheckThrottled`, added for the background watcher/restart case) sits at the very top of the function and returns immediately — `sendProgress(id, "waiting-manifest")`, no `sendLog` — whenever the last check was less than `MANIFEST_CHECK_INTERVAL_MS` ago. It didn't distinguish a PASSIVE re-check (background watcher, app restart — where waiting out the interval is the whole point) from an EXPLICIT user click (Lancer / Tout lancer / Ajouter au traitement — where "check now" is exactly what was asked for), so a deliberate click 8 minutes after the last check was silently swallowed.

**Fix (`electron/main.js`):** new `runAutomationTask(ach, { forceManifestRecheck })` option — bypasses the throttle (and logs "re-vérification du manifeste demandée — nouvel essai immédiat") when true. Set `true` at the three user-initiated call sites: `drainInjectionQueue` (Ajouter au traitement while a batch runs), the `runAllAutomationTasks` per-LTA loop (fresh Tout lancer), and the `automation:run` IPC (single Lancer). Left `false` (default) at the two background call sites — `retryWaitingManifest` and `manifestWatchTick` — which already pre-filter on `manifestCheckThrottled` before ever calling `runAutomationTask`, so they're unaffected and keep respecting the interval as designed.

**Files changed:** `electron/main.js`

---

## 2026-09-28 — Fix: "Timeout 30000ms exceeded while waiting for event download" during BADR finalize

**Root cause:** `waitForEvent("download")` on the two BADR popups (`popup`, `detailPopup` in `badrDsCombineFinalize.js`) never got `config.timeout` (120 s) applied — a popup opened via `window.open` is a fresh Playwright Page that does NOT inherit `setDefaultTimeout` from `this.page` (only the original BADR page had it set, in `badrConnection.js`). So the download wait silently used Playwright's built-in 30 s default, which a slow BADR server-side PDF render (or an occasional swallowed click) can exceed — not a network/connection problem.

**Fix (`src/badr/badrDsCombineFinalize.js`):**

- `popup.setDefaultTimeout(config.timeout)` / `detailPopup.setDefaultTimeout(config.timeout)` right after each popup is created (3 sites, incl. `printRegisteredDumByRef`'s popup).
- The "Imprimer autorisation entrée marchandise" click + download wait is now retried up to 3× with a 90 s timeout per attempt (re-clicking is safe — no declaration state changes).

**Also added — automatic finalize retry in the batch monitor (`electron/main.js`):** previously, if `finalizeAcceptedOnBadr` failed once (checkpoint left at `badrRef` set + `phase: "portnet_accepted"`, not `badr_done`), nothing retried it automatically within that monitor run — it dropped out of `pending` and just sat there until the operator clicked "Réessayer". Added `finalizeRetry` (folderPath → `{ach, attempts, nextAttemptAt}`) + `attemptFinalize` (the existing `badrBusy` guard, factored out) + `retryFailedFinalizations()`, wired into the monitor's per-cycle drain block and its `while`/break conditions (a dedicated short-wait branch handles the rare case where a failed finalize is the only thing left in the batch). Up to `FINALIZE_MAX_ATTEMPTS = 3`, 60 s cooldown between attempts; both the initial resume-loop and the live "Acceptée" detection now register failures into it. After 3 failures it still requires a manual "Réessayer" (logged clearly). Single-LTA paths (`runAutomationTask`'s `hasAcceptedPortnet`, one-off "Lancer") are unchanged — they return promptly and rely on the existing manual-retry UI, consistent with how other single-run IPCs behave.

Not yet run against live BADR — the timeout/retry fix directly targets the exact symptom in the log; the auto-retry queue is a new, additive code path (guarded to never fire when the checkpoint has already progressed) but should be watched on the next real occurrence.

**Files changed:** `src/badr/badrDsCombineFinalize.js`, `electron/main.js`

---

## 2026-09-25 — Fix: real run hung after the early pré-contrôle (must go back to BADR Accueil)

**Bug (from the 16EME log):** the early lot pré-contrôle worked ("lots complets"), but the real run's Step 1 then sat on "Opening Créer une déclaration…" forever. The pre-check left BADR inside its throw-away declaration; while a declaration is open BADR swaps the left menu (SAUVEGARDER / VALIDER / SUPPRIMER…), so DEDOUANEMENT → "Créer une déclaration" (`#_2001`) didn't exist.

- `src/badr/badrConnection.js`: `navigateToAccueil({ force })` — `force` always reloads Accueil. The old "already on Accueil — skipping" shortcut can't detect an open declaration (it lives in an iframe on the same Accueil URL).
- `electron/main.js` (`runPartielDumFlow`): right after the pre-check (match, mismatch or unavailable) → `navigateToAccueil({ force: true })`, logged as "retour à l'Accueil BADR (fin du pré-contrôle)".
- `src/badr/badrDumNormalPartiel.js` `_step1_openDeclaration`: safety net — if the DEDOUANEMENT menu isn't visible (declaration still open, e.g. after any earlier failed run), go back to Accueil first instead of timing out.

**Files changed:** `src/badr/badrConnection.js`, `electron/main.js`, `src/badr/badrDumNormalPartiel.js`

---

## 2026-09-25 — "Pas encore manifest": background watcher + BADR/Portnet keepalive

**Gap:** the manifest wait/re-check + BADR keepalive only existed inside the batch monitor, which only starts in a batch that opened a Portnet session (≥ 1 non-partiel LTA). A partiel-only batch, a single "Lancer", or an LTA added mid-run was parked at "En attente manifeste" with no re-check and no session refresh (BADR expires after ~15 min). Portnet was never refreshed during the manifest-only wait either (only polling touched it).

**Fix (`electron/main.js`):**

- **Background watcher.** Any LTA that ends `waiting_manifest` (both `prepareLotAndWeightCheck` and `runPartielDumFlow`) is registered via `registerManifestWatch`. A 45 s timer (`manifestWatchTick`) runs only while such LTAs exist AND the app is idle (`appBusy === 0`, no `batchRunning`/`monitorActive`): it (1) refreshes BADR (`badrKeepAliveOnce` — real reload + back to Accueil), (2) refreshes Portnet every 5 min (`portnetKeepAliveIfDue`, only if a session already exists and a non-partiel LTA is waiting — never opens one, so no surprise CAPTCHA), (3) re-runs each LTA once `MANIFEST_CHECK_INTERVAL_MS` (1 h) has elapsed — `runPartielDumFlow` or the full `runAutomationTask` — using the registered snapshot merged with the latest saved (operator-edited) fields. Stops per LTA when it progresses, its folder is deleted, or `MAX_MANIFEST_CHECKS` is reached.
- **Busy accounting.** `automation:run`, `automation:run-all` and `automation:declare-scelles-partiel` are wrapped in `withBusy`, so the watcher never reloads BADR mid-declaration. While the watcher's own re-check is in flight (`watcherRunning`) a new Lancer / Tout lancer / Déclarer scellés is refused with "re-vérification automatique en cours — réessayez" (the signature card is restored to its panel); if that re-check has already reached the monitor phase, launches queue into it as usual.
- **Monitor.** Its inline BADR keepalive now uses the shared `badrKeepAliveOnce`, and its manifest-only wait now also refreshes Portnet.

Limits: LTAs already `waiting_manifest` from a previous app session are NOT auto-registered on startup (the watcher only follows LTAs launched in this session; opening the app must not silently log into BADR). Re-launch them once and they're followed again. The 1 h re-check for a non-partiel LTA that finally finds its manifest needs a live Portnet session — kept alive here, but if it expired the submit prompts the CAPTCHA.

**Files changed:** `electron/main.js`

---

## 2026-09-25 — "Pas encore manifest" re-check interval: 6 h → 1 h

`MANIFEST_CHECK_INTERVAL_MS` is now `60 * 60 * 1000` (1 h). Everything derived from it follows automatically: the monitor's manifest-only wait cap (`MANIFEST_ONLY_MAX_CYCLES` = (3−1) × 60 + 60 = 180 min ≈ 3 h, so the browsers are held ≈ 3 h instead of ≈ 13 h) and the log wording ("dans ~1 h"). Still max 3 checks, email only once, last-check time persisted across restarts. **Files changed:** `electron/main.js`

---

## 2026-09-25 — Partiel: pré-apurement check BEFORE filling the declaration

Two or more lots in the lot lookup used to go straight into filling the BADR partial declaration (Entête → Transport → Caution) and only checked colis/poids at Step 5 — so a partiel still missing its 3rd/4th vol was discovered after all that work (see the 16EME log: steps 1–4 ran, then "En attente du 3ème vol").

- `src/badr/badrDumNormalPartiel.js`: new `precheckLots(ach, badrConn)` — opens a throw-away declaration (`_step1_openDeclaration`), runs `_step5_preapurement` over all lots, saves nothing. New `mismatchStatePatch(result)` (the state Step 5 writes on a mismatch), now shared by `run()` and the pre-check.
- `electron/main.js` (`runPartielDumFlow`): after the lots are collected and before `dum.run`, run the pre-check. Mismatch → set the same state and throw into the existing catch, which sends the usual email ("En attente du Nème vol" / poids différent) and sets the card badge. Match → continue. **Fail-open**: if the pre-check itself errors, log a warning and run the normal flow (Step 5 remains the safety net).
- Cost: a complete partiel now does the lot registration twice (pre-check + real Step 5), roughly +40–60 s; an incomplete one stops after ~1 min instead of after Steps 1–4. `ai-docs/PREAPUREMENT-FLOW.md` §4 updated.

Not yet verified against live BADR: running Step 5 right after Step 1 (before Entête) in the throw-away declaration. If it misbehaves, the fail-open path keeps the old flow working.

**Files changed:** `src/badr/badrDumNormalPartiel.js`, `electron/main.js`, `ai-docs/PREAPUREMENT-FLOW.md`

---

## 2026-09-24 — "Pas encore manifest" re-check interval: 15 min → 6 h

`MANIFEST_CHECK_INTERVAL_MS` is now `6 * 60 * 60 * 1000` (was 15 min) in `electron/main.js`. Still persisted in `manifestLastCheckAt` (a relaunch after 6 h re-checks) and still `MAX_MANIFEST_CHECKS = 3`, email only once.

- The monitor's "only waiting-manifest LTAs left" loop ticks every minute and used to give up after `maxAttempts = 240` cycles (4 h) — that would have quit **before** the first 6 h re-check. New `MANIFEST_ONLY_MAX_CYCLES = (MAX_MANIFEST_CHECKS-1) × interval + 60 min` ≈ 780 cycles ≈ 13 h, so the re-checks at 6 h and 12 h actually happen.
- The per-minute "En attente du manifeste…" log line now prints once per ~30 min; log messages show the interval dynamically (`manifestIntervalLabel()`, e.g. "6 h") instead of "~15 min".

Trade-off: while only waiting-manifest LTAs remain, the app keeps the Portnet/BADR browsers open up to ~13 h. If a manifest appears after hours of idle, the Portnet page may have timed out; the submit then fails and is retried only at the next interval.

**Files changed:** `electron/main.js`

---

## 2026-09-24 — Stats strip hidden

The Total / En cours / En attente / Terminés / Erreurs row above the cards is hidden to free vertical space. It is behind `const SHOW_STATS = false` in `src/ui/App.jsx` (set `true` to restore). Note the strip also doubled as the card filter, so filtering by status is unavailable while it is hidden. **Files changed:** `src/ui/App.jsx`

---

## 2026-09-24 — Zoom: default 90%, and it is NOT remembered across restarts

Default zoom is now **90%** (`DEFAULT_ZOOM = 0.9` in `electron/main.js`). Reverted the "remember zoom" behaviour from the entry below: the level lives only in memory for the current run (so a dev-HMR page reload keeps it) and **every app restart starts at the default**. Removed `userData/zoom.json`, `loadZoom` and the persist logic. Buttons, Ctrl +/-/0 and Ctrl+wheel are unchanged.

**Files changed:** `electron/main.js`

---

## 2026-09-24 — On-screen zoom control (bottom bar) + Ctrl+wheel (persistence since removed, see above)

The app already zoomed to 80% with hidden Ctrl +/-/0 shortcuts. Added visible controls and made the level stick.

- `electron/main.js`: one zoom owner — `applyZoom` / `stepZoom("in"|"out"|"reset")` (clamp 50–150%, step 10%, default 80%). Level persisted in `userData/zoom.json` and re-applied on every load; pushed to the renderer via `zoom-changed`. New IPC `zoom:get` / `zoom:step`; Ctrl +/-/0 now use the same functions.
- `electron/preload.js`: `getZoom`, `stepZoom`, `onZoomChanged`.
- `src/ui/components/ZoomControl.jsx` (new): `[−] [80%] [+]` (click % = reset) **and** the **Ctrl + mouse-wheel** gesture (throttled 120 ms, `preventDefault` so Chromium's own zoom doesn't double-step).
- `src/ui/App.jsx`: new always-visible footer row — live-log bar on the left (still hidden on the Journal tab) + `ZoomControl` on the right, in the bottom margin.

**Files changed:** `electron/main.js`, `electron/preload.js`, `src/ui/App.jsx`, `src/ui/components/ZoomControl.jsx` (new), `src/ui/components/Header.jsx` (unchanged in the end)

---

## 2026-09-24 — Documentation: BADR pré-apurement check, all outcomes

New `ai-docs/PREAPUREMENT-FLOW.md` (docs only, no code change): how `badrPreapurement.js` reads Poids brut / Nbre contenant, then the full decision tree for DS Combinée (colis same/differ × poids gap 0 / ≤5 / 5–20 / >20 / ≤2 / >2 kg) and for the partiel Step 5 (waiting next vol / poids mismatch / ≤1 kg rounding / all OK), with phases, badges, emails, tolerances and where each constant lives. Also records two gotchas found while reading: the partiel Step 5 hard-codes année `"2026"`, and the DS/partiel screenshots capture different regions.

**Files added:** `ai-docs/PREAPUREMENT-FLOW.md`

---

## 2026-09-10 — Signed DUM PDF filename → DS*<ordinal>\_DUM_NORMAL_SIGNE*<serie><cle>

The emailed signed-DUM PDF was named from the raw folder (`3EME 13460929-13460930-DUM-NORMAL-SIGNE-4885P.pdf`). Now it's `DS_3eme_acheminement_DUM_NORMAL_SIGNE_4885P.pdf`.

- `electron/main.js` (`declareScellesPartielFlow`): `safeName` built from `acheminementOrdinal(id)` slugified (French accents → ASCII, non-alnum → `_`) → `DS_${ordSlug}_DUM_NORMAL_SIGNE_${serie}${cle}`. Falls back to the folder name if there's no leading number.

**Files changed:** `electron/main.js`

---

## 2026-09-10 — Partiel Articles "Valeur déclarée": convert a USD manifest total to MAD

In `badrDumNormalPartiel.js` Step 8 (Articles), `valDec = fretMAD + totalValue` added the manifest `totalValue` **as-is** assuming MAD — so when the manifest currency was **USD**, it added USD onto a MAD fret → wrong declared value.

- New `_getUsdMadRate(iframe)` helper: BADR's own `#mainTab:form0:id_tauxChange` (read via `textContent`, so it works from the Articles tab where that span is on the hidden Entête tab) → live `fetchMADRate("USD")` → fallback 10. Step 2 (Entête) refactored to use it.
- Step 8: when `ach.currency === "USD"`, `totalValue` is now converted to MAD (`× tauxChange`) before adding to `fretMAD`; MAD manifests are used as-is. `fret` conversion (via `mawbCurrency` rate) unchanged.

**Files changed:** `src/badr/badrDumNormalPartiel.js`

---

## 2026-09-09 — Colis mismatch: a small weight gap already means "partiel", not "rectify"

Follow-up to the 2026-08-28 colis-mismatch logic: the "weight also differs" threshold was `> 20 kg`, so colis-differ + a small weight gap (e.g. BADR 61 colis / 1442 kg vs saisie 64 / 1447 = 5 kg) was wrongly emailed as "rectifier le nombre de colis" instead of partiel.

- `electron/main.js`: replaced `POIDS_PARTIAL_THRESHOLD = 20` with `POIDS_MATCH_TOLERANCE = 2` kg. Now, when the colis count differs: **any** weight gap beyond rounding (~5 kg included) → **partiel LTA** ("tous les vols ne sont pas encore arrivés — à traiter en DUM Normale Partiel"); only a weight that **matches within rounding** → the "rectifier le nombre de colis" mail. The colis-MATCH weight check below (≤5 kg tolerated, take BADR weight) is unchanged.

**Files changed:** `electron/main.js`

---

## 2026-09-09 — Relaunching a "waiting 2nd vol" partiel now actually re-checks BADR

Clicking "Lancer" on a `partiel_waiting_lots` LTA logged _"en attente du 2ème vol — rien à faire"_ and did nothing — it could only be relaunched by toggling the Partiel checkbox off/on. Cause: an early-return guard at the top of `runPartielDumFlow` bailed whenever the checkpoint was `partiel_waiting_lots`, so it never re-ran the lot lookup.

- `electron/main.js`: removed that guard — an explicit relaunch now re-does the lot lookup (proceeds if both vols are in BADR, else re-sets `partiel_waiting_lots`). Also removed `partiel_waiting_lots` from `noSessionPhases` so the batch opens BADR to re-check.
- `src/ui/App.jsx`: removed `partiel_waiting_lots` from `NON_LAUNCHABLE_PHASES` (and its skip reason) so **Tout lancer** also re-checks it, not just the per-card Lancer.

**Files changed:** `electron/main.js`, `src/ui/App.jsx`

---

## 2026-09-09 — "Tout lancer" now explains skips + fix partiel-waiting-lots badge after restart

Confusing case: after a restart, LTAs stuck at `partiel_waiting_lots` (waiting for the 2nd vol) showed a plain "En attente" badge and "Tout lancer" silently skipped them → only "Aucun LTA complet".

- `src/ui/App.jsx` `checkpointToStatus`: added the missing `partiel_waiting_lots → "partiel-waiting-lots"` case, so after a scan/restart the badge correctly reads "En attente prochain vol" (not a generic idle "En attente").
- `src/ui/App.jsx` `handleRunAll`: now logs a **per-LTA skip reason** (mirroring `computeLaunchable`) — ref mismatch, non-launchable phase (partiel_skip / partiel_waiting_lots / waiting-signature / weight_mismatch / done), missing fields, or out-of-range value — instead of only the opaque "Aucun LTA complet". These phases are skipped on purpose; the operator uses the card's own **Lancer** to force one.

**Files changed:** `src/ui/App.jsx`

---

## 2026-09-09 — Mismatch screenshot: capture the whole Préapurement block

The mismatch/partiel email screenshot captured only the "Lot de dédouanement" panel. Now it captures the **entire block** (`#mainTab:form3:preap_details`): Recherche du lot (Type DS / Référence DS / Lieu de chargement / Référence lot) **and** Lot de dédouanement (Poids brut / Nbre contenant / Tare) + Confirmer — so the email shows the full context.

- `electron/main.js` `captureBadrPreapShot`: try `preap_details` → `panelDecExistante` → `declarationExistante` (widest → narrowest), scroll into view, capture; iframe/full-page fallback unchanged.

**Files changed:** `electron/main.js`

---

## 2026-08-28 — Every email now names the acheminement ("3éme acheminement — …")

Only the done / "en cours validation" mails carried the acheminement ordinal (via `buildAcheminementSubject`). The mismatch / no-manifest mails didn't.

- `electron/main.js`: new `subjectWithOrdinal(folderName, subject)` = `"<Nème acheminement> — <subject>"` (no-op when the folder has no leading number). Wrapped every remaining subject: "LTA partielle…", "Le poids trouvé… différent…" (colis + weight, DS + partiel), "En attente du Nème vol".
- `src/badr/badrLotLookup.js`: `searchLot`/`_parseResults`/`_sendNoResultEmail` now take a `subjectPrefix`; main.js passes `acheminementOrdinal(id)` so **"[BADR] Pas encore manifest"** is prefixed too.

**Files changed:** `electron/main.js`, `src/badr/badrLotLookup.js`

---

## 2026-08-28 — Colis mismatch: use weight to tell "partiel LTA" from a data error + screenshot the lot panel

**Behavior change (`electron/main.js`, DS Combinée pré-apurement):** when BADR's `Nbre contenant` differs from the LTA, the app now checks the weight too:

- **Colis differ AND poids differ (> 20 kg)** → the shipment is split across flights → **partiel LTA, not DS Combinée**. Sets `partiel_skip`, emails _"LTA partielle (à traiter en Partiel, pas en DS Combinée)"_ with both colis and poids.
- **Colis differ but poids matches** → genuine colis mismatch → the existing _"Le poids trouvé dans le système BADR est différent…"_ / "rectifier le nombre de colis" email (subject unchanged).

Previously any colis mismatch sent the single "rectify colis" mail regardless of weight.

**Screenshot (`captureBadrPreapShot`):** now scrolls the **"Lot de dédouanement"** panel (`#mainTab:form3:declarationExistante` — Mode de transport / Poids brut / Nbre contenant / Tare) into view inside the iframe and captures _that panel_ directly, so the attached image shows the poids + colis. Falls back to the iframe element, then full page.

**Files changed:** `electron/main.js`

---

## 2026-08-20 — Editing the shipper field kept resetting to the extracted value

Editing a partiel LTA's shipper (to correct a bad extraction) snapped back to the extracted name mid-typing: `acheminement:save` re-ran MAWB extraction whenever it saw an **empty** shipper on a partiel LTA — which happens the moment you clear the field to retype — and `handleChange`'s `.then()` overwrote your input with the result.

**Fix:** the save now carries **which field changed** (`changedKey`), and extraction runs only when the **partiel checkbox itself** was toggled (`changedKey === "partiel"`, or `undefined` for legacy callers) — never on a `shipperName` (or any other field) edit.

- `electron/preload.js`: `saveAcheminement(folderPath, data, changedKey)`.
- `electron/main.js` (`acheminement:save`): gate the auto-extract on `changedKey`.
- `src/ui/App.jsx`: `handleChange` passes `key`; the status-event persist passes `"sequenceNumber"` so it never re-extracts.

**Files changed:** `electron/preload.js`, `electron/main.js`, `src/ui/App.jsx`

---

## 2026-08-20 — Shipper mis-match: city name used as a distinctive fragment

Wrong shipper on several LTAs: the real shipper `SHENZHEN SHENGSILI TRADING CO., LTD` was captured as a candidate, but `matchAgainstKnown` returned `STG INTERNATIONAL LOGISTICS (SHENZHEN)` from `known_companies.json`. Not a Gemini/Vision issue — Vision only reads currency/fret/pieces/weight; the shipper comes from text candidates matched to known companies.

**Cause:** after dropping generic words, the only "distinctive" fragment of `STG INTERNATIONAL LOGISTICS (SHENZHEN)` was the **city** `SHENZHEN` (inside `()`). The code stripped `()` from the candidate but not from the known-company name, so `SHENZHEN` matched any SHENZHEN-based shipper.

**Fix (`src/utils/mawbShipperExtract.js`):**

- `matchAgainstKnown`: strip parenthesized city/location from the known name too before extracting fragments; the all-generic fallback now requires strict containment of the stripped name.
- Added city/region names (SHENZHEN, GUANGZHOU, SHANGHAI, …) + `BRANCH` to `GENERIC_LOGISTICS_WORDS` so a city never discriminates.
- Verified: the SHENGSILI candidate no longer false-matches STG (→ falls to Gemini); a real `STG INTERNATIONAL LOGISTICS (SHENZHEN)CO., LTD` still matches (strict); `FIXLINK`-type distinctive matches still work.

Note: already-extracted LTAs keep the wrong name (mawbExtracted flag skips auto re-extract) — use the per-card **↻ Rescan** to re-pull them.

**Files changed:** `src/utils/mawbShipperExtract.js`

---

## 2026-08-20 — Partiel signature: empty the serie input + allow declaring mid-run

Two problems on the partiel "Signature manuelle requise" panel: the signed-serie input was **pre-filled** with the validated `dumSerie` (operator must type the serie BADR shows after signing — only they know it), and the input/button were **disabled while a batch ran** (`disabled={isGlobalRunning}`) — which now bites more because the monitor stays active longer (waiting-manifest/error retries), leaving a partiel stuck at "waiting signature" un-declarable.

- `src/ui/components/AcheminementCard.jsx`: `signedSerie` now starts **empty** (`useState("")`); the validated serie is shown only as a placeholder hint (`ex: 5191 (à confirmer sur BADR)`). Input is always editable + `autoFocus`; "Déclarer scellés" is gated only on `signedSerie.trim()` (no longer on `isGlobalRunning`). Removed the now-unused `isGlobalRunning` prop.
- `electron/main.js`: extracted the declaration into `declareScellesPartielFlow(folderPath, signedSerie)`. The IPC now **queues** the declaration (`declarationQueue`) when `monitorActive`, and the monitor loop drains it (`drainDeclarationQueue`, guarded by `badrBusy`) so declaring never races the monitor's own BADR work. When idle it runs directly as before.
- `src/ui/App.jsx` `handleDeclareScelles`: handles the `queued` result (info log) and no longer toggles the global running flag while a batch is active.

**Files changed:** `src/ui/components/AcheminementCard.jsx`, `electron/main.js`, `src/ui/App.jsx`

---

## 2026-08-19 — Stop auto re-scan from clobbering verified partiel MAWB fields + "Rescan" button

**Bug:** while a batch runs and the operator adds another LTA folder, the watcher fires an automatic re-scan. That re-ran the MAWB extraction (the condition `mawbNbrPieces == null || mawbGrossWeight == null` fires whenever Vision didn't return pieces/weight) and **overwrote the operator's verified `shipperName` / `mawbCurrency` / `fretValue`** in `acheminement.json`.

**Fix — extract once, re-extract only on explicit request:**

- `electron/main.js` (`scanSingleAcheminement`): new persisted `mawbExtracted` flag. Extraction runs only when `!mawbExtracted` (set true after any attempt, incl. no-data). So auto re-scans of existing folders **never re-extract** → verified fields are safe; new folders still extract on first scan → still appear. The extraction patch also now guards every auto-filled field with `!userEdited(...)`. Added `mawbExtracted` to `SAVED_FIELDS` + scan output; partiel-toggle extraction sets it too.
- New IPC `acheminement:rescan-mawb` (+ `preload.rescanMawb`): the ONLY re-extraction path — clears `mawbExtracted` and drops the edit-locks on `shipperName`/`mawbCurrency`/`fretValue`, then re-scans that one folder and returns it.
- `src/ui/App.jsx` `handleRescanMawb` + `src/ui/components/AcheminementCard.jsx`: partiel cards get a **"↻ Rescan"** button next to "Lancer" (skeleton while running) that forces a fresh MAWB extraction on demand.

Net: automatic re-scans only pick up new folders; existing cards' verified values are never touched unless the operator clicks Rescan.

**Files changed:** `electron/main.js`, `electron/preload.js`, `src/ui/App.jsx`, `src/ui/components/AcheminementCard.jsx`

---

## 2026-08-19 — Partiel card shows all found series (one per part)

For a partiel LTA whose BADR lot lookup returns 2+ rows, each part has its own série. The card now displays **all** of them (read-only) instead of the single "Séquence" input; "Lieu de chargement" stays single (same for every part).

- Data already collected/persisted: `runPartielDumFlow` writes `partiels = [{serie, cle, lieu, ref}, …]` to `acheminement.json` (SAVED_FIELDS + scan output already carry it), so no backend change.
- `src/ui/components/AcheminementCard.jsx`: when `ach.partiel && ach.partiels.length > 0`, render "Séquences trouvées (N parts)" with one read-only `serie cle` field per part (e.g. `5406 X`); otherwise keep the single editable "Séquence (optionnel)". Non-partiel behavior unchanged.

**Files changed:** `src/ui/components/AcheminementCard.jsx`

---

## 2026-08-19 — Partiel: email the REAL signed DUM, not the provisional run PDF

The PDF saved during the partiel run is provisional (pre-signature). After the operator signs manually + declares scellés, the app now fetches the **registered (signed)** DUM and emails that instead.

- `src/badr/badrDsCombineFinalize.js`: new `printRegisteredDumByRef(bureau, regime, annee, serie, cle, {saveDir, saveName})` — DEDOUANEMENT → Services (`a#_2051`) → "Rechercher par référence" (`a#_2052`/cf2052, opens a popup) → fill `rootForm:_bureauId/_regimeId/_anneeId/_serieId/_cleId` + tick `rootForm:selectcheckbxDecEnreg` ("Déclaration enregistrée") → Valider (`rootForm:btnConfirmer`) → IMPRIMER (`a#secure_imprimer`, searched across popup + iframes) → capture the download, save to the LTA folder (+ Downloads copy). Menu open retries 3× via `navigateToAccueil`.
- `electron/main.js` (`automation:declare-scelles-partiel`): after scellés + `partiel_done`, `navigateToAccueil` → `printRegisteredDumByRef("301","085", currentYear, serie, cle, …)` → persist `signedPdfPath` → email attaches **that** (bureau 301 / régime 085 fixed). Removed the provisional `state.pdfPath` attachment; on print failure the email still goes out **without** attachment (non-fatal — scellés already declared).

**Files changed:** `src/badr/badrDsCombineFinalize.js`, `electron/main.js`

---

## 2026-08-19 — Reference: partiel post-signature (declare-scellés) flow (docs only, no code change)

Documented the flow after the operator signs the DUM manually and enters the signed série in the app:

1. Card "Déclarer scellés" → `App.handleDeclareScelles` → `window.api.declareScelles` → IPC `automation:declare-scelles-partiel` (`electron/main.js`).
2. Handler validates + normalizes the signed série (strips whitespace, drops leading zeros, uppercases clé; digits-only reuses stored `dumCle`); ensures BADR session + Accueil.
3. `BADRDsCombineFinalize.declarerScellesPartiel(301, 085, serie, cle, scelle1, scelle2)` → `_fillScellesForm`: DEDOUANEMENT → Déclarer scellés (partiel `a#_1225`/cf1225), search by bureau/régime/année/série/clé → Confirmer, then Numéro Pince (last-2 of each scellé, `06-07`) + Nombre=2, add both scellés (polled, retried), re-set Nombre to list size, final Confirmer, require "Opération effectuée avec succès".
4. Success → phase `partiel_done`, email the DUM PDF (`state.pdfPath`), card → Terminé. Failure → card returns to `partiel-waiting-signature` with the error (retry just this step, no full re-run).

**Files (reference only):** `src/ui/App.jsx`, `electron/main.js`, `src/badr/badrDsCombineFinalize.js`

---

## 2026-08-19 — Partiel upload: wait for the blockUI spinner to actually clear

**Bug:** on a slow BADR, a FACTURE upload failed with _"Upload of FACTURE did not appear in the document list"_ even though the "Traitement en cours…" spinner was still visible.

**Root cause** (`src/badr/badrDumNormalPartiel.js` `_uploadOne`): the wait was `iframe.locator(".ui-blockui-content").first().waitFor({state:"hidden", timeout:45000})`. BADR has several `.ui-blockui-content` nodes; `.first()` matched an already-hidden one and returned instantly, so the row-check ran while the real spinner was still processing → false failure.

**Fix:** wait for the **visible** blockUI to clear — `iframe.locator(".ui-blockui-content:visible")` polled until `count() === 0`, patient up to **3 min** (logs "Traitement BADR en cours…" once so a long wait doesn't look frozen); throws a clear "BADR still processing after 3 min" only if it truly never clears. Only then poll the document list for the row (and re-wait if BADR fires another spinner). The active spinner (`display:block` inline, despite a `ui-helper-hidden` class) is correctly seen as visible.

**Files changed:** `src/badr/badrDumNormalPartiel.js`

---

## 2026-08-18 — Wider scrollbar for remote (AnyDesk-from-phone) users

The right-hand scrollbar was only 6px wide — too thin to grab with a cursor when controlling the desktop via AnyDesk from a phone.

- `src/ui/index.css`: `::-webkit-scrollbar` width/height **6px → 16px**; thumb gets a 4px transparent border + `background-clip: content-box` (visible gap, full 16px stays grabbable) and `min-height/width: 48px` for an easy target on long content. Added a Firefox `scrollbar-width: auto` + `scrollbar-color` fallback (harmless in Chromium/Electron).

Applies globally to every scroll area (cards grid, log panel, dropdowns).

**Files changed:** `src/ui/index.css`

---

## 2026-08-03 — AliExpress (AE) detection from the MAWB "Issuing Carrier's Agent"

New MAWB field **`issuingAgent`** = the "Issuing Carrier's Agent Name and City" box (a distinct field, **not** the shipper — shipper/company extraction untouched). When that agent matches a known AliExpress marker (e.g. **"TRIMANSON EXPRESS LIMITED"**), the LTA is flagged **AE** so the operator verifies the declared value before submitting to customs.

- `src/utils/mawbShipperExtract.js`: `ALIEXPRESS_AGENT_MARKERS` + `detectAliExpressAgent()`. The Vision supplement (`supplementCurrencyFretViaVision`, runs for every text MAWB) now also reads `issuing_agent`. `extractMawbMeta` returns `issuingAgent` + `aliexpress`/`aliexpressAgent`, **detecting AE from the agent field only** (raw-text scan kept solely as a fallback when the agent field is unreadable). **Add markers to that array.**
- `electron/main.js`: both extraction sites persist `issuingAgent` + `isAliExpress` + `aliexpressAgent` (added to `SAVED_FIELDS` and scan output) and log a warning; runs for all LTAs with a MAWB.
- `src/ui/components/AcheminementCard.jsx`: AE cards get an orange **ring**, an **"AE"** pill by the name, and a bold banner naming the agent — _"⚠️ AE — ALIEXPRESS détecté. Vérifiez impérativement la valeur totale…"_.

Limitation: relies on Gemini Vision reading the agent box; if Vision is unavailable it falls back to a raw-text marker scan.

**Files changed:** `src/utils/mawbShipperExtract.js`, `electron/main.js`, `src/ui/components/AcheminementCard.jsx`

---

## 2026-07-24 — CRITICAL: manifest currency (USD) frozen at stale default (MAD)

**Bug (Portnet penalty risk):** an LTA added live had manifest currency **USD** (correctly extracted + logged), yet the card and `acheminement.json` kept `currency: "MAD"` — the default. Submitting the wrong devise to Portnet risks penalties.

**Root cause — the same "stale value shadows fresh extraction" in 3 layers:**

1. Scan build (`pickSavedOrExtracted`) — extracted wins → returned USD ✓ (fine).
2. UI re-scan merge (`preferNonEmptyPrev`, `handleRefresh`) — kept the non-empty prior `MAD`, discarding the fresh USD ✗.
3. Backend launch (`currencyMerged`) — preferred `acheminement.currency` (MAD) over freshly re-extracted `manifestPdfMetrics.currency` (USD) ✗.

The first live scan (PDF still parsing) produced `MAD`; once it became the "previous" UI value / persisted default, every later corrected scan was shadowed.

**Fix — manifest PDF is source of truth; only an explicit operator edit overrides it.** Added lightweight edit-tracking (`_editedFields`, persisted):

- `App.jsx handleChange`: records the edited key into `_editedFields`.
- `App.jsx handleRefresh`: fresh scan value wins per field unless it's in `_editedFields`; voids `valueRangeAck` if currency/value actually changed. Removed `preferNonEmptyPrev`.
- `main.js` scan build: honors `_editedFields` for currency/total; passes `_editedFields` + `valueRangeAck` through so they survive scans/restarts.
- `main.js` launch: `currencyMerged`/`totalMerged` prefer the re-extracted manifest value unless edited; logs a warning when overriding a stale saved currency. Value-range safety-net now evaluated on the **merged** currency/value.

Existing broken `acheminement.json` self-heals on the next scan/launch (empty `_editedFields` → manifest wins).

**Files changed:** `src/ui/App.jsx`, `electron/main.js`

---

## 2026-07-23 — Manifest re-check: throttle to 15 min / 3 tries + email once (stop the spam)

**Problem:** after making "Pas encore manifest" retryable (2026-07-22), the monitor re-checked BADR every ~1 min, and `badrLotLookup._sendNoResultEmail` fired on every empty result → an email a minute when the only LTA had no manifest yet.

**Fix — idempotent, persisted throttle (`electron/main.js` + `src/badr/badrLotLookup.js`):**

- `searchLot(ref, { emailOnEmpty })` — new option threaded into `_parseResults`'s `sendNoResultEmail`. Callers pass `emailOnEmpty: !checkpoint.manifestNotified`, so the "Pas encore manifest" email is sent **once**, not on retries.
- Both `isEmpty` sites persist on the checkpoint: `manifestCheckCount` (+1), `manifestLastCheckAt` (now), `manifestNotified` (true).
- `manifestCheckThrottled(checkpoint)` → true if `< 15 min` since `manifestLastCheckAt`. `MANIFEST_CHECK_INTERVAL_MS = 15 min`, `MAX_MANIFEST_CHECKS = 3`.
- `runAutomationTask`: if phase is `waiting_manifest` and throttled → returns `{ waitingManifest, throttled }` immediately (no BADR, no email) — this also guards the **restart** path (a relaunch < 15 min after the last check doesn't re-hit BADR).
- Monitor `retryWaitingManifest`: skips throttled LTAs (no work), and once `manifestCheckCount >= 3` **drops** the LTA from the retry list so the batch ends (it stays `waiting_manifest`, re-launchable). Persisted `manifestLastCheckAt` means a **relaunch next day re-checks** (≥ 15 min elapsed) and picks up a manifest that appeared overnight.

Net: at most one BADR check + one email per 15 min per LTA, across restarts; ~3 checks then the monitor lets go.

**Files changed:** `electron/main.js`, `src/badr/badrLotLookup.js`

---

## 2026-07-22 — "Pas encore manifest" is now retryable, not a hard error

**Problem:** when BADR lot lookup found no manifest yet, the LTA was set to `phase: "error"` and abandoned — it blocked nothing else, but it was never retried (even on restart, because `computeLaunchable` excludes `error`). The operator wanted: process the LTAs whose manifest IS ready, and meanwhile keep re-checking the manifest-less ones until their manifest appears.

**Fix:**

- Both lot-lookup `isEmpty` sites (`prepareLotAndWeightCheck` + `runPartielDumFlow`) now set `phase: "waiting_manifest"` (error cleared), `sendProgress(id, "waiting-manifest")`, and return `{ success: false, waitingManifest: true }` — **not** an error. Since `waiting_manifest` isn't in the UI's non-launchable set, a re-run re-attempts it.
- `runAllAutomationTasks` collects the batch's waiting-manifest LTAs and passes them to `monitorPendingPortnetRequests(toProcess, portnetPage, waitingManifest)`.
- The monitor loops while `pending.size > 0 || manifestRetry.length > 0`. Each poll cycle (badrBusy-guarded, alongside the injection drain) `retryWaitingManifest()` re-runs the lot lookup+submit for each: manifest ready → submitted on the live sessions and added to the polling set; still empty → kept for next cycle. When only waiting-manifest LTAs remain (nothing to poll), it waits ~1 min and re-checks, bounded by `maxAttempts` (240 ≈ 4 h) so the batch can't hang forever — leftovers stay `waiting_manifest` (re-launchable), never error.
- UI: new `waiting-manifest` status → amber "En attente manifeste" badge (StatusBadge), phase mapping in `checkpointToStatus`, and an amber card banner ("Manifeste pas encore disponible dans BADR — revérification automatique…"). Not treated as an error, so fields stay editable and the card offers a normal "Lancer".

**Files changed:** `electron/main.js`, `src/ui/App.jsx`, `src/ui/components/StatusBadge.jsx`, `src/ui/components/AcheminementCard.jsx`

---

## 2026-07-19 — "En cours validation Portnet" email: use the standard acheminement subject

**Problem:** the 30-min "still pending" email had a raw subject `<folder> — <portnetRef> — En cours validation Portnet`, unlike the other mails.

**Fix (`electron/main.js`, monitor's pending-email):** subject now uses `buildAcheminementSubject(ach.id, "DS Combinée", ltaRef)` (LTA reference, like the success mail) plus the marker → e.g. `1er acheminement DS Combinée LTA N° 235-96332110 — En cours validation Portnet`. Body shows the LTA ref and, when different, the Portnet ref.

**Files changed:** `electron/main.js`

---

## 2026-07-19 — Delete a finished (badr_done) LTA's folder while other LTAs still process

**Ask:** in a batch, once an LTA reaches `badr_done` ("Terminé"), let the operator delete its card/folder immediately — without waiting for the whole batch to finish.

**Fix:**

- `AcheminementCard.jsx`: the 🗑 delete button (only rendered in the `isDone` branch) no longer disables on `isGlobalRunning`. Safe because a done LTA's folder isn't in the monitor's active `pending` set.
- `App.jsx` `handleDelete`: after deleting + re-scanning, statuses now **merge** (`{ ...statusesFromScan(scanned), ...prev }`) instead of replacing, so deleting a done card mid-run doesn't reset the live in-progress statuses of the other LTAs. `deleteDoneFolders` uses `fs.rmSync(force)`, so it's safe alongside the batch's own end-of-run delete-done (double-delete is a no-op).

**Files changed:** `src/ui/components/AcheminementCard.jsx`, `src/ui/App.jsx`

---

## 2026-07-19 — Email attachments: use the file's basename, not the mangled full path

**Problem:** attached PDFs arrived named `C__Users_Medafrica_Desktop_portnet-app_temp_DS_1ER_….pdf` instead of `DS_1ER_….pdf`. Attachment sites pass only `{ path }` (no `filename`); nodemailer then derives the filename by splitting on `/`, so a Windows path (no `/`) is kept whole and its `:`/`\` sanitized to `_`.

**Fix (`src/utils/mailer.js`, one place — covers all callers):** map each valid attachment to `{ ...a, filename: a.filename || path.basename(a.path) }`. `path.basename` (→ `path.win32` on Windows) returns the clean basename.

**Files changed:** `src/utils/mailer.js`

---

## 2026-07-19 — Portnet: persistent Edge profile → skip login/CAPTCHA when the session is still valid

**Problem:** every app launch forced a full Portnet login + CAPTCHA, and reCAPTCHA was flaky (correct answers rejected, ~2 min to pass). Cause: `portnetLogin.js` used `chromium.launch()` + `newContext()` — a throwaway profile each launch, so no session cookie was ever kept, and an empty automated profile makes reCAPTCHA harder.

**Fix (legitimate — never solves/bypasses the CAPTCHA, just stops discarding the session):** Portnet now uses a **persistent Edge profile** like BADR already does.

- `config.js`: new `portnet.userDataDir` (env `PORTNET_PROFILE_DIR`, default `C:\Temp\portnet-edge-profile`).
- `portnetLogin.js`: `chromium.launchPersistentContext(userDataDir, { channel:"msedge", … })`; reuses the context's existing page; `close()` closes the context (flushes the profile/session cookie to disk). After navigating to the site it **races the login field vs the `/home` URL** (30 s) — if the saved session is still valid Portnet redirects to `/home`, so login + CAPTCHA are **skipped entirely**; otherwise it logs in normally (manual CAPTCHA). A real profile (cookies/history) also lowers reCAPTCHA difficulty when a login _is_ needed.

Net: CAPTCHA only when the server-side session has actually expired, not on every launch. First launch on an empty profile still needs one.

Also ticks **"Se souvenir de moi"** (`.auth-remember-me input[checkbox]`, idempotent `.check()`, non-fatal if absent) right after filling credentials → longer server-side session, so the persisted profile stays valid longer between launches.

**Explicitly not done:** automated CAPTCHA solving / bypass — it's an anti-automation control on a government system.

**Files changed:** `src/portnet/portnetLogin.js`, `src/config/config.js`

---

## 2026-07-19 — Injection queue: accept during any phase, responsive drain, skip errored

Three fixes on top of the 2026-07-17 injection queue (confirmed working in the field — queued LTAs process one at a time, skipping submitted/done):

0. **Queue during the form-fill/submit phase too.** `tryQueueDuringActiveBatch` used to queue only when `monitorActive`; during the submit/form-fill phase (`batchRunning` but not yet polling) it returned `{ busy: true }` → the UI spammed "Soumission en cours — réessayez". Now it queues whenever `batchRunning || monitorActive` — enqueuing is just an array push (never touches the browser), so it's safe mid-submission, and the monitor drains the queue once it reaches polling. So the operator can click "Ajouter au traitement" at ANY time during the run. (Edge: an all-partiel batch or one where every LTA fails during submit never opens a Portnet monitor, so those queued items aren't drained and are cleared when the batch ends — the card stays un-launched and editable, so a re-click after the batch handles it. Common non-partiel batches always monitor and drain.)

1. **Responsive drain.** `drainInjectionQueue()` only runs at the top of each poll cycle, and each cycle ended with a single `waitForTimeout(waitMs)` (1–2 min), so an LTA launched mid-wait sat idle until the wait elapsed (~1 min gap observed). The wait is now **interruptible**: it polls `injectionQueue.length` every ≤2 s and breaks early, so a just-launched LTA starts within a couple of seconds.
2. **Skip already-errored LTAs in the drain.** A `Rejetée` LTA was re-queued and re-checked because the UI's cached `automationState.phase` was still stale at click time, so `computeLaunchable` included it. `drainInjectionQueue` now reads the on-disk checkpoint and skips `phase === "error"` (checkpoint keeps its portnetRef → re-running only re-confirms the rejection, never re-submits; a real retry needs a checkpoint reset).

**Files changed:** `electron/main.js`

---

## 2026-07-17 — Manual launch of a new LTA _during_ the monitoring wait (edit + inject, no concurrent batch)

**Refines the reversal below.** The operator wanted: while the batch sits in the long "waiting for Acceptée" polling phase, be able to **edit** a newly-added LTA's card (fix a wrong extracted value) and **launch it** — reusing the open sessions, with checkpoints skipping the already-done LTAs — without a second concurrent batch and without closing browsers.

**Problem:** clicking "Tout lancer"/"Lancer" during an active run would start a **second `runAllAutomationTasks`** racing on the shared Playwright pages. And the UI locked all inputs while running, so the value couldn't be corrected.

**Fix:**

- `electron/main.js`: `batchRunning`/`monitorActive` flags + a module-level `injectionQueue`. `tryQueueDuringActiveBatch()` (used by both `automation:run` and `automation:run-all`): if a monitor is polling → push the **full ach objects** (with the operator's edits) to the queue and return `{ queued: true }`; if mid-submit → `{ busy: true }`; else run normally. `monitorPendingPortnetRequests` sets `monitorActive` and, at the top of each poll cycle (badrBusy-guarded), `drainInjectionQueue()` submits each queued LTA on the live sessions and adds it to `pending` — **skipping any already in `pending` or checkpoint-done**, so only new LTAs run. It uses the queued object as-is (no re-scan — re-scanning would let PDF extraction overwrite the very value the operator fixed).
- `src/ui/App.jsx`: `runInProgressRef`; `handleRunAll`/`handleRun` detect an in-progress run and call the IPC to **queue** (no `isRunning` toggle, no concurrent batch). "Tout lancer" stays enabled during a run (label → "➕ Ajouter au traitement").
- `src/ui/components/AcheminementCard.jsx`: card fields/checkbox/selects now disable on the card's **own** `isRunning || isDone` (not the global run flag), so a not-yet-running card stays editable while other LTAs process; its "Lancer" is likewise enabled. The declare-scellés (BADR) controls and delete stay globally gated to avoid BADR concurrency.

Flow: run 3 → they reach polling → drop + edit a 4th card → "Tout lancer" → 4th injected on next poll cycle, 3 skipped, browsers never closed.

**Files changed:** `electron/main.js`, `src/ui/App.jsx`, `src/ui/components/AcheminementCard.jsx`

---

## 2026-07-17 — Reversal: do NOT auto-process late-added LTAs (manual launch instead)

**Change of direction** (supersedes the 2026-07-09 mid-monitor auto-injection + drain loop below). Auto-submitting a newly-dropped folder was wrong for the operator's workflow: extracted values are sometimes wrong, and while a batch runs the UI is locked, so they couldn't fix a value before the app pushed the new LTA to customs.

**New behavior:** a folder added while a batch is running is left **untouched**. The current batch finishes and marks its LTAs done, the **browsers stay open** (only closed on quit, as always), and the new LTA sits as an editable, un-launched card. The operator fixes any wrong values on it and clicks **Lancer** — which reuses the live BADR/Portnet sessions (no code/CAPTCHA re-entry).

**Removed:**

- `electron/main.js`: `injectNewlyAddedLtas()` + its per-poll-cycle call in `monitorPendingPortnetRequests`, and the now-unused `acheminementMissingRequiredFields` mirror. The monitor no longer submits anything new mid-run.
- `src/ui/App.jsx`: the `handleRunAll` drain loop → back to a **single pass** over `computeLaunchable(acheminements)` (a snapshot at click time; folders added later aren't in it and aren't sent to the backend).

**Kept (still wanted):** the live folder watcher (`fs.watch` → `acheminements-changed` → `handleRefresh`) so a dropped-in folder's card appears within ~1 s — the operator just can't edit it until the batch finishes (global run-lock), which is fine because it's never auto-processed. `computeLaunchable`/`NON_LAUNCHABLE_PHASES` still gate the single pass.

**Files changed:** `electron/main.js`, `src/ui/App.jsx`

---

## 2026-07-09 — Auto re-scan drain loop: pick up late-arriving LTAs automatically

**Problem:** While a batch of N LTAs is running, a new LTA arrives by email. To add it the operator was closing the whole app, downloading the folder, and restarting — which re-triggers the BADR USB-certificate insertion and the Portnet CAPTCHA every time.

**Key realization:** the BADR/Portnet sessions are already module-level and persistent (`sharedPortnetApp`, `sharedBadrConn`); `closeSharedSessions()` only runs on app-quit or the explicit "close sessions" IPC — never after a batch. So relaunching already reuses the live browsers, and the checkpoint system already skips done LTAs and resumes submitted-but-pending ones.

**Fix — drain loop in `src/ui/App.jsx` (`handleRunAll`):** run all launchable LTAs → RE-SCAN the folder → if a new launchable LTA folder was dropped in during the run, process it too → repeat until a re-scan finds nothing new. So the operator just drops the 5th folder into the acheminements dir while 1–4 are running (which takes minutes); when 1–4 finish, the re-scan finds the 5th and processes it on the same open sessions — no restart, no code/CAPTCHA re-entry. Guards: `computeLaunchable()` (module helper) excludes done/waiting/error/missing-field LTAs via a `NON_LAUNCHABLE_PHASES` set; a per-pass launchable-ID signature stops the loop if nothing progresses (e.g. an LTA keeps erroring); hard cap of 100 passes. Delete-done runs once, after the loop fully drains.

A first cut also added a manual **⏸ Pause** button, but it was removed — pause could only take effect at LTA/poll boundaries (a form mid-fill finishes first, by design), which felt like "it's still running". The drain loop covers the real need (inject a late LTA) without it.

**Files changed:** `src/ui/App.jsx`

### Follow-up — pick up new folders _during_ Portnet monitoring (not just after the batch)

**Gap found:** the drain loop only re-scans _after_ `runAllAutomation` returns. But a batch is one long blocking call: submit all → then **monitor** (poll Portnet for "Acceptée", finalize on BADR), which can run a long time. So a folder dropped in while it's "refreshing BADR/Portnet, checking status" wasn't seen until the current LTAs finished.

**Fix (`electron/main.js`):** the Portnet poll loop itself now re-scans each cycle.

- Refactored the `folder:scan` IPC body into reusable `scanSingleAcheminement(root, name)` + `scanAcheminementsFolder(folder)` (IPC is now a thin wrapper).
- Added `acheminementMissingRequiredFields(ach)` — a CommonJS mirror of `src/ui/requiredFields.js` (keep in sync).
- Inside `monitorPendingPortnetRequests`, `injectNewlyAddedLtas()` runs at the top of each poll cycle (guarded by `badrBusy` so the keepalive timer doesn't collide): it lists subfolders, and for any not yet handled it scans just that one. If it's **fully complete** (all required fields, no refMismatch, no blocking mawbMismatch) it's submitted via `runAutomationTask(..., { stopAfterSubmit, sharedPortnetPage })` on the live sessions and added to the polling set; then the consultation page is reopened. **Incomplete** folders are logged once and left unhandled, so they're re-checked on later cycles and picked up the moment the operator finishes their fields. `handledIds`/`warnedIncompleteIds` sets prevent reprocessing and log spam. Matches the operator's ask: while monitoring the current LTAs, a new complete folder is handled automatically (as if they'd stopped + re-added it), an incomplete one is left until completed.

**Live UI refresh:** the first time the monitor sees a folder the UI doesn't have (`uiKnownIds` set), it emits an `acheminements-changed` IPC event; `preload.onAcheminementsChanged` + a new App.jsx effect call `handleRefresh()` (re-scan preserving user-edited fields), so the new LTA's **card appears immediately** during monitoring — no need to wait for the batch to end. (Verified in the field: log showed `"3EME …" soumis à Portnet — ajouté au suivi` and both LTAs polling, but the card was missing until this was added.)

**Always-live via folder watcher:** beyond the mid-monitor case, a filesystem watcher (`fs.watch`, non-recursive, 800 ms debounce) on the acheminements root — started in the `folder:scan` IPC, torn down on quit — fires the same `acheminements-changed` event whenever a folder is added/removed at ANY time (app idle, processing, whatever). So the operator can drop an LTA folder in and its card shows up within ~1 s to be filled/edited, no manual "Actualiser". Non-recursive means the scan's own nested `acheminement.json` writes don't retrigger it (no loop); the watcher is idempotent per path.

**Files changed:** `electron/main.js`, `electron/preload.js`, `src/ui/App.jsx`

---

## 2026-07-03 — Manifest ↔ MAWB weight gap: warn instead of block

**Problem:** The manifest-vs-MAWB cross-check blocked the launch on ANY weight difference (e.g. manifest 2020 kg vs MAWB 2022 kg — a 2 kg rounding gap). Weight commonly differs by a few kg and is rectifiable in the poids input, plus the authoritative BADR weight is checked downstream. Blocking on it was too strict.

**Fix:** `computeMawbVsManifestMismatch` now returns `{ blocking, warning }`:

- **colis (package count)** mismatch → `blocking` (unchanged: red banner, Lancer disabled, run stops).
- **poids (weight)** mismatch → `warning` only (never blocks).

`electron/main.js`: scan persists `mawbMismatch: mawbCheck.blocking` + new `mawbWarning: mawbCheck.warning`; both run-guards (`prepareLotAndWeightCheck`, `runPartielDumFlow`) block only on `.blocking` and log `.warning`. `src/ui/components/AcheminementCard.jsx`: new amber (non-blocking) banner for `ach.mawbWarning`; Lancer stays enabled — the user rectifies the poids input and launches.

**Files changed:** `electron/main.js`, `src/ui/components/AcheminementCard.jsx`

---

## 2026-07-03 — DS de référence: select the exact row by séquence + clé + année

**Problem:** In the Portnet "Rechercher d'une DS de référence" dialog, the same séquence (e.g. `0009557`) returns one row per year (2022 H, 2023 J, 2024 K, 2025 L, 2026 M). The code paginated to the last page and clicked the **last-visible row** — positional. On a slow network the current-year (2026 M) row could render a beat after the older ones, so the grid's "lastVisible" was still 2025 L → wrong DS de référence selected → invalid declaration.

**Fix:**

- `electron/main.js` (fillEntete call): now passes `cle: lotInfo.cle` and `annee: lotInfo.annee` (both already produced by BADR lot lookup / manual-sequence path).
- `src/portnet/portnetDsCombine.js`: `searchAndSelectDSReference(sequenceNum, expectedCle, expectedYear)` → new `_selectDsReferenceRow` scans **every page** and clicks the row whose `refSequence` **and** `refAnnee` (== current year) **and** `refcle` all match. Never a positional pick. Retries up to ~20 s (re-scans from page 1) so a late-rendering current-year row is still found. If no exact match ever appears, it **throws** a clear French error instead of selecting the wrong row (`année` defaults to `new Date().getFullYear()`; `clé` is a safety double-check since séquence+année already identify a unique row).

**Files changed:** `src/portnet/portnetDsCombine.js`, `electron/main.js`

---

## 2026-06-25 — "Lancer tous": don't open Portnet for an all-partiel batch

**Problem:** With only partiel (DUM Normale) LTAs in the folder, "Lancer tous" still launched the Portnet session (CAPTCHA prompt) alongside BADR. Partiel LTAs never use Portnet, so that session is pointless.

**Fix (`electron/main.js`, `runAllAutomationTasks`):** `needsPortnet` now requires at least one **non-partiel** LTA with active work (`ach.partiel !== true && isActive(ach)`); `needsBadr` stays "any active LTA". So an all-partiel batch opens BADR only, a mixed batch opens both, an all-normal batch opens both (Portnet + BADR up-front as before).

**Files changed:** `electron/main.js`

---

## 2026-06-25 — BADR lot lookup: SWIFTAIR fallback opérateur

**Need:** Some lots aren't filed under RAM ("CIE NATIONALE ROYAL AIR MAROC") — when RAM returns no lot, retry the search under "SWIFTAIR MAROC(81/125361)".

**Implementation (`src/badr/badrLotLookup.js`, `searchLot`):**

- Moved the static, opérateur-independent fields (Référence, Bureau 301, Type DS(01), Mode AERIEN(02)) to a one-time fill before the search loops.
- Extracted `_selectOperateur(query, label)` (clears the autocomplete, types, selects first item).
- Wrapped the existing date-window retry loop in an outer loop over `[RAM, SWIFTAIR]`: RAM is tried across all date windows first; only if it's empty everywhere does SWIFTAIR get tried. First non-empty result returns immediately.
- The "Pas encore manifest" email now fires only on the **last window of the last opérateur** (`isFinalAttempt && isLastOperateur`) so it isn't sent before SWIFTAIR is attempted.

**Files changed:** `src/badr/badrLotLookup.js`

---

## 2026-07-03 — Manifest totalValue: Gemini Vision correction for concatenated parse

**Problem:** The text parser glued the bottom "Positions" count to the Valeur totale — `779` + `8599.910` → `totalValue = "7798599.91"` (should be `8599.91`). A wrong declared value is a customs error.

**Fix (`src/utils/manifestPdfExtract.js`):** After the text extraction, if `totalValue`'s integer part is **≥ 7 digits** (≥ 1 000 000 — essentially never legitimate for these air-freight LTAs, and the signature of the Positions+Valeur concatenation), re-read it with Gemini Vision. Because manifests can run **300+ pages**, a new `_buildLastPagesPdf(pdfPath, 2)` helper (pdf-lib `copyPages`) first slices out only the **last 2 pages** — where the totals row lives — so a 300-page/60 KB manifest becomes a ~1 KB, 2-page upload instead of the whole file. That temp PDF is passed to `extractManifestViaVision` (reads the 2nd of the three bottom totals), then deleted. Vision's `totalValue` (and `qteFacturee`) replace the bad text values; `_totalValueSource` records it. Normal 4–6 digit values skip Vision entirely (no cost); a genuine ≥ 1M value just gets a confirming Vision cross-check. If slicing or Vision fails, the original text value is kept (`totalValue` stays editable on the card).

**Files changed:** `src/utils/manifestPdfExtract.js`

---

## 2026-06-28 — Weight/colis mismatch: screenshot the lots + email (partiel & DS)

**Need:** When BADR's weight/colis differs from the manifest and the app stops, screenshot the lots section, email it to the recipients with subject _"Le poids trouvé dans le système BADR est différent du poids du manifeste / MAWB — LTA N° …"_, and (for partiels) distinguish a real weight problem from "still waiting for another flight".

**Partiel (`src/badr/badrDumNormalPartiel.js` + `electron/main.js`):**

- `_step5_preapurement` now decides **colis-first**: if the lots' total `Nbre contenant` ≠ the manifest → `kind: "waiting_vol"` (more flights to come; `nextVol = lots.length + 1`); else if poids differs > 1 kg → `kind: "poids"`. Either way it takes a cropped screenshot of the lots table (`_screenshotLots` → `#mainTab:form3` panel → Downloads) and returns it.
- `run()` persists `poidsMismatch { kind, nextVol, totals, screenshotPath }` + the right phase (`partiel_waiting_lots` / `partiel_poids_mismatch`) before throwing.
- `runPartielDumFlow` catch reads `poidsMismatch` and emails once via `notifyPartielPoidsMismatch`: _"En attente du Nème vol — LTA N° …"_ (waiting) or _"…Merci de régler le poids…"_ (poids), screenshot attached, with the correct card status.

**DS Combiné (non-partiel, `prepareLotAndWeightCheck`):** the weight-mismatch and colis-mismatch emails now use `captureBadrPreapShot()` (crops `#iframeMenu` → `#mainTab:form3` panel, full-page fallback) and the new subject. Colis email → "Merci de rectifier le nombre de colis…"; weight email → "Merci de régler le poids…", both with the lots screenshot.

**Screenshot fix (same day):** cropping to the inner `#mainTab:form3` panel clipped ~30 % of the left (N° column, Retour button, title). Both `_screenshotLots` and `captureBadrPreapShot` now screenshot the **iframe element** (`#iframeMenu`) instead — it captures the full BADR content area (whole lots table from its left edge) while still excluding the top-page menu.

**Follow-up (same day):**

- Screenshot is now also saved in the **LTA folder** as `screenshot-LTA-<ref>-Probleme-Poid.png` (plus the Downloads copy). `captureBadrPreapShot` gained a `folderPath` arg.
- UI status `partiel-waiting-lots` was showing the raw English-ish key. `StatusBadge` now renders **"En attente du Nème vol"** (French) using a `nextVol` prop. `nextVol` flows live via `sendProgress(id, "partiel-waiting-lots", { nextVol })` and after a re-scan via `automationState.nextVol` (persisted at lot-lookup waiting = 2, and at the `_step5` waiting-vol = lots + 1) → `statusesFromScan` → card → badge.

**Files changed:** `src/badr/badrDumNormalPartiel.js`, `electron/main.js`

---

## 2026-06-28 — Signed-serie input: strip all whitespace before parsing

Hardened the `automation:declare-scelles-partiel` serie parse: instead of `trim()` + `\s*` (only handled whitespace between the number and letter), it now removes ALL whitespace anywhere (`replace(/\s+/g, "")`) before matching `^(\d+)([A-Za-z])$`. So `"12847 F"`, `"12847F"`, `"0012847 F"`, `"0012847F"`, `"12847\nF"`, `"12 847 F"`, `"  12847f  "` all normalize to serie `12847` / clé `F` (leading zeros dropped, letter uppercased). Digits-only still falls back to the previously-validated `dumCle`. The letter is always the one the user typed — never a stale value.

**Files changed:** `electron/main.js`

---

## 2026-06-28 — Success-email subjects normalised (rank + type + LTA ref)

**Need:** Success emails used `"<FOLDER> — <ds-series>"` (e.g. `3EME 13458333-13458334 — 3526 M`), leaking scellés + DS series. Wanted: `"<N>éme acheminement DS Combinée LTA N° <ref>"` (non-partiel) / `"… Dum Normale LTA N° <ref>"` (partiel) — only the acheminement rank, type, and LTA reference.

**Implementation (`electron/main.js`):**

- `buildAcheminementSubject(folderName, typeLabel, ref)` → `"<N>éme acheminement <type> LTA N° <ref>"` (1 → "1er"); the rank comes from the folder name's leading number.
- DS success email (`finalizeAcceptedOnBadr`) → type "DS Combinée". DUM partiel email (`declare-scelles-partiel`) → type "Dum Normale".

**Fix (same day):** the first cut derived the ref from a folder-name `<digits>-<digits>` group, which is the **scellés** (e.g. `14EME 13458371-13458372` has no appended LTA ref) — the subject showed `13458371-13458372` instead of the real LTA ref. Now the ref comes from `extractLotReferenceFromFolder()` (the MAWB/Manifeste filename, e.g. `123-789456`) for both emails — `lotReference` for DS, `extractLotReferenceFromFolder(folderPath)` for partiel. Removed `extractLtaRefFromFolderName`.

**Files changed:** `electron/main.js`

---

## 2026-06-27 — Card shows the error message (colis mismatch et al.)

The manifest-vs-BADR **nombre de colis** check already existed (`prepareLotAndWeightCheck`: compares `poidsInfo.nombreContenants` from the préapurement `nbrContenantLotId` span vs the LTA's count → on mismatch sets phase `error`, emails "Merci de rectifier le nombre de colis…", and stops before Portnet). But the card only showed a generic red "↺ Réessayer" without the reason. Added a red message banner on the card for any error status (`isError && error`) — driven by the progress payload live and by `automationState.error` after a re-scan (already carried by `statusesFromScan`). So colis/weight/any blocking error now shows its message on the LTA card.

**Files changed:** `src/ui/components/AcheminementCard.jsx`

---

## 2026-06-26 — MAWB freight: reconcile Total Prepaid, block when uncertain

**Problem:** On hand-filled/scanned MAWBs the "Total Prepaid" is often misplaced or misread, so the extractor grabbed a partial figure (e.g. 130860.89 instead of 142083.09 = 130860.89 + 11222.20). A wrong freight value feeds a Moroccan customs declaration — unacceptable to guess.

**Solution — arithmetic reconciliation, not blind trust:**

- `src/utils/mawbShipperExtract.js`: both Vision prompts (`extractVisionMeta` scanned + `supplementCurrencyFretViaVision` text) now return **`total_prepaid`** (printed) AND **`charges_sum`** (sum of the prepaid charge lines). New `reconcileFret()` trusts the freight only when the two agree (≈ within 0.5 %), returning `{ fretValue, fretConfident }` — `fretValue` is **null** (→ manual entry) on any mismatch/unreadable case. The unverified regex Total-Prepaid is no longer used as the freight.
- `electron/main.js`: scan persists `fretValue` only when `fretConfident`, and sets `fretUncertain = !fretConfident`. `runPartielDumFlow` **blocks** (phase `error`) when a partiel LTA has no freight value typed.
- `src/ui/requiredFields.js`: partiel LTAs now require `fretValue` (empty → "Lancer" disabled, batch skips).
- `src/ui/components/AcheminementCard.jsx`: amber banner on partiel LTAs when the freight is uncertain and still empty — prompting manual entry.

**Net:** clean MAWBs auto-fill; the common "displaced total" case auto-fills _only_ if the printed total still reconciles with the charge sum; genuinely ambiguous ones stop and require the operator to type the freight rather than submitting a wrong value.

**Files changed:** `src/utils/mawbShipperExtract.js`, `electron/main.js`, `src/ui/requiredFields.js`, `src/ui/components/AcheminementCard.jsx`

---

## 2026-06-25 — Cross-check manifest pieces/weight against the MAWB (all LTAs)

**Need:** Catch data discrepancies before processing — the manifest's piece count / gross weight must match the MAWB's "No of Pieces RCP" / "Gross Weight". Applies to **every** LTA (not only partiels).

**Implementation:**

- `src/utils/mawbShipperExtract.js`: the Gemini Vision MAWB extraction now also returns `nbrPieces` (No of Pieces RCP) and `grossWeight` (Gross Weight). Both the **scanned** path (`extractVisionMeta`) and the **text** path (`supplementCurrencyFretViaVision`) extract them — the supplement now runs for virtually every text-based MAWB (pieces/weight aren't reliably in the flattened text), so the cross-check works for text MAWBs too, not just scanned ones.
- `electron/main.js`:
  - Scan extracts + persists `mawbNbrPieces` / `mawbGrossWeight` for **any** LTA that has a MAWB (one Vision call returns shipper/currency/fret too — those are still only used by partiels).
  - New `computeMawbVsManifestMismatch()` compares manifest `nombreContenant`/`poidTotal` vs MAWB pieces/weight (colis exact, poids rounded), returning a clear French message (e.g. _"Incohérence manifeste / MAWB sur le nombre de colis (manifeste 121 ≠ MAWB 120). Vérifiez les documents avant de lancer."_); only when MAWB values are known.
  - Each scanned ach carries `mawbMismatch` (+ `mawbNbrPieces`/`mawbGrossWeight`). Blocked (phase `error`) before any BADR/Portnet work in **both** flows: `runPartielDumFlow` (partiels) and `prepareLotAndWeightCheck` (non-partiels).
- `src/ui/components/AcheminementCard.jsx`: red banner shows `ach.mawbMismatch`, and "Lancer" is disabled while a mismatch exists (not partiel-gated).

**Files changed:** `src/utils/mawbShipperExtract.js`, `electron/main.js`, `src/ui/components/AcheminementCard.jsx`

---

## 2026-06-24 — MAWB: fix Total Prepaid (fret) extraction returning null

**Problem:** On a scanned MAWB whose prepaid total (155068.89 = weight 143258.89 + other charges due carrier 11810.00) is printed just below/outside the literal "Total Prepaid" cell, Gemini Vision returned `fret=null`. Cause: the prompt said _"the value in the 'Total Prepaid' box … if the box is blank or zero, return null"_ — so the model saw the cell as blank and returned null.

**Fix (`src/utils/mawbShipperExtract.js`):** Reworded the TOTAL PREPAID instruction in both `extractVisionMeta` (scanned-PDF path) and `supplementCurrencyFretViaVision` (text-PDF path): describe it as the prepaid total at the bottom-left of the charges grid (= Weight Charge + Valuation + Tax + Other Charges Due Agent/Carrier), tell the model to read the printed figure even if it sits slightly outside the cell, and return null ONLY for a fully collect shipment.

**Files changed:** `src/utils/mawbShipperExtract.js`

---

## 2026-06-24 — BADR DUM partiel: apply manifest re-save/split to FACTURE upload

**Problem:** `Upload of FACTURE did not appear in the document list` on the BADR DUM Normale Partiel flow. Regression from the 2026-06-19 "remove first/last-page" change: `compressPdfForAnnex` now throws when it can't reduce a file ≤ 2 MB, and `badrDumNormalPartiel._addDocument` caught that throw and fell back to uploading the **oversized original** manifest, which BADR silently rejects (row never appears). The stale `<LTA>/compress/fac_*.pdf` cache held that oversized file, so re-runs kept failing.

**Fix (`src/badr/badrDumNormalPartiel.js`):**

- New `_addManifestFacture` prepares the manifest with `prepareManifestPartsForAnnex` (re-save → split into ≤ 2 MB parts) and uploads each part as its own FACTURE row (BADR's annexe is a multi-row table).
- Extracted `_uploadPreparedDoc` (type select + ref + date + setInputFiles + verify) with **row-count** verification (`count(tr:has-text(label)) >= expectedCount`) so multiple same-label rows verify correctly.
- `_addDocument` (now MAWB/TITRE only) compresses a single oversized file and cleans up the temp; no longer falls back to an oversized upload silently.
- Bypasses the old `fac_*` compress cache (re-prepares from the raw manifest each run), so the stale oversized cache is ignored.

**Files changed:** `src/badr/badrDumNormalPartiel.js`

**Follow-up (2026-06-25):** the new upload used `setInputFiles(path)`, which sends the temp file's name (`manifest_resaved_<ts>_Manifeste ….pdf`, 57 chars) → BADR rejected it (_"le nom du fichier ne doit pas dépasser 50 caractères"_). Fixed `_uploadPreparedDoc` to upload from a **buffer** with the clean original-based name (`displayName`, e.g. `Manifeste 235-98082924.pdf`), clamped to 50 chars — same buffer+name approach the Portnet annexe uses.

**Follow-up 2 (2026-06-25):** three more fixes in `badrDumNormalPartiel.js`:

- **Référence not committed** → BADR error _"Veuillez saisir la référence du document annexe."_ Two layered causes: (a) the hardcoded JSF id (`j_id_3p_25r…`) was stale (live `j_id_3p_26c…`) and an unscoped label XPath matched a "Référence" field in another tab → now **scoped to the annexe form** (`//*[@id="mainTab:form7"]//tr[td//label[="Référence"]]//input`, fallback `#mainTab:form7 input[maxlength="10"]:not([id*="date"])`); (b) even once the right field was filled (read-back confirmed `"fac"`), the auto-upload re-rendered the panel from the server bean and wiped it — because `.fill()` fires only `input`, never `change`, so PrimeFaces' on-change AJAX never committed the value. A programmatic `.blur()` doesn't fire `change` either. Fix: **dispatch a real `change` event** (+ blur) and wait ~1.2 s for the commit AJAX before selecting the file. Fills `"fac"` (FACTURE) / `"LTA"` (TITRE).

**Follow-up 3 (2026-06-25):** that change accidentally added `await refInput.click()` before the fill, which scroll-looped for the full 120 s action timeout (BADR's huge layout made the input an unstable click target).

**Follow-up 4 (2026-06-25):** reworked the Référence step to mirror a proven Selenium implementation of this exact BADR form — a **retry loop (×3)** that re-locates the field across 3 scoped selectors (form7 label-row → label→sibling-cell → `mainTab:form7:j_id…[maxlength=10]:not([disabled])`), **types with real keystrokes** (`pressSequentially`, PrimeFaces-friendly) instead of `.fill()`, dispatches `change`+blur, and **verifies the value stuck** (`inputValue() === reference`) before moving on — throwing if all attempts fail. No `.click()` (avoids the scroll-loop).

- **Upload timeout** → waits for the `ui-blockui` "Traitement en cours…" spinner to clear (≤45 s) and extends the row-appears check to 30 s (a 2 MB upload exceeded the old 15 s).
- **Manifest caching** → `_addManifestFacture` now caches prepared parts in `<LTA>/compress/` and reuses them when fresh (≤2 MB, valid, newer than source), mirroring the DS Combiné non-partiel flow — a retry no longer re-saves/re-compresses (saves ~28 s + API quota).

---

## 2026-06-19 — Email notifications (success PDF, pending, weight/colis alerts)

**Need:** Notify operators by email at key points instead of the old `[TODO MAIL]` log placeholders.

**Infra:**

- New `src/utils/mailer.js` — `sendNotification({ subject, text, attachments })` via nodemailer + `config.email`; sends to `EMAIL_TO` with `EMAIL_CC` in copy; no-op when disabled; drops attachment entries whose path doesn't exist.
- `src/config/config.js`: added `email.cc` (`EMAIL_CC`).
- `.env`: enabled email + set sender/recipient/CC (`EMAIL_ENABLED=true`, sender `tajanielidrissi.ismail@gmail.com` with app password, `EMAIL_TO` same, `EMAIL_CC=cursorcompte06@gmail.com`).

**Notifications wired in `electron/main.js`:**

1. **DS success** (`finalizeAcceptedOnBadr`): after `badr_done`, emails the downloaded DS PDF (`processFinalization` now captured as `dsPdfPath`). Subject `"<folder> — <ref>"`.
2. **DUM partiel success** (`automation:declare-scelles-partiel`): after `partiel_done`, emails the DUM PDF (`state.pdfPath`). Subject `"<folder> — <ref>"`.
3. **Pending > 30 min** (monitor loop): one-time email (guarded by `state.pendingEmailSent`) when an LTA is submitted but not accepted ≥ 30 min after `submittedAt`; body `"En cours validation portnet"`.
4. **Weight mismatch** (`prepareLotAndWeightCheck`, > 5 kg and > 20 kg branches): screenshots the préapurement page to `~/Downloads/poid difference LTA <ref>.png` and emails it (replaces the `[TODO MAIL]` logs).
5. **Colis mismatch** (`prepareLotAndWeightCheck`): **blocking** — when BADR's `nombreContenants` ≠ the user's `nombreContenant`, the LTA stops (phase `error`), emails `"Merci de rectifier le nombre de colis a propos LTA <ref> [<folder>]"`, and the operator rectifies + retries.

**Files changed:** `src/utils/mailer.js` (new), `src/config/config.js`, `.env`, `electron/main.js`

---

## 2026-06-19 — Auto-fill scellés from the LTA folder name

**Need:** Users name LTA folders like `4eme LTA 1234567-1234568`, where `1234567` / `1234568` are the two scellé numbers. The app should read them from the folder name so users don't retype them; if the name has no such numbers, the scellé inputs stay empty for manual entry (as before).

**Implementation (`electron/main.js`, `folder:scan`):**

- New `parseScellesFromFolderName(name)` — matches `(\d+)\s*-\s*(\d+)` (e.g. `"… 1234567-1234568"`); returns `{ scelle1, scelle2 }` or nulls.
- During scan: folder-derived scellés **fill empty** `saved.scelle1/scelle2` (a value already saved — e.g. a manual edit — is kept; folder name only fills gaps), and are **persisted to `acheminement.json`**. Persistence matters because the partiel declare-scellés IPC reads scellés straight from `acheminement.json`, and the normal-flow form fill reads them from the scanned object — both now populated.

**Effect:** correctly-named folders auto-populate scellés (so the required-field gate passes and "Lancer" is enabled without typing); mis-/un-named folders behave exactly as before.

**Files changed:** `electron/main.js`

---

## 2026-06-19 — Annexe: split oversized manifests instead of illegal first/last-page truncation

**Problem:** When a manifest PDF exceeded Portnet's 2 MB annexe limit, the old chain compressed it and, if still too big, uploaded a PDF containing only the **first + last page**. Moroccan customs flags that truncation as **illegal**.

**Solution:** Removed the first/last-page fallback entirely and replaced it with **re-save → (split only if needed)**:

- `src/utils/compressPdfChain.js`:
  - Deleted `writeFirstLastPagesToPath` and all `first_last` branches. `compressPdfForAnnex` now compresses one PDF to ≤ 2 MB via iLovePDF ×3 → Adobe, and **throws** if it can't (no page-dropping). Return mode is now `'original' | 'compressed'`.
  - Added `_resaveWholePdf` — lossless, free pdf-lib re-save that strips incremental-update/unused-object bloat (a 15 MB digital manifest dropped to ~3.3 MB this way).
  - Added `_splitInHalves(inputPath, log)` — splits a PDF into two page-halves (e.g. 101 → 51 + 50) via `pdf-lib` (each half is auto de-bloated by pdf-lib's save). If a half is still > 2 MB it's compressed; if compression still can't, that half is halved again (recursion = safety net so huge manifests never block).
  - Added `prepareManifestPartsForAnnex(inputPath, log)` with **compress-first ordering**: (1) ≤ 2 MB → whole; (2) re-save whole → if ≤ 2 MB → whole (no split); (3) still too big → split in half (compress an oversized half). Parts named `<base>-part-<k>.pdf`.
  - **Fix history:** the first cut split the _bloated original_ (69 KB/page estimate) → 9 tiny parts. Switched to: re-save first (15 MB → ~3.3 MB), then split in half → 2 parts (~1.65 MB each, no compression needed). `SAFE_BYTES` removed (halving uses `MAX_BYTES`).
- `src/portnet/portnetDsCombine.js` (`fillAnnexe`): manifest is prepared via `prepareManifestPartsForAnnex` and **each part uploaded as its own A0006-FACTURE row** (grid row count incremented per part); MAWB uploaded after as A0004-TITRE (Ghostscript, unchanged). Extracted `uploadOnePart` for the physical upload+grid-verify. Manifest parts cached in `<LTA>/compress/` and reused only when all are fresh/valid/≤2 MB (else re-split); `PORTNET_IGNORE_COMPRESS_CACHE=true` forces re-split.
- `src/badr/badrDumNormalPartiel.js`: see the 2026-06-24 follow-up below — the original "graceful fallback to the original file" turned out to upload an **oversized** manifest to BADR and fail.

**Files changed:** `src/utils/compressPdfChain.js`, `src/portnet/portnetDsCombine.js`

---

## 2026-06-19 — Hide "Contactez-nous" (Click2Connect) widget that blocks form buttons

**Problem:** Portnet renders a floating "Contactez-nous" (Click2Connect) widget bottom-right with a high z-index. It can overlay form/submit buttons, intercepting Playwright's clicks and making the automation fail.

**Solution (`src/portnet/portnetLogin.js`):** Added a second `context.addInitScript` that injects a `<style>` hiding `[class*="Click2Connect"]` (matched by prefix so a hashed CSS-module suffix can't break it) on **every page and every frame** for the whole session. CSS-based so it's a no-op when the widget is absent and survives the widget re-rendering asynchronously — no per-form "check then remove" needed. Runs in all frames (not top-only like the zoom script) since the widget sits on the outer page over the form iframe.

**Files changed:** `src/portnet/portnetLogin.js`

---

## 2026-06-15 — Consultation polling: drop dead ~30 s networkidle waits

**Problem:** Navigating to the Consultation page (status polling) paused ~30 s at "Navigating to Consultation page…" even though the grid was already visible. Cause: a `waitForLoadState("networkidle", 30 s)` after the goto — but the page keeps background XHR open so it never goes idle, burning the full timeout every time. The poll loop's `reload({ waitUntil: "networkidle" })` had the same dead wait on every cycle.

**Fix (`src/portnet/portnetDsCombine.js`):** Removed the post-goto networkidle wait in `openConsultationPage` (the following `_ensureConsultationSortedByCreatedAtDesc()` already waits for the actual grid header — the real readiness signal). Changed the poll-loop `reload` from `waitUntil: "networkidle"` → `"domcontentloaded"`.

**Follow-up (2026-06-19):** Same dead ~60 s `networkidle` wait existed on the DS **creation** page (`navigate()`); removed it too — the iframe + Anticipation-select `waitFor` are the real readiness signals.

**Files changed:** `src/portnet/portnetDsCombine.js`

---

## 2026-06-15 — "Lancer tous": open BADR + Portnet sessions up-front in parallel

**Problem:** On "Lancer tous", the batch opened only the Portnet session, polled until an LTA was accepted, and _then_ opened BADR (USB-certificate prompt) for the final step. The user had to stay at the PC waiting for the first acceptance to insert the certificate — no unattended runs.

**Solution (`electron/main.js`, `runAllAutomationTasks`):** When the batch has active work (`hasActiveWork` — any LTA not in a terminal/no-session phase), open **both** sessions up-front and **in parallel** via `Promise.all([ensurePortnetSession(), ensureBadrSession()])`. The user solves the Portnet CAPTCHA and inserts the BADR USB certificate once at the start; the batch then runs unattended. BADR opening up-front is non-fatal on failure (logged warn) since every later BADR step already goes through `ensureBadrSession()`, which reuses the shared session (no second prompt) or lazily retries.

**Files changed:** `electron/main.js`

---

## 2026-06-15 — Require obligatory fields before launching an LTA

**Problem:** An LTA could be launched (and a DS Combinée submitted) with no scellés (`No scelle1/scelle2 in formData – skipping Demandes diverses`) or other missing key data, producing an incomplete declaration.

**Solution:** Obligatory fields = **scelle1, scelle2, nombreContenant, poidTotal, totalValue**. New shared helper `src/ui/requiredFields.js` (`getMissingRequiredFields(ach)` + `REQUIRED_FIELDS`) is the single source of truth, used in two places:

- `src/ui/components/AcheminementCard.jsx`: the "Lancer" button is disabled while any required field is empty, with a tooltip + an amber inline banner listing the missing fields.
- `src/ui/App.jsx` (`handleRunAll`): incomplete LTAs are skipped in the batch run, each logged as `<name>: ignoré — champs obligatoires manquants : …`; if none are complete, logs and returns.

**Note:** the rule applies to all LTAs including partiels (so scellés must be entered up-front, not just at the signature step). Manifest-derived fields (nombreContenant/poidTotal/totalValue) are normally auto-filled, so in practice it's usually the scellés that gate launch.

**Files changed:** `src/ui/requiredFields.js` (new), `src/ui/components/AcheminementCard.jsx`, `src/ui/App.jsx`

---

## 2026-06-15 — DS Combinée: fix iframe form hang (stacked zoom destabilized clicks)

**Problem:** After adding the global 90% page zoom (in `portnetLogin`), the DS Combinée creation flow hung at "Selecting Numéro d'agrément…", with the form visibly auto-scrolling up/down. The form lives in a cross-origin iframe that already applies its own 65% zoom; the outer page's 90% zoom stacked on top of it, making element geometry unstable so Playwright's click actionability check scroll-looped forever and timed out.

**Fix (`src/portnet/portnetDsCombine.js`):** In `openCreationPage`, after locating the iframe, reset the OUTER page zoom to 100% (`document.documentElement.style.zoom = ""` / `body.style.zoom = ""`) before applying the iframe's own zoom. Restores the pre-global-zoom behavior for the form while keeping the iframe readable. (Outer shell zoom is invisible anyway — the real form is inside the iframe.)

**Follow-up (same day):** Changed the iframe zoom 65% → **90%** so the form matches the rest of the Portnet session (login/consultation are 90%). Zoom is applied INSIDE the cross-origin iframe (not via the parent) because parent-side CSS zoom on a cross-origin frame throws off Playwright's click coordinates — so the proven in-iframe mechanism is kept, just at 90%. Note: the long pause before the form fills is the `networkidle` 60 s timeout on the DS page (the form keeps background connections open), unrelated to zoom.

**Follow-up 2 (same day):** Same hang reproduced on the **Consultation** page (status polling) — it also has a grid inside an `iframe[title="iframe"]`, and the outer-page 90% zoom destabilized the sort-header click (scroll-loop). Added the outer-page zoom reset to 100% at the start of `_ensureConsultationSortedByCreatedAtDesc()`, which runs both on initial open and after every poll-loop `page.reload()` (the reload re-applies the global zoom, so the reset must run each cycle).

**Files changed:** `src/portnet/portnetDsCombine.js`

---

## 2026-06-15 — UI: fix misleading "Échec: undefined" on DS Partiel skip

**Problem:** Running a (non-partiel-checked) LTA whose BADR lot lookup returns 2 rows is correctly detected as a DS Partiel and **skipped** — `prepareLotAndWeightCheck` returns `{ success: false, skipped: true, reason: "partiel" }` (no `error` field). But `handleRun` logged `Échec: ${result.error}` for any non-success, so the user saw the confusing `Échec: undefined` for what is an intentional skip, not a failure.

**Fix (`src/ui/App.jsx`):** `handleRun` now branches on `result.skipped`. For a skip it logs a `warn` with a helpful message (for `reason === "partiel"`, it tells the user to tick the « Partiel » checkbox so the LTA runs through the DUM Normale Partiel flow). Genuine failures still log `error`, now with a `"raison inconnue"` fallback when `result.error` is missing.

**Files changed:** `src/ui/App.jsx`

---

## 2026-06-15 — Browser split: Portnet → Edge, BADR → Chrome

**Change:** Run each portal in its own browser. Portnet now runs in Microsoft Edge; BADR now runs in Google Chrome (confirmed the USB/client certificate works in Chrome via the shared Windows OS cert store).

**Files changed:**

- `src/portnet/portnetLogin.js`: added `channel: "msedge"` to `chromium.launch()` so Playwright drives installed Edge instead of bundled Chromium.
- `src/config/config.js`: BADR `edgePath` → renamed `browserPath`. **Default is Edge** (`...\\Microsoft\\Edge\\Application\\msedge.exe`) since Edge ships on every Windows PC — this works out of the box even when `BADR_BROWSER_PATH` isn't set. To run BADR in Chrome, set `BADR_BROWSER_PATH=...chrome.exe` + a Chrome `BADR_PROFILE_DIR`. `userDataDir` default → `C:\\Temp\\badr-edge-profile`. (env override `BADR_BROWSER_PATH` replaces old `EDGE_PATH`.)
- `src/badr/badrConnection.js`: `startFreshEdge()` now destructures/spawns `browserPath` (was `edgePath`); launch log line updated. Internal var/method names (`edgeProcess`, `startFreshEdge`, `connectToEdge`) and some log strings still say "Edge" but are browser-agnostic — they spawn/kill whatever `browserPath` points to.
- `.env`: replaced `EDGE_PATH` with `BADR_BROWSER_PATH` (Chrome path); `BADR_PROFILE_DIR` → `C:\\Temp\\badr-chrome-profile` (Edge profiles aren't Chrome-compatible, so a fresh Chrome profile dir is required).

**Note:** first BADR run with the new Chrome profile will prompt to select the USB certificate once; Chrome remembers the choice for that profile afterward.

---

## 2026-06-15 — Portnet browser: full-window viewport + global 90% zoom

**Problem:** The Playwright-launched Portnet browser rendered the page inside a small box (Playwright's default 1280×720 emulated viewport) with empty white space at the right/bottom, clipping useful content — unlike a normal maximized browser. Also, the previously-added zoom only applied to the login page and reset on every navigation.

**Fix (`src/portnet/portnetLogin.js`):**

- Launch with `args: ["--start-maximized"]` and create the context with `viewport: null`, so the page fills the actual window instead of the 1280×720 emulated viewport.
- Replaced the one-off login-page `document.body.style.zoom = "85%"` with a `context.addInitScript` that sets `document.documentElement.style.zoom = "90%"` on **every** page load (re-runs per navigation, top frame only so the cross-origin DS form iframe isn't double-zoomed). This keeps 90% zoom across the whole Portnet process, not just login.

**Files changed:** `src/portnet/portnetLogin.js`

---

## 2026-06-15 — Scellés: fix intermittent "nombre de scellés ne correspond pas" (race on 2nd add)

**Problem:** In `_fillScellesForm` (shared by `declarerScelles` + `declarerScellesPartiel`), scellés were added with fixed `waitForTimeout(1000)` between the two "+" clicks. BADR re-renders the whole scellés panel via partial AJAX after each add, so the 2nd clear+fill+click could race the refresh and land on a stale/empty field — the 2nd scellé silently failed to register. The list ended with 1 item while "Nombre de Scellés" was hardcoded to "2", so BADR rejected at confirm: _"Le nombre de scellés saisis ne correspond pas à la valeur du champ 'nombre de scéllés'."_ Intermittent (timing-dependent), not a data problem — both numbers were read correctly.

**Fix (`src/badr/badrDsCombineFinalize.js`):**

- Added an `addScelle(value, expectedCount)` helper that fills the field, clicks "+", then **polls the list option count** (up to 8 s) until it reaches the expected size; retries the add up to 3× and throws if it never registers. Replaces the blind timeouts.
- "Nombre de Scellés" is now set to the **actual** list size _after_ both adds (instead of hardcoded "2" re-applied mid-flow), so the validated count always matches the list.

**Files changed:** `src/badr/badrDsCombineFinalize.js`

---

## 2026-06-15 — Gemini: add gemini-3.1-flash-lite-preview as primary model

**Change:** Added `gemini-3.1-flash-lite-preview` to the front of both Gemini model fallback lists, so it is tried first before `gemini-2.5-flash` → `gemini-2.0-flash`.

**Files changed:**

- `src/utils/mawbShipperExtract.js`: `GEMINI_MODEL_FALLBACKS` (used by shipper verification, Vision meta extraction, and currency/fret supplement).
- `src/utils/manifestPdfExtract.js`: `MODELS` (used by manifest Vision extraction).

---

## 2026-06-15 — MAWB: fix Total Prepaid regex for "CurrencyNumber" format + more 429 retries

**Problems:**

1. When a text-based MAWB PDF contains "TWD577,610.00" in the Total Prepaid cell (currency code glued to the number), the regex in `extractMetaFromText` captured only the trailing "0.00" instead of the full amount. Root cause: `[\d .]` in the capture group excluded commas, so the thousands-separator broke the match, causing backtracking that settled on the last 4 chars.

2. Gemini's 429 rate-limit handling in `geminiCallWithRetry` only allowed 1 retry before throwing, meaning a second quota hit immediately escalated to "all models failed."

**Fixes:**

- `src/utils/mawbShipperExtract.js`: Total Prepaid regex capture changed from `(\d[\d .]*\.\d{2})` to `(\d[\d, .]*\.\d{2})` — comma added to character class. The existing post-match strip (`replace(/[\s,]/g, "")`) already removes it, so no other change needed.
- `src/utils/geminiRetry.js`: Added `MAX_429_RETRIES = 5`. Retry condition changed from `retries429 < 1` to `retries429 < MAX_429_RETRIES`. Wait per retry = `max(API hint, 15 s) + 1 s`, capped at 70 s. This allows up to 5 per-model retries (~5 min max) before escalating to the next model.

**Files changed:** `src/utils/mawbShipperExtract.js`, `src/utils/geminiRetry.js`

---

## 2026-06-15 — Portnet login: adapt to new cargo.portnet.ma auth page

**Problem:** Portnet changed their login interface. The old flow navigated to `https://www.portnet.ma/`, closed a promo popup (`.closeP`), and filled `#j_username`/`#j_password`. The new site serves a React/MUI auth form directly at `https://cargo.portnet.ma/` with fields `#auth-username`/`#auth-password` and a "Se connecter" button (reCAPTCHA still present); the old selectors no longer exist, so login automation failed.

**Solution:**

- `src/portnet/portnetLogin.js`: navigate directly to `https://cargo.portnet.ma/`, fill `#auth-username`/`#auth-password`, removed the obsolete `.closeP` popup-close step, updated the manual-step prompt to reference "Se connecter". `waitForURL(...cargo.portnet.ma/home...)` after manual CAPTCHA + login unchanged. Page is zoomed to 85% (`document.body.style.zoom`) right after navigation so the full login form + reCAPTCHA fits on screen.
- `src/config/config.js`: `portnet.baseUrl` updated to `https://cargo.portnet.ma/` to match.

**Note:** the standalone dev script `login-portnet.js` (root) still uses the old selectors/URL and was not updated — it's not part of the production automation path (`src/portnet/portnetLogin.js` is).

**Files changed:** `src/portnet/portnetLogin.js`, `src/config/config.js`

---

## 2026-06-12 — Fix signed-serie/clé parsing for scellés (partiel) + per-step retry

**Problem:**

1. After signing the DUM in BADR, the user enters a combined "signed serie" value in the card, e.g. `12345S` or `12345 S` (digits + the BADR-assigned letter/"clé"). The `automation:declare-scelles-partiel` handler passed this whole string straight through as the BADR form's numeric "série" field, and always reused the OLD `dumCle` captured before signing — ignoring the new letter the user just entered. Validation in BADR failed as a result.
2. On failure, the handler set `phase: "error"` and `sendProgress(id, "error", ...)`. This hid the signed-serie input + "Déclarer scellés" button (card fell out of the `isWaitingSignature` branch) and left only "↺ Réessayer", which restarts the **entire** partiel DUM flow (lot lookup → DUM creation → PDF) instead of just retrying the scellés declaration.

**Solution:**

- `electron/main.js` (`automation:declare-scelles-partiel`): parse `signedSerie` with `^(\d+)\s*([A-Za-z])$` to split into numeric `serie` (leading zeros stripped) + uppercased `cle`. Falls back to digits-only input + the old `dumCle` for backward compatibility; rejects anything else with a clear format error. The parsed `serie`/`cle` are passed to `declarerScellesPartiel()`.
- On any failure (validation or BADR error), a new `failWaiting()` helper calls `sendProgress(id, "partiel-waiting-signature", { dumSerie, dumCle, error })` instead of `"error"`, and `updateAutomationState()` no longer overwrites `phase` (stays `partiel_waiting_signature`). This keeps the card on the waiting-signature panel so the user can correct the input and retry just this step.
- `src/ui/App.jsx`: passes `error={statuses[ach.id]?.error}` to `AcheminementCard`.
- `src/ui/components/AcheminementCard.jsx`: accepts `error` prop and renders a red error banner inside the waiting-signature panel when present.

**Files changed:** `electron/main.js`, `src/ui/App.jsx`, `src/ui/components/AcheminementCard.jsx`

---

## 2026-06-09 — DUM Normale Partiel: human-gated scellés declaration

**Problem:** The automation was auto-declaring scellés immediately after printing the DUM PDF. But declaring scellés requires a **signed** DUM serie — which requires the user to manually sign the declaration in BADR first (critical human-verification step). The app had no way to know the signed serie, and no mechanism to wait for it.

**Solution:** Split the flow into two phases separated by a human action:

1. **Automation phase** (`badrDumNormalPartiel.run()`): fills all steps (1-9) + prints PDF → stops at `partiel_pdf_saved` → transitions to `partiel_waiting_signature`
2. **Manual phase**: user goes to BADR, signs the DUM serie manually
3. **User-triggered phase**: user comes back to the app, confirms/enters the signed serie, clicks "Déclarer scellés" → triggers `automation:declare-scelles-partiel` IPC → declares scellés → `partiel_done`

**Files changed:**

- **`src/badr/badrDumNormalPartiel.js`**: Removed Step 10 (auto-scellés) from `run()`. Added explanatory comment. `run()` now stops at `partiel_pdf_saved`.
- **`electron/main.js`**:
  - `runPartielDumFlow()`: Added `partiel_waiting_signature` checkpoint guard at top; after `dum.run()` completes, transitions `partiel_pdf_saved` → `partiel_waiting_signature` and returns early
  - New `automation:declare-scelles-partiel` IPC handler: reads saved `dumCle`/scellés from state, runs `declarerScellesPartiel()` with the user-supplied signed serie, sets `partiel_done`
  - `runAllAutomationTasks()`: Added `partiel_waiting_signature` to needsPortnet exclusion list + continue in loop (skips these in batch runs)
- **`electron/preload.js`**: Exposed `window.api.declareScelles(folderPath, signedSerie)`
- **`src/ui/components/StatusBadge.jsx`**: Added `"partiel-waiting-signature"` → amber pulsing badge "En attente signature"
- **`src/ui/App.jsx`**: Mapped `partiel_waiting_signature` → `"partiel-waiting-signature"` in `checkpointToStatus`; added `handleDeclareScelles` callback; passes `onDeclareScelles={handleDeclareScelles}` to cards
- **`src/ui/components/AcheminementCard.jsx`**: Added `useState` for `signedSerie` (prefilled with `dumSerie`); when status = `partiel-waiting-signature`, shows: validated DUM reference (read-only), signed-serie input, amber "✍ Déclarer scellés" button

**UX flow on card:**

- After automation prints PDF: badge turns amber "En attente signature" + panel shows "301 — 000 — YYYY — SERIE — CLE" (read-only)
- User signs the DUM in BADR, comes back
- User verifies/updates the serie input (pre-filled, editable if BADR changed it)
- User clicks "✍ Déclarer scellés" → app connects to BADR and declares scellés → badge turns "Terminé"

---

## 2026-06-09 — Clearer "no manifest" error message in BADR lot lookup

**Problem:** When `badrLotLookup` failed to find a manifest row (lot not yet processed in BADR), the error message shown on the card badge and in logs was "Pas encours manifest" — unclear wording that confused users.

**Fix:**

Changed error message from "Pas encours manifest" to "Pas encore manifest" (not yet manifest) for clarity.

**Files changed:**

- `src/badr/badrLotLookup.js` — updated comment and email subject
- `electron/main.js` — updated error messages in both DS Combinée and DUM Normale Partiel flows (2 locations)

**Result:** Users now see "Pas encore manifest" on error badges and in email notifications, making it immediately clear that the manifest hasn't been processed in BADR yet (rather than a generic error).

---

## 2026-06-08 — Gemini API retry mechanism for Vision fallbacks

**Problem:** When `gemini-2.5-flash` returned 503 (high demand) or 429 (quota exceeded), the code immediately moved to `gemini-1.5-flash` (which is now deprecated → 404). This wasted the better model and caused total failure when the fallback was also unavailable.

**Fix — new `src/utils/geminiRetry.js` + updated Vision callers:**

1. **`geminiRetry.js`** — shared retry module with `geminiCallWithRetry()`:
   - **503 UNAVAILABLE**: exponential back-off on the SAME model (5s → 10s → 20s, max 3 retries) before giving up on that model
   - **429 RESOURCE_EXHAUSTED**: parse the API's `retryDelay` field from error JSON (e.g. "58s"), wait that exact duration (+1s buffer, capped at 70s), retry the same model once
   - **404 / 400**: skip to next model immediately (wrong name / bad request)
   - Prevents discarding a better model just because it had a temporary 2-second spike

2. **Wired into all Vision functions:**
   - `mawbShipperExtract.js`: `verifyShipperWithGemini()`, `extractVisionMeta()`, `supplementCurrencyFretViaVision()`
   - `manifestPdfExtract.js`: `extractManifestViaVision()`
   - All now use `geminiCallWithRetry(client, modelName, params, log)` instead of raw `client.models.generateContent()`

3. **Model fallback updated:**
   - `gemini-1.5-flash` → `gemini-2.0-flash` (stable replacement, not deprecated in v1beta API)

**Result:** Vision extraction success rate dramatically improved — 503 spikes are automatically retried, 429 quota waits are respected, and the better model (`gemini-2.5-flash`) gets multiple chances before falling back.

---

## 2026-06-08 — DUM Normale Partiel: USD manifest currency bypass

**Problem:** When filling the Entête tab for DUM Normale Partiel (Step 2), the app was always dividing `ach.totalValue` by the USD exchange rate to compute `montantTotal`, even when the manifest itself was already in USD. This created an unnecessary double-conversion: USD → MAD (in the manifest extraction) → back to USD (in the form filling), introducing rounding errors.

**Fix — `src/badr/badrDumNormalPartiel.js` `_step2_entete()`:**

- Check `ach.currency` (manifest currency, extracted from manifest PDF)
- If `currency === "USD"` → use `ach.totalValue` directly, no division
- If `currency !== "USD"` (e.g. MAD, EUR, CNY) → apply USD exchange rate conversion as before
- Added log message to show which path was taken

**Business logic:** The DUM 085 form always expects USD-denominated `montantTotal`. When the manifest is already USD-valued, we preserve precision by skipping the USD↔MAD conversion round-trip.

---

## 2026-06-08 — Déclarer scellés for DUM Normale Partiel (new step 10)

**Problem:** After the partiel DUM PDF was downloaded the automation stopped — scellés were never declared for partiel LTAs. The DS Combinée path uses DEDOUANEMENT → DS MEAD COMBINEE → Déclarer scellés DS MEAD combinée, but the partiel DUM path uses DEDOUANEMENT → Déclarer scellés (a#\_1225 / cf1225).

**Fix:**

1. **`src/badr/badrDsCombineFinalize.js`**:
   - Extracted shared form-filling into `_fillScellesForm(page, bureau, regime, annee, serie, cle, scelle1, scelle2)` private method
   - Refactored `declarerScelles` to call `_fillScellesForm` after navigation
   - Added `declarerScellesPartiel(bureau, regime, serie, cle, scelle1, scelle2)`: navigates DEDOUANEMENT → Déclarer scellés (a#\_1225) then calls `_fillScellesForm`

2. **`src/badr/badrDumNormalPartiel.js`**:
   - `_readDumRef` now returns `{ ref, serie, cle }` instead of just the string
   - `_step10_print` returns `{ destPath, serie, cle }` (DUM série/clé needed for scellés form)
   - New checkpoint `partiel_pdf_saved`: set after PDF download with `dumSerie`/`dumCle` persisted in state (crash-safe resume)
   - `partiel_done` now set only after scellés are declared (Step 10)
   - `_isDone` phase order updated: `partiel_pdf_saved` inserted before `partiel_done`
   - Step 10 lazy-requires `BADRDsCombineFinalize` and calls `declarerScellesPartiel("301", "085", dumSerie, dumCle, ach.scelle1, ach.scelle2)`

---

## 2026-06-04 — MAWB shipper extraction: second pass — mightBeCompany false positives

**Problem (follow-up to same-day fix):** After the EXCLUDE_PATTERNS + 1500-char window fix, two new false positives appeared:

- `"LIABILITY.Shipper may **INC**rease such limitation of liability…"` — `"INC"` was matching as substring of `"increase"`
- `"(**incl**.Dimensions or Volume)"` — `"INC"` matching as substring of `"incl"`

Both passed `mightBeCompany()`, so Gemini received garbage candidates and returned the first one as the shipper name.

**Fix — `src/utils/mawbShipperExtract.js`:**

1. Added `WORD_BOUNDARY_SHORT` set — short purely-alphabetic indicators (≤ 4 chars: `INC`, `LTD`, `CORP`, `TECH`) now use `\bIND\b` regex instead of `includes()`, preventing substring false positives.
2. Added **90-char length cap** to `mightBeCompany()` — sentences can never qualify as company names regardless of indicator matches.
3. Added boilerplate sentence patterns to `EXCLUDE_PATTERNS`: `limitation of liability`, `declaring a higher value`, `(incl. dimensions`, `nature and quantity`, `paying a supplemental`.

**Result:** Both false positives are now rejected → anchor window yields 0 company candidates → code falls through to full-document `allLines` scan → finds `"FUJIAN ANPORT LOGISTICS"` correctly.

---

## 2026-06-04 — MAWB shipper name extraction picks form label instead of company name

**Problem:** For MAWBs where pdf-parse reads the two-column layout by concatenating all header labels first (e.g. `"Shipper's Name and AddressConsignee's Name and AddressNot negotlable…"`), the anchor "Shipper's Name and Address" was found at position 0 but the 400-char window after it contained only other column labels — never reaching the actual company name further in the text. The candidates array was `["Consignee's Name and Address", "Not negotlable", "It is agreed…", …]`. Gemini received only garbage and fell back to returning the first line as the shipper name.

**Fix — `src/utils/mawbShipperExtract.js`:**

1. Added MAWB form-field column headers to `EXCLUDE_PATTERNS`: `consignee's name`, `shipper's name/account/reference`, `name and address`, `it is agreed`, `conditions of contract`, `shipper's attention`, `carrier's limitation`, `not neg[ao]t` (OCR variant), `copies N`, `apparent good order`, etc.
2. Increased anchor search window from **400 → 1500 chars** to skip past all header rows and reach cell content.
3. Changed anchor-path candidate filter to require `mightBeCompany()` in addition to `!shouldExclude()`. If zero company-like candidates exist in the window, logs a warning and **falls through to the full-document scan** instead of feeding garbage labels to Gemini.

---

## 2026-06-01 — Fix BADR session silently expiring during long Portnet polls + poll reload networkidle crash

**Problem 1 — BADR session expired after long poll:**
`navigateToAccueil()` has an early-return guard: when the page is already on Accueil and the menu is visible it logs "BADR session refreshed" but **returns immediately without sending any HTTP request to the BADR server**. The server-side JSF session has its own idle timer (≈ 30 min). After a long Portnet polling window, the server silently expired the session; by the time BADR was used again the browser was actually on the login/session-timeout page, requiring manual reconnect.

**Problem 2 — Consultation page poll reload timing out:**
`portnetPage.reload({ waitUntil: "networkidle" })` in the polling loop used the same networkidle pattern that caused the `goto` crash fixed earlier. On bad networks it threw `Timeout 120000ms exceeded`, logging a warning each cycle.

**Fix — `electron/main.js`:**

1. BADR refresh interval: added `badrConn.page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 })` **before** `navigateToAccueil()` — this sends a real HTTP request to the BADR server on every 45-second tick, resetting the server-side session idle timer. Failure is non-fatal (warn log).
2. Consultation poll reload: `waitUntil: "networkidle"` → `"domcontentloaded"` + `timeout: 60_000`, followed by a non-fatal `waitForLoadState("networkidle", 30 s)`.

---

## 2026-06-01 — Fix consultation page goto timing out on slow networks

**Problem:** After "Envoyer DS MEAD Combinée" is clicked and the app navigates to the consultation page to poll status, `page.goto(..., {waitUntil:"networkidle"})` timed out at 120 000 ms because lingering background XHR/fetch requests on the Portnet cargo page never allowed `networkidle` to fire.

**Fix — `src/portnet/portnetDsCombine.js` `openConsultationPage()`:**

- Changed `waitUntil: "networkidle"` → `waitUntil: "domcontentloaded"` + explicit `timeout: TIMEOUT` so the goto completes as soon as the HTML is parsed
- Added a non-fatal `waitForLoadState("networkidle", 30 s)` after the goto; failure logs a warning and continues
- `_ensureConsultationSortedByCreatedAtDesc` already handles a not-yet-visible DataGrid header gracefully, so polling is unaffected

---

## 2026-05-28 — Slow-network resilience: Portnet login, DS Combinée navigate, BADR lot popup

**Problem:** On bad connections (1) Portnet home page URL changed but page wasn't fully loaded yet → subsequent steps failed. (2) DS Combinée creation page iframe wasn't ready when automation tried to interact. (3) BADR Lot de dédouanement popup took too long to appear and/or the search form wasn't ready, causing timeouts.

**Fix (3 files):**

1. **`src/portnet/portnetLogin.js`**:
   - Extended `waitForURL` timeout: 120 s → 180 s
   - Added `waitForLoadState("networkidle", { timeout: 60_000 })` after URL confirmed; failure is non-fatal (warn + continue)

2. **`src/portnet/portnetDsCombine.js` — `navigate()`**:
   - Added `waitForLoadState("networkidle", { timeout: 60_000 })` after `domcontentloaded` goto, before touching the iframe; failure is non-fatal

3. **`src/badr/badrLotLookup.js` — `openLotPopup()`**:
   - `#_437` waitForSelector timeout: 10 s → 20 s
   - Popup `waitForEvent("page")` timeout: 30 s → 60 s
   - After `domcontentloaded`: also `waitForLoadState("networkidle", 30 s)` (non-fatal)
   - Final guard: wait for `#j_id_1h:j_id_1p` (lot reference input) to be visible (30 s); if it times out, reloads the popup page and waits again before returning

---

## 2026-05-22 — DUM Normale Partiel PDF also copied to system Downloads folder

**Problem:** The printed DUM PDF was only saved inside the LTA subfolder (`Acheminements/3eme LTA/...pdf`). User had to navigate to the folder to find it — not visible in the default Downloads folder.

**Fix (`src/badr/badrDumNormalPartiel.js`):**

- Added `const os = require("os")` import
- After `download.saveAs(destPath)` in `_step10_print()`, added `fs.copyFileSync(destPath, path.join(os.homedir(), "Downloads", safeName + ".pdf"))`
- Errors during copy are caught and logged as `warn` (non-fatal — LTA folder copy is authoritative)

---

## 2026-05-19 — Per-card delete button for done LTAs + partiel_done fix

**Problem:** When an LTA finishes, the user had no way to delete just that one card/folder without running a full batch. Also `partiel_done` was not mapped to `"done"` status so partiel LTAs never showed "Terminé".

**Fix (2 files):**

1. **`src/ui/App.jsx`**:
   - `checkpointToStatus`: added `case "partiel_done": return "done"` alongside `badr_done`
   - Added `handleDelete(ach)` callback: calls `window.api.deleteDoneFolders([ach.folderPath])`, re-scans on success
   - Passes `onDelete={handleDelete}` to every `<AcheminementCard>`

2. **`src/ui/components/AcheminementCard.jsx`**:
   - Added `onDelete` prop
   - When `isDone`: replaced single button with a flex row — left 80% is a non-clickable "✓ Terminé" indicator (emerald), right 20% is a red 🗑 trash button that calls `onDelete(ach)`
   - When not done: same "Lancer" / "En cours…" / "↺ Réessayer" button as before (no `isDone` logic needed there anymore)

---

## 2026-05-11 — Auto-delete completed LTA folders after batch run

**Problem:** After a batch run where all LTAs finish, the old folders stay on disk. The next day the user must manually delete them before treating new LTAs — easy to forget.

**Fix (3 files):**

1. **`electron/main.js` — `runAllAutomationTasks`**: After `monitorPendingPortnetRequests`, collect `doneFolders` = all `toProcess` entries whose final `automationState.phase` is `badr_done` or `partiel_done`. Return `{ success: true, doneFolders }` instead of just `{ success: true }`.

2. **`electron/main.js` — new IPC handler `folder:delete-done`**: Takes `{ folders: string[] }`, shows a native `dialog.showMessageBox` confirm (Yes/Cancel) listing the folder names. If confirmed, calls `fs.rmSync(p, { recursive: true, force: true })` for each path. Returns `{ deleted: string[], cancelled: bool }`.

3. **`electron/preload.js`**: Added `deleteDoneFolders: (folders) => ipcRenderer.invoke("folder:delete-done", { folders })` to `window.api`.

4. **`src/ui/App.jsx` — `handleRunAll`**: After the batch result, if `result.doneFolders?.length > 0`, calls `window.api.deleteDoneFolders(result.doneFolders)`. If any were deleted, re-scans the folder via `window.api.scanFolder` and updates `acheminements` + `statuses` so the deleted cards disappear from the UI.

**Result:** When a batch finishes and all LTAs are done, the user gets a native dialog: "X LTA(s) ont le statut Terminé — Supprimer leurs dossiers?" with folder names listed. Yes → folders deleted, UI refreshes. Cancel → nothing deleted.

---

## 2026-05-11 — Run-All ordering: non-partial LTAs always before partials

**Problem:** "Start All" processed LTAs in the order the UI sent them (alphabetical by folder name). A partial LTA named e.g. "1er LTA" would run before a normal "2ème LTA", blocking normal LTAs unnecessarily.

**Fix (`electron/main.js` — `runAllAutomationTasks`):**
Added `.sort()` after the `.filter()` on `toProcess`:

```js
.sort((a, b) => (a.partiel === true ? 1 : 0) - (b.partiel === true ? 1 : 0))
```

Non-partial LTAs (weight 0) sort before partials (weight 1). Relative order within each group is preserved (stable sort).

---

## 2026-05-11 — BADR session timeout: auto-recovery + faster refresh

**Problem:** During Portnet polling, BADR's session expired (page: `hab_session_timeout.xhtml`, error: "Votre session est expirée !"). The 2-minute refresh was too slow (BADR times out sooner). When the popup failed, `navigateToAccueil()` was called but it just navigated to the Accueil URL without detecting the timeout state, so it arrived at the same expired-session error page, causing the whole run to fail.

**Fix (2 files):**

1. **`src/badr/badrConnection.js`**:
   - Added `_isSessionExpired()`: checks URL contains `session_timeout` OR `.ui-messages-error-detail` containing "expir" is visible
   - Added recovery block at the top of `navigateToAccueil()`: if expired → click the page's `#j_id32_j_id_1b` "Accueil" button (which calls `allerLogin('/badr')`) → wait 1.5s → call `navigateAndLogin()` → return. Full re-login happens transparently.

2. **`electron/main.js`**:
   - Reduced BADR session refresh interval from `120000` ms → `45000` ms (45 seconds) to prevent timeout from occurring in the first place.

**Result:** Any call to `navigateToAccueil()` (during polling refresh, popup reconnect, or step retry) now auto-heals a timed-out session before proceeding.

---

## 2026-05-11 — Python script: Gemini Vision extraction for scanned MAWBs

**Task:** Mirror the JS `extractVisionMeta` pattern from `mawbShipperExtract.js` into the Python script `extract_shipper_example/script_all_fuzy_match.py`.

**Changes:**

- Added `extract_vision_meta(pdf_path)` function:
  - Reads the PDF as base64
  - Sends it to Gemini Vision (`application/pdf` inline data) with a single prompt asking for shipper name, currency, and total prepaid
  - Falls back through `GEMINI_MODEL_FALLBACKS` (gemini-3.1-flash-lite-preview → gemini-2.5-flash → gemini-1.5-flash)
  - Returns `(shipper_name, mawb_currency, fret_value)` tuple — any value may be `None`
  - Strips markdown code fences from Gemini response before JSON parse
- Modified `extract_shipper_name()` image-based branch:
  - If `setup_gemini_api()` succeeds → calls `extract_vision_meta(pdf_path)` first
  - If Vision returns a shipper name → cleans it with `clean_company_name`, adds to DB, returns immediately (skip OCR pipeline entirely)
  - If Vision returns nothing → falls through to existing OCR pipeline (ocrmypdf → tesseract → pdftotext)

**Why:** OCR pipeline (tesseract/ocrmypdf) is slow, requires system tools, and is fragile on flattened-layout scanned MAWBs. Gemini Vision handles these in one API call with no system dependencies.

---

## 2026-05-11 — Devise MAWB: free-text input + remove USD fallback

**Problem:** Devise MAWB was a fixed `<select>` (USD/EUR/HKD/CNY/GBP/AED/MAD). When extraction returned an unlisted code (e.g. `MYR`), the `?? "USD"` fallback in `folder:scan` silently substituted USD, causing wrong exchange rate in the Articles tab.

**Fix:**

- Replaced `<select>` with a free-text `<input maxLength={3}>` that auto-uppercases on change (`e.target.value.toUpperCase()`). Any 3-letter ISO currency code works without a code change.
- Removed `?? "USD"` fallback in `main.js` folder:scan handler — empty string is returned when extraction finds nothing, so the user sees a blank field and must fill it manually.
- `MYR` was already in `KNOWN_CURRENCY_RE` in `mawbShipperExtract.js` — extraction was correct, only the UI/fallback was broken.

**Files changed:**

- `src/ui/components/AcheminementCard.jsx` — select → input with toUpperCase
- `electron/main.js` — `?? "USD"` → `?? ""`

---

## 2026-05-08 — DUM Normale Partiel: progressive fixes (selectors, lieu autocomplete, documents, poids correction)

**Problems fixed (in order):**

1. **Radio "Création à partir d'une déclaration existante" never clicked** — `<input>` is inside `div.ui-helper-hidden-accessible`; Playwright blocks hidden elements. `.catch(() => {})` silently swallowed the failure. Fixed: click `table#rootForm:modeTransport_radioId2 .ui-radiobutton-box` (the visible PrimeFaces widget). AJAX populates `#rootForm:panelRefDecExistante`; reference fields filled by exact IDs (`refExist_bureauId`, `refExist_anneeId`, `refExist_serieId`, `refExist_cleId`). Régime is readonly (085), skipped.

2. **Lieu de chargement autocomplete not selected** — was using `isVisible({ timeout })` which doesn't poll, so script moved on before dropdown appeared. Fixed: `waitFor({ state: "visible", timeout: 10000 })` + `.filter({ hasText: p.lieu })` to pick the right item (e.g. `ISTAMBOUL ATATUR(IST)` not `ISTAMBOUL(TRIST)`).

3. **`p.ref` contained scraped whitespace + ETAT trailer** — `"235-97484855\n\t\t\t...ETAT : PreapureAcquisCaution"`. Fixed: `String(p.ref).split(/[\r\n]/)[0].trim()` keeps only first line.

4. **`compressPdfChain is not a function`** — export name is `compressPdfForAnnex`, not `compressPdfChain`. Also return value is `{ uploadPath, mode }` not a plain string. Fixed import and destructuring.

5. **Upload verification used `isVisible` (single check)** — changed to `waitFor({ state: "visible", timeout: 15000 })` so it retries until the table row appears.

6. **Filename > 50 chars** — iLovePDF temp file `portnet_annex_ilove_primary_<ts>_Manifeste 235-97484855.pdf` exceeded BADR's 50-char limit. Fixed: build short name from `<reference>_<originalStem>.slice(0, 45).pdf` (e.g. `fac_Manifeste_235-97484855.pdf` = 29 chars).

7. **Poids rounding mismatch (1583 vs 1583.1)** — BADR lots report fractional kg while manifest stores integer. Old threshold was > 20 kg → mismatch error. New logic:
   - diff > 1 kg → log `TODOMAIL`, throw error, mark `partiel_poids_mismatch`
   - diff ≤ 1 kg → update `ach.poidTotal` in-memory, navigate back to Entête tab and re-fill `poidBrutTotal_input` with authoritative value, then save. Subsequent steps (Articles: poids net, qté normalisée) use corrected value naturally.
   - New helper `_correctEntePoids(iframe, poids)` added.

**Files changed:**

- `src/badr/badrDumNormalPartiel.js` — all 7 fixes above

---

## 2026-05-08 — MAWB: scanned PDF support + currency + fret value auto-extraction

**What:** Extended MAWB extraction to handle scanned (image-based) PDFs and to auto-extract `mawbCurrency` and `fretValue` (Total Prepaid) in addition to the shipper name.

**Problem:** Scanned MAWBs (e.g. 065-46093530.pdf from Saudi Arabian Airlines) produced only 2 characters via `pdf-parse`, so shipper extraction returned null. Also, `mawbCurrency` and `fretValue` were never auto-populated — users had to type them manually.

**Solution:**

- Replaced single-purpose `extractWithGeminiVision` with `extractVisionMeta` — sends raw PDF bytes (base64) to Gemini Vision, asks for **all 3 fields** (`shipper_name`, `currency`, `total_prepaid`) in one API call. No local OCR/Tesseract needed.
- Added `extractMetaFromText(text, log)` — regex-based fallback for text-based PDFs: finds currency code near the "Currency" label; finds amount near "Total Prepaid" label.
- Added `extractMawbMeta(pdfPath, knowCompaniesPath, log)` as the new main entry point → returns `{ shipperName, mawbCurrency, fretValue }`.
- Kept `extractShipperName` as a backward-compat thin wrapper.

**Files changed:**

- `src/utils/mawbShipperExtract.js` — `extractVisionMeta`, `extractMetaFromText`, `extractMawbMeta`, updated `module.exports`
- `electron/main.js` — import `extractMawbMeta`, both call sites updated, all 3 fields persisted to `acheminement.json`, returned in IPC response
- `src/ui/App.jsx` — `.then` handler updated to apply `mawbCurrency` and `fretValue` to card state

**Decisions:**

- Gemini Vision gets one call for all 3 fields (scanned path) — avoids 2–3 separate API calls
- Text-based path uses regex; currency code from within 120-char window after "Currency" label

---

**What:** Implemented all 8 tasks for DUM Normale Partiel BADR automation.

**Files changed:**

- `src/utils/manifestPdfExtract.js` — added `extractFooterTriplet()`, wired `qteFacturee` into output
- `src/utils/mawbShipperExtract.js` — CREATED: extracts shipper from MAWB PDF via `known_companies.json`
- `src/utils/exchangeRate.js` — CREATED: `fetchMADRate(currency)` with 3-provider fallback (BAM→frankfurter→OXR), `roundBADR(value)`
- `src/ui/components/AcheminementCard.jsx` — added 4 partiel inputs (`shipperName`, `fretValue`, `mawbCurrency`, `qteFacturee`) in yellow panel
- `src/badr/badrLotLookup.js` — `rowCount>=2` now collects all rows into `partiels[]` array (serie/cle/lieu/ref per row)
- `src/badr/badrDumNormalPartiel.js` — CREATED: 10-step BADR DUM 085 class, all tabs, checkpointed per phase
- `electron/main.js` — SAVED_FIELDS + scan shipper wiring + `runPartielDumFlow()` function + partiel routing in `runAutomationTask` + `runAllAutomationTasks` + phase map extended with 12 partiel phases

**Decisions:**

- Exchange rate is a direct Node utility (not an HTTP endpoint on `index.js`) — simpler, no network round-trip
- `prepareLotAndWeightCheck` partiel-skip guard kept (harmless; partiel is intercepted earlier in `runAutomationTask`)
- Poids mismatch threshold for partiel: >20 kg → hard stop with `partiel_poids_mismatch` phase

---

## 2026-05-07 — DUM Normale Partiel — structured automation spec written

**What:** Reformulated and structured `DUM-NORMAL-PARTIEL-PROMPT.md` from raw notes into a full implementation spec for automating the BADR DUM 085 (Transit à l'import) declaration flow for partiel LTAs.

**Spec covers:**

- 4 new AcheminementCard inputs when `partiel=true`: `shipperName`, `fretValue`, `mawbCurrency`, `qteFacturee`
- `manifestPdfExtract.js` change: extract `qteFacturee` (1st number of footer triplet)
- New `mawbShipperExtract.js` for shipper name from MAWB PDF via `know_companies.json`
- `/exchange-rate` endpoint in `index.js` (BAM → frankfurter → OXR fallback chain)
- `badrLotLookup.js` partiel mode: collect all rows into `partiels[]` array; halt if <2
- New `badrDumNormalPartiel.js` class with 10-step BADR form flow, checkpointed per tab
- 12-phase state machine for partiel LTAs (`partiel_lots_found` → `partiel_done`)
- Validation: poids sum check after Préapurement loop; clear error phases on mismatch

**Files touched:** `DUM-NORMAL-PARTIEL-PROMPT.md` (rewritten), `ai-docs/PROGRESS.md`, `ai-docs/TASKS.md`

---

## 2026-04-28 — Prevent duplicate BADR finalization after LTA already completed

**Problem:** Some LTAs were finalized twice on BADR. Logs showed `Workflow fully complete for "7eme LTA"!` followed immediately by another `Proceeding to finalize on BADR for "7eme LTA"...` sequence.

**Root cause:** In `monitorPendingPortnetRequests()`, the pre-loop resume block called `finalizeAcceptedOnBadr()` for any state with `badrRef`, including LTAs already marked `phase = "badr_done"`.

**Fix:** Added a phase guard so resume finalization only runs for accepted-but-not-completed LTAs:

- From: `if (state.badrRef) { ... }`
- To: `if (state.badrRef && state.phase !== "badr_done") { ... }`

This prevents re-running BADR finalization once an LTA is already completed.

**File changed:** `electron/main.js`

---

## 2026-04-23 — BADR DEDOUANEMENT menu stuck (hidden items) — retry with Accueil refresh

**Problem:** After phase 1 (PDF download popup closes), calling `declarerScelles()` expands DEDOUANEMENT but the PrimeFaces menu items `a#_205151` (DS MEAD COMBINEE) and `a#_12251` (Déclarer scellés) resolve as hidden elements, causing 15 s timeouts. Example log: `locator resolved to hidden <a id="_205151"...>` repeated 32×.

**Root cause:** The PrimeFaces accordion menu doesn't always re-render child items as visible after a prior popup closes in the same BADR page session. A full Accueil navigation resets the menu state.

**Fix:** Wrapped the DEDOUANEMENT → DS MEAD COMBINEE → Déclarer scellés click sequence in a `for` loop (max 3 attempts). On `waitFor({ state: "visible" })` timeout, logs a warning and calls `badrConn.navigateToAccueil()` (falls back to `page.reload()` if no badrConn) before retrying from the beginning of the DEDOUANEMENT expansion. Also bumped `waitForTimeout` after each menu click from 500 ms to 700 ms for extra stability.

**File changed:** `src/badr/badrDsCombineFinalize.js`

---

## 2026-04-23 — Retry full Portnet form fill when status is "Nouveau" (draft) after submit

**Problem:** After clicking Envoyer on the Portnet DS Combinée form, the consultation page sometimes showed status `Nouveau` (draft — not actually sent). The monitoring loop had no handling for this: it kept polling indefinitely, never detecting the form was never submitted.

**Fix:** Two changes in `electron/main.js`:

1. Added `isNouveauStatus(statusText)` helper (mirrors `isEnvoyeeStatus` / `isRejectedStatus`) using `normalizePortnetStatus(statusText).startsWith("nouveau")`.

2. In `monitorPendingPortnetRequests`, added a new `else if (isNouveauStatus(statusText) && attempts > 2)` branch in the status-check chain. When triggered:
   - Releases the claimed row anchor (`claimedRowAnchors.delete`)
   - Preserves `state.lotInfo` (BADR-confirmed sequence + weight — no need to re-query BADR)
   - Clears `portnetRef`, `submittedAt`, `consultationCreatedAtRaw`, `consultationNumeroManifeste`, `attempts` from checkpoint
   - Increments `nouveauRetryCount` (max 3 retries; 4th attempt marks as error requiring manual intervention)
   - Reads fresh user data from `readAcheminementFile` for any last-minute edits
   - Calls `submitPortnetPhase(retryAch, savedLotInfo, portnetPage)` to re-fill and re-send the form
   - On success, re-adds the LTA to the `pending` Map so monitoring continues

**File changed:** `electron/main.js`

---

## 2026-04-22 — Manifest PDF total value extraction: footer concatenation bug fixed

**Problem:** `extractedValue 216555.04` instead of correct `16555,04`. Root cause: `renderPageToText` concatenated same-Y items without spaces, so the footer row `2112 | 16555,04 | 870` became `"211216555,04870"`. The prefix-split fallback then tried prefix-length 3 first: prefix=`211`, value=`216555` → wrong `216555.04`.

**Fix 1 — `renderPageToText`:** Added a space between consecutive items on the same Y coordinate (`if (text !== "" && lastY != null) text += " "`). The triplet pattern `(\d+)\s+(\d+,\d{2})\s+(\d+)` now cleanly matches `2112 16555,04 870`.

**Fix 2 — coordinate-aware footer extraction (user's suggestion):** Added `extractPageFooterText(page)` that:

- Filters text items to the bottom third of the page (Y ≤ minY + range/3)
- Groups items by approximate Y row (±3 units), sorts each row left→right by X coordinate
- Joins with spaces → clean `"2112 16555,04 870"`

`extractFirstAndLastPageTexts` now returns an additional `footerText` field. `extractManifestMetricsFromPdfFile` tries `footerText` first (most reliable), then falls back to `lastPageText` as before.

**File changed:** `src/utils/manifestPdfExtract.js`

---

## 2026-04-22 — Editable "Manifest ref LTA" field for refMismatch cases

**Problem:** When Abdelhak creates a manifest with a wrong LTA reference (filename says `157-53609710` but PDF header says a different ref), the app showed a red mismatch warning and blocked the Lancer button. The only fix was to email Abdelhak and wait for him to fix the manifest PDF — slow.

**Fix:** Added an editable "Manifest ref LTA" input that appears inside the mismatch warning block in `AcheminementCard`. It pre-fills with the manifest PDF's extracted `refNumber`. When the user types the correct reference:

- It is saved to `acheminement.json` via the existing `acheminement:save` IPC channel (new `manifestRef` field added to `SAVED_FIELDS`).
- `prepareLotAndWeightCheck` now resolves `refNumber` with `manifestRef` as highest priority (before filename-based ref).
- `runAllAutomationTasks` filter now allows acheminements with `refMismatch` through if `manifestRef` is set.
- The Lancer button becomes enabled once `manifestRef` is non-empty (disabled condition updated).

**Files changed:** `src/ui/components/AcheminementCard.jsx`, `electron/main.js`

---

## 2026-04-21 — Portnet "Contactez-nous" widget removed before Créer click

**Problem:** Portnet added a Click2Connect "Contactez-nous" floating widget inside the iframe. It renders on top of the form and intercepts clicks on the `Créer` submit button in `fillCaution`, causing the automation to click the widget instead of submitting the form.

**Fix:** In `fillCaution()`, before clicking `Créer`, use `locator.evaluate()` to remove the widget's root container from the iframe DOM. The widget is identified by `[class*="Click2ConnectButton"]`; its root container is found via `closest('[style*="--verticalGradientStartColor"]')`. The `.catch(() => {})` makes it a no-op when the widget is absent (other sessions / future rollback).

**File changed:** `src/portnet/portnetDsCombine.js`

---

## 2026-04-28 — Portnet "Contactez-nous" widget blocks Créer again — robust multi-pass removal

**Problem:** The floating "Contactez-nous" (Click2Connect) widget overlays the Portnet form and blocks the Créer button, preventing form submission. The widget's DOM structure or injection timing changed, so the previous single-pass removal was not always effective.

**Fix:** In `fillCaution()` (PortnetDsCombine), replaced the old single `.first().evaluate()` widget removal with a robust multi-pass strategy:

- Removes _all_ elements matching `[class*="Click2ConnectButton"]` and their closest parent with the vertical gradient style
- Also removes any element with text `Contactez-nous` and a suspicious style
- Retries up to 3 times with a short delay if the widget is still present

**File changed:** `src/portnet/portnetDsCombine.js`

---

## 2026-04-15 — Manifest PDF extraction: leading zero in value + currency source of truth

**Problem 1 — Leading zero in extracted value:** Footer value `13683,15` was extracted as `013683.15` instead of `13683.15`. Root cause: PDF text concatenates footer columns as `354013683,15` (no space). The split-by-6-digits logic sliced `013683` as a raw string and returned it verbatim — not stripping the leading zero.
**Fix:** Replace `return \`${valueInt}.${decPart}\``with`return \`${parseInt(valueInt, 10)}.${decPart}\`` in both helper functions (`extractValue`in`extractFooterTotalLineFallback`and`extractValueFromChunk`in`extractFooterTotalValue`). Also fixed the `intPart.slice(-7)` last-resort return the same way.

**Problem 2 — Wrong currency from header vs table:** Manifest sender sometimes writes wrong currency in the first-page header (e.g. `Currency:MAD`) while every table row actually says `USD`. The code trusted the header.
**Fix:** Added `extractCurrencyFromTableRows(text)` that counts all `MAD/USD/EUR/...` occurrences across both page texts. Table rows each start with the currency → they dominate the count (100s of occurrences) vs header (1-2). Threshold: >2 votes. In `extractManifestMetricsFromPdfFile`, this is now applied **unconditionally** — it overrides the header currency whenever the table gives a dominant result. The old `extractCurrencyFromTableColumn` is kept as a fallback when no dominant currency is found.

**File changed:** `src/utils/manifestPdfExtract.js`

---

## 2026-04-14 — Portnet consultation reload crash fixed (batch no longer stops)

**Problem:** After each poll interval, `portnetPage.reload()` + `_ensureConsultationSortedByCreatedAtDesc()` is called. Inside that method, `createdAtHeader.waitFor({ state: "visible", timeout: 30000 })` threw a hard timeout when Portnet was slow to render the iframe (e.g. after 2+ hours of polling). The exception propagated all the way up to `runAllAutomationTasks`'s catch block → "Batch run failed" — killing all polling even though LTAs were still pending.

**Fix:**

1. `src/portnet/portnetDsCombine.js` — `_ensureConsultationSortedByCreatedAtDesc`: replaced `await waitFor(...)` (throws on timeout) with `.then(()=>true).catch(()=>false)`. If the header isn't visible in 30s, logs a warning and returns — sort will be retried next cycle, polling continues.
2. `electron/main.js` — `monitorPendingPortnetRequests`: wrapped the `portnetPage.reload()` + `_ensureConsultationSortedByCreatedAtDesc()` block in try/catch. If reload itself fails, logs a warning, waits 5s, and continues the while loop — never crashes the batch.

**Files changed:** `src/portnet/portnetDsCombine.js`, `electron/main.js`

---

## 2026-04-14 — BADR MISE EN DOUANE expand check fixed (ui-state-active)

**Problem:** `badrLotLookup.js` and `badrDsCombineFinalize.js` checked visibility of `#_150` to decide whether to click the MISE EN DOUANE header. When the menu was already expanded on the Accueil page, `#_150` could still appear invisible to Playwright (mid-animation or rendering edge case), causing the code to click the header and **collapse** it instead of expanding it.

**Fix:** Replace `#_150` visibility check with a `classList.contains("ui-state-active")` check on the `h3.ui-panelmenu-header` that contains "MISE EN DOUANE". BADR adds `ui-state-active` + `ui-corner-top` classes and changes the icon to `ui-icon-triangle-1-s` only when truly expanded — this is the definitive signal. If `ui-state-active` is present → already expanded, skip click; otherwise → collapsed, click to expand.

**Files changed:** `src/badr/badrLotLookup.js`, `src/badr/badrDsCombineFinalize.js`

---

## 2026-04-13 — BADR finalize popup timeout fix + session reconnect

**Problem:** `BADRDsCombineFinalize.downloadAutorisationEntree` used a single `page.waitForEvent("popup")` (default 120s timeout) immediately after expanding menus. On first run it always timed out; outer retry succeeded instantly because menus were already expanded. Additionally, if BADR tab is truly disconnected/stale during the popup wait, the error propagates with no reconnect attempt.

**Root cause (popup timing):** Not a session issue — BADR was being refreshed every 2 minutes during Portnet polling (confirmed in logs). The 400ms settle after `expandMenuNode` was insufficient; `a#_436` click fired before the BADR menu was fully ready, popup never opened.

**Root cause (session):** When BADR tab goes stale (e.g. Edge was closed externally or session expired mid-wait), the outer retry lands back with a dead page. Without reconnect inside the finalizer, it could fail again immediately.

**Fix:** In `src/badr/badrDsCombineFinalize.js`:

- Constructor now accepts optional `badrConn` (3rd param, default null)
- Added `declarationLink.waitFor({ state: "visible" })` + `page.waitForTimeout(800)` after menu expansion
- Replaced single 120s popup wait with 3 attempts × 20s each
- After all 3 fail: if `badrConn` present → tries `navigateToAccueil()` (soft reconnect); if that also throws → does full `navigateAndLogin()` + `navigateToAccueil()`; updates `this.page = badrConn.page`; then rethrows so outer retry runs with a live session

In `electron/main.js`: passes `badrConn` as 3rd arg to `new BADRDsCombineFinalize(badrConn.page, undefined, badrConn)`

**Effect:** Self-heals on attempt 2 for UI timing flakiness (~20s), and on full session death it reconnects BADR before the outer retry (no manual intervention needed).

**Files changed:** `src/badr/badrDsCombineFinalize.js`, `electron/main.js`

---

## 2025 — Initial Development

### Architecture decisions made during build

- Chose Electron over pure CLI to support manual CAPTCHA interaction (CAPTCHA requires human in loop for Portnet login). React UI wraps the automation and provides real-time log feed.
- BADR uses CDP remote debugging against Edge (not a standalone Playwright browser) because BADR requires a USB digital certificate that only authenticates in the user's existing Edge profile. Wiring Edge via CDP was the only viable approach.
- All automation state checkpointed to `acheminement.json` per LTA folder so runs can resume after crash without repeating completed phases.
- Portnet form fills all go through `this.frame` (FrameLocator) because the DS Combinée UI lives inside a cross-origin iframe at `manifeste-prod.portnet.ma`.
- PDF compression uses iLovePDF × 3 accounts → Adobe → first+last fallback to stay under Portnet's 2 MB upload limit even when API quotas are exhausted.
- `manifestPdfExtract.js` reads only first+last page of manifest PDFs (can be 200+ pages) for performance. Regex patterns tuned for the MAWB/manifest format used by RAM (Royal Air Maroc) cargo manifests.

---

## 2026 — Production fixes

### 2026-04-10 — Manifeste compression safe-threshold 1900 KB

**Problem:** Portnet sometimes rejected a compressed manifeste PDF that was ~1994 KB (just under the 2 MB limit), likely due to server-side tolerance issues.

**Fix:** Added `SAFE_BYTES = 1900 * 1024` (1900 KB) as the acceptance threshold for compressed results in `src/utils/compressPdfChain.js`. If the API-compressed result is > 1900 KB (even if < 2 MB), the function now discards it and falls through to the first+last page fallback. `MAX_BYTES` (2 MB) is kept for the skip-if-small check and the hard limit in `portnetDsCombine.js`.

**File changed:** `src/utils/compressPdfChain.js` — added `SAFE_BYTES` constant; replaced both iLovePDF and Adobe `sz <= MAX_BYTES` acceptance checks with `sz <= SAFE_BYTES`.

### 2026-04-09 — MAWB compression via Ghostscript (free, no API keys)

**Problem:** MAWB PDFs can exceed 2 MB (Portnet hard limit). The existing iLovePDF/Adobe chain was designed for manifeste only. MAWB needs a free, local, zero-API-key approach.

**Solution:** Added `compressMawbGhostscript(filePath, log)` in `src/utils/compressPdfChain.js`:

- Skips entirely if file ≤ 2 MB.
- Detects GS binary: scans `C:\Program Files\gs\<version>\bin\gswin64c.exe` (newest first), then falls back to PATH commands (`gswin64c`, `gswin32c`, `gs`).
- Progressive compression: `/printer` (300 dpi) → `/ebook` (150 dpi) → `/screen` (72 dpi) — stops as soon as ≤ 2 MB is achieved.
- Validates each output with `isLikelyValidPdf()` (checks `%PDF-` header + `%%EOF` trailer) before accepting.
- If target not reached after all levels, uses best (smallest valid) result with a warning.
- If GS not installed, logs a warning and submits original file.

**Files changed:**

- `src/utils/compressPdfChain.js` — added `findGsBinary()`, `compressMawbGhostscript()`, exported it.
- `src/portnet/portnetDsCombine.js` — imported `compressMawbGhostscript`; added optional `compressFn` param to inner `uploadFile`; passes `(fp) => compressMawbGhostscript(fp, log)` for MAWB only. Manifeste path unchanged.

### 2026-04-09 — Sort LTAs numerically on folder scan

**Problem:** `fs.readdirSync` returns folders in alphabetical order. Folder names like `10eme LTA`, `11eme LTA`, `12eme LTA` sort before `7eme LTA`, `8eme LTA`, `9eme LTA` because `"1" < "7"` lexicographically.

**Fix:** Added `.sort()` on the `acheminements` array before returning in the `folder:scan` IPC handler (`electron/main.js`). Sort key is `parseInt(entry.id, 10)` so numeric order is preserved regardless of number of digits.

**File changed:** `electron/main.js` — `folder:scan` handler, just before `return acheminements`.

---

### 2026-04-09 — Fix sendLog not writing to log file

**Problem:** `sendLog()` in `electron/main.js` sent logs directly to the renderer via `webContents.send()` but never called `writeToFile`. All orchestration-layer log messages (portnet monitoring loop, polling status, anchor messages, BADR orchestration) were visible in the UI log panel during the session but **never saved to the log file**. After app restart, those logs were lost.

**Root cause:** Two separate log paths existed:

- `createLogger()` in `src/utils/logger.js` → `write()` → `writeToFile()` + `logEmitter.emit()` → renderer (used by `portnetDsCombine.js` class internals)
- `sendLog()` in `main.js` → `webContents.send()` directly → renderer only (used by all orchestration/monitoring code)

The second path made `sendLog` calls invisible in log files.

**Fix applied in two files:**

1. `src/utils/logger.js` — exported the `write` function:
   - Added `write` to `module.exports`.

2. `electron/main.js` — rewired `sendLog` to use `write`:
   - Calls `require("../src/utils/logger").write(level, context, message)` which handles file write + console.log + logEmitter → renderer.
   - Fallback (try/catch) keeps direct `webContents.send` if logger is unavailable.
   - Removes duplicate direct `webContents.send` from normal path (logEmitter listener in `setupLogForwarding` now handles renderer delivery).

**Behavior after fix:** All logs (portnet submission, polling, BADR, row anchors) are now saved to `logs/automation-YYYY-MM-DD.log`.

### 2026-04-09 — Fix consultation row collision (multi-LTA same portnetRef)

**Problem:** When ≥2 LTAs share the same `portnetRef` (same flight/lot), `captureSubmittedRowAnchor` times out (45s) because Portnet rows appear 30-60 min after submit. All LTAs then enter monitoring with no anchor. Without anchors, `getConsultationStatus` returns the same newest row (table sorted descending) for every LTA. The first LTA claims that row's `refDsMead`. The remaining LTAs are locked to the same wrong row but can't read `refDsMead` because it's already claimed — infinite loop.

**Root cause confirmed:** `consultationCreatedAtRaw` was `null` for all LTAs after submission, so all fell through to the same default selection (newest row = wrong row for all but one).

**Fix applied in two files:**

1. `electron/main.js` — `monitorPendingPortnetRequests`:
   - Added `claimedRowAnchors: Set` tracking `"createdAtRaw::manifeste"` keys.
   - Pre-populate from already-anchored LTAs so new runs don't re-claim existing rows.
   - Anchor lock-in now checks `claimedRowAnchors` before saving — skips if already taken.
   - Recovery logic: when `isAcceptedStatus && !refDsRaw && attempts > 3` → clear stale anchor and remove from `claimedRowAnchors` so next poll finds a different row.
   - Passes `excludeCreatedAt` (built from `claimedRowAnchors`, minus own anchor) to `getConsultationStatus`.

2. `src/portnet/portnetDsCombine.js` — `getConsultationStatus`:
   - New `excludeCreatedAt` option (array of `{createdAtRaw, manifeste}` objects).
   - Built into `excludeCreatedAtSet` (Set of `"createdAtRaw::manifeste"` strings).
   - Applied in time-window fallback path: filters `allMatches` to `unclaimedMatches` before selecting.
   - Applied in no-submittedAt fallback path: added exclusion filter to `acceptedCandidates`.

**Behavior after fix:**

- Each newly appearing row gets claimed by exactly one LTA (first-come first-served).
- Stale anchors (pointing to already-claimed rows) are auto-cleared after 3 failed polls.
- Subsequent polls find a different unclaimed row for each LTA.
- Natural ordering: earliest-submittedAt LTA tends to pick earliest-createdAt row because time-window proximity sorting aligns submission → creation order.

## 2026 — ai-docs bootstrap

### 2026-03-12 — Initial ai-docs creation

- Problem: no persistent agent memory across sessions; agent kept re-scanning codebase.
- Solution: Created `/ai-docs/PROJECT.md`, `STACK.md`, `PROGRESS.md`, `TASKS.md` from full codebase analysis.
- Files changed: all four ai-docs files created.
