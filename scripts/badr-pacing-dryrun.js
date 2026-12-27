"use strict";
/**
 * BADR pacing DRY RUN — prints the pacing timeline of a typical run WITHOUT
 * touching BADR (no browser, no network). Runs the real pacing module
 * (src/badr/badrPacing.js) on a virtual clock with fake pages.
 *
 *   npm run badr:dry-run                    # typical day: 3 DS combinée + 1 partiel
 *   npm run badr:dry-run -- --profile=partiel
 *   npm run badr:dry-run -- --profile=ds --verbose   # every action
 *
 * The time shown is the time ADDED by pacing (pauses, typing, rate limit).
 * BADR's own response time and the app's existing waits come on top.
 */
const os = require("os");
const fs = require("fs");
const path = require("path");
process.env.LOGS_DIR = process.env.LOGS_DIR || os.tmpdir();
process.env.LOG_LEVEL = process.env.LOG_LEVEL || "warn"; // timeline only
const config = require("../src/config/config");
const { BADRPacing } = require("../src/badr/badrPacing");

const args = process.argv.slice(2);
const verbose = args.includes("--verbose");
const profileName = (args.find((a) => a.startsWith("--profile=")) || "").split("=")[1] || "batch";

// Typical BADR work per LTA, counted from the code (clicks/presses/navigations,
// field fills, typed characters). See ai-docs/PROGRESS.md (BADR pacing).
const STEPS = {
  lotSearchDs: { label: "Recherche lot (RAM, 1 semaine)", server: 15, fills: 4, keys: 17 },
  lotSearchPartiel: { label: "Recherche lots (RAM + SWIFTAIR, 2 semaines)", server: 26, fills: 11, keys: 31 },
  preapurementDs: { label: "Préapurement DS + poids", server: 20, fills: 6, keys: 20 },
  partielOpen: { label: "Création déclaration", server: 12, fills: 4, keys: 10 },
  partielLots: { label: "Préapurement DS (3 lots)", server: 19, fills: 9, keys: 30 },
  partielTabs: { label: "Entête, transport, caution, demandes, articles", server: 18, fills: 4, keys: 0 },
  partielDocs: { label: "Documents annexés (2) + impression", server: 13, fills: 2, keys: 6 },
  finalize: { label: "Finalisation DS (PDF + scellés)", server: 30, fills: 15, keys: 0 },
};
const ITEMS = {
  ds: { label: "DS combinée", items: [["lot + poids", ["lotSearchDs", "preapurementDs"]], ["finalisation", ["finalize"]]] },
  partiel: {
    label: "LTA partielle (3 lots)",
    items: [["partiel", ["lotSearchPartiel", "partielOpen", "partielLots", "partielTabs", "partielDocs"]]],
  },
};
const PROFILES = {
  ds: [["LTA 1", "ds"]],
  partiel: [["LTA 1", "partiel"]],
  batch: [["LTA 1", "ds"], ["LTA 2", "ds"], ["LTA 3", "ds"], ["LTA 4", "partiel"]],
};

// Fake Playwright objects (the pacing wrapper recognises them by class name).
class Locator {
  constructor(sel) {
    this._selector = sel;
  }
  async click() {}
  async fill() {}
  async pressSequentially() {}
}
class Page {
  locator(sel) {
    return new Locator(sel);
  }
}

const fmt = (ms) => {
  const s = Math.round(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(3)}:${String(s % 60).padStart(2, "0")}`;
};

async function main() {
  const plan = PROFILES[profileName];
  if (!plan) throw new Error(`Profil inconnu "${profileName}" (ds | partiel | batch)`);
  const t0 = Date.now();
  let t = t0;
  const sums = {};
  const pacing = new BADRPacing({
    cfg: {
      ...config.badrPacing,
      sharedDir: fs.mkdtempSync(path.join(os.tmpdir(), "badr-dryrun-")),
    },
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    logActions: false,
    onEvent: (e) => {
      if (e.type === "pause") {
        sums[e.kind] = (sums[e.kind] || 0) + e.ms;
        if (verbose || e.ms >= 5000) {
          console.log(`  ${fmt(e.t - t0)}  pause ${e.kind.padEnd(14)} ${(e.ms / 1000).toFixed(1).padStart(6)} s  ${e.what || ""}`);
        }
      } else if (verbose) {
        console.log(`  ${fmt(e.t - t0)}  ${e.method.padEnd(20)} ${e.what}`);
      }
    },
  });
  const page = pacing.wrap(new Page());

  console.log(`\nDRY RUN pacing BADR — profil "${profileName}" (aucune requête BADR)\n`);
  console.log(
    `Réglages : réflexion ${config.badrPacing.thinkMs.join("–")} ms, pause longue ${config.badrPacing.longPauseMs.join("–")} ms ` +
      `tous les ${config.badrPacing.longPauseEvery.join("–")} actions, ${config.badrPacing.maxActionsPerMin} actions/min max, ` +
      `${config.badrPacing.itemPauseMs.join("–")} ms entre 2 LTA, ${config.badrPacing.maxItemsPerHour > 0 ? `${config.badrPacing.maxItemsPerHour} LTA/h max` : "aucun plafond LTA/h (illimité)"}\n`,
  );
  let actions = 0;
  for (const [ltaName, kind] of plan) {
    const lta = ITEMS[kind];
    for (const [itemName, steps] of lta.items) {
      await pacing.runItem(`${ltaName} ${lta.label} — ${itemName}`, async () => {
        console.log(`${fmt(t - t0)}  ▶ ${ltaName} ${lta.label} — ${itemName}`);
        for (const key of steps) {
          const st = STEPS[key];
          const start = t;
          const every = st.fills ? Math.max(1, Math.floor(st.server / st.fills)) : Infinity;
          let fills = st.fills;
          let keys = st.keys;
          for (let i = 0; i < st.server; i++) {
            await page.locator(`${key}#${i + 1}`).click();
            actions++;
            if (fills > 0 && (i + 1) % every === 0) {
              fills--;
              if (keys > 0) {
                const n = Math.min(keys, 10);
                keys -= n;
                await page.locator(`${key}#champ`).pressSequentially("x".repeat(n));
              } else {
                await page.locator(`${key}#champ`).fill("valeur");
              }
            }
          }
          console.log(`${fmt(t - t0)}    ${st.label} : ${st.server} actions en ${fmt(t - start).trim()}`);
        }
      });
    }
  }
  const total = t - t0;
  console.log(`\nTotal : ${actions} actions BADR, ${fmt(total).trim()} (mm:ss) de pacing ajouté`);
  for (const [k, ms] of Object.entries(sums).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k.padEnd(16)} ${fmt(ms)}`);
  }
  console.log(`  moyenne         ${(total / actions / 1000).toFixed(1)} s / action  (≈ ${(60000 / (total / actions)).toFixed(1)} actions/min)\n`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
