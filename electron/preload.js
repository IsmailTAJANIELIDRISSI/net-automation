"use strict";
/**
 * Electron Preload Script
 * Exposes a safe, typed API to the React renderer via contextBridge.
 * Nothing from Node.js / Electron is directly accessible in the renderer.
 */

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  // ── Folder management ──────────────────────────────────────────────────────
  selectFolder: () => ipcRenderer.invoke("dialog:openFolder"),

  scanFolder: (folderPath) => ipcRenderer.invoke("folder:scan", folderPath),

  openPath: (filePath) => ipcRenderer.invoke("shell:openPath", filePath),

  // ── Automation ─────────────────────────────────────────────────────────────
  runAutomation: (acheminement) =>
    ipcRenderer.invoke("automation:run", acheminement),

  runAllAutomation: (acheminements) =>
    ipcRenderer.invoke("automation:run-all", acheminements),

  declareScelles: (folderPath, signedSerie) =>
    ipcRenderer.invoke("automation:declare-scelles-partiel", {
      folderPath,
      signedSerie,
    }),

  deleteDoneFolders: (folders) =>
    ipcRenderer.invoke("folder:delete-done", { folders }),

  // ── Persist form data ──────────────────────────────────────────────────────
  // changedKey = which field triggered the save (so the backend only re-extracts
  // the shipper when the "partiel" checkbox itself changed, never on field edits).
  saveAcheminement: (folderPath, data, changedKey) =>
    ipcRenderer.invoke("acheminement:save", { folderPath, data, changedKey }),

  // Force a fresh MAWB extraction for one folder ("Rescan" button on partiel cards)
  rescanMawb: (folderPath) =>
    ipcRenderer.invoke("acheminement:rescan-mawb", { folderPath }),

  // ── Live event subscriptions ───────────────────────────────────────────────
  /** @param {(entry: {level:string, context:string, message:string, ts:string}) => void} cb */
  onLog: (cb) => {
    const listener = (_event, entry) => cb(entry);
    ipcRenderer.on("log", listener);
    // Return cleanup function
    return () => ipcRenderer.removeListener("log", listener);
  },

  /** @param {(p: {acheminementId:string, status:string, [key:string]: any}) => void} cb */
  onProgress: (cb) => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on("progress", listener);
    return () => ipcRenderer.removeListener("progress", listener);
  },

  /** Fired when the backend discovers a new LTA folder mid-run — renderer should re-scan. */
  onAcheminementsChanged: (cb) => {
    const listener = () => cb();
    ipcRenderer.on("acheminements-changed", listener);
    return () => ipcRenderer.removeListener("acheminements-changed", listener);
  },

  // TEMPORARY: true while BADR is disabled (PortNet-only mode, BADR_OFFLINE).
  getBadrOffline: () => ipcRenderer.invoke("app:badr-offline"),
  /** Copy text to the system clipboard (card copy buttons). */
  copyText: (text) => ipcRenderer.invoke("clipboard:write", text),

  // ── App zoom (header − / % / + control) ────────────────────────────────────
  getZoom: () => ipcRenderer.invoke("zoom:get"),
  /** @param {"in"|"out"|"reset"} action */
  stepZoom: (action) => ipcRenderer.invoke("zoom:step", action),
  /** Fires with the new zoom factor (e.g. 0.8) whenever it changes (buttons or Ctrl +/-). */
  onZoomChanged: (cb) => {
    const listener = (_event, z) => cb(z);
    ipcRenderer.on("zoom-changed", listener);
    return () => ipcRenderer.removeListener("zoom-changed", listener);
  },

  // ── Utilities ──────────────────────────────────────────────────────────────
  platform: process.platform,
});
