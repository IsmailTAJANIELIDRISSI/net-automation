import React, { useState, useRef } from "react";
import StatusBadge from "./StatusBadge.jsx";
import {
  getMissingRequiredFields,
  getValueRangeIssue,
  getUnconfirmed,
  getBadrOfflineIssue,
  isResumableSubmitted,
  poidsConfirmKey,
  colisConfirmKey,
  isPoidsConfirmed,
  isColisConfirmed,
  valueConfirmKey,
  fretConfirmKey,
  shipperConfirmKey,
  qteConfirmKey,
  isValueConfirmed,
  isFretConfirmed,
  isShipperConfirmed,
  isQteConfirmed,
} from "../requiredFields.js";

/** Mini copy button: copies `text` to the clipboard, shows ✓ for 1.5 s. */
function CopyButton({ text, what }) {
  const [copied, setCopied] = useState(false);
  const copy = async (e) => {
    e.stopPropagation();
    try {
      if (window.api?.copyText) await window.api.copyText(text);
      else await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable — nothing to do */
    }
  };
  return (
    <button
      type="button"
      onClick={copy}
      title={copied ? "Copié !" : `Copier ${what}`}
      aria-label={`Copier ${what}`}
      className={`inline-flex items-center justify-center w-6 h-6 rounded border flex-shrink-0
                  transition-colors ${
                    copied
                      ? "bg-emerald-600 border-emerald-500 text-white"
                      : "bg-slate-900 border-slate-600 text-slate-400 hover:text-white hover:border-slate-400"
                  }`}
    >
      {copied ? (
        <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M16.7 5.3a1 1 0 0 1 0 1.4l-8 8a1 1 0 0 1-1.4 0l-4-4a1 1 0 1 1 1.4-1.4L8 12.6l7.3-7.3a1 1 0 0 1 1.4 0z"
            clipRule="evenodd"
          />
        </svg>
      ) : (
        <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5" aria-hidden="true">
          <path d="M7 3a2 2 0 0 0-2 2v1h2V5h8v8h-1v2h1a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2H7z" />
          <path d="M3 9a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9z" />
        </svg>
      )}
    </button>
  );
}

/** PortNet "Référence DS" short form "8511X" / "0008511X" → "8511 X". */
function formatRefDs(ref) {
  const m = String(ref ?? "").replace(/\s+/g, "").match(/^0*(\d+)([A-Za-z])$/);
  return m ? `${m[1]} ${m[2].toUpperCase()}` : String(ref ?? "").trim();
}

/** Icon-only ✓ toggle: grey/amber until confirmed, green once confirmed. */
function ConfirmButton({ confirmed, disabled, onToggle, what }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={disabled}
      aria-pressed={confirmed}
      aria-label={confirmed ? `${what} confirmé — annuler` : `Confirmer ${what}`}
      title={
        confirmed
          ? `${what} confirmé ✓ (cliquer pour annuler)`
          : `Confirmer ${what} — obligatoire avant de lancer`
      }
      className={`flex-shrink-0 w-9 rounded border flex items-center justify-center
                  transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                    confirmed
                      ? "bg-emerald-600 border-emerald-500 text-white hover:bg-emerald-500"
                      : "bg-slate-900 border-amber-600/70 text-slate-500 hover:text-amber-300 hover:border-amber-400"
                  }`}
    >
      <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
        <path
          fillRule="evenodd"
          d="M16.7 5.3a1 1 0 0 1 0 1.4l-8 8a1 1 0 0 1-1.4 0l-4-4a1 1 0 1 1 1.4-1.4L8 12.6l7.3-7.3a1 1 0 0 1 1.4 0z"
          clipRule="evenodd"
        />
      </svg>
    </button>
  );
}

/**
 * Card representing one acheminement folder.
 * Shows PDF filenames, extracted ref, user inputs, and a Run button.
 */
