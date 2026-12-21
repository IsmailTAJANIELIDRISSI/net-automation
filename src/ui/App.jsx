import React, { useState, useEffect, useCallback, useRef } from "react";
import Header from "./components/Header.jsx";
import AcheminementCard from "./components/AcheminementCard.jsx";
import LogPanel from "./components/LogPanel.jsx";
import ZoomControl from "./components/ZoomControl.jsx";
import {
  getMissingRequiredFields,
  getValueRangeIssue,
  getUnconfirmed,
  getBadrOfflineIssue,
  isResumableSubmitted,
} from "./requiredFields.js";

/**
 * Phases "Tout lancer" / "Ajouter au traitement" must NOT (re)launch: already
 * finished, waiting on a human (signature / next vol), or needs a manual fix
 * (weight). NOTE: "error" is intentionally NOT here — an errored LTA (e.g. a BADR
 * timeout or a partiel that failed mid-flow) IS re-launchable in a batch, exactly
 * like the per-card "Réessayer". The backend still guards Portnet-rejected LTAs
 * (those that already have a portnetRef) from a pointless re-confirm.
 */
const NON_LAUNCHABLE_PHASES = new Set([
  "badr_done",
  "partiel_done",
  "partiel_skip",
  "partiel_waiting_signature",
  // NOTE: partiel_waiting_lots is intentionally NOT here — "Tout lancer" (and the
  // per-card Lancer) re-check it against BADR in case the next vol has arrived.
  "weight_mismatch",
]);

/** LTAs ready to be launched now: complete fields, no ref mismatch, not terminal/waiting. */
function computeLaunchable(list, badrOffline = false) {
  return (list || []).filter((a) => {
    if (a.refMismatch && !a.manifestRef) return false;
    // Already sent to PortNet (e.g. app/PC restarted mid follow-up): only the
    // status follow-up resumes — no re-submit, so no field / ✓ check.
    if (isResumableSubmitted(a)) return true;
    if (a.refMismatch) return false;
    // TEMPORARY (BADR down): partiel refused, DS needs the séquence on the card.
    if (getBadrOfflineIssue(a, badrOffline)) return false;
    if (NON_LAUNCHABLE_PHASES.has(a.automationState?.phase)) return false;
    // Out-of-range Valeur totale must be confirmed by the operator first.
    if (getValueRangeIssue(a) && !a.valueRangeAck) return false;
    // Poids + Nb. contenant (all LTAs) and, for partiel, amounts + currencies
    // must be confirmed (✓) on the card.
    if (getUnconfirmed(a).length > 0) return false;
    return getMissingRequiredFields(a).length === 0;
  });
}

// Live statuses that mean "actively processing".
const RUNNING_STATUSES = new Set([
  "running",
  "captcha-waiting",
  "filling-form",
  "submitting-portnet",
  "portnet-submitted",
  "monitoring-portnet",
  "portnet-accepted",
  "badr-downloading",
]);

// Stats strip (Total / En cours / En attente / Terminés / Erreurs — also the card
// filters). Hidden to give the cards more vertical room; set to true to bring it back.
const SHOW_STATS = false;

/** Bucket a card status into one of the filter categories. */
function categoryOf(status) {
  if (status === "done") return "done";
  if (status === "error" || status === "weight-mismatch") return "error";
  if (RUNNING_STATUSES.has(status)) return "running";
  return "pending"; // idle, waiting-manifest, partiel-waiting-*, partiel-skip
}

/** Tab with an active underline + optional count pill. */
function TabButton({ active, onClick, label, count }) {
  return (
    <button
      onClick={onClick}
      className={`relative px-4 py-3 text-sm font-medium transition-colors outline-none ${
        active ? "text-white" : "text-slate-400 hover:text-slate-200"
      }`}
    >
      <span className="inline-flex items-center gap-2">
        {label}
        {count > 0 && (
          <span
            className={`text-[10px] leading-none px-1.5 py-0.5 rounded-full ${
              active
                ? "bg-emerald-500/20 text-emerald-300"
                : "bg-slate-700/70 text-slate-400"
            }`}
          >
            {count}
          </span>
        )}
      </span>
      {active && (
        <span className="absolute inset-x-2 -bottom-px h-0.5 bg-emerald-500 rounded-full" />
      )}
    </button>
  );
}

