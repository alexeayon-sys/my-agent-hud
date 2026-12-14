const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("hudDesktop", {
  getMode: () => ipcRenderer.invoke("hud:get-mode"),
  setMode: (mode) => ipcRenderer.invoke("hud:set-mode", mode),
  getHudConfig: () => ipcRenderer.invoke("hud:get-hud-config"),
  saveHudConfig: (patch) => ipcRenderer.invoke("hud:save-hud-config", patch),
  setInteractive: (interactive, focusable = false) =>
    ipcRenderer.send("hud:set-interactive", { interactive, focusable }),
  moveBy: (dx, dy) => ipcRenderer.send("hud:move-by", { dx, dy }),
  snapToEdge: () => ipcRenderer.send("hud:snap-to-edge"),
  openDashboard: () => ipcRenderer.send("hud:open-dashboard"),
  copyPairingUrl: () => ipcRenderer.invoke("hud:copy-pairing-url"),
  quit: () => ipcRenderer.send("hud:quit"),
  onModeChange: (callback) => {
    const listener = (_event, mode) => callback(mode);
    ipcRenderer.on("hud:mode-changed", listener);
    return () => ipcRenderer.removeListener("hud:mode-changed", listener);
  },
  onHudConfigChange: (callback) => {
    const listener = (_event, cfg) => callback(cfg);
    ipcRenderer.on("hud:config-changed", listener);
    return () => ipcRenderer.removeListener("hud:config-changed", listener);
  },
  onNativePointer: (callback) => {
    const listener = (_event, ptr) => callback(ptr);
    ipcRenderer.on("hud:native-pointer", listener);
    return () => ipcRenderer.removeListener("hud:native-pointer", listener);
  },
});