export default function AcheminementCard({
  ach,
  status = "idle",
  error,
  nextVol,
  declarationRef,
  shipperLoading = false,
  onChange,
  onRun,
  onDelete,
  onDeclareScelles,
  onRescanMawb,
  badrOffline = false,
  isGlobalRunning = false,
}) {
  const { id, name, folderPath, manifeste, mawb, refNumber } = ach;

  // `confirm` (optional): { ok, onToggle, what } → a ✓ button next to the input.
  // `copy` (optional): label for a copy button — always clickable, even when the
  // input is disabled (running / Terminé), so the value can still be copied.
  const field = (key, label, placeholder = "", type = "text", confirm = null, copy = null) => (
    <div className="flex flex-col gap-1">
      <label className="text-xs text-slate-400 font-medium">{label}</label>
      <div className="flex gap-2">
      <input
        type={type}
        value={ach[key] ?? ""}
        placeholder={placeholder}
        // Editable unless THIS card is itself running or already done — so a new
        // card added while other LTAs are being processed can still be corrected.
        disabled={isRunning || isDone}
        onChange={(e) => onChange(id, key, e.target.value)}
        className="flex-1 min-w-0 bg-slate-900 border border-slate-700 rounded px-2.5 py-1.5 text-sm
                   text-slate-100 placeholder-slate-600
                   focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500/50
                   disabled:opacity-50 disabled:cursor-not-allowed
                   transition-colors"
      />
      {copy && String(ach[key] ?? "").trim() && (
        <span className="self-center">
          <CopyButton text={String(ach[key]).trim()} what={copy} />
        </span>
      )}
      {confirm && (
        <ConfirmButton
          what={confirm.what}
          confirmed={confirm.ok}
          disabled={isRunning || isDone || !String(ach[key] ?? "").trim()}
          onToggle={confirm.onToggle}
        />
      )}
      </div>
    </div>
  );

  const openFile = (filename) => {
    if (filename) window.api.openPath(`${folderPath}\\${filename}`);
  };

  const isDone = status === "done";
  // A "running" status only counts while the app is actually running: after a
  // restart a sent LTA keeps its "Déjà envoyé" badge but must stay launchable.
  const hasRunningStatus = [
    "running",
    "captcha-waiting",
    "filling-form",
    "submitting-portnet",
    "portnet-submitted",
    "monitoring-portnet",
    "portnet-accepted",
    "badr-downloading",
  ].includes(status);
  const isRunning = hasRunningStatus && isGlobalRunning;
  // Already sent to PortNet, follow-up interrupted → Lancer only resumes it.
  const resumeOnly = isResumableSubmitted(ach) && !isRunning;
  const isError = status === "error" || status === "weight-mismatch";
  // Réf DS from PortNet acceptance: live (progress event) or saved checkpoint.
  const refDs = formatRefDs(declarationRef || ach.automationState?.badrRef || "");
  const isWaitingSignature = status === "partiel-waiting-signature";

  // Obligatory fields (scellés, nb contenant, poids total, valeur totale).
  // The LTA cannot be launched until they are all filled.
  const missingRequired = getMissingRequiredFields(ach);
  const hasMissingRequired = missingRequired.length > 0;

  // Partiel: Valeur totale + devise and Valeur fret + devise MAWB must each be
  // confirmed (✓) before launching. Changing a value voids its confirmation.
  const valueOk = isValueConfirmed(ach);
  const fretOk = isFretConfirmed(ach);
  const shipperOk = isShipperConfirmed(ach);
  const qteOk = isQteConfirmed(ach);
  // Every LTA: Poids total + Nb. contenant must be confirmed (✓) too.
  const poidsOk = isPoidsConfirmed(ach);
  const colisOk = isColisConfirmed(ach);
  const unconfirmed = getUnconfirmed(ach);
  // TEMPORARY (BADR down): partiel refused / DS needs the séquence typed.
  const offlineIssue = getBadrOfflineIssue(ach, badrOffline);
  const toggleConfirm = (key, ok, snapshot) =>
    onChange(id, key, ok ? null : snapshot);

  // Local state for the signed-serie input (prefilled with the validated serie)
  // Start EMPTY — the operator types the serie shown in BADR AFTER signing (only
  // they know it; it may differ from the validated dumSerie). dumSerie is just a
  // placeholder hint, not a pre-filled value.
  const [signedSerie, setSignedSerie] = useState("");

  // ── Valeur totale sanity-range guard ───────────────────────────────────────
  // A value outside the expected range for its currency (usually a bad manifest
  // read) blocks processing until the operator corrects or explicitly accepts it.
  const valueInputRef = useRef(null);
  const valueIssue = getValueRangeIssue(ach);
  const valueBlocked = !!valueIssue && !ach.valueRangeAck;
  const focusValue = () => {
    valueInputRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    valueInputRef.current?.focus();
  };

  const cardBorder = isDone
    ? "border-emerald-700/50"
    : isError
      ? "border-red-700/50"
      : isRunning
        ? "border-blue-600/50"
        : "border-slate-700/50";

  // AliExpress (AE) shipment detected from the MAWB → highlight the whole card so
  // the operator double-checks the declared value before launching.
  const isAliExpress = !!ach.isAliExpress;

  // Partiel: one séquence per vol, in the "Vol 1 … Vol N" inputs.
  //  - Typed by the operator (partielSequences): all filled → used as-is (no
  //    BADR lot search); all empty → the app searches BADR.
  //  - Found by the BADR lot search (ach.partiels): SHOWN in the same Vol inputs
  //    (green "BADR" tag) but not saved as typed — so every launch still searches
  //    BADR and can find a later vol. Editing any Vol input (or the count) takes
  //    over: the shown values become typed séquences.
  const partiels = Array.isArray(ach.partiels) ? ach.partiels : [];
  const foundSeqs = ach.partiel
    ? partiels.map((p) =>
        `${String(parseInt(p?.serie, 10) || p?.serie || "")}${p?.cle ? " " + p.cle : ""}`.trim(),
      )
    : [];
  const manualSeqs = Array.isArray(ach.partielSequences)
    ? ach.partielSequences
    : [];
  const typedAny = manualSeqs.some((s) => String(s ?? "").trim());
  const maxLots = Math.max(5, foundSeqs.length);
  const lotCount = Math.min(
    maxLots,
    Math.max(2, typedAny ? manualSeqs.length : foundSeqs.length || manualSeqs.length),
  );
  const shownSeq = (i) =>
    typedAny ? manualSeqs[i] ?? "" : foundSeqs[i] ?? manualSeqs[i] ?? "";
  const isFoundSeq = (i) => !typedAny && !!foundSeqs[i];
  const seqs = Array.from({ length: lotCount }, (_, i) => shownSeq(i));
  const hasManualSeqs = ach.partiel && typedAny;
  const setLotCount = (n) =>
    onChange(id, "partielSequences", Array.from({ length: n }, (_, i) => shownSeq(i)));
  const setSeq = (i, v) =>
    onChange(id, "partielSequences", seqs.map((s, j) => (j === i ? v : s)));
  const inputClass = `bg-slate-900 border border-slate-700 rounded px-2.5 py-1.5 text-sm
                   text-slate-100 placeholder-slate-600
                   focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500/50
                   disabled:opacity-50 disabled:cursor-not-allowed transition-colors`;

  return (
    <div
      className={`bg-slate-800/60 border ${cardBorder} rounded-2xl p-4 flex flex-col gap-3
                     transition-all duration-200 shadow-lg shadow-black/20
                     hover:border-slate-600/70 hover:bg-slate-800/80 ${
                       isAliExpress
                         ? "ring-2 ring-orange-500/80 shadow-orange-900/30"
                         : ""
                     }`}
    >
      {/* ── Header ─────────────────────────────────────────────────────────── */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            {isAliExpress && (
              <span
                className="flex-shrink-0 text-[10px] font-black px-1.5 py-0.5 rounded
                           bg-orange-500 text-white tracking-wide"
                title="AliExpress — vérifier la valeur totale"
              >
                AE
              </span>
            )}
            <p
              className="text-sm font-semibold text-slate-100 truncate"
              title={name}
            >
              {name}
            </p>
          </div>
          {refNumber && (
            <div className="flex items-center gap-1.5 mt-0.5">
              <p className="text-xs text-emerald-400 font-mono">Réf: {refNumber}</p>
              <CopyButton text={refNumber} what="la réf. LTA" />
            </div>
          )}
        </div>
        <StatusBadge status={status} nextVol={nextVol} />
      </div>

      {/* ── AliExpress (AE) alert — verify the declared value before launching ─ */}
      {isAliExpress && (
        <div className="rounded-lg bg-orange-500/15 border border-orange-500/60 px-3 py-2">
          <p className="text-sm font-bold text-orange-300 leading-snug">
            ⚠️ AE — ALIEXPRESS détecté
          </p>
          <p className="text-xs text-orange-200/90 mt-0.5 leading-snug">
            Vérifiez impérativement la <span className="font-semibold">valeur
            totale</span> avant de lancer cet acheminement.
          </p>
          {ach.issuingAgent && (
            <p className="text-[11px] text-orange-200/70 mt-1 leading-snug">
              Agent transitaire (MAWB) : {ach.issuingAgent}
            </p>
          )}
        </div>
      )}

      {/* ── PDFs ───────────────────────────────────────────────────────────── */}
      <div className="grid grid-cols-2 gap-2">
        {[
          { file: manifeste, label: "Manifeste", color: "text-sky-400" },
          { file: mawb, label: "MAWB / LTA", color: "text-violet-400" },
        ].map(({ file, label, color }) => (
          <button
            key={label}
            onClick={() => openFile(file)}
            disabled={!file}
            title={file || `${label} introuvable`}
            className={`flex flex-col items-start bg-slate-900/60 border border-slate-700/40
                        rounded-lg px-3 py-2 text-left disabled:opacity-40
                        hover:border-slate-600 hover:bg-slate-900 transition-colors group`}
          >
            <span className={`text-xs font-medium ${color} mb-0.5`}>
              {label}
            </span>
            <span className="text-xs text-slate-400 truncate w-full group-hover:text-slate-300">
              {file ?? "—"}
            </span>
          </button>
        ))}
      </div>

      {/* ── Manifest ↔ MAWB colis mismatch — BLOCKING (red) ───────────────── */}
      {ach.mawbMismatch && (
        <div className="flex items-start gap-2 bg-red-900/40 border border-red-700/60 rounded-lg px-3 py-2">
          <span className="text-red-400 text-xs font-semibold leading-snug">
            ⚠️ {ach.mawbMismatch}
          </span>
        </div>
      )}

      {/* ── Manifest not in BADR yet — auto-retried, not an error (amber) ──── */}
      {status === "waiting-manifest" && (
        <div className="flex items-start gap-2 bg-amber-900/30 border border-amber-700/50 rounded-lg px-3 py-2">
          <span className="text-amber-300 text-xs font-semibold leading-snug">
            ⏳ Manifeste pas encore disponible dans BADR — revérification
            automatique pendant le suivi ; sera traité dès qu'il apparaît.
          </span>
        </div>
      )}

      {/* ── Manifest ↔ MAWB weight gap — WARNING only, not blocking (amber) ── */}
      {ach.mawbWarning && (
        <div className="flex items-start gap-2 bg-amber-900/30 border border-amber-700/50 rounded-lg px-3 py-2">
          <span className="text-amber-300 text-xs font-semibold leading-snug">
            ⚠️ {ach.mawbWarning}
          </span>
        </div>
      )}

      {/* ── Uncertain MAWB freight (partiel) — must be typed manually ──────── */}
      {ach.partiel && ach.fretUncertain && !String(ach.fretValue ?? "").trim() && (
        <div className="flex items-start gap-2 bg-amber-900/30 border border-amber-700/50 rounded-lg px-3 py-2">
          <span className="text-amber-300 text-xs font-semibold leading-snug">
            ⚠️ Valeur fret MAWB non vérifiée (Total Prepaid mal placé ou illisible
            sur le MAWB) — vérifiez le document et saisissez-la manuellement
            ci-dessous avant de lancer.
          </span>
        </div>
      )}

      {/* ── Ref mismatch warning ────────────────────────────────────────── */}
      {ach.refMismatch && (
        <div className="flex flex-col gap-2 bg-red-900/40 border border-red-700/60 rounded-lg px-3 py-2">
          <span className="text-red-400 text-xs font-semibold">
            ⚠️ Incohérence de référence (noms de fichiers et/ou texte du
            manifeste PDF) — corrigez la référence ci-dessous
          </span>
          <div className="flex flex-col gap-1">
            <label className="text-xs text-slate-400 font-medium">
              Manifest ref LTA
            </label>
            <input
              type="text"
              value={ach.manifestRef ?? ach.manifestPdfExtract?.refNumber ?? ""}
              placeholder="ex: 157-53609710"
              disabled={isRunning || isDone}
              onChange={(e) => onChange(id, "manifestRef", e.target.value)}
              className="bg-slate-900 border border-amber-600/60 rounded px-2.5 py-1.5 text-sm
                         text-slate-100 placeholder-slate-600
                         focus:border-amber-400 focus:ring-1 focus:ring-amber-400/50
                         disabled:opacity-50 disabled:cursor-not-allowed
                         transition-colors"
            />
          </div>
        </div>
      )}

      {ach.manifestPdfExtract?.ok && (
        <p className="text-[11px] text-slate-500 leading-snug">
          Données lues depuis le manifeste PDF : en-tête (MAWB / Pcs / kg /
          devise ou colonne devise), et dernière ligne du tableau (2ᵉ des trois
          totaux = valeur totale).
        </p>
      )}

      {/* ── Form fields ────────────────────────────────────────────────────── */}
      <div className="grid grid-cols-2 gap-2">
        {field("scelle1", "Scellé #1", "ex: SN123456", "text", null, "le scellé #1")}
        {field("scelle2", "Scellé #2", "ex: SN789012", "text", null, "le scellé #2")}
        {field("nombreContenant", "Nb. contenant", "ex: 3", "number", {
          what: "Nb. contenant",
          ok: colisOk,
          onToggle: () => toggleConfirm("colisConfirmed", colisOk, colisConfirmKey(ach)),
        })}
        {field("poidTotal", "Poids total (kg)", "ex: 245.50", "number", {
          what: "Poids total",
          ok: poidsOk,
          onToggle: () => toggleConfirm("poidsConfirmed", poidsOk, poidsConfirmKey(ach)),
        })}
        {ach.partiel && (
          <div className="col-span-2 flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs text-slate-400 font-medium">
                Séquences (optionnel)
              </label>
              <label className="flex items-center gap-1.5 text-xs text-slate-400">
                Nombre de lots
                <select
                  value={lotCount}
                  disabled={isRunning || isDone}
                  onChange={(e) => setLotCount(Number(e.target.value))}
                  className={`${inputClass} py-1`}
                >
                  {Array.from({ length: maxLots - 1 }, (_, k) => k + 2).map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {seqs.map((s, i) => (
              <div key={i} className="flex items-center gap-2">
                <span className="text-[11px] text-slate-500 w-12 flex-shrink-0">
                  Vol {i + 1}
                </span>
                <input
                  type="text"
                  value={s}
                  placeholder="ex: 15403 R"
                  disabled={isRunning || isDone}
                  onChange={(e) => setSeq(i, e.target.value)}
                  title={isFoundSeq(i) ? "Séquence trouvée dans BADR" : undefined}
                  className={`flex-1 min-w-0 ${inputClass} ${
                    isFoundSeq(i) ? "font-mono text-emerald-300 border-emerald-700/60" : ""
                  }`}
                />
                {isFoundSeq(i) && (
                  <span className="text-[10px] font-semibold text-emerald-400 flex-shrink-0">
                    BADR
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
        {!ach.partiel &&
          field(
            "sequenceNumber",
            badrOffline ? "Séquence (obligatoire — BADR désactivé)" : "Séquence (optionnel)",
            "ex: 3447 U",
          )}
        {field(
          "lieuChargement",
          hasManualSeqs && !partiels.some((p) => p?.lieu)
            ? "Lieu de chargement (requis, commun à tous les vols)"
            : "Lieu de chargement (optionnel)",
          "ex: ABU DHABI INTERNATIONAL",
        )}

        {/* Réf DS given by PortNet on acceptance ("8511 X") — read-only + copy */}
        {!ach.partiel && refDs && (
          <div className="flex flex-col gap-1 col-span-2">
            <label className="text-xs text-slate-400 font-medium">
              Réf DS (acceptée PortNet)
            </label>
            <div className="flex gap-2 items-center">
              <input
                type="text"
                readOnly
                value={refDs}
                onFocus={(e) => e.target.select()}
                className="flex-1 min-w-0 bg-slate-900 border border-emerald-700/60 rounded px-2.5 py-1.5
                           text-sm font-mono text-emerald-300"
              />
              <CopyButton text={refDs} what="la réf. DS" />
            </div>
          </div>
        )}

        {/* Currency + Value inline */}
        <div className="flex flex-col gap-1 col-span-2">
          <label className="text-xs text-slate-400 font-medium">
            Valeur totale
          </label>
          <div className="flex gap-2">
            <select
              value={ach.currency ?? "MAD"}
              disabled={isRunning || isDone}
              onChange={(e) => onChange(id, "currency", e.target.value)}
              className="bg-slate-900 border border-slate-700 rounded px-2.5 py-1.5 text-sm
                         text-slate-100 focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500/50
                         disabled:opacity-50 disabled:cursor-not-allowed transition-colors w-24"
            >
              <option value="MAD">MAD</option>
              <option value="USD">USD</option>
              <option value="EUR">EUR</option>
            </select>
            <input
              ref={valueInputRef}
              type="number"
              value={ach.totalValue ?? ""}
              placeholder="ex: 15000.00"
              disabled={isRunning || isDone}
              onChange={(e) => onChange(id, "totalValue", e.target.value)}
              className={`flex-1 bg-slate-900 border rounded px-2.5 py-1.5 text-sm
                         text-slate-100 placeholder-slate-600 focus:ring-1
                         disabled:opacity-50 disabled:cursor-not-allowed transition-colors ${
                           valueIssue
                             ? "border-red-600/70 focus:border-red-400 focus:ring-red-400/50"
                             : "border-slate-700 focus:border-emerald-500 focus:ring-emerald-500/50"
                         }`}
            />
            {ach.partiel && (
              <ConfirmButton
                what="Valeur totale + devise"
                confirmed={valueOk}
                disabled={isRunning || isDone}
                onToggle={() =>
                  toggleConfirm("valueConfirmed", valueOk, valueConfirmKey(ach))
                }
              />
            )}
          </div>
        </div>
      </div>

      {/* ── Valeur totale hors plage — must be confirmed/corrected (red) ────── */}
      {valueIssue && (
        <div
          className={`flex flex-col gap-2 rounded-lg px-3 py-2 border ${
            ach.valueRangeAck
              ? "bg-emerald-900/20 border-emerald-700/40"
              : "bg-red-900/40 border-red-700/60"
          }`}
        >
          {ach.valueRangeAck ? (
            <div className="flex items-center justify-between gap-2">
              <span className="text-emerald-300 text-xs font-semibold leading-snug">
                ✓ Valeur {valueIssue.value.toLocaleString("fr-FR")}{" "}
                {valueIssue.currency} acceptée par l'opérateur — traitement
                autorisé.
              </span>
              <button
                onClick={() => onChange(id, "valueRangeAck", false)}
                disabled={isRunning || isDone}
                className="flex-shrink-0 text-[11px] text-slate-400 hover:text-slate-200
                           underline underline-offset-2 disabled:opacity-50"
              >
                Annuler
              </button>
            </div>
          ) : (
            <>
              <span className="text-red-300 text-xs font-semibold leading-snug">
                ⚠️ {valueIssue.message} Vérifiez le manifeste : corrigez la valeur,
                ou acceptez-la pour lancer malgré tout.
              </span>
              <div className="flex gap-2">
                <button
                  onClick={() => onChange(id, "valueRangeAck", true)}
                  disabled={isRunning || isDone}
                  className="text-xs px-3 py-1.5 rounded-lg bg-amber-700 hover:bg-amber-600
                             text-white font-semibold border border-amber-600
                             disabled:opacity-50 disabled:cursor-not-allowed transition-all"
                >
                  Accepter la valeur
                </button>
                <button
                  onClick={focusValue}
                  disabled={isRunning || isDone}
                  className="text-xs px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700
                             text-slate-300 hover:text-white border border-slate-700
                             disabled:opacity-50 disabled:cursor-not-allowed transition-all"
                >
                  Corriger
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* ── Partiel LTA checkbox ──────────────────────────────────────────── */}
      <label className="flex items-center gap-2 cursor-pointer select-none mt-1">
        <input
          type="checkbox"
          checked={ach.partiel ?? false}
          disabled={isRunning || isDone}
          onChange={(e) => onChange(id, "partiel", e.target.checked)}
          className="w-4 h-4 rounded border-slate-600 bg-slate-900
                     text-yellow-500 focus:ring-yellow-500/50
                     disabled:opacity-50 disabled:cursor-not-allowed"
        />
        <span className="text-xs text-slate-400">
          LTA Partielle
          <span className="ml-1 text-slate-600">(DUM Normale — 2 vols)</span>
        </span>
      </label>

      {/* ── Partiel extra fields ──────────────────────────────────────────── */}
      {ach.partiel && (
        <div className="grid grid-cols-2 gap-2 border border-yellow-700/40 bg-yellow-900/10 rounded-lg p-3">
          <div className="col-span-2">
            <label className="text-xs text-yellow-400 font-semibold mb-1 block">
              Champs DUM Normale Partiel
            </label>
          </div>
          {/* Expéditeur field — shows skeleton while MAWB extraction is running */}
          <div className="col-span-2">
            {shipperLoading ? (
              <div className="flex flex-col gap-1">
                <label className="text-xs text-slate-400 font-medium">
                  Expéditeur (société)
                </label>
                <div className="relative h-9 rounded overflow-hidden bg-slate-900 border border-slate-700">
                  <div
                    className="absolute inset-0 bg-gradient-to-r from-slate-900 via-slate-700/60 to-slate-900
                                  animate-shimmer
                                  bg-[length:200%_100%]"
                  />
                  <span className="absolute inset-0 flex items-center px-3 text-xs text-slate-500 italic">
                    Extraction MAWB en cours…
                  </span>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-1">
                <label className="text-xs text-slate-400 font-medium">
                  Expéditeur (société)
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={ach.shipperName ?? ""}
                    placeholder="ex: SHANGHAI FIXLINK..."
                    disabled={isRunning || isDone}
                    onChange={(e) => onChange(id, "shipperName", e.target.value)}
                    className={`flex-1 min-w-0 ${inputClass}`}
                  />
                  <ConfirmButton
                    what="Expéditeur"
                    confirmed={shipperOk}
                    disabled={isRunning || isDone || !String(ach.shipperName ?? "").trim()}
                    onToggle={() =>
                      toggleConfirm("shipperConfirmed", shipperOk, shipperConfirmKey(ach))
                    }
                  />
                </div>
              </div>
            )}
          </div>
          {field("fretValue", "Valeur fret MAWB", "ex: 1200.00", "number")}
          <div className="flex flex-col gap-1">
            <label className="text-xs text-slate-400 font-medium">
              Devise MAWB
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={ach.mawbCurrency ?? ""}
                disabled={isRunning || isDone}
                maxLength={3}
                placeholder="USD"
                onChange={(e) =>
                  onChange(id, "mawbCurrency", e.target.value.toUpperCase())
                }
                className="bg-slate-900 border border-slate-700 rounded px-2.5 py-1.5 text-sm
                           text-slate-100 focus:border-yellow-500 focus:ring-1 focus:ring-yellow-500/50
                           disabled:opacity-50 disabled:cursor-not-allowed transition-colors w-24"
              />
              <ConfirmButton
                what="Valeur fret + devise MAWB"
                confirmed={fretOk}
                disabled={isRunning || isDone}
                onToggle={() =>
                  toggleConfirm("fretConfirmed", fretOk, fretConfirmKey(ach))
                }
              />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <label className="text-xs text-slate-400 font-medium">
              Quantité facturée
            </label>
            <div className="flex gap-2">
              <input
                type="number"
                value={ach.qteFacturee ?? ""}
                placeholder="ex: 1618"
                disabled={isRunning || isDone}
                onChange={(e) => onChange(id, "qteFacturee", e.target.value)}
                className={`flex-1 min-w-0 ${inputClass}`}
              />
              <ConfirmButton
                what="Quantité facturée"
                confirmed={qteOk}
                disabled={isRunning || isDone || !String(ach.qteFacturee ?? "").trim()}
                onToggle={() =>
                  toggleConfirm("qteConfirmed", qteOk, qteConfirmKey(ach))
                }
              />
            </div>
          </div>
        </div>
      )}

      {/* ── Run button / Terminé / Waiting signature ────────────────────── */}
      {isDone ? (
        <div className="mt-1 flex gap-1.5">
          {/* 80% — Terminé indicator */}
          <div
            className="flex-1 py-2 rounded-lg text-sm font-semibold text-center
                       bg-emerald-900/40 text-emerald-400 border border-emerald-700/40
                       cursor-not-allowed select-none"
          >
            ✓ Terminé
          </div>
          {/* 20% — delete button. Always enabled: this only shows for a DONE
              LTA, whose folder isn't part of the active monitoring set, so it's
              safe to delete even while other LTAs are still processing. */}
          <button
            onClick={() => onDelete?.(ach)}
            title="Supprimer ce dossier"
            className="w-[20%] py-2 rounded-lg text-sm font-semibold transition-all duration-200
                       bg-red-900/40 hover:bg-red-700/60 text-red-400 hover:text-red-200
                       border border-red-700/40 hover:border-red-600
                       disabled:opacity-50 disabled:cursor-not-allowed
                       flex items-center justify-center"
          >
            🗑
          </button>
        </div>
      ) : isWaitingSignature ? (
        /* ── Manual-signature waiting panel ──────────────────────────────── */
        <div className="mt-1 flex flex-col gap-2 bg-amber-900/20 border border-amber-700/40 rounded-lg p-3">
          <p className="text-xs text-amber-400 font-semibold">
            ✍ Signature manuelle requise dans BADR
          </p>
          {error && (
            <p className="text-xs text-red-400 bg-red-900/20 border border-red-700/40 rounded px-2 py-1">
              ⚠ {error}
            </p>
          )}
          {/* Show validated serie/cle so the user knows what to sign */}
          <div className="flex flex-col gap-0.5">
            <span className="text-xs text-slate-400">
              Référence DUM à signer :
            </span>
            <span className="text-sm font-mono text-amber-300 px-2 py-1 bg-slate-900/50 rounded select-all">
              301 — 000 — {new Date().getFullYear()} —{" "}
              {ach.automationState?.dumSerie ?? "—"} —{" "}
              {ach.automationState?.dumCle ?? "—"}
            </span>
          </div>
          {/* Input for signed serie (user fills in after signing) */}
          <div className="flex flex-col gap-1">
            <label className="text-xs text-slate-400 font-medium">
              Série signée (après validation BADR)
            </label>
            {/* Always editable: the operator must type the signed serie even while
                a batch is still running (the backend queues the declaration so it
                runs safely on the shared BADR session). */}
            <input
              type="text"
              value={signedSerie}
              onChange={(e) => setSignedSerie(e.target.value)}
              placeholder={
                ach.automationState?.dumSerie
                  ? `ex: ${ach.automationState.dumSerie} (à confirmer sur BADR)`
                  : "ex: 3064"
              }
              autoFocus
              className="bg-slate-900 border border-amber-700/50 rounded px-2.5 py-1.5 text-sm
                         text-slate-100 placeholder-slate-600 font-mono
                         focus:border-amber-400 focus:ring-1 focus:ring-amber-400/50
                         transition-colors"
            />
          </div>
          <button
            onClick={() => onDeclareScelles?.(ach, signedSerie)}
            disabled={!signedSerie.trim()}
            className="w-full py-2 rounded-lg text-sm font-semibold transition-all duration-200
                       bg-amber-700 hover:bg-amber-600 text-white border border-amber-600
                       disabled:opacity-50 disabled:cursor-not-allowed shadow-md"
          >
            ✍ Déclarer scellés
          </button>
        </div>
      ) : (
        <>
          {isError && error && (
            <p className="text-[11px] text-red-400 bg-red-900/20 border border-red-700/40 rounded px-2 py-1 leading-snug">
              ⚠ {error}
            </p>
          )}
          {hasMissingRequired && !isRunning && (
            <p className="text-[11px] text-amber-400 bg-amber-900/20 border border-amber-700/40 rounded px-2 py-1">
              ⚠ Champs obligatoires manquants : {missingRequired.join(", ")}
            </p>
          )}
          {unconfirmed.length > 0 && !isRunning && !isDone && (
            <p className="text-[11px] text-amber-400 bg-amber-900/20 border border-amber-700/40 rounded px-2 py-1">
              ⚠ À confirmer (✓) : {unconfirmed.join(", ")}
            </p>
          )}
          {offlineIssue && !isRunning && !isDone && (
            <p className="text-[11px] text-amber-400 bg-amber-900/20 border border-amber-700/40 rounded px-2 py-1">
              ⚠ {offlineIssue}
            </p>
          )}
          {isDone && !ach.partiel && (badrOffline || ach.automationState?.badrManual) && (
            <p className="text-[11px] text-emerald-300 bg-emerald-900/20 border border-emerald-700/40 rounded px-2 py-1">
              ✓ Acceptée sur PortNet
              {refDs ? ` — Réf DS ${refDs}` : ""}
              {" "}— déclarez les scellés manuellement sur BADR.
            </p>
          )}
          <div className="mt-1 flex gap-2">
            <button
              onClick={() => onRun(ach)}
              disabled={
                // Only THIS card's own running/done state blocks it — an idle card
                // can be launched while other LTAs process; the backend queues it
                // into the running monitor (no concurrent batch).
                isRunning ||
                isDone ||
                (!!ach.refMismatch && !ach.manifestRef) ||
                (!resumeOnly &&
                  (!!ach.mawbMismatch ||
                    (hasMissingRequired && !isRunning) ||
                    valueBlocked ||
                    unconfirmed.length > 0 ||
                    !!offlineIssue))
              }
              title={
                resumeOnly
                  ? "Déjà envoyé à PortNet — reprend seulement le suivi du statut (pas de nouvel envoi)"
                  : ach.mawbMismatch
                  ? ach.mawbMismatch
                  : valueBlocked
                    ? valueIssue.message
                    : hasMissingRequired
                      ? `Champs obligatoires manquants : ${missingRequired.join(", ")}`
                      : unconfirmed.length > 0
                        ? `À confirmer (✓) : ${unconfirmed.join(", ")}`
                        : offlineIssue || undefined
              }
              className={`flex-1 py-2 rounded-lg text-sm font-semibold transition-all duration-200
            ${
              isError
                ? "bg-red-600 hover:bg-red-500 text-white border border-red-500 disabled:opacity-50"
                : isRunning
                  ? "bg-blue-700/40 text-blue-300 cursor-not-allowed border border-blue-700/40 animate-pulse"
                  : "bg-emerald-600 hover:bg-emerald-500 active:bg-emerald-700 text-white shadow-md disabled:opacity-50 disabled:cursor-not-allowed"
            }`}
            >
              {isRunning
                ? "En cours…"
                : resumeOnly
                  ? "↻ Reprendre le suivi PortNet"
                  : isError
                    ? "↺ Réessayer"
                    : "Lancer"}
            </button>
            {/* Partiel: manual MAWB re-extraction (auto re-scans never re-extract). */}
            {ach.partiel && (
              <button
                onClick={() => onRescanMawb?.(ach)}
                disabled={isRunning || isDone || shipperLoading}
                title="Relancer l'extraction MAWB (expéditeur, devise, fret) depuis le PDF — écrase les valeurs auto (pas vos saisies protégées)"
                className="flex-shrink-0 px-3 py-2 rounded-lg text-sm font-semibold transition-all duration-200
                           bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white
                           border border-slate-700 hover:border-slate-600
                           disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {shipperLoading ? "…" : "↻ Rescan"}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
