// server/tabNav.js — BADR declaration tabs (mainTab:tabN) the way the Python
// app does it (switch_to_declaration_tab): accept confirm() → already visible?
// → wait idle (veil + jQuery + PrimeFaces queue + our XHR hook, all frames) →
// locate → scroll → click → VERIFY the panel is displayed → wait idle → retry.
//
// Why: the sign app used to click the tab link once with firstVisible() and
// never verify the panel, never accept BADR's confirm() (Playwright auto-
// dismisses dialogs → confirm() = false → the switch is CANCELLED), and its
// busy test looked at the main document only (the veil lives inside the
// ded_gestion.xhtml iframe). Seen live 23/12: "✓ Preapurement tab opened" then
// the table read on the wrong panel / empty.
const { clickHuman } = require("./humanLayer");
const { createLogger } = require("../utils/logger");

const logger = createLogger("BADRTabNav");

const withDialogs = new WeakSet();

/** Accept BADR confirm()/alert() dialogs (Playwright auto-DISMISSES them otherwise). */
function acceptBadrDialogs(page) {
  if (!page || withDialogs.has(page)) return;
  withDialogs.add(page);
  page.on("dialog", async (d) => {
    try {
      logger.info(
        `BADR dialog (${d.type()}): ${String(d.message()).slice(0, 160)} — accepted`,
      );
      await d.accept();
    } catch {
      /* page gone */
    }
  });
}

const PANEL_OK = (panelId) => {
  const el = document.getElementById(panelId);
  if (!el) return false;
  const cs = window.getComputedStyle(el);
  if (!cs || cs.display === "none" || cs.visibility === "hidden") return false;
  const r = el.getBoundingClientRect();
  return r.width > 2 && r.height > 2;
};

/** True when #mainTab:<tabId> is actually displayed, in ANY frame. */
async function tabPanelVisible(page, tabId) {
  const id = tabId.replace(/^mainTab:/, "");
  const panelId = `mainTab:${id}`;
  for (const f of page.frames()) {
    const ok = await f.evaluate(PANEL_OK, panelId).catch(() => false);
    if (ok) return true;
  }
  return false;
}

/**
 * Busy in ANY frame: visible BlockUI overlay/spinner OR jQuery.active /
 * PrimeFaces queue / our XHR hook (__badrInFlight) > 0. Mirrors the Python
 * _wait_ajax_idle + wait_for_ui_blocker_disappear.
 */
async function framesBusy(page) {
  for (const f of page.frames()) {
    const busy = await f
      .evaluate(() => {
        const sels = [
          ".ui-blockui",
          ".ui-blockui-content",
          ".ui-widget-overlay",
          "[id*='blocker']",
        ];
        const seen = new Set();
        for (const s of sels)
          for (const el of document.querySelectorAll(s)) {
            if (seen.has(el)) continue;
            seen.add(el);
            const cs = getComputedStyle(el);
            if (cs.display === "none" || cs.visibility === "hidden") continue;
            if (Number(cs.opacity) <= 0.05) continue;
            if (cs.pointerEvents === "none") continue;
            const r = el.getBoundingClientRect();
            if (r.width >= 2 && r.height >= 2) return true;
          }
        const jq = (window.jQuery && window.jQuery.active) || 0;
        const pf =
          window.PrimeFaces &&
          PrimeFaces.ajax &&
          PrimeFaces.ajax.Queue &&
          PrimeFaces.ajax.Queue.xhrs
            ? PrimeFaces.ajax.Queue.xhrs.length
            : 0;
        const inflight = window.__badrInFlight || 0; // from badrNetHookInit
        return jq + pf + inflight > 0;
      })
      .catch(() => false);
    if (busy) return true;
  }
  return false;
}

/** Wait until framesBusy() stays false for 2 consecutive polls (like _wait_ajax_idle). */
async function waitIdle(page, timeoutMs = 8000) {
  const t0 = Date.now();
  let clear = 0;
  while (Date.now() - t0 < timeoutMs) {
    if (await framesBusy(page)) clear = 0;
    else if (++clear >= 2) return true;
    await page.waitForTimeout(250);
  }
  return false;
}

async function findTabLocator(page, sel, timeoutMs = 8000) {
  const t0 = Date.now();
  do {
    for (const f of page.frames()) {
      const l = f.locator(sel).first();
      if (await l.count().catch(() => 0)) return l; // re-enumerated every poll → survives iframe re-render
    }
    await page.waitForTimeout(300);
  } while (Date.now() - t0 < timeoutMs);
  return null;
}

