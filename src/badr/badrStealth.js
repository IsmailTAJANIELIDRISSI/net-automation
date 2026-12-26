"use strict";
/**
 * BADR anti-detection / human-emulation layer for portnet-automation-playwright
 * — CommonJS port of the layer validated in badr-sign-app-2 (server/badrStealth.js,
 * itself the ESM port of the Python human_stealth.py layer and of the original
 * src/badr/badrStealth.js of this app). BADR ONLY.
 *
 * What it does (every rule from the Python layer):
 *   - STEALTH_JS on every new document (context.addInitScript + current page):
 *     cdc_* / selenium / playwright leftovers removed, navigator.webdriver=false,
 *     <html webdriver> attribute removed;
 *   - human mouse: min-jerk cubic Bézier path + Fitts timing, overshoot +
 *     correction, hover dwell, press dwell, 30 % micro-move while pressed;
 *   - human keyboard: real CDP key events (keyDown/keyUp/rawKeyDown) with the
 *     Windows keyboard layout (VkKeyScanW + scan code → event.code), Shift /
 *     AltGr handling, human key rhythm, Ctrl+A selectAll + Backspace/Delete;
 *   - wheel scrolling (96–124 px notches) instead of instant scrollIntoView;
 *   - native file chooser (human click on the "Choisir" button → filechooser
 *     event → setFiles), Playwright setInputFiles only as a last resort;
 *   - pre-navigation mouse drift + post-load pause, idle micro-movements;
 *   - geometry / hit-testing is read-only JS (same _GEO_JS approach as Python).
 *
 * Everything is best-effort: when the human path cannot act safely (hidden /
 * disabled / covered element, unknown method, error…), perform() returns null
 * and badrPacing falls back to the normal Playwright call — the flows keep
 * working exactly as before.
 *
 * Wiring (portnet-automation-playwright): badrConnection.connectToEdge() calls
 * installHumanLayer(rawContext) from humanLayer.js → pacing.attachHuman(layer);
 * every BADR Page/Frame/Locator is wrapped by badrPacing, whose _pacedCall lets
 * the layer perform click/fill/type/press/setInputFiles through CDP first
 * (native Playwright call as fallback).
 * Env: HUMAN_TIMING=false disables the layer, HUMAN_STEALTH=false keeps the
 * human timing helpers but skips the CDP layer, BADR_STEALTH_SPEED=1.0
 * multiplies human timing (0.7 faster, 1.3 slower).
 */

const path = require("path");
const { spawnSync } = require("child_process");
const { createLogger } = require("../utils/logger");

const _logger = createLogger("BADRStealth");

// adapter: the layer calls log.debug(msg, meta) / log.info(msg) / log.warn(msg, meta)
const log = {
  debug: (msg, meta) => _logger.debug(String(msg), meta),
  info: (msg) => _logger.info(String(msg)),
  warn: (msg, meta) => _logger.warn(String(msg), meta),
  error: (msg, meta) => _logger.error(String(msg), meta),
};

const realSleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Methods where the human layer may take over (everything else → Playwright).
const HUMAN_METHODS = new Set([
  "click", "dblclick", "fill", "clear", "pressSequentially", "type", "press", "setInputFiles",
]);
const MOD_NAMES = new Set(["Shift", "Control", "Alt", "Meta"]);

// ── Anti-remnant script (identical rules to human_stealth.py STEALTH_JS) ─────
// Self-contained on purpose: it is serialised by addInitScript / page.evaluate.
function badrStealthScript() {
  try {
    var junk = ['__webdriver__', '__webdriver_evaluate', '__selenium_evaluate', '__webdriver_script_fn',
      '__driver_evaluate', '__selenium_unwrapped', '__webdriver_script_func', '__$webdriverAsyncExecutor',
      'callSelenium', '_selenium', '_Selenium_IDE_Recorder', '__fxdriver_evaluate', '__fxdriver_unwrapped',
      'domAutomation', 'domAutomationController', '__lastWatirAlert', '__lastWatirConfirm',
      '__lastWatirPrompt', '_WEBDRIVER_ELEM_CACHE', '__webdriverFuncgeb', '__playwright__binding__',
      '__pw_manual', '__PW_inspect', '__nightmare', '_phantom', 'callPhantom', '__stopAllTimers',
      '__chrome_asyncScriptInfo', '__pwInitScripts', '__playwright_target__', '__playwright_binding__',
      '__pw_script_functions', '__pw_manual_binding'];
    for (var i = 0; i < junk.length; i++) { try { delete window[junk[i]]; } catch (e) {} }
    function scrub(obj) {
      try {
        var names = Object.getOwnPropertyNames(obj);
        for (var j = 0; j < names.length; j++) {
          var k = names[j];
          if (/^\$?cdc_/.test(k)) { try { delete obj[k]; } catch (e) {} }
        }
      } catch (e) {}
    }
    try { scrub(window); } catch (e) {}
    try { scrub(document); } catch (e) {}
    try { if (document.documentElement) document.documentElement.removeAttribute('webdriver'); } catch (e) {}
    try {
      var d = Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver');
      if (d && d.get && d.get.call(navigator) === true) {
        var fakeGet = function get() { return false; };
        try { Object.defineProperty(fakeGet, 'name', { value: 'get webdriver', configurable: true }); } catch (e2) {}
        Object.defineProperty(Navigator.prototype, 'webdriver', {
          get: fakeGet, enumerable: d.enumerable, configurable: true
        });
        // Function.prototype.toString must still report "[native code]" for the
        // getter we replaced — otherwise a page detects the patch with
        // /\[native code\]/.test(Navigator.prototype.__lookupGetter__('webdriver')).
        var nativeStr = Function.prototype.toString;
        var fakeToString = function toString() {
          if (this === fakeGet) return 'function get webdriver() { [native code] }';
          if (this === fakeToString) return 'function toString() { [native code] }';
          return nativeStr.apply(this, arguments);
        };
        Function.prototype.toString = fakeToString;
      }
    } catch (e) {}
    try {
      var again = function () { scrub(window); scrub(document); };
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', again, true);
      }
      setTimeout(again, 0); setTimeout(again, 60); setTimeout(again, 400);
      window.addEventListener('load', again, true);
    } catch (e) {}
  } catch (e) {}
}

const STEALTH_SOURCE = "(" + badrStealthScript.toString() + ")();";

// ── Fingerprint audit (read-only) ───────────────────────────────────────────
// Evaluated in a page to prove the browser looks like a normal, real Edge:
// navigator.webdriver false, real plugins/languages, window.chrome present,
// real WebGL renderer, host timezone, screen == window (maximized), and no
// cdc_* / playwright leftovers. Used by the local fixture audit only.
function badrFingerprintAuditFn() {
  var out = {};
  try {
    out.webdriver = navigator.webdriver;
    out.ua = navigator.userAgent;
    out.platform = navigator.platform;
    out.languages = Array.prototype.slice.call(navigator.languages || []);
    out.language = navigator.language;
    out.plugins = navigator.plugins ? navigator.plugins.length : -1;
    out.mimeTypes = navigator.mimeTypes ? navigator.mimeTypes.length : -1;
    out.hardwareConcurrency = navigator.hardwareConcurrency;
    out.deviceMemory = navigator.deviceMemory === undefined ? null : navigator.deviceMemory;
    out.chrome = typeof window.chrome === "object" && window.chrome !== null;
    out.chromeKeys = window.chrome ? Object.keys(window.chrome).slice(0, 12) : [];
    out.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    out.screen = [screen.width, screen.height];
    out.avail = [screen.availWidth, screen.availHeight];
    out.inner = [window.innerWidth, window.innerHeight];
    out.outer = [window.outerWidth, window.outerHeight];
    out.dpr = window.devicePixelRatio;
    out.visibility = document.visibilityState;
    out.hasFocus = typeof document.hasFocus === "function" ? document.hasFocus() : null;
    out.webglVendor = null;
    out.webglRenderer = null;
    try {
      var c = document.createElement("canvas");
      var gl = c.getContext("webgl") || c.getContext("experimental-webgl");
      var ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
      if (ext) {
        out.webglVendor = gl.getParameter(ext.UNMASKED_VENDOR_WEBGL);
        out.webglRenderer = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
      }
    } catch (e) {}
    out.leftovers = Object.keys(window).filter(function (k) {
      return /^\$?cdc_|^__pw|playwright/i.test(k);
    });
    out.webdriverGetterStr = String(Navigator.prototype.__lookupGetter__("webdriver") || "");
  } catch (e) {
    out.error = String(e);
  }
  return out;
}

