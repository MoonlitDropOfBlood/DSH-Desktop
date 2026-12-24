"use strict";

const { contextBridge, ipcRenderer } = require("electron");

function subscribe(channel, cb) {
  const listener = (_event, payload) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld("dshDesktop", {
  // splash progress
  onStatus: (cb) => subscribe("dsh:status", cb),
  onLog: (cb) => subscribe("dsh:log", cb),
  // determinate install/download progress (splash)
  onProgress: (cb) => subscribe("dsh:progress", cb),
  // startup / crash error panel (splash) with retry / change-port / quit
  onStartupError: (cb) => subscribe("dsh:startupError", cb),
  startupChoice: (payload) => ipcRenderer.send("dsh:startupChoice", payload),
  // copy error text to the system clipboard (reliable, main-process side)
  copyText: (text) => ipcRenderer.send("dsh:copyText", text),
  // Battery report (fire-and-forget): the main process has NO battery-level
  // API, so the renderer's Chromium Battery Status API is the only source
  // for the level. Payload { onBattery: boolean, levelPercent: 0..100|null }.
  // The splash reports once at boot; the DSH page keeps reporting on
  // chargingchange/levelchange. See AGENTS §6d.
  reportBatteryState: (state) => ipcRenderer.send("dsh:batteryReport", state),
  // frameless window controls
  windowControl: (action) => ipcRenderer.send("dsh:window", action),
  // ---- theme (appearance) ----
  // Synchronous theme query for first paint: { preference, systemDark, locale }.
  // locale follows Electron's app.getLocale() (system locale at launch; can be
  // overridden with DSH_DESKTOP_LOCALE), and drives the splash + settings
  // UI language. See AGENTS §15.
  getThemeSync: () => ipcRenderer.sendSync("dsh:getThemeSync"),
  // Live theme push when the user changes appearance in DSH settings.
  onThemeChange: (cb) => subscribe("dsh:theme", cb),
  // update feature (embedded DSH settings UI)
  getUpdateState: () => ipcRenderer.invoke("dsh:getUpdateState"),
  checkUpdate: () => ipcRenderer.invoke("dsh:checkUpdate"),
  setAutoUpdate: (value) => ipcRenderer.invoke("dsh:setAutoUpdate", value),
  setCoreChannel: (value) => ipcRenderer.invoke("dsh:setCoreChannel", value),
  setCloseToTray: (value) => ipcRenderer.invoke("dsh:setCloseToTray", value),
  setPreventSleep: (value) => ipcRenderer.invoke("dsh:setPreventSleep", value),
  setTaskNotify: (value) => ipcRenderer.invoke("dsh:setTaskNotify", value),
  setInheritTerminalProfile: (value) => ipcRenderer.invoke("dsh:setInheritTerminalProfile", value),
  // Publish / un-publish the `dsh` CLI on the user's PATH (the shell owns
  // the core install, so the CLI is only reachable through its shim).
  setCliOnPath: (value) => ipcRenderer.invoke("dsh:setCliOnPath", value),
  setAllowFloatWindows: (value) => ipcRenderer.invoke("dsh:setAllowFloatWindows", value),
  setBundleMarket: (value) => ipcRenderer.invoke("dsh:setBundleMarket", value),
  // Power-plan mode (AGENTS §16): auto / lowpower / off. Invalid values fall
  // back to "auto" on the main process side.
  setPowerSaveMode: (value) => ipcRenderer.invoke("dsh:setPowerSaveMode", value),
  installUpdate: () => ipcRenderer.invoke("dsh:installUpdate"),
  restartApp: () => ipcRenderer.invoke("dsh:restartApp"),
  // Restart ONLY the DSH core (same chain as Ctrl/Cmd+Alt+R); resolves to true
  // when the restart actually started (false while already restarting /
  // updating / installing).
  restartCore: () => ipcRenderer.invoke("dsh:restartCore"),
  // shell (desktop app) self-update via GitHub releases
  checkShellUpdate: () => ipcRenderer.invoke("dsh:checkShellUpdate"),
  downloadShellUpdate: () => ipcRenderer.invoke("dsh:downloadShellUpdate"),
  onShellDownloadProgress: (cb) => subscribe("dsh:shellDownloadProgress", cb),
  onUpdateState: (cb) => subscribe("dsh:update-state", cb),
  // ---- phase-2 extension surface (client plugins) --------------------------
  // Window/taskbar capabilities: action in { progress {value:-1..2}, flash
  // {flag}, badge {text}, overlay {dataUrl,description}, alwaysOnTop {flag},
  // show, hide, minimize } — resolves to { ok, error? }.
  windowAction: (action, params) => ipcRenderer.invoke("dsh:windowAction", { action, ...(params || {}) }),
  // Per-plugin settings KV persisted by the shell (update-settings.json
  // `plugins` bucket). get(plugin) -> whole bucket; get(plugin, key) -> one
  // value (null when absent); set(plugin, key, value) — null value deletes.
  pluginSettingsGet: (plugin, key) => ipcRenderer.invoke("dsh:pluginSettings", { op: "get", plugin, key }),
  pluginSettingsSet: (plugin, key, value) => ipcRenderer.invoke("dsh:pluginSettings", { op: "set", plugin, key, value }),
  // Shell event bus: { event: "window.visibility"|"core.lifecycle", data }.
  onShellEvent: (cb) => subscribe("dsh:shell-event", cb)
});