async function diag(page, tabId) {
  const parts = [];
  for (const f of page.frames()) {
    const d = await f
      .evaluate(
        (id) => {
          const li = document.querySelector("ul.ui-tabs-nav li.ui-tabs-active a");
          const panel = document.getElementById(id);
          const html = (
            (document.documentElement && document.documentElement.outerHTML) ||
            ""
          ).length;
          return {
            url: String(location.href).slice(-80),
            active: li ? (li.innerText || "").trim().slice(0, 40) : "",
            panel: panel ? getComputedStyle(panel).display : "absent",
            htmlLen: html,
            f5: window.__badrF5 || 0,
          };
        },
        tabId.startsWith("mainTab:") ? tabId : `mainTab:${tabId}`,
      )
      .catch(() => null);
    if (d)
      parts.push(
        `${d.url} [active=${d.active} panel=${d.panel} html=${d.htmlLen} f5=${d.f5}]`,
      );
  }
  return parts.join(" | ");
}

/**
 * Activate declaration tab `tabId` ("tab7" or "mainTab:tab7") and VERIFY its
 * panel is displayed. Mirrors Python switch_to_declaration_tab(): accept
 * confirm() → already visible? → wait idle → locate → scroll → click (JS click
 * only on the last attempt) → poll panel 7 s → wait idle → retry ×3.
 */
async function switchDeclarationTab(
  page,
  tabId,
  label = "",
  { maxAttempts = 3, activateTimeout = 7000 } = {},
) {
  acceptBadrDialogs(page);
  const id = tabId.replace(/^mainTab:/, "");
  const sel = `a[href='#mainTab:${id}']`;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (await tabPanelVisible(page, id)) {
      logger.debug(`tab '${label || id}' already active`);
      return true;
    }
    await waitIdle(page, 8000);

    const loc = await findTabLocator(page, sel, 8000);
    if (!loc) {
      logger.warn(
        `tab '${label || id}' not found (attempt ${attempt}/${maxAttempts}) — ${await diag(page, id)}`,
      );
      await page.waitForTimeout(1200);
      continue;
    }
    await loc.scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(400);
    await waitIdle(page, 4000);
    let clicked = false;
    try {
      await clickHuman(loc); // human path, native Playwright click as fallback
      clicked = true;
      logger.debug(
        `tab '${label || id}' clicked (attempt ${attempt}/${maxAttempts})`,
      );
    } catch (e) {
      logger.warn(
        `tab '${label || id}' click refused (attempt ${attempt}/${maxAttempts}): ${String(e.message).split("\n")[0]}`,
      );
      if (attempt >= maxAttempts) {
        // last chance: the link's own onclick (PrimeFaces.ab) — Python's JS fallback
        const again = await findTabLocator(page, sel, 2000);
        if (again) {
          await again.evaluate((el) => el.click()).catch(() => {});
          clicked = true;
        }
      }
    }
    if (!clicked) {
      await page.waitForTimeout(1100);
      continue;
    }

    const t0 = Date.now();
    let ok = false;
    while (Date.now() - t0 < activateTimeout) {
      if (await tabPanelVisible(page, id)) {
        ok = true;
        break;
      }
      await page.waitForTimeout(250);
    }
    if (ok) {
      await waitIdle(page, 6000);
      await page.waitForTimeout(400);
      logger.debug(`tab '${label || id}' active (panel displayed)`);
      return true;
    }
    logger.warn(
      `tab '${label || id}' still not active (attempt ${attempt}/${maxAttempts}) — ${await diag(page, id)}`,
    );
    await page.waitForTimeout(1100);
  }
  logger.error(
    `tab '${label || id}' NOT activated after ${maxAttempts} attempts — ${await diag(page, id)}`,
  );
  return false;
}

/** True when a frame shows an almost-empty document (blank iframe = F5 answered the tab POST). */
async function hasBlankDedFrame(page) {
  for (const f of page.frames()) {
    const s = await f
      .evaluate(() => ({
        url: String(location.href),
        len: ((document.body && document.body.innerHTML) || "").length,
        txt: ((document.body && document.body.innerText) || "").trim().length,
      }))
      .catch(() => null);
    if (s && /ded_gestion/i.test(s.url) && s.len < 200 && s.txt === 0)
      return true;
  }
  return false;
}

module.exports = {
  acceptBadrDialogs,
  tabPanelVisible,
  framesBusy,
  waitIdle,
  switchDeclarationTab,
  hasBlankDedFrame,
};