// ── Geometry / hit-test JS (port of human_stealth.py _GEO_JS) ────────────────
// Runs on the element in its own frame; walks window.frameElement up to the
// top so tx/ty are top-viewport coordinates (works inside #iframeMenu).
function geoFn(el) {
  var out = { ok: false };
  try {
    var r = el.getBoundingClientRect();
    var cs = window.getComputedStyle(el);
    var tag = (el.tagName || '').toUpperCase();
    var type = (el.type || '').toLowerCase();
    var editableTypes = ['text', 'password', 'email', 'search', 'tel', 'url', 'number', ''];
    out = {
      ok: true,
      tag: tag, type: type,
      disabled: !!(el.disabled) || (el.getAttribute && el.getAttribute('aria-disabled') === 'true'),
      readOnly: !!(el.readOnly),
      editable: (tag === 'TEXTAREA') || (tag === 'INPUT' && editableTypes.indexOf(type) >= 0) || !!(el.isContentEditable),
      file: tag === 'INPUT' && type === 'file',
      checked: !!el.checked,
      w: r.width, h: r.height,
      left: r.left, top: r.top,
      lx: r.left + r.width / 2, ly: r.top + r.height / 2,
      vw: window.innerWidth, vh: window.innerHeight,
      styleOk: cs.display !== 'none' && cs.visibility !== 'hidden'
    };
    var tx = out.lx, ty = out.ly, win = window, depth = 0, outer = null;
    while (win.frameElement && depth < 8) {
      var fe = win.frameElement;
      var fr = fe.getBoundingClientRect();
      tx += fr.left + fe.clientLeft; ty += fr.top + fe.clientTop;
      outer = { left: fr.left, top: fr.top, w: fr.width, h: fr.height };
      win = win.parent; depth++;
    }
    out.tx = tx; out.ty = ty; out.depth = depth;
    if (outer) out.frame = outer;
    var frames = [], w2 = window;
    while (w2.frameElement && frames.length < 8) {
      var f2 = w2.frameElement;
      frames.push(f2.id || f2.name || '');
      w2 = w2.parent;
    }
    out.frames = frames;
    var top = document.elementFromPoint(out.lx, out.ly);
    out.hit = !!(top && (top === el || el.contains(top) || top.contains(el)));

    var cands = [];
    function add(node, label, mustReachEl) {
      if (!node) return;
      try {
        var rr = node.getBoundingClientRect();
        if (rr.width < 4 || rr.height < 4) return;
        var lx = rr.left + rr.width / 2, ly = rr.top + rr.height / 2;
        var t2 = document.elementFromPoint(lx, ly);
        var hok = !!(t2 && (t2 === node || node.contains(t2) || t2.contains(node)));
        if (hok && mustReachEl) {
          // sign-app guard: the click point must land on the target itself (or one
          // of its children) — never on an overlay stacked above it (BADR blockUI,
          // growl…). Otherwise the click would be swallowed by the overlay.
          hok = !!(t2 && (t2 === el || el.contains(t2)));
        }
        var txx = lx, tyy = ly, w3 = window, d3 = 0;
        while (w3.frameElement && d3 < 8) {
          var fe3 = w3.frameElement; var fr3 = fe3.getBoundingClientRect();
          txx += fr3.left + fe3.clientLeft; tyy += fr3.top + fe3.clientTop;
          w3 = w3.parent; d3++;
        }
        cands.push({ label: label, lx: lx, ly: ly, tx: txx, ty: tyy, w: rr.width, h: rr.height, hit: hok });
      } catch (e) {}
    }
    add(el, 'el');
    var box = null;
    try {
      var wrap = el.closest ? el.closest('.ui-radiobutton, .ui-chkbox, .ui-selectbooleancheckbox') : null;
      if (wrap) box = wrap.querySelector('.ui-radiobutton-box, .ui-chkbox-box');
      if (!box && el.parentElement) {
        var sib = el.parentElement.nextElementSibling;
        if (sib && /(radiobutton|chkbox)-box/.test(sib.className || '')) box = sib;
      }
      if (!box && el.id) {
        var lb = document.querySelector('label[for="' + el.id.replace(/"/g, '\\"') + '"]');
        if (lb && lb.getBoundingClientRect().width >= 4) box = lb;
      }
    } catch (e) {}
    if (box && box !== el) add(box, 'box');
    if (el.parentElement && el.parentElement !== document.body) add(el.parentElement, 'parent', true);
    out.cands = cands;
  } catch (e) { out = { ok: false, err: String(e) }; }
  return JSON.stringify(out);
}

// ── Upload candidates JS (port of human_stealth.py _UPLOAD_CANDS_JS) ─────────
function uploadCandsFn(el) {
  var out = [];
  function add(node, label) {
    if (!node) return;
    try {
      var rr = node.getBoundingClientRect();
      if (rr.width < 4 || rr.height < 4) return;
      var lx = rr.left + rr.width / 2, ly = rr.top + rr.height / 2;
      var t2 = document.elementFromPoint(lx, ly);
      var hok = !!(t2 && (t2 === node || node.contains(t2) || t2.contains(node) ||
        (node.closest && t2.closest && node.closest('.ui-fileupload-choose') &&
         node.closest('.ui-fileupload-choose') === t2.closest('.ui-fileupload-choose'))));
      var txx = lx, tyy = ly, w3 = window, d3 = 0;
      while (w3.frameElement && d3 < 8) {
        var fe3 = w3.frameElement; var fr3 = fe3.getBoundingClientRect();
        txx += fr3.left + fe3.clientLeft; tyy += fr3.top + fe3.clientTop;
        w3 = w3.parent; d3++;
      }
      out.push({ label: label, lx: lx, ly: ly, tx: txx, ty: tyy, w: rr.width, h: rr.height, hit: hok });
    } catch (e) {}
  }
  add(el, 'input');
  try {
    var ch = el.closest ? el.closest('.ui-fileupload-choose') : null;
    if (ch) {
      add(ch, 'choose');
      var txt = ch.querySelector('.ui-button-text');
      if (txt) add(txt, 'choose-text');
    }
  } catch (e) {}
  try { if (el.parentElement && el.parentElement !== document.body) add(el.parentElement, 'parent'); } catch (e) {}
  return JSON.stringify(out);
}

// ── Windows keyboard layout (VkKeyScanW + scan code → event.code) ────────────
// Same tables as human_stealth.py: physical key positions use US naming.
const SC_TO_CODE = {
  0x02: "Digit1", 0x03: "Digit2", 0x04: "Digit3", 0x05: "Digit4", 0x06: "Digit5",
  0x07: "Digit6", 0x08: "Digit7", 0x09: "Digit8", 0x0a: "Digit9", 0x0b: "Digit0",
  0x0c: "Minus", 0x0d: "Equal", 0x10: "KeyQ", 0x11: "KeyW", 0x12: "KeyE", 0x13: "KeyR",
  0x14: "KeyT", 0x15: "KeyY", 0x16: "KeyU", 0x17: "KeyI", 0x18: "KeyO", 0x19: "KeyP",
  0x1a: "BracketLeft", 0x1b: "BracketRight", 0x1e: "KeyA", 0x1f: "KeyS", 0x20: "KeyD",
  0x21: "KeyF", 0x22: "KeyG", 0x23: "KeyH", 0x24: "KeyJ", 0x25: "KeyK", 0x26: "KeyL",
  0x27: "Semicolon", 0x28: "Quote", 0x29: "Backquote", 0x2b: "Backslash", 0x2c: "KeyZ",
  0x2d: "KeyX", 0x2e: "KeyC", 0x2f: "KeyV", 0x30: "KeyB", 0x31: "KeyN", 0x32: "KeyM",
  0x33: "Comma", 0x34: "Period", 0x35: "Slash", 0x39: "Space", 0x56: "IntlBackslash",
};

// Named keys: name → { key, code, vk, text, loc } (human_stealth.py NAMED_KEYS).
const NAMED_KEYS = {
  Backspace: { key: "Backspace", code: "Backspace", vk: 8, text: null, loc: 0 },
  Tab: { key: "Tab", code: "Tab", vk: 9, text: null, loc: 0 },
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r", loc: 0 },
  Escape: { key: "Escape", code: "Escape", vk: 27, text: null, loc: 0 },
  Delete: { key: "Delete", code: "Delete", vk: 46, text: null, loc: 0 },
  Insert: { key: "Insert", code: "Insert", vk: 45, text: null, loc: 0 },
  Home: { key: "Home", code: "Home", vk: 36, text: null, loc: 0 },
  End: { key: "End", code: "End", vk: 35, text: null, loc: 0 },
  PageUp: { key: "PageUp", code: "PageUp", vk: 33, text: null, loc: 0 },
  PageDown: { key: "PageDown", code: "PageDown", vk: 34, text: null, loc: 0 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37, text: null, loc: 0 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38, text: null, loc: 0 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39, text: null, loc: 0 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40, text: null, loc: 0 },
  Shift: { key: "Shift", code: "ShiftLeft", vk: 16, text: null, loc: 1 },
  Control: { key: "Control", code: "ControlLeft", vk: 17, text: null, loc: 1 },
  Alt: { key: "Alt", code: "AltLeft", vk: 18, text: null, loc: 1 },
  Meta: { key: "Meta", code: "MetaLeft", vk: 91, text: null, loc: 1 },
  CapsLock: { key: "CapsLock", code: "CapsLock", vk: 20, text: null, loc: 0 },
  F1: { key: "F1", code: "F1", vk: 112, text: null, loc: 0 },
  F2: { key: "F2", code: "F2", vk: 113, text: null, loc: 0 },
  F3: { key: "F3", code: "F3", vk: 114, text: null, loc: 0 },
  F4: { key: "F4", code: "F4", vk: 115, text: null, loc: 0 },
  F5: { key: "F5", code: "F5", vk: 116, text: null, loc: 0 },
  F6: { key: "F6", code: "F6", vk: 117, text: null, loc: 0 },
  F7: { key: "F7", code: "F7", vk: 118, text: null, loc: 0 },
  F8: { key: "F8", code: "F8", vk: 119, text: null, loc: 0 },
  F9: { key: "F9", code: "F9", vk: 120, text: null, loc: 0 },
  F10: { key: "F10", code: "F10", vk: 121, text: null, loc: 0 },
  F11: { key: "F11", code: "F11", vk: 122, text: null, loc: 0 },
  F12: { key: "F12", code: "F12", vk: 123, text: null, loc: 0 },
};

const PS_LAYOUT_SCRIPT = [
  "Add-Type -TypeDefinition @\"",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class BadrKeys {",
  "  [DllImport(\"user32.dll\", CharSet=CharSet.Unicode)] public static extern short VkKeyScanW(char ch);",
  "  [DllImport(\"user32.dll\")] public static extern uint MapVirtualKeyW(uint uCode, uint uMapType);",
  "}",
  "\"@",
  "$o = @{}",
  "for ($c = 32; $c -lt 384; $c++) {",
  "  $r = [int][BadrKeys]::VkKeyScanW([char]$c)",
  "  if ($r -ne -1) {",
  "    $vk = $r -band 0xFF",
  "    $st = ($r -shr 8) -band 0xFF",
  "    $sc = [int]([BadrKeys]::MapVirtualKeyW([uint32]$vk, 0) -band 0xFF)",
  "    $o[[string]$c] = @($vk, $st, $sc)",
  "  }",
  "}",
  "[Console]::Out.Write(($o | ConvertTo-Json -Compress))",
].join("\n");

let _winMap = null;
let _winMapTried = false;

/** One-time dump of the Windows keyboard layout (VkKeyScanW + scan code). */
function loadWindowsKeyboardMap() {
  if (_winMapTried) return _winMap;
  _winMapTried = true;
  if (process.platform !== "win32") return (_winMap = null);
  try {
    const encoded = Buffer.from(PS_LAYOUT_SCRIPT, "utf16le").toString("base64");
    const res = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { encoding: "utf8", timeout: 12000, windowsHide: true, maxBuffer: 1024 * 1024 },
    );
    if (res.error || res.status !== 0 || !res.stdout) return (_winMap = null);
    const text = res.stdout.trim();
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return (_winMap = null);
    const obj = JSON.parse(text.slice(start, end + 1));
    const map = new Map();
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (Array.isArray(v) && v.length >= 3) {
        map.set(Number(k), { vk: Number(v[0]), state: Number(v[1]), sc: Number(v[2]) });
      }
    }
    _winMap = map.size > 50 ? map : null;
  } catch {
    _winMap = null;
  }
  return _winMap;
}

/** Translates a character into the physical key (VK, scan code, modifiers). */
class KeyLayout {
  constructor({ useWindows = process.platform === "win32" } = {}) {
    this._cache = new Map();
    this._win = useWindows ? loadWindowsKeyboardMap() : null;
    this.available = !!this._win;
    this.azerty = false;
    this.name = "US (fallback)";
    const a = this._win ? this._win.get(0x61) : null;
    if (a && a.vk === 0x41 && a.sc === 0x10) {
      this.azerty = true;
      this.name = "AZERTY (Windows fr-FR)";
    } else if (a && a.vk === 0x41 && a.sc === 0x1e) {
      this.name = "QWERTY (Windows US)";
    } else if (this._win) {
      this.name = "Windows keyboard layout";
    }
  }

  /** { key, code, vk, shift, ctrl, alt } or null when not mappable. */
  key(ch) {
    if (this._cache.has(ch)) return this._cache.get(ch);
    let info = null;
    if (ch === " ") {
      info = { key: " ", code: "Space", vk: 32, shift: false, ctrl: false, alt: false };
    } else if (this._win) {
      const cp = ch.codePointAt(0);
      const w = cp < 0x200 ? this._win.get(cp) : null;
      if (w) {
        const code = SC_TO_CODE[w.sc];
        if (code) {
          info = {
            key: ch, code, vk: w.vk,
            shift: !!(w.state & 1), ctrl: !!(w.state & 2), alt: !!(w.state & 4),
          };
        }
      }
    }
    if (!info && /^[A-Za-z]$/.test(ch)) {
      info = {
        key: ch, code: "Key" + ch.toUpperCase(), vk: ch.toUpperCase().charCodeAt(0),
        shift: ch !== ch.toLowerCase(), ctrl: false, alt: false,
      };
    }
    if (!info && /^[0-9]$/.test(ch)) {
      info = { key: ch, code: "Digit" + ch, vk: ch.charCodeAt(0), shift: false, ctrl: false, alt: false };
    }
    this._cache.set(ch, info);
    return info;
  }
}

let _layout = null;
function getKeyLayout(opts) {
  if (!_layout) _layout = new KeyLayout(opts);
  return _layout;
}

// ── Path maths (exported for tests) ──────────────────────────────────────────
function minJerk(t) {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/** Fitts law duration in seconds for a distance (target width W ≈ 38 px). */
function fittsDuration(dist, speed = 1, rnd = Math.random) {
  const id = Math.log2(dist / 38 + 1);
  const dur = (0.09 + 0.115 * id) * speed * (0.85 + rnd() * 0.4);
  return Math.min(1.25, Math.max(0.14, dur));
}

/** Cubic Bézier at parameter e. */
function bezierAt(p0, c1, c2, p3, e) {
  const mt = 1 - e;
  return mt * mt * mt * p0 + 3 * mt * mt * e * c1 + 3 * mt * e * e * c2 + e * e * e * p3;
}

// ── Human layer ──────────────────────────────────────────────────────────────
/**
 * One HumanLayer per raw BrowserContext. All methods use the RAW Playwright
 * objects (raw page / raw locator) and a raw CDP session per page for Input
 * events, so nothing here re-enters the pacing proxy.
 */
class HumanLayer {
  constructor(rawContext, opts = {}) {
    this.rawContext = rawContext;
    this.log = opts.log || log;
    this.pacing = opts.pacing || null;
    this.enabled = opts.enabled !== false;
    const rawSpeed = Number(opts.speed ?? process.env.BADR_STEALTH_SPEED ?? process.env.HUMAN_SPEED ?? 1);
    this.speed = clamp(Number.isFinite(rawSpeed) && rawSpeed > 0 ? rawSpeed : 1, 0.4, 2.5);
    this.random = typeof opts.random === "function" ? opts.random : Math.random;
    this._sleep = typeof opts.sleep === "function" ? opts.sleep : realSleep;
    // Occasional typo + Backspace while typing (Python human_stealth HS_TYPOS default OFF).
    this.typos = opts.typos === true;
    this._sessions = new WeakMap();
    this._vp = new WeakMap();
    this._pos = new WeakMap();
    this._held = { Shift: false, Control: false, Alt: false, Meta: false };
    this._heldOrder = [];
    this._layout = null;
    this._gaussSpare = null;
    this._busy = 0;
    this._lastActionAt = 0;
    this._idleTimer = null;
    this._stopped = false;
    this._typing = false;
    this.stats = {
      clicks: 0, keys: 0, clears: 0, uploads: 0, scrolls: 0, mouseEvents: 0,
      fallbacks: 0, navigations: 0,
    };
  }

  // ── install / lifecycle ────────────────────────────────────────────────────
  async install() {
    if (!this.enabled || !this.rawContext) return this;
    try {
      await this.rawContext.addInitScript(badrStealthScript);
    } catch (e) {
      this.log.warn("Stealth init script could not be registered (continuing)", { message: e.message });
    }
    let pages = [];
    try {
      pages = this.rawContext.pages();
    } catch {
      pages = [];
    }
    for (const p of pages) await this.installStealthInPage(p);
    this._scheduleIdle();
    return this;
  }

  async installStealthInPage(rawPage) {
    if (!rawPage || (typeof rawPage.isClosed === "function" && rawPage.isClosed())) return;
    try {
      await rawPage.evaluate(badrStealthScript);
    } catch {
      /* page navigating / closed — the init script covers the next document */
    }
  }

  stop() {
    this._stopped = true;
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  _touch() {
    this._lastActionAt = Date.now();
  }

  _rnd(a, b) {
    return a + this.random() * (b - a);
  }

  _gauss() {
    if (this._gaussSpare !== null) {
      const v = this._gaussSpare;
      this._gaussSpare = null;
      return v;
    }
    let u = 0;
    let v = 0;
    while (u === 0) u = this.random();
    while (v === 0) v = this.random();
    const mag = Math.sqrt(-2 * Math.log(u));
    this._gaussSpare = mag * Math.sin(2 * Math.PI * v);
    return mag * Math.cos(2 * Math.PI * v);
  }

  // ── idle micro-movements (Python start_idle) ───────────────────────────────
  _scheduleIdle() {
    if (this._stopped) return;
    this._idleTimer = setTimeout(async () => {
      this._idleTimer = null;
      if (this._stopped) return;
      try {
        await this._idleTick();
      } catch {
        /* ignore */
      }
      this._scheduleIdle();
    }, this._rnd(1200, 2800));
    if (this._idleTimer && typeof this._idleTimer.unref === "function") this._idleTimer.unref();
  }

  async _idleTick() {
    if (!this.enabled || this._busy > 0 || this._typing) return;
    if (Date.now() - this._lastActionAt < 2800) return;
    if (this.pacing && typeof this.pacing.isPaused === "function" && this.pacing.isPaused()) return;
    let pages = [];
    try {
      pages = this.rawContext.pages().filter((p) => !(p.isClosed && p.isClosed()));
    } catch {
      return;
    }
    const page = pages[pages.length - 1];
    if (!page) return;
    const vis = await page.evaluate(() => document.visibilityState).catch(() => null);
    if (vis !== "visible") return;
    const vp = await this.viewportFor(page);
    const pos = await this._getPos(page, vp);
    const nx = clamp(pos.x + this._gauss() * 1.6, 2, vp.w - 3);
    const ny = clamp(pos.y + this._gauss() * 1.4, 2, vp.h - 3);
    await this._mouse(page, "mouseMoved", nx, ny, {});
    await this._mouse(page, "mouseMoved", nx + this._rnd(-1.2, 1.2), ny + this._rnd(-1, 1), {});
    pos.x = nx;
    pos.y = ny;
    this._touch();
  }

  // ── CDP plumbing ───────────────────────────────────────────────────────────
  async viewportFor(page) {
    const now = Date.now();
    const cached = this._vp.get(page);
    if (cached && now - cached.at < 1500) return cached;
    let w = 1280;
    let h = 800;
    try {
      const v = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
      if (Array.isArray(v) && v[0] > 100 && v[1] > 100) {
        w = Math.round(v[0]);
        h = Math.round(v[1]);
      }
    } catch {
      /* keep defaults */
    }
    const vp = { w, h, at: now };
    this._vp.set(page, vp);
    return vp;
  }

  async sessionFor(page) {
    const cached = this._sessions.get(page);
    if (cached) return cached;
    const s = await this.rawContext.newCDPSession(page);
    this._sessions.set(page, s);
    return s;
  }

  async _send(page, method, params) {
    const s = await this.sessionFor(page);
    try {
      return await s.send(method, params);
    } catch (e) {
      // Session detached (cross-process navigation…) → recreate once.
      this._sessions.delete(page);
      const s2 = await this.sessionFor(page);
      return await s2.send(method, params);
    }
  }

  async _getPos(page, vp) {
    let p = this._pos.get(page);
    if (!p) {
      p = { x: vp.w * this._rnd(0.55, 0.88), y: vp.h * this._rnd(0.62, 0.92) };
      this._pos.set(page, p);
    }
    return p;
  }

  // ── Mouse (Python Hand.mouse_move / hover / click / _wheel) ───────────────
  async _mouse(page, kind, x, y, { buttons = 0, button = "none", clickCount = 0, modifiers = 0 } = {}) {
    const vp = await this.viewportFor(page);
    const cx = clamp(Number(x), 1, vp.w - 2);
    const cy = clamp(Number(y), 1, vp.h - 2);
    await this._send(page, "Input.dispatchMouseEvent", {
      type: kind,
      x: Math.round(cx * 100) / 100,
      y: Math.round(cy * 100) / 100,
      button,
      buttons,
      clickCount,
      modifiers,
      pointerType: "mouse",
      timestamp: Date.now() / 1000,
    });
    this.stats.mouseEvents++;
  }

  async _tinyAdjust(page, pos, tx, ty) {
    const n = 1 + Math.floor(this.random() * 3);
    for (let i = 0; i < n; i++) {
      await this._mouse(page, "mouseMoved", tx + this._rnd(-1.2, 1.2), ty + this._rnd(-1.0, 1.0), {});
      pos.x = tx;
      pos.y = ty;
      await this._sleep(this._rnd(12, 40));
    }
  }

  async _correctTo(page, pos, tx, ty) {
    let cx = pos.x;
    let cy = pos.y;
    for (let i = 0; i < 12; i++) {
      const dx = tx - cx;
      const dy = ty - cy;
      if (Math.hypot(dx, dy) < 1.2) return;
      const t = clamp(0.35 + this._rnd(0, 0.25), 0.2, 0.7);
      cx += dx * t + this._rnd(-0.8, 0.8);
      cy += dy * t + this._rnd(-0.8, 0.8);
      await this._mouse(page, "mouseMoved", cx, cy, {});
      pos.x = cx;
      pos.y = cy;
      await this._sleep(this._rnd(14, 46));
    }
  }

  /** Min-jerk cubic Bézier + Fitts timing + overshoot (Python Hand.mouse_move). */
  async moveTo(page, tx, ty) {
    const vp = await this.viewportFor(page);
    tx = clamp(Number(tx), 2, vp.w - 3);
    ty = clamp(Number(ty), 2, vp.h - 3);
    const pos = await this._getPos(page, vp);
    const sx = pos.x;
    const sy = pos.y;
    const dx = tx - sx;
    const dy = ty - sy;
    const dist = Math.hypot(dx, dy);
    if (!Number.isFinite(dist)) return;
    if (dist < 2) {
      await this._tinyAdjust(page, pos, tx, ty);
      pos.x = tx;
      pos.y = ty;
      return;
    }
    const dur = fittsDuration(dist, this.speed);
    const interval = this._rnd(0.0085, 0.0155) * Math.max(0.8, this.speed);
    const steps = Math.max(6, Math.floor(dur / interval));
    const ux = dx / dist;
    const uy = dy / dist;
    const px = -uy;
    const py = ux;
    const bend1 = this._gauss() * 0.1 * dist;
    const bend2 = this._gauss() * 0.08 * dist;
    const f1 = this._rnd(0.22, 0.4);
    const f2 = this._rnd(0.6, 0.8);
    const c1x = sx + dx * f1 + px * bend1;
    const c1y = sy + dy * f1 + py * bend1;
    const c2x = sx + dx * f2 + px * bend2;
    const c2y = sy + dy * f2 + py * bend2;
    const overshoot = this.random() < 0.16 && dist > 60;
    let ex = tx;
    let ey = ty;
    if (overshoot) {
      const ov = this._rnd(6, 22);
      ex = tx + ux * ov;
      ey = ty + uy * ov;
    }
    const phase = this._rnd(0, Math.PI * 2);
    const omega = this._rnd(2, 5);
    let last = Date.now();
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const e = minJerk(t);
      let bx = bezierAt(sx, c1x, c2x, ex, e);
      let by = bezierAt(sy, c1y, c2y, ey, e);
      // micro-jitter, smaller near the end (like a hand settling on the target)
      const fade = 1 - e * 0.85;
      bx += (Math.sin(phase + omega * t * 2.2) * 0.9 + this._gauss() * 0.45) * fade;
      by += (Math.cos(phase + omega * t * 1.7) * 0.8 + this._gauss() * 0.45) * fade;
      bx = clamp(bx, 1.5, vp.w - 2.5);
      by = clamp(by, 1.5, vp.h - 2.5);
      await this._mouse(page, "mouseMoved", bx, by, {});
      pos.x = bx;
      pos.y = by;
      let iv = interval * this._rnd(0.72, 1.35);
      if (this.random() < 0.02) iv += this._rnd(0.02, 0.06);
      last += iv * 1000;
      const delay = last - Date.now();
      if (delay > 0) await this._sleep(delay);
    }
    if (overshoot) await this._correctTo(page, pos, tx, ty);
    pos.x = tx;
    pos.y = ty;
  }

  async hover(page, x, y, dwellMs) {
    const dwell = dwellMs ?? this._rnd(50, 170) * Math.max(0.8, this.speed);
    const end = Date.now() + dwell;
    while (Date.now() < end) {
      await this._mouse(page, "mouseMoved", x + this._rnd(-1.3, 1.3), y + this._rnd(-1.1, 1.1), {});
      await this._sleep(this._rnd(12, 45));
    }
  }

  async clickAt(page, x, y, { button = "left", clickCount = 1 } = {}) {
    const pos = await this._getPos(page, await this.viewportFor(page));
    const bmask = button === "right" ? 2 : button === "middle" ? 4 : 1;
    const presses = clickCount === 2 ? 2 : 1;
    for (let n = 1; n <= presses; n++) {
      await this._mouse(page, "mouseMoved", x, y, {});
      await this._sleep(this._rnd(28, 85) * Math.max(0.8, this.speed));
      await this._mouse(page, "mousePressed", x, y, { buttons: bmask, button, clickCount: n });
      await this._sleep(this._rnd(55, 125) * Math.max(0.8, this.speed));
      let rx = x;
      let ry = y;
      if (this.random() < 0.3) {
        rx += this._rnd(-1, 1);
        ry += this._rnd(-1, 1);
        await this._mouse(page, "mouseMoved", rx, ry, { buttons: bmask, button: "none", clickCount: 0 });
      }
      await this._mouse(page, "mouseReleased", rx, ry, { buttons: 0, button, clickCount: n });
      pos.x = rx;
      pos.y = ry;
      if (n < presses) await this._sleep(this._rnd(40, 90));
    }
  }

  async wheel(page, direction, x, y, notches = 1) {
    for (let i = 0; i < notches; i++) {
      const step = direction * this._rnd(96, 124);
      await this._send(page, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: Math.round((x + this._rnd(-3, 3)) * 100) / 100,
        y: Math.round((y + this._rnd(-3, 3)) * 100) / 100,
        deltaX: 0,
        deltaY: Math.round(step * 100) / 100,
        pointerType: "mouse",
        timestamp: Date.now() / 1000,
      });
      this.stats.scrolls++;
      await this._sleep(this._rnd(55, 160) * Math.max(0.8, this.speed));
    }
  }

  // ── Keyboard (Python Hand.key_down/key_up/type_text) ───────────────────────
  _modsMask() {
    return (
      (this._held.Alt ? 1 : 0) |
      (this._held.Control ? 2 : 0) |
      (this._held.Meta ? 4 : 0) |
      (this._held.Shift ? 8 : 0)
    );
  }

  _layoutKey(ch) {
    if (!this._layout) this._layout = getKeyLayout();
    return this._layout.key(ch);
  }

  async _keyEvent(page, type, key, code, vk, text, modifiers, location = 0, commands = null) {
    const p = { type, key, modifiers: modifiers | 0, timestamp: Date.now() / 1000 };
    if (code) p.code = code;
    if (vk) {
      p.windowsVirtualKeyCode = vk;
      p.nativeVirtualKeyCode = vk;
    }
    if (text !== null && text !== undefined) {
      p.text = text;
      p.unmodifiedText = text;
    }
    if (location) p.location = location;
    if (commands && commands.length) p.commands = commands;
    await this._send(page, "Input.dispatchKeyEvent", p);
    this.stats.keys++;
  }

  async pressMod(page, name) {
    if (this._held[name]) return;
    const k = NAMED_KEYS[name];
    if (!k) return;
    await this._keyEvent(page, "rawKeyDown", k.key, k.code, k.vk, null, this._modsMask(), k.loc);
    this._held[name] = true;
    if (!this._heldOrder.includes(name)) this._heldOrder.push(name);
    await this._sleep(this._rnd(12, 38));
  }

  async releaseMod(page, name) {
    if (!this._held[name]) return;
    const k = NAMED_KEYS[name];
    if (!k) return;
    this._held[name] = false;
    this._heldOrder = this._heldOrder.filter((n) => n !== name);
    await this._keyEvent(page, "keyUp", k.key, k.code, k.vk, null, this._modsMask(), k.loc);
    await this._sleep(this._rnd(8, 24));
  }

  async releaseAllMods(page) {
    for (const name of [...this._heldOrder].reverse()) {
      await this.releaseMod(page, name).catch(() => {});
    }
  }

  async selectAll(page) {
    await this.pressMod(page, "Control");
    await this._sleep(this._rnd(15, 45));
    const info = this._layoutKey("a") || { key: "a", code: "KeyA", vk: 65 };
    const mods = this._modsMask();
    await this._keyEvent(page, "rawKeyDown", info.key, info.code, info.vk, null, mods, 0, ["selectAll"]);
    await this._sleep(this._rnd(20, 50));
    await this._keyEvent(page, "keyUp", info.key, info.code, info.vk, null, mods);
    await this._sleep(this._rnd(15, 40));
    await this.releaseMod(page, "Control");
  }

  async tapNamed(page, name) {
    const k = NAMED_KEYS[name];
    if (!k) return false;
    const mods = this._modsMask();
    if (k.text) {
      await this._keyEvent(page, "keyDown", k.key, k.code, k.vk, k.text, mods, k.loc);
    } else {
      await this._keyEvent(page, "rawKeyDown", k.key, k.code, k.vk, null, mods, k.loc);
    }
    await this._sleep(this._rnd(16, 55) * Math.max(0.8, this.speed));
    await this._keyEvent(page, "keyUp", k.key, k.code, k.vk, null, mods, k.loc);
    return true;
  }

  async typeChar(page, ch) {
    const info = this._layoutKey(ch);
    if (!info) {
      // Unmappable character (emoji, exotic symbol): CDP inserts it as text.
      await this._keyEvent(page, "keyDown", ch, null, null, ch, this._modsMask());
      await this._sleep(this._rnd(10, 30));
      await this._keyEvent(page, "keyUp", ch, null, null, null, this._modsMask());
      return;
    }
    if (info.shift && !this._held.Shift) await this.pressMod(page, "Shift");
    else if (!info.shift && this._held.Shift) await this.releaseMod(page, "Shift");
    const needCtrl = info.ctrl && !this._held.Control;
    const needAlt = info.alt && !this._held.Alt;
    if (needCtrl) await this.pressMod(page, "Control");
    if (needAlt) await this.pressMod(page, "Alt");
    const mods = this._modsMask();
    await this._keyEvent(page, "keyDown", ch, info.code, info.vk, ch, mods);
    await this._sleep(this._rnd(10, 32));
    await this._keyEvent(page, "keyUp", ch, info.code, info.vk, null, mods);
    if (needAlt) await this.releaseMod(page, "Alt");
    if (needCtrl) await this.releaseMod(page, "Control");
  }

  _defaultKeyDelay(ch) {
    // Python human_stealth._type_delay: lognormal base (median ~72 ms), 12 %
    // burst, 8 % hesitation, extra on punctuation, clamped 18–900 ms.
    let base = Math.exp(this._gauss() * 0.4) * 72;
    if (this.random() < 0.12) base *= this._rnd(0.28, 0.52); // burst
    if (this.random() < 0.08) base *= this._rnd(1.5, 2.6); // hesitation
    if (/[\s.,;:!?@\-_/\\]/.test(ch)) base += this._rnd(20, 90);
    base *= Math.max(0.6, this.speed);
    return clamp(base, 18, 900);
  }

  /** Type text key by key. delayFn(ch) comes from badrPacing.keyDelay when set. */
  async typeText(page, text, delayFn = null, opts = null) {
    const s = String(text);
    const chars = Array.from(s);
    const typos = !!(opts && opts.typos);
    this._typing = true;
    try {
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        if (ch === "\n" || ch === "\r") {
          if (this._held.Shift) await this.releaseMod(page, "Shift");
          await this.tapNamed(page, "Enter");
          await this._sleep(delayFn ? delayFn(" ") : this._defaultKeyDelay(" "));
          continue;
        }
        if (ch === "\t") {
          if (this._held.Shift) await this.releaseMod(page, "Shift");
          await this.tapNamed(page, "Tab");
          await this._sleep(delayFn ? delayFn(" ") : this._defaultKeyDelay(" "));
          continue;
        }
        // Typo path (Python _type_text_loop): a wrong letter then Backspace,
        // then the right one — never on the last character of the text.
        if (typos && /[a-z]/i.test(ch) && i + 1 < chars.length && this.random() < 0.012) {
          if (!this._layout) this._layout = getKeyLayout();
          const az = !!(this._layout && this._layout.azerty);
          const pool = az ? "azertyuiopqsdfghjklmwxcvbn" : "qwertyuiopasdfghjklzxcvbnm";
          let wrong = pool[Math.floor(this.random() * pool.length)];
          if (wrong === ch.toLowerCase()) wrong = wrong === "a" ? "e" : "a";
          if (ch !== ch.toLowerCase()) wrong = wrong.toUpperCase();
          await this.typeChar(page, wrong);
          await this._sleep(delayFn ? delayFn(wrong) : this._defaultKeyDelay(wrong));
          await this.tapNamed(page, "Backspace");
          await this._sleep(delayFn ? delayFn(wrong) : this._defaultKeyDelay(wrong));
        }
        await this.typeChar(page, ch);
        if (this.random() < 0.045) await this._sleep(this._rnd(350, 1100));
        await this._sleep(delayFn ? delayFn(ch) : this._defaultKeyDelay(ch));
      }
      if (this._held.Shift) await this.releaseMod(page, "Shift");
    } finally {
      this._typing = false;
    }
  }

  // ── Element geometry / hit-testing (Python _element_geometry etc.) ─────────
  async _geom(el) {
    try {
      const raw = await el.evaluate(geoFn);
      const g = typeof raw === "string" ? JSON.parse(raw) : raw;
      return g && typeof g === "object" ? g : null;
    } catch {
      return null;
    }
  }

  async _valueOf(el) {
    try {
      return await el.evaluate((e) => (typeof e.value === "string" ? e.value : String(e.value ?? "")));
    } catch {
      return "";
    }
  }

  async _isActive(el) {
    try {
      return await el.evaluate((e) => document.activeElement === e);
    } catch {
      return false;
    }
  }

  _editableGeo(g) {
    return !!(g && g.ok && g.editable && !g.disabled && !g.readOnly && g.w >= 2 && g.h >= 2 && g.styleOk);
  }

  /** Top-document hit test at the target point (Python _top_point_ok). */
  async _topPointOk(page, tx, ty, g) {
    let res;
    try {
      res = await page.mainFrame().evaluate(({ x, y }) => {
        const e = document.elementFromPoint(x, y);
        if (!e) return null;
        const t = (e.tagName || "").toUpperCase();
        return { f: t === "IFRAME" || t === "FRAME", id: e.id || e.name || "" };
      }, { x: Math.round(tx * 10) / 10, y: Math.round(ty * 10) / 10 });
    } catch {
      return true; // same as Python: an eval failure never blocks the click
    }
    if (!res) return false;
    const depth = g.depth || 0;
    if (depth === 0) return !res.f;
    if (!res.f) return false;
    const frames = Array.isArray(g.frames) ? g.frames : [];
    const expected = frames.length >= depth ? frames[depth - 1] : "";
    if (res.id && expected && res.id !== expected) return false;
    return true;
  }

  async _chooseCandidate(page, g, vp, prefer, position, el = null) {
    if (position && typeof position === "object" && Number.isFinite(position.x) && Number.isFinite(position.y)) {
      const tx = g.tx - g.w / 2 + position.x;
      const ty = g.ty - g.h / 2 + position.y;
      if (tx < 1 || ty < 1 || tx > vp.w - 1 || ty > vp.h - 1) return null;
      if (!(await this._topPointOk(page, tx, ty, g))) return null;
      return { tx, ty };
    }
    let cands = Array.isArray(g.cands) ? g.cands.slice() : [];
    if (prefer && prefer.length) {
      const rank = (c) => {
        const i = prefer.indexOf(c.label);
        return i < 0 ? prefer.length : i;
      };
      cands.sort((a, b) => rank(a) - rank(b));
    }
    for (const c of cands) {
      if (!c.hit) continue;
      if (!(c.lx >= 1 && c.lx <= g.vw - 1 && c.ly >= 1 && c.ly <= g.vh - 1)) continue;
      if (!(c.tx >= 1 && c.tx <= vp.w - 1 && c.ty >= 1 && c.ty <= vp.h - 1)) continue;
      if (!(c.w >= 2 && c.h >= 2)) continue;
      if (!(await this._topPointOk(page, c.tx, c.ty, g))) continue;
      // Human offset from the exact centre when the offset point is still on
      // the element (hit-tested in its frame and at top level); else centre.
      const j = await this._jitteredCandidate(page, el, g, c, vp);
      return j || c;
    }
    return null;
  }

  /**
   * Small gaussian offset from the candidate's centre (a hand never lands on the
   * exact middle). Bounded to a fraction of the element, verified with an
   * in-frame elementFromPoint + the top-level frame check. null → keep centre.
   */
  async _jitteredCandidate(page, el, g, c, vp) {
    try {
      if (!el || typeof el.evaluate !== "function") return null;
      const rx = Math.min(7, Math.max(1.5, c.w * 0.09));
      const ry = Math.min(5, Math.max(1.2, c.h * 0.11));
      const dx = clamp(this._gauss() * rx * 0.55, -rx, rx);
      const dy = clamp(this._gauss() * ry * 0.55, -ry, ry);
      if (Math.abs(dx) < 0.6 && Math.abs(dy) < 0.6) return null;
      const lx = c.lx + dx;
      const ly = c.ly + dy;
      if (lx < 1 || ly < 1 || lx > g.vw - 1 || ly > g.vh - 1) return null;
      const tx = c.tx + dx;
      const ty = c.ty + dy;
      if (tx < 1 || ty < 1 || tx > vp.w - 1 || ty > vp.h - 1) return null;
      const inside = await el.evaluate((e, p) => {
        const t = document.elementFromPoint(p[0], p[1]);
        return !!(t && (t === e || e.contains(t) || t.contains(e)));
      }, [lx, ly]);
      if (!inside) return null;
      if (!(await this._topPointOk(page, tx, ty, g))) return null;
      return Object.assign({}, c, { lx, ly, tx, ty });
    } catch {
      return null;
    }
  }

  _pointInRect(x, y, fr) {
    if (!fr) return true;
    return x >= fr.left && x <= fr.left + fr.w && y >= fr.top && y <= fr.top + fr.h;
  }

  _pointOutsideRect(w, h, fr) {
    if (!fr) return [w / 2, h / 2];
    const cands = [];
    if (fr.top > 24) cands.push([w / 2, fr.top / 2]);
    if (fr.top + fr.h < h - 24) cands.push([w / 2, (fr.top + fr.h + h) / 2]);
    if (fr.left > 24) cands.push([fr.left / 2, h / 2]);
    if (fr.left + fr.w < w - 24) cands.push([(fr.left + fr.w + w) / 2, h / 2]);
    if (!cands.length) return [w / 2, h / 2];
    const c = cands[Math.floor(this.random() * cands.length)];
    return [clamp(c[0], 4, w - 4), clamp(c[1], 4, h - 4)];
  }

  /** Bring el into view with wheel notches (Python _scroll_into_view). */
  async _scrollIntoView(page, el, margin = 30) {
    let notches = 0;
    for (let step = 0; step < 26; step++) {
      const g = await this._geom(el);
      if (!g || !g.ok) return false;
      const vp = await this.viewportFor(page);
      const m = Math.min(margin, Math.max(8, Math.min(g.vw, g.vh) * 0.15));
      const inFrame =
        m * 0.5 <= g.lx && g.lx <= g.vw - m * 0.5 && m * 0.5 <= g.ly && g.ly <= g.vh - m * 0.5;
      const inTop =
        m * 0.5 <= g.tx && g.tx <= vp.w - m * 0.5 && m * 0.5 <= g.ty && g.ty <= vp.h - m * 0.5;
      if (inFrame && inTop && g.w >= 2 && g.h >= 2) return true;
      let px = vp.w / 2;
      let py = vp.h / 2;
      let direction;
      const fr = g.frame;
      if ((g.depth || 0) > 0 && fr) {
        const x0 = Math.max(8, fr.left + 6);
        const y0 = Math.max(8, fr.top + 6);
        const x1 = Math.min(vp.w - 8, fr.left + fr.w - 6);
        const y1 = Math.min(vp.h - 8, fr.top + fr.h - 6);
        if (x1 > x0 && y1 > y0) {
          px = (x0 + x1) / 2;
          py = (y0 + y1) / 2;
        }
      }
      if ((g.depth || 0) > 0 && !inTop && !this._pointInRect(px, py, fr)) {
        direction = g.ty > vp.h / 2 ? 1 : -1;
        [px, py] = this._pointOutsideRect(vp.w, vp.h, fr);
      } else if (!inFrame) {
        direction = g.ly > g.vh / 2 ? 1 : -1;
      } else if (!inTop) {
        direction = g.ty > vp.h / 2 ? 1 : -1;
      } else {
        return true;
      }
      const pos = await this._getPos(page, vp);
      if (Math.hypot(pos.x - px, pos.y - py) > 30) {
        await this.moveTo(page, px, py);
      } else {
        await this._mouse(page, "mouseMoved", px, py, {});
        pos.x = px;
        pos.y = py;
      }
      await this.wheel(page, direction, px, py, notches < 4 ? 1 : 2);
      notches++;
    }
    return false;
  }

  /** Human click on an element (Python _click_el_raw + _human_click). */
  async _clickElement(page, el, { clickCount = 1, button = "left", modifiers = [], position = null } = {}) {
    let g = await this._geom(el);
    if (!g || !g.ok) return false;
    if (g.disabled || g.tag === "OPTION" || g.file) return false;
    if (!(g.w >= 2 && g.h >= 2 && g.styleOk)) return false;
    const vp = await this.viewportFor(page);
    let cand = await this._chooseCandidate(page, g, vp, null, position, el);
    if (!cand) {
      if (!(await this._scrollIntoView(page, el))) return false;
      g = await this._geom(el);
      if (!g || !g.ok || g.disabled || !(g.w >= 2 && g.h >= 2 && g.styleOk)) return false;
      cand = await this._chooseCandidate(page, g, vp, null, position, el);
      if (!cand) return false;
    }
    for (const m of modifiers) await this.pressMod(page, m);
    try {
      await this.moveTo(page, cand.tx, cand.ty);
      await this.hover(page, cand.tx, cand.ty);
      await this.clickAt(page, cand.tx, cand.ty, { clickCount, button });
    } finally {
      if (this._heldOrder.length) await this.releaseAllMods(page).catch(() => {});
    }
    await this._sleep(this._rnd(15, 60));
    return true;
  }

  async _ensureFocus(page, el, g) {
    if (await this._isActive(el)) return true;
    const ok = await this._clickElement(page, el, {});
    if (!ok) return false;
    await this._sleep(this._rnd(45, 130));
    return await this._isActive(el);
  }

  async _clearFocused(page, el) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.selectAll(page);
      await this._sleep(this._rnd(30, 85));
      await this.tapNamed(page, this.random() < 0.75 ? "Backspace" : "Delete");
      await this._sleep(this._rnd(40, 90));
      if ((await this._valueOf(el)) === "") return true;
    }
    return false;
  }

  _keyDelayFn() {
    if (this.pacing && typeof this.pacing.keyDelay === "function") {
      return (ch) => this.pacing.keyDelay(ch);
    }
    return null;
  }

  // ── High-level actions ─────────────────────────────────────────────────────
  async _fill({ page, el, value }) {
    const text = String(value ?? "");
    const g = await this._geom(el);
    if (!this._editableGeo(g)) return null;
    let cur = await this._valueOf(el);
    if (cur === text && text === "") return { handled: true };
    if (!(await this._ensureFocus(page, el, g))) return null;
    if (cur !== "") {
      if (!(await this._clearFocused(page, el))) return null;
    }
    if (text) {
      await this._sleep(this._rnd(25, 80));
      // Never typos in a password field (a wrong keystroke could be committed).
      const allowTypos = this.typos && g.type !== "password";
      await this.typeText(page, text, this._keyDelayFn(), { typos: allowTypos });
    }
    const got = await this._valueOf(el);
    if (got !== text) {
      this.log.debug(`human fill mismatch (${got.length} ≠ ${text.length} chars) — native fill fallback`);
      return null;
    }
    return { handled: true };
  }

  async _clear({ page, el }) {
    const g = await this._geom(el);
    if (!this._editableGeo(g)) return null;
    const cur = await this._valueOf(el);
    if (cur === "") return { handled: true };
    if (!(await this._ensureFocus(page, el, g))) return null;
    const ok = await this._clearFocused(page, el);
    this.stats.clears++;
    return ok ? { handled: true } : null;
  }

  async _typeInto({ page, el, text }) {
    const s = String(text ?? "");
    if (!s) return { handled: true };
    const g = await this._geom(el);
    if (!this._editableGeo(g)) return null;
    if (!(await this._ensureFocus(page, el, g))) return null;
    await this._sleep(this._rnd(50, 160));
    await this.typeText(page, s, this._keyDelayFn());
    return { handled: true };
  }

  async _press({ page, el, key }) {
    if (typeof key !== "string" || !key) return null;
    if (key.includes("+")) return null; // combos keep exact Playwright semantics
    const chars = Array.from(key);
    const named = NAMED_KEYS[key] ? key : null;
    const single = !named && chars.length === 1;
    if (!named && !single) return null;
    const g = await this._geom(el);
    if (!g || !g.ok) return null;
    if (!(await this._ensureFocus(page, el, g))) return null;
    await this._sleep(this._rnd(20, 60));
    if (named) await this.tapNamed(page, named);
    else await this.typeChar(page, key);
    return { handled: true };
  }

  _expectedNames(files) {
    const arr = Array.isArray(files) ? files : [files];
    return arr
      .map((f) => (typeof f === "string" ? path.basename(f) : f && typeof f === "object" ? f.name : null))
      .filter(Boolean);
  }

  /** Native file chooser: human click on "Choisir" → filechooser → setFiles. */
  async _upload({ page, el, files }) {
    if (!files) return null;
    let cands;
    try {
      cands = JSON.parse(await el.evaluate(uploadCandsFn));
    } catch {
      return null;
    }
    if (!Array.isArray(cands) || !cands.length) return null;
    const vp = await this.viewportFor(page);
    cands = cands.filter(
      (c) =>
        c.hit && c.w >= 6 && c.h >= 6 && c.tx >= 1 && c.tx <= vp.w - 1 && c.ty >= 1 && c.ty <= vp.h - 1,
    );
    if (!cands.length) return null;
    const chooserP = page.waitForEvent("filechooser", { timeout: 8000 }).catch(() => null);
    let chooser = null;
    try {
      for (const c of cands.slice(0, 3)) {
        await this.moveTo(page, c.tx, c.ty);
        await this.hover(page, c.tx, c.ty);
        await this.clickAt(page, c.tx, c.ty, { clickCount: 1, button: "left" });
        chooser = await Promise.race([chooserP, this._sleep(1500).then(() => null)]);
        if (chooser) break;
      }
    } catch {
      chooser = null;
    }
    if (!chooser) {
      this.log.debug("native file chooser did not open — native setInputFiles fallback");
      return null;
    }
    try {
      await chooser.setFiles(files);
    } catch (e) {
      this.log.debug(`fileChooser.setFiles failed: ${e.message} — native fallback`);
      return null;
    }
    await this._sleep(this._rnd(150, 420));
    // The chooser was opened by a real click and setFiles resolved: the upload
    // is on its way. Never fall back here (PrimeFaces auto-upload consumes the
    // input quickly; setInputFiles again would send the file twice).
    const names = await el
      .evaluate((e) => (e.files ? Array.from(e.files).map((f) => f.name) : []))
      .catch(() => []);
    const want = this._expectedNames(files);
    if (names.length) {
      this.log.info(`Upload ${want.join(", ")} via chooser (input holds ${names.length} fichier(s))`);
    }
    return { handled: true };
  }

  // ── Entry point used by badrPacing ─────────────────────────────────────────
  _resolveTarget(target, cls, args) {
    if (!target) return null;
    let page = null;
    let el = null;
    let rest = null;
    if (cls === "Page") {
      page = target;
      if (typeof args[0] !== "string") return null;
      el = page.locator(args[0]).first();
      rest = args.slice(1);
    } else if (cls === "Frame") {
      page = typeof target.page === "function" ? target.page() : null;
      if (!page || typeof args[0] !== "string") return null;
      el = target.locator(args[0]).first();
      rest = args.slice(1);
    } else if (cls === "Locator") {
      page = typeof target.page === "function" ? target.page() : null;
      el = target;
      rest = args;
    } else if (cls === "ElementHandle") {
      const frame = typeof target.ownerFrame === "function" ? target.ownerFrame() : null;
      page = frame && typeof frame.page === "function" ? frame.page() : null;
      el = target;
      rest = args;
    } else {
      return null;
    }
    if (!page || !el) return null;
    if (typeof page.isClosed === "function" && page.isClosed()) return null;
    return { page, el, rest };
  }

  /**
   * Try to perform a paced Playwright action the human way.
   * @returns {{handled: true, value:any}|null} null → caller runs the native call.
   */
  async perform({ target, cls, method, args = [] }) {
    if (!this.enabled || this._stopped || !HUMAN_METHODS.has(method)) return null;
    const resolved = this._resolveTarget(target, cls, args);
    if (!resolved) return null;
    const { page, el, rest } = resolved;
    // 0 matches → let Playwright wait for the element (it may appear); >1 → let
    // Playwright raise its strict-mode error. Never wait twice in _geom().
    if (cls !== "ElementHandle" && typeof el.count === "function") {
      const n = await el.count().catch(() => 1);
      if (n !== 1) return null;
    }
    this._busy++;
    let result = null;
    try {
      switch (method) {
        case "click":
        case "dblclick": {
          const opts = rest[0] && typeof rest[0] === "object" ? rest[0] : {};
          if (opts.force || opts.trial) break;
          const button = opts.button || "left";
          if (!["left", "right", "middle"].includes(button)) break;
          let mods = [];
          if (Array.isArray(opts.modifiers)) {
            mods = opts.modifiers.filter((m) => MOD_NAMES.has(m));
            if (mods.length !== opts.modifiers.length) break;
          }
          const clickCount = method === "dblclick" || opts.clickCount === 2 ? 2 : 1;
          const ok = await this._clickElement(page, el, {
            clickCount,
            button,
            modifiers: mods,
            position: opts.position || null,
          });
          if (ok) {
            this.stats.clicks++;
            result = { handled: true, value: undefined };
          }
          break;
        }
        case "fill": {
          const opts = rest[1] && typeof rest[1] === "object" ? rest[1] : {};
          if (opts.force) break;
          const r = await this._fill({ page, el, value: rest[0] });
          if (r) result = { handled: true, value: undefined };
          break;
        }
        case "clear": {
          const r = await this._clear({ page, el });
          if (r) result = { handled: true, value: undefined };
          break;
        }
        case "pressSequentially":
        case "type": {
          const r = await this._typeInto({ page, el, text: rest[0] });
          if (r) result = { handled: true, value: undefined };
          break;
        }
        case "press": {
          const r = await this._press({ page, el, key: rest[0] });
          if (r) result = { handled: true, value: undefined };
          break;
        }
        case "setInputFiles": {
          const r = await this._upload({ page, el, files: rest[0] });
          if (r) {
            this.stats.uploads++;
            result = { handled: true, value: undefined };
          }
          break;
        }
        default:
          break;
      }
    } catch (e) {
      this.log.debug(`human ${method} failed — native Playwright fallback`, { message: e.message });
    } finally {
      this._busy = Math.max(0, this._busy - 1);
      if (result) this._touch();
    }
    if (!result) this.stats.fallbacks++;
    return result;
  }

  // ── Navigation wrappers (Python pre_navigation / post_load_pause) ───────────
  async preNavigation(page) {
    if (!this.enabled || this._stopped || !page) return;
    if (typeof page.isClosed === "function" && page.isClosed()) return;
    if (this._busy > 0) return;
    this._busy++;
    try {
      if (this.random() < 0.65) {
        const vp = await this.viewportFor(page);
        const pos = await this._getPos(page, vp);
        const nx = clamp(pos.x + this._gauss() * 70, 4, vp.w - 4);
        const ny = clamp(pos.y + this._gauss() * 45, 4, vp.h - 4);
        await this.moveTo(page, nx, ny);
      }
      await this._sleep(this._rnd(80, 350) * this.speed);
      this.stats.navigations++;
      this._touch();
    } catch {
      /* never blocks navigation */
    } finally {
      this._busy = Math.max(0, this._busy - 1);
    }
  }

  async postLoadPause() {
    if (!this.enabled || this._stopped) return;
    await this._sleep(this._rnd(500, 1500) * this.speed);
  }
}

/**
 * Install the stealth script on the (raw) context and build its HumanLayer.
 * Call it from BADRConnection.connectToEdge(), then pacing.attachHuman(layer).
 */
async function install(rawContext, opts = {}) {
  const layer = new HumanLayer(rawContext, opts);
  await layer.install();
  return layer;
}

const _internals = {
  HUMAN_METHODS,
  NAMED_KEYS,
  SC_TO_CODE,
  MOD_NAMES,
  geoFn,
  uploadCandsFn,
  minJerk,
  fittsDuration,
  bezierAt,
};

module.exports = {
  install,
  HumanLayer,
  KeyLayout,
  getKeyLayout,
  loadWindowsKeyboardMap,
  badrStealthScript,
  badrFingerprintAuditFn,
  STEALTH_SOURCE,
  _internals,
};
