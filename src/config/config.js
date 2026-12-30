"use strict";
require("dotenv").config();

/** Integer env value, or the default. */
function int(name, def) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? v : def;
}

/** "min,max" env value → [min, max] (default when missing/invalid). */
function msRange(name, min, max, parse = (s) => parseInt(s, 10)) {
  const parts = String(process.env[name] || "")
    .split(",")
    .map((s) => parse(s.trim()));
  if (parts.length === 2 && parts.every(Number.isFinite) && parts[0] <= parts[1]) {
    return parts;
  }
  return [min, max];
}

const config = {
  // ── BADR ──────────────────────────────────────────────────────────────────
  badr: {
    url: process.env.BADR_URL || "https://badr.douane.gov.ma:40444/badr/Login",
    username: process.env.BADR_USERNAME || "",
    password: process.env.BADR_PASSWORD || "",
    // BADR browser. Default is Edge (ships with every Windows PC) so the app
    // works out of the box. The USB/client certificate lives in the Windows OS
    // store, which both Edge and Chrome read — so to run BADR in Chrome instead,
    // set BADR_BROWSER_PATH to chrome.exe (+ a Chrome BADR_PROFILE_DIR).
    // Portnet always runs in Edge separately — see portnetLogin.js.
    browserPath:
      process.env.BADR_BROWSER_PATH ||
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    debuggingPort: parseInt(process.env.BADR_CDP_PORT || "9222", 10),
    userDataDir: process.env.BADR_PROFILE_DIR || "C:\\Temp\\badr-edge-profile",
    // Fixed values for lot lookup
    bureauCode: process.env.BADR_BUREAU_CODE || "301",
    bureauLabel:
      process.env.BADR_BUREAU_LABEL || "CASA/NOUASSER-FRET(301)(301)",
    operateurCode: process.env.BADR_OPERATEUR_CODE || "1063",
    operateurLabel:
      process.env.BADR_OPERATEUR_LABEL ||
      "CIE NATIONALE ROYAL AIR MAROC(81/9667)",
    // ── BADR down → PortNet-only mode (brahim, 2026-12-21; default OFF since
    // 2026-12-25, BADR back to normal) ──────────────────────────────────────────
    // When ON: the app never opens/touches BADR. DS Combinée takes séquence, poids
    // and nb colis from the card (operator confirms them ✓), submits PortNet,
    // follows the status and emails "LTA acceptée" — the operator declares the
    // scellés on BADR by hand. Partiel LTAs (100 % BADR) are refused. All BADR
    // logic is kept and simply skipped. To pause BADR again: BADR_OFFLINE=on in
    // .env (or flip the default below to "on").
    offline: ["on", "true", "1"].includes(
      String(process.env.BADR_OFFLINE ?? "off").trim().toLowerCase(),
    ),
  },

  // ── BADR PACING ───────────────────────────────────────────────────────────
  // How fast and how often the app touches BADR (see src/badr/badrPacing.js).
  // Every value is random within its range; nothing is a fixed sleep.
  badrPacing: {
    enabled: process.env.BADR_PACING !== "off",
    thinkMs: msRange("BADR_THINK_MS", 1000, 2500), // before each click/navigation
    longPauseMs: msRange("BADR_LONG_PAUSE_MS", 4000, 8000),
    longPauseEvery: msRange("BADR_LONG_PAUSE_EVERY", 10, 15), // actions
    itemPauseMs: msRange("BADR_ITEM_PAUSE_MS", 8000, 20000), // between 2 LTAs
    focusMs: msRange("BADR_FOCUS_MS", 200, 600), // before filling/typing
    keyMs: msRange("BADR_KEY_MS", 60, 220), // per typed key
    waitJitter: msRange("BADR_WAIT_JITTER", 0.9, 1.4, parseFloat), // × existing waits
    maxActionsPerMin: int("BADR_MAX_ACTIONS_PER_MIN", 15),
    // 0 = no cap on LTAs processed per hour (user decision 27/12): unlimited.
    // Set BADR_MAX_ITEMS_PER_HOUR=<n> to put an hourly LTA cap back.
    maxItemsPerHour: int("BADR_MAX_ITEMS_PER_HOUR", 0),
    keepAliveMs: msRange("BADR_KEEPALIVE_MS", 420000, 660000), // 7–11 min idle
    retryBackoffMs: (process.env.BADR_RETRY_BACKOFF_MS || "30000,120000,300000")
      .split(",")
      .map((v) => parseInt(v, 10))
      .filter((v) => v > 0),
    // 0 = no timed pause when BADR pushes back (user decision 27/12): the
    // operator can refresh / retry at any moment. Set BADR_BLOCK_COOLDOWN_MS
    // to a positive number of ms to re-enable the automatic pause.
    blockCooldownMs: int("BADR_BLOCK_COOLDOWN_MS", 0),
    blockSignals: int("BADR_BLOCK_SIGNALS", 2), // network errors within 5 min
    loginPauseMs: msRange("BADR_LOGIN_PAUSE_MS", 30000, 60000), // before a re-login
    maxLoginsPer15Min: int("BADR_MAX_LOGINS_PER_15MIN", 3),
    reloginMinGapMs: int("BADR_RELOGIN_MIN_GAP_MS", 10 * 60000),
    itemLockStaleMs: int("BADR_ITEM_LOCK_STALE_MS", 10 * 60000),
    // Shared by every app on this PC (point it to a network share to also
    // coordinate several PCs): item lock, action counter, "paused" state.
    sharedDir:
      process.env.BADR_SHARED_DIR ||
      (process.env.ProgramData
        ? require("path").join(process.env.ProgramData, "MedAfrica", "badr-pacing")
        : require("path").join(require("os").tmpdir(), "medafrica-badr-pacing")),
  },

  // ── BADR HUMAN BEHAVIOUR ──────────────────────────────────────────────────
  // Human timing helpers + CDP human layer (src/badr/badrStealth.js,
  // humanLayer.js, human.js — see HUMAN_BEHAVIOUR_SPEC.md). The layer drives
  // the real Edge over CDP with real mouse / keyboard / wheel / file-chooser
  // input and installs the anti-remnant script on every document.
  // NOTE: rate caps, think pauses and item spacing are NOT here — they stay in
  // `badrPacing` above (stricter than the reference app and shared across the
  // apps on this PC: 15 actions/min, no LTA/hour cap, no timed block cooldown,
  // 1–2.5 s think, 4–8 s long pause every 10–15 actions, 8–20 s between items).
  human: {
    enabled:
      String(process.env.HUMAN_TIMING ?? "true").trim().toLowerCase() !== "false",
    stealth:
      String(process.env.HUMAN_STEALTH ?? "true").trim().toLowerCase() !== "false",
    typos: ["1", "true", "on"].includes(
      String(process.env.HUMAN_TYPOS ?? "false").trim().toLowerCase(),
    ),
    minActionMs: int("HUMAN_ACTION_MIN_MS", 350),
    maxActionMs: int("HUMAN_ACTION_MAX_MS", 1400),
    typeMinMs: int("HUMAN_TYPE_MIN_MS", 60),
    typeMaxMs: int("HUMAN_TYPE_MAX_MS", 180),
    minThinkMs: int("HUMAN_THINK_MIN_MS", 1500),
    maxThinkMs: int("HUMAN_THINK_MAX_MS", 6000),
  },

  // ── BADR F5 (BIG-IP ASM) state machine ────────────────────────────────────
  // Budgets from HUMAN_BEHAVIOUR_SPEC.md §13.2 — never retry forever:
  // F5 abort → reload → resume ≤ 3/DUM; ≤ 1 reconnect/run; ≤ 2 sticky
  // recoveries; fuse 8 refusals with no DUM completed → stop the run. The IP
  // cooldown file (badr_block_state.json) is OFF by default (blockCooldownMin
  // 0 = no block time: the operator can refresh / relaunch at any moment).
  f5: {
    backoffMs: [10000, 30000, 60000], // before each F5 retry (±20 %)
    maxRetriesPerDum: 3,
    maxReconnectsPerRun: int("BADR_F5_MAX_RECONNECTS", 1),
    maxStickyRejections: int("BADR_F5_MAX_STICKY", 2),
    fuseRefusals: int("BADR_F5_FUSE_REFUSALS", 8),
    // 0 = no block time (user decision 27/12): after an F5 stop the operator
    // can refresh / relaunch immediately. Set BADR_BLOCK_COOLDOWN_MIN=<min>
    // to re-enable the startup cooldown file.
    blockCooldownMin: int("BADR_BLOCK_COOLDOWN_MIN", 0),
    // Recipients of the F5/BADR rejection alert emails (every F5 refusal,
    // every recovery — even silent — and every hard stop). Default: the
    // MedAfrica addresses (user decision 27/12). Override with a comma list:
    // BADR_F5_ALERT_TO=a@x.com,b@y.com
    alertTo:
      process.env.BADR_F5_ALERT_TO ||
      "ismail.tajani@medafrica-log.com, medafrica.logistics.express@gmail.com",
    // Which app sent the alert — the team runs several apps that each send
    // F5/BADR alerts, so every mail names this one (subject + body).
    // Override per app with BADR_F5_ALERT_APP=<name>.
    alertApp: process.env.BADR_F5_ALERT_APP || "Portnet app",
  },

  // ── BADR busy / stuck waits (HUMAN_BEHAVIOUR_SPEC.md §10.2) ───────────────
  busy: {
    waitMs: int("BADR_BUSY_WAIT_MS", 300000),
    retryPauseMs: int("BADR_BUSY_RETRY_PAUSE_MS", 15000),
    validationStuckMs: int("BADR_VALIDATION_STUCK_MS", 90000),
    secondPassPauseMs: int("BADR_SECOND_PASS_PAUSE_MS", 60000),
  },

  // ── PORTNET ───────────────────────────────────────────────────────────────
  portnet: {
    baseUrl: "https://cargo.portnet.ma/",
    cargoUrl: "https://cargo.portnet.ma",
    username: process.env.PORTNET_USERNAME || "",
    password: process.env.PORTNET_PASSWORD || "",
    browserPath:
      process.env.PORTNET_BROWSER_PATH ||
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    // Must differ from BADR_CDP_PORT: each site has its own Edge instance.
    debuggingPort: parseInt(process.env.PORTNET_CDP_PORT || "9223", 10),
    // Persistent Edge profile (like BADR's). Keeping the profile between launches
    // means Portnet's login token survives an app restart — so if the session is
    // still valid we land on /home directly and skip login + CAPTCHA.
    // A real profile (cookies/history) also lowers reCAPTCHA challenge difficulty.
    userDataDir:
      process.env.PORTNET_PROFILE_DIR || "C:\\Temp\\portnet-edge-profile",
    // Fixed form values
    agrement: {
      searchDescription: "MED AFRICA LOGISTICS",
    },
    form: {
      anticipation: "0", // Non
      typeDSReference: "01", // Maritime / Aérien
      typeDsRef: "Aerien", // inner DS search dialog
      arrondissement: "373", // TELECONTROLE IMPORT FRET
      lieuStockage: "MAG.RAM IMP. NOUASSER", // text match
    },
  },

  // ── EMAIL NOTIFICATION ────────────────────────────────────────────────────
  email: {
    enabled: process.env.EMAIL_ENABLED === "true",
    host: process.env.EMAIL_HOST || "smtp.gmail.com",
    port: parseInt(process.env.EMAIL_PORT || "587", 10),
    user: process.env.EMAIL_USER || "",
    pass: process.env.EMAIL_PASS || "",
    to: process.env.EMAIL_TO || "",
    cc: process.env.EMAIL_CC || "",
    from: process.env.EMAIL_FROM || "",
  },

  // ── GENERAL ───────────────────────────────────────────────────────────────
  headless: process.env.HEADLESS === "true",
  slowMo: parseInt(process.env.SLOW_MO || "50", 10),
  timeout: parseInt(process.env.TIMEOUT || "120000", 10),
  logsDir: process.env.LOGS_DIR || "logs",
};

module.exports = config;