/** Clickable stat tile used as a filter chip on the Acheminements tab. */
function StatCard({ label, value, tone, active, onClick, pulse }) {
  const tones = {
    slate: "text-slate-200",
    emerald: "text-emerald-400",
    blue: "text-blue-400",
    amber: "text-amber-400",
    red: "text-red-400",
  };
  return (
    <button
      onClick={onClick}
      className={`flex-1 min-w-[104px] text-left px-3 py-1.5 rounded-lg border transition-all ${
        active
          ? "bg-slate-800 border-slate-600 ring-1 ring-emerald-500/40"
          : "bg-slate-900/60 border-slate-800/80 hover:border-slate-700 hover:bg-slate-900"
      }`}
    >
      <div
        className={`text-lg font-bold tabular-nums leading-none ${tones[tone] || tones.slate} ${
          pulse ? "animate-pulse" : ""
        }`}
      >
        {value}
      </div>
      <div className="text-[10px] uppercase tracking-wide text-slate-500 mt-1">
        {label}
      </div>
    </button>
  );
}

const LOG_LEVEL_TEXT = {
  info: "text-slate-300",
  warn: "text-amber-400",
  error: "text-red-400",
  debug: "text-slate-500",
  success: "text-emerald-400",
};

/** Slim always-visible footer showing the latest log line live. Click → Journal. */
function LiveLogBar({ logs, onOpen }) {
  const last = logs[logs.length - 1];
  const time = last
    ? new Date(last.ts).toLocaleTimeString("fr-FR", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    : "";
  return (
    <button
      onClick={onOpen}
      title="Ouvrir le journal complet"
      className="group flex items-center gap-2.5 w-full h-full px-4 text-left
                 hover:bg-slate-900 transition-colors"
    >
      <span
        className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
          last ? "bg-emerald-500 animate-pulse" : "bg-slate-600"
        }`}
      />
      {last ? (
        <>
          <span className="text-[11px] font-mono text-slate-600 flex-shrink-0">
            {time}
          </span>
          <span className="hidden sm:inline text-[11px] font-mono text-slate-600 uppercase flex-shrink-0">
            [{last.context}]
          </span>
          <span
            className={`flex-1 text-xs truncate ${
              LOG_LEVEL_TEXT[last.level] || "text-slate-300"
            }`}
          >
            {last.message}
          </span>
        </>
      ) : (
        <span className="flex-1 text-xs text-slate-600 italic">
          En attente d'activité…
        </span>
      )}
      <span className="hidden sm:inline text-[10px] text-slate-600 group-hover:text-slate-400 flex-shrink-0">
        Journal ↗
      </span>
    </button>
  );
}

export default function App() {
  // ── State ─────────────────────────────────────────────────────────────────
  const [folderPath, setFolderPath] = useState(null);
  const [acheminements, setAcheminements] = useState([]);
  const [statuses, setStatuses] = useState({});
  const [logs, setLogs] = useState([]);
  const [isRunning, setIsRunning] = useState(false);
  const [activeTab, setActiveTab] = useState("acheminements"); // "acheminements" | "journal"
  const [cardFilter, setCardFilter] = useState("all"); // all | pending | running | done | error
  // Set of card ids currently running a shipper MAWB extraction
  const [shipperLoadingIds, setShipperLoadingIds] = useState(new Set());
  // TEMPORARY: BADR disabled in the main process (BADR_OFFLINE) → PortNet only.
  const [badrOffline, setBadrOffline] = useState(false);
  useEffect(() => {
    window.api
      .getBadrOffline?.()
      .then((v) => setBadrOffline(!!v))
      .catch(() => {});
  }, []);

  const checkpointToStatus = (state) => {
    switch (state?.phase) {
      case "portnet_submitted":
        return "portnet-submitted";
      case "portnet_accepted":
        return "portnet-accepted";
      case "partiel_waiting_signature":
        return "partiel-waiting-signature";
      case "partiel_waiting_lots":
        return "partiel-waiting-lots";
      case "badr_done":
      case "partiel_done":
        return "done";
      case "weight_mismatch":
        return "weight-mismatch";
      case "partiel_skip":
        return "partiel-skip";
      case "waiting_manifest":
        return "waiting-manifest";
      case "error":
        return "error";
      default:
        return "idle";
    }
  };

  const statusesFromScan = (items) =>
    Object.fromEntries(
      items
        .filter((a) => a.automationState)
        .map((a) => [
          a.id,
          {
            acheminementId: a.id,
            status: checkpointToStatus(a.automationState),
            declarationRef: a.automationState?.badrRef,
            error: a.automationState?.error,
            portnetRef: a.automationState?.portnetRef,
            nextVol:
              a.automationState?.nextVol ??
              a.automationState?.poidsMismatch?.nextVol,
          },
        ]),
    );

  // Mirror of acheminements kept in a ref so handleChange can read latest without stale closure
  const achRef = useRef([]);
  // True while a batch (submit → monitor) is running. A launch during this window
  // is handed to the running monitor (backend queues it) instead of starting a
  // second concurrent batch. A ref (not state) so handlers read it synchronously.
  const runInProgressRef = useRef(false);
  useEffect(() => {
    achRef.current = acheminements;
  }, [acheminements]);

  // ── Subscribe to IPC events on mount ──────────────────────────────────────
  useEffect(() => {
    const unsubLog = window.api.onLog((entry) => {
      setLogs((prev) => [...prev, entry]);
    });

    const unsubProgress = window.api.onProgress((payload) => {
      const { acheminementId, status, sequenceNumber, lieuChargement } =
        payload;
      setStatuses((prev) => ({ ...prev, [acheminementId]: payload }));

      // If the backend discovered sequence/lieuChargement, push them to the card.
      if (sequenceNumber || lieuChargement) {
        setAcheminements((prev) =>
          prev.map((a) => {
            if (a.id !== acheminementId) return a;
            const updated = {
              ...a,
              ...(sequenceNumber ? { sequenceNumber } : {}),
              ...(lieuChargement ? { lieuChargement } : {}),
            };
            window.api
              .saveAcheminement(a.folderPath, updated, "sequenceNumber")
              .catch(() => {});
            return updated;
          }),
        );
      }
    });

    return () => {
      unsubLog?.();
      unsubProgress?.();
    };
  }, []);

  // ── Helper: offer to delete done folders, re-scan if any deleted ──────────
  const offerDeleteDone = useCallback(async (scanned, currentFolderPath) => {
    const doneFolders = scanned
      .filter((a) => {
        const phase = a.automationState?.phase;
        return phase === "badr_done" || phase === "partiel_done";
      })
      .map((a) => a.folderPath)
      .filter(Boolean);

    if (doneFolders.length === 0) return scanned;

    const { deleted } = await window.api.deleteDoneFolders(doneFolders);
    if (deleted.length === 0) return scanned;

    addLog(
      "info",
      "UI",
      `${deleted.length} dossier(s) supprimé(s) — actualisation…`,
    );
    const refreshed = await window.api.scanFolder(currentFolderPath);
    return refreshed;
  }, []);

  // ── Select folder and scan ────────────────────────────────────────────────
  const handleSelectFolder = useCallback(async () => {
    const selected = await window.api.selectFolder();
    if (!selected) return;

    setFolderPath(selected);
    setLogs([]);

    const scanned = await window.api.scanFolder(selected);
    const final = await offerDeleteDone(scanned, selected);
    setAcheminements(final);
    setStatuses(statusesFromScan(final));

    // LTAs already sent to PortNet whose follow-up was cut (app closed / PC
    // switched off) → resume following their PortNet status automatically.
    const resumable = final.filter(isResumableSubmitted);
    if (resumable.length > 0 && !runInProgressRef.current) {
      addLog(
        "info",
        "UI",
        `Reprise automatique du suivi PortNet pour ${resumable.length} LTA déjà envoyé(s) : ${resumable.map((a) => a.name).join(", ")} — résolvez le CAPTCHA PortNet si demandé.`,
      );
      startBatchRef.current?.(resumable, selected);
    }
  }, [offerDeleteDone]);

  // ── Refresh (re-scan current folder) ──────────────────────────────────────
  const handleRefresh = useCallback(async () => {
    if (!folderPath) return;
    const scanned = await window.api.scanFolder(folderPath);
    setStatuses((prev) => ({ ...statusesFromScan(scanned), ...prev }));
    // Merge fresh scan over prior UI state. Fields the operator edited are kept;
    // every other field takes the fresh (re-extracted) value — so a corrected
    // manifest read (e.g. currency MAD→USD once the PDF is fully parsed) shows up
    // live instead of being frozen at a stale earlier value.
    setAcheminements((prev) => {
      const prevMap = Object.fromEntries(prev.map((a) => [a.id, a]));
      return scanned.map((a) => {
        const p = prevMap[a.id];
        const edited = new Set(p?._editedFields || a._editedFields || []);
        // Edited → keep operator value; not edited → fresh scan value.
        const pick = (key) => (edited.has(key) ? p?.[key] ?? a[key] : a[key]);
        const currency = pick("currency") || "MAD";
        const totalValue = pick("totalValue");
        // Prior "accept" of an out-of-range value is void if the value/currency
        // actually changed under it.
        const changed =
          p &&
          (String(p.currency ?? "") !== String(currency) ||
            String(p.totalValue ?? "") !== String(totalValue ?? ""));
        return {
          ...a,
          scelle1: pick("scelle1"),
          scelle2: pick("scelle2"),
          nombreContenant: pick("nombreContenant"),
          poidTotal: pick("poidTotal"),
          sequenceNumber: pick("sequenceNumber"),
          partielSequences: pick("partielSequences"),
          lieuChargement: pick("lieuChargement"),
          currency,
          totalValue,
          valueRangeAck: changed ? false : p?.valueRangeAck ?? a.valueRangeAck,
          // Snapshots — they void themselves if the values no longer match.
          valueConfirmed: p?.valueConfirmed ?? a.valueConfirmed,
          fretConfirmed: p?.fretConfirmed ?? a.fretConfirmed,
          shipperConfirmed: p?.shipperConfirmed ?? a.shipperConfirmed,
          qteConfirmed: p?.qteConfirmed ?? a.qteConfirmed,
          poidsConfirmed: p?.poidsConfirmed ?? a.poidsConfirmed,
          colisConfirmed: p?.colisConfirmed ?? a.colisConfirmed,
          _editedFields: [...edited],
          manifestPdfExtract: a.manifestPdfExtract ?? p?.manifestPdfExtract,
          automationState: a.automationState ?? p?.automationState,
        };
      });
    });
  }, [folderPath]);

  // Backend found a new LTA folder mid-run (during Portnet monitoring) → re-scan
  // so its card shows up live, without waiting for the batch to finish.
  useEffect(() => {
    const unsub = window.api.onAcheminementsChanged(() => {
      addLog("info", "UI", "Nouveau dossier détecté — actualisation de la liste…");
      handleRefresh();
    });
    return () => unsub?.();
  }, [handleRefresh]);

  // ── Field onChange (per-card) ──────────────────────────────────────────────
  const handleChange = useCallback((id, key, value) => {
    // Changing the value or its currency invalidates any prior "accept" of an
    // out-of-range value — it must be re-validated (and re-confirmed if needed).
    const reval = key === "totalValue" || key === "currency";
    const extra = reval ? { valueRangeAck: false } : {};
    // Track which fields the operator has explicitly edited so a later re-scan
    // (or the backend at launch) doesn't overwrite them with re-extracted data —
    // and, conversely, doesn't keep a stale auto value for fields never edited.
    const withEdit = (a) => {
      const edited = new Set(a._editedFields || []);
      edited.add(key);
      return { ...a, [key]: value, ...extra, _editedFields: [...edited] };
    };
    setAcheminements((prev) =>
      prev.map((a) => (a.id === id ? withEdit(a) : a)),
    );
    // Persist to acheminement.json inside the folder so data survives restarts
    const ach = achRef.current.find((a) => a.id === id);
    if (ach) {
      // If toggling partiel ON and no shipperName yet, show skeleton loading
      const willExtract =
        key === "partiel" && value === true && !ach.shipperName;
      if (willExtract) {
        setShipperLoadingIds((prev) => new Set([...prev, id]));
      }
      window.api
        .saveAcheminement(ach.folderPath, withEdit(ach), key)
        .then((result) => {
          // If saving partiel=true triggered extraction, update the fields
          if (
            result?.shipperName ||
            result?.mawbCurrency ||
            result?.fretValue
          ) {
            setAcheminements((prev) =>
              prev.map((a) => {
                if (a.id !== id) return a;
                const patch = {};
                if (result.shipperName) patch.shipperName = result.shipperName;
                if (result.mawbCurrency)
                  patch.mawbCurrency = result.mawbCurrency;
                if (result.fretValue) patch.fretValue = result.fretValue;
                return { ...a, ...patch };
              }),
            );
          }
        })
        .catch(() => {})
        .finally(() => {
          if (willExtract) {
            setShipperLoadingIds((prev) => {
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
          }
        });
    }
  }, []);

  // ── Delete a single done LTA folder ────────────────────────────────────
  const handleDelete = useCallback(
    async (ach) => {
      const { deleted } = await window.api.deleteDoneFolders([ach.folderPath]);
      if (deleted.length > 0) {
        addLog("info", "UI", `Dossier supprimé: ${ach.name}`);
        if (folderPath) {
          const scanned = await window.api.scanFolder(folderPath);
          setAcheminements(scanned);
          // Merge so the LIVE statuses of LTAs still processing aren't reset by
          // the scan-derived ones (a done card can be deleted mid-run).
          setStatuses((prev) => ({ ...statusesFromScan(scanned), ...prev }));
        }
      }
    },
    [folderPath],
  );

  // ── Declare scellés for partiel DUM (after manual signature) ─────────────
  const handleDeclareScelles = useCallback(async (ach, signedSerie) => {
    // Don't hijack the global running flag when a batch is already running — the
    // declaration is queued and processed by the monitor. Only reflect activity
    // when idle.
    const batchActive = runInProgressRef.current;
    if (!batchActive) setIsRunning(true);
    setStatuses((prev) => ({
      ...prev,
      [ach.id]: { acheminementId: ach.id, status: "running" },
    }));
    addLog(
      "info",
      "Scellés",
      `Déclaration scellés pour ${ach.name} — série: ${signedSerie}`,
    );
    try {
      const result = await window.api.declareScelles(
        ach.folderPath,
        signedSerie,
      );
      if (result?.queued) {
        addLog(
          "info",
          "Scellés",
          `${ach.name} : déclaration mise en file — sera traitée par le lot en cours.`,
        );
      } else if (!result?.ok) {
        addLog("error", "Scellés", `Échec: ${result?.error}`);
      }
    } catch (err) {
      setStatuses((prev) => ({
        ...prev,
        [ach.id]: {
          acheminementId: ach.id,
          status: "error",
          error: err.message,
        },
      }));
      addLog("error", "Scellés", `Exception: ${err.message}`);
    } finally {
      if (!batchActive) setIsRunning(false);
    }
  }, []);

  // ── Rescan MAWB for one partiel card (explicit — never automatic) ──────────
  // Forces a fresh MAWB extraction for this folder. Auto re-scans never touch
  // already-verified fields; this is the only way to re-extract them on demand.
  const handleRescanMawb = useCallback(async (ach) => {
    if (!ach?.folderPath) return;
    setShipperLoadingIds((prev) => new Set([...prev, ach.id]));
    addLog("info", "UI", `Rescan MAWB pour "${ach.name}"…`);
    try {
      const res = await window.api.rescanMawb(ach.folderPath);
      if (res?.ok && res.ach) {
        setAcheminements((prev) =>
          prev.map((a) => (a.id === ach.id ? { ...a, ...res.ach } : a)),
        );
        addLog("success", "UI", `Rescan MAWB terminé pour "${ach.name}".`);
      } else {
        addLog("warn", "UI", `Rescan échoué: ${res?.error || "inconnu"}`);
      }
    } catch (e) {
      addLog("error", "UI", `Rescan échoué: ${e.message}`);
    } finally {
      setShipperLoadingIds((prev) => {
        const next = new Set(prev);
        next.delete(ach.id);
        return next;
      });
    }
  }, []);

  // ── Run one acheminement ───────────────────────────────────────────────────
  const handleRun = useCallback(async (ach) => {
    // A batch is already running → hand this LTA to the running monitor instead
    // of starting a concurrent one (backend queues it; browsers stay open).
    if (runInProgressRef.current) {
      const res = await window.api.runAutomation(ach);
      if (res?.queued) {
        addLog(
          "info",
          "UI",
          `🔄 ${ach.name} ajouté au traitement en cours (sessions ouvertes).`,
        );
      } else if (res?.busy) {
        addLog("warn", "UI", res.error || "Soumission en cours — réessayez dans un instant.");
      }
      return;
    }

    setIsRunning(true);
    runInProgressRef.current = true;
    setStatuses((prev) => ({
      ...prev,
      [ach.id]: { acheminementId: ach.id, status: "running" },
    }));

    addLog("info", "UI", `Lancement pour: ${ach.name}`);

    try {
      const result = await window.api.runAutomation(ach);
      if (!result.success) {
        if (result.skipped) {
          // Not a real failure — e.g. BADR shows 2 lots so it's a DS Partiel.
          const msg =
            result.reason === "partiel"
              ? `${ach.name}: DS Partiel détecté — cochez « Partiel » pour traiter ce LTA via le flux DUM Normale Partiel.`
              : `${ach.name}: ignoré${result.reason ? ` (${result.reason})` : ""}`;
          addLog("warn", "UI", msg);
        } else {
          // status is updated via IPC progress event
          addLog("error", "UI", `Échec: ${result.error || "raison inconnue"}`);
        }
      }
    } catch (err) {
      setStatuses((prev) => ({
        ...prev,
        [ach.id]: {
          acheminementId: ach.id,
          status: "error",
          error: err.message,
        },
      }));
      addLog("error", "UI", `Exception: ${err.message}`);
    } finally {
      setIsRunning(false);
      runInProgressRef.current = false;
    }
  }, []);

  // ── Run all (sequential) ──────────────────────────────────────────────────
  const handleRunAll = useCallback(async () => {
    // Launchable LTAs right now (complete fields, not done/waiting/error).
    const pending = computeLaunchable(acheminements, badrOffline);

    // Explain, per LTA, WHY it isn't launched by "Tout lancer" (mirrors
    // computeLaunchable) — otherwise the operator only sees "Aucun LTA complet".
    // These phases are skipped on purpose; use the card's own "Lancer" to force one.
    const PHASE_SKIP_REASONS = {
      badr_done: "déjà terminé",
      partiel_done: "déjà terminé",
      partiel_skip:
        "LTA partielle détectée — utilisez « Lancer » sur la carte pour la traiter en DUM Normale Partiel",
      partiel_waiting_signature: "en attente de signature manuelle",
      weight_mismatch: "écart de poids à vérifier",
    };
    const launchableIds = new Set(pending.map((a) => a.id));
    for (const a of acheminements) {
      if (launchableIds.has(a.id)) continue; // will be launched
      const phase = a.automationState?.phase;
      let reason;
      if (a.refMismatch) {
        reason = "référence incohérente (corrigez la réf. sur la carte)";
      } else if (phase && PHASE_SKIP_REASONS[phase]) {
        reason = PHASE_SKIP_REASONS[phase];
      } else if (getBadrOfflineIssue(a, badrOffline)) {
        reason = getBadrOfflineIssue(a, badrOffline);
      } else {
        const missing = getMissingRequiredFields(a);
        const vIssue = getValueRangeIssue(a);
        if (missing.length > 0) {
          reason = `champs obligatoires manquants : ${missing.join(", ")}`;
        } else if (vIssue && !a.valueRangeAck) {
          reason = `${vIssue.message} À confirmer sur la carte avant lancement`;
        } else if (getUnconfirmed(a).length > 0) {
          reason = `à confirmer (✓) sur la carte : ${getUnconfirmed(a).join(", ")}`;
        }
      }
      if (reason) addLog("warn", "UI", `${a.name}: ignoré — ${reason}.`);
    }

    if (pending.length === 0) {
      addLog(
        "info",
        "UI",
        "Aucun LTA complet à traiter (tous ignorés ou déjà traités).",
      );
      return;
    }

    // A batch is already running (e.g. polling Portnet for Acceptée). Hand the
    // launchable LTAs to the running monitor — it injects the ones not already
    // submitted/done, so only newly-edited LTAs get processed, browsers stay open.
    if (runInProgressRef.current) {
      const res = await window.api.runAllAutomation(pending);
      if (res?.queued) {
        addLog(
          "info",
          "UI",
          "🔄 LTA(s) ajouté(s) au traitement en cours — les LTAs déjà traités sont ignorés (sessions ouvertes).",
        );
      } else if (res?.busy) {
        addLog("warn", "UI", res.error || "Soumission en cours — réessayez dans un instant.");
      }
      return;
    }

    await startBatch(pending, folderPath);
  }, [acheminements, folderPath, badrOffline]);

  // Batch run (submit + PortNet follow-up) of `list`, then offer to delete the
  // finished folders. Used by "Tout lancer" and by the automatic resume above.
  const startBatch = async (list, currentFolder) => {
    if (runInProgressRef.current || !list?.length) return;
    setIsRunning(true);
    runInProgressRef.current = true;
    addLog("info", "UI", "Lancement batch: soumission + suivi Portnet…");
    try {
      const result = await window.api.runAllAutomation(list);
      if (!result.success) {
        addLog("error", "UI", `Échec batch: ${result.error || "inconnu"}`);
      }

      // Batch done — offer to delete fully-done folders. Any folder added during
      // the run stays as an editable, un-launched card for the operator.
      if (currentFolder) {
        const scanned = await window.api.scanFolder(currentFolder);
        const doneFolders = scanned
          .filter((a) => {
            const p = a.automationState?.phase;
            return p === "badr_done" || p === "partiel_done";
          })
          .map((a) => a.folderPath)
          .filter(Boolean);
        if (doneFolders.length > 0) {
          const { deleted } = await window.api.deleteDoneFolders(doneFolders);
          if (deleted.length > 0) {
            addLog(
              "info",
              "UI",
              `${deleted.length} dossier(s) supprimé(s) — actualisation…`,
            );
            const rescanned = await window.api.scanFolder(currentFolder);
            setAcheminements(rescanned);
            setStatuses(statusesFromScan(rescanned));
          }
        }
      }
    } catch (err) {
      addLog("error", "UI", `Exception batch: ${err.message}`);
    } finally {
      setIsRunning(false);
      runInProgressRef.current = false;
    }
  };
  // Latest startBatch for callbacks created earlier (handleSelectFolder).
  const startBatchRef = useRef(null);
  startBatchRef.current = startBatch;

  // ── Helper: add a local log entry ─────────────────────────────────────────
  const addLog = (level, context, message) => {
    setLogs((prev) => [
      ...prev,
      { level, context, message, ts: new Date().toISOString() },
    ]);
  };

  // ── Layout ────────────────────────────────────────────────────────────────
  const catCounts = { pending: 0, running: 0, done: 0, error: 0 };
  for (const a of acheminements) {
    catCounts[categoryOf(statuses[a.id]?.status ?? "idle")]++;
  }
  const visibleAch =
    cardFilter === "all"
      ? acheminements
      : acheminements.filter(
          (a) => categoryOf(statuses[a.id]?.status ?? "idle") === cardFilter,
        );

  return (
    <div className="h-screen flex flex-col overflow-hidden bg-slate-950">
      {/* ── Title bar / Header ─────────────────────────────────────────────── */}
      <Header
        folderPath={folderPath}
        achCount={acheminements.length}
        onSelectFolder={handleSelectFolder}
        isRunning={isRunning}
      />

      {/* ── Tab bar + primary actions ─────────────────────────────────────── */}
      <div className="flex items-center justify-between px-4 bg-slate-900/40 border-b border-slate-800 flex-shrink-0">
        <div className="flex items-center">
          <TabButton
            active={activeTab === "acheminements"}
            onClick={() => setActiveTab("acheminements")}
            label="Acheminements"
            count={acheminements.length}
          />
          <TabButton
            active={activeTab === "journal"}
            onClick={() => setActiveTab("journal")}
            label="Journal"
            count={logs.length}
          />
        </div>

        {acheminements.length > 0 && (
          <div className="flex items-center gap-2">
            {isRunning && (
              <span className="hidden sm:inline-flex items-center gap-1.5 text-xs text-blue-300 mr-1">
                <span className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse" />
                En cours
              </span>
            )}
            <button
              onClick={handleRefresh}
              disabled={isRunning}
              className="text-xs px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700
                         text-slate-300 hover:text-white border border-slate-700
                         disabled:opacity-50 disabled:cursor-not-allowed transition-all"
            >
              ↺ Actualiser
            </button>
            <button
              onClick={handleRunAll}
              disabled={acheminements.length === 0}
              title={
                isRunning
                  ? "Ajoute les nouveaux LTA complets au traitement en cours (sessions ouvertes ; les LTAs déjà traités sont ignorés)"
                  : undefined
              }
              className="text-xs px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500
                         text-white font-semibold shadow-md shadow-emerald-900/30
                         disabled:opacity-50 disabled:cursor-not-allowed transition-all"
            >
              {isRunning ? "➕ Ajouter au traitement" : "▶ Tout lancer"}
            </button>
          </div>
        )}
      </div>

      {/* ── Body ──────────────────────────────────────────────────────────── */}
      <div className="flex-1 min-h-0 overflow-hidden">
        {activeTab === "acheminements" ? (
          <div className="h-full overflow-y-auto px-5 py-4">
            {acheminements.length === 0 ? (
              /* Empty state */
              <div className="flex flex-col items-center justify-center h-full text-center gap-4">
                <div className="w-16 h-16 rounded-2xl bg-slate-800 border border-slate-700 flex items-center justify-center text-3xl">
                  📂
                </div>
                <div>
                  <p className="text-slate-200 font-semibold mb-1">
                    Aucun acheminement trouvé
                  </p>
                  <p className="text-slate-500 text-sm max-w-xs">
                    Sélectionnez un dossier contenant des sous-dossiers
                    d'acheminements, chacun avec un Manifeste et un MAWB/LTA en
                    PDF.
                  </p>
                </div>
                <button
                  onClick={handleSelectFolder}
                  className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white
                             rounded-xl font-medium text-sm shadow-lg transition-all"
                >
                  Choisir un dossier
                </button>
              </div>
            ) : (
              <>
                {/* TEMPORARY: BADR down → PortNet-only mode banner */}
                {badrOffline && (
                  <div className="mb-3 rounded-lg bg-amber-900/30 border border-amber-600/60 px-3 py-2">
                    <p className="text-sm font-bold text-amber-300">
                      BADR désactivé — mode PortNet seulement
                    </p>
                    <p className="text-xs text-amber-200/90 mt-0.5 leading-snug">
                      L'application ne va pas sur BADR : saisissez la séquence
                      manifeste, puis confirmez (✓) le poids et le nombre de
                      colis sur chaque carte. Après acceptation PortNet, un email
                      est envoyé : déclarez les scellés manuellement sur BADR.
                      Les LTA partielles ne sont pas traitées.
                    </p>
                  </div>
                )}
                {/* Stat filters (hidden unless SHOW_STATS) */}
                {SHOW_STATS && (
                <div className="flex flex-wrap gap-2 mb-3">
                  <StatCard
                    label="Total"
                    value={acheminements.length}
                    tone="slate"
                    active={cardFilter === "all"}
                    onClick={() => setCardFilter("all")}
                  />
                  <StatCard
                    label="En cours"
                    value={catCounts.running}
                    tone="blue"
                    pulse={catCounts.running > 0}
                    active={cardFilter === "running"}
                    onClick={() =>
                      setCardFilter(cardFilter === "running" ? "all" : "running")
                    }
                  />
                  <StatCard
                    label="En attente"
                    value={catCounts.pending}
                    tone="amber"
                    active={cardFilter === "pending"}
                    onClick={() =>
                      setCardFilter(cardFilter === "pending" ? "all" : "pending")
                    }
                  />
                  <StatCard
                    label="Terminés"
                    value={catCounts.done}
                    tone="emerald"
                    active={cardFilter === "done"}
                    onClick={() =>
                      setCardFilter(cardFilter === "done" ? "all" : "done")
                    }
                  />
                  <StatCard
                    label="Erreurs"
                    value={catCounts.error}
                    tone="red"
                    active={cardFilter === "error"}
                    onClick={() =>
                      setCardFilter(cardFilter === "error" ? "all" : "error")
                    }
                  />
                </div>
                )}

                {/* Card grid */}
                {visibleAch.length === 0 ? (
                  <div className="text-center text-slate-500 text-sm py-16">
                    Aucun acheminement dans ce filtre.
                  </div>
                ) : (
                  <div
                    className="grid gap-4"
                    style={{
                      gridTemplateColumns:
                        "repeat(auto-fill, minmax(320px, 1fr))",
                    }}
                  >
                    {visibleAch.map((ach) => (
                      <AcheminementCard
                        key={ach.id}
                        ach={ach}
                        status={statuses[ach.id]?.status ?? "idle"}
                        error={statuses[ach.id]?.error}
                        nextVol={statuses[ach.id]?.nextVol}
                        declarationRef={statuses[ach.id]?.declarationRef}
                        isGlobalRunning={isRunning}
                        shipperLoading={shipperLoadingIds.has(ach.id)}
                        badrOffline={badrOffline}
                        onChange={handleChange}
                        onRun={handleRun}
                        onDelete={handleDelete}
                        onDeclareScelles={handleDeclareScelles}
                        onRescanMawb={handleRescanMawb}
                      />
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        ) : (
          /* Journal tab */
          <div className="h-full p-4">
            <LogPanel logs={logs} onClear={() => setLogs([])} />
          </div>
        )}
      </div>

      {/* ── Footer: live log bar (hidden on Journal, where the full log is shown)
          + zoom − / % / + control, always visible in the bottom margin ───── */}
      <div className="flex-shrink-0 flex items-center h-9 bg-slate-900/80 border-t border-slate-800">
        <div className="flex-1 min-w-0 h-full">
          {activeTab !== "journal" && (
            <LiveLogBar logs={logs} onOpen={() => setActiveTab("journal")} />
          )}
        </div>
        <ZoomControl />
      </div>
    </div>
  );
}
