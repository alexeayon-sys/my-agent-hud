const { app, BrowserWindow, Tray, Menu, screen, ipcMain, clipboard, nativeImage, powerMonitor } = require("electron");
const { spawn } = require("node:child_process");
const { existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { delimiter, dirname, join, resolve } = require("node:path");
const zlib = require("node:zlib");

const HUD_HOME = process.env.MY_AGENT_HUD_HOME || join(process.env.USERPROFILE || homedir(), ".my-agent-hud");
function resolveHudPort() {
  const envPort = Number(process.env.MY_AGENT_HUD_PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) return envPort;
  try {
    const cfgPath = join(HUD_HOME, "config.json");
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      if (Number.isInteger(cfg?.port) && cfg.port > 0 && cfg.port < 65536) return cfg.port;
    }
  } catch {
    // ignore
  }
  return 47890;
}

const HUD_PORT = resolveHudPort();
const BASE_URL = `http://127.0.0.1:${HUD_PORT}`;
const WINDOW_STATE_PATH = join(HUD_HOME, "window-state.json");
const SERVER_LOG_PATH = join(HUD_HOME, "server.log");
const VALID_MODES = new Set(["notch", "simple"]);

// Fixed transparent overlay stage large enough for official Agent HUD HoverPanel (540px) + rim glow
const STAGE = { width: 620, height: 680 };

let pillWindow = null;
let dashboardWindow = null;
let tray = null;
let serverChild = null;
let serverStartPromise = null;
let pointerTimer = null;
let lastPointerKey = "";
let isQuitting = false;
let hudConfig = {
  mode: "notch",
  simpleStyle: "segments",
  simpleSize: 28,
  showsNumbers: true,
  glowEnabled: true,
  glowStyle: "blur",
  glowEffect: "breathe",
  appearance: "dark",
  solidTransparency: 0.08,
};
let stagePos = { x: null, y: null };

function readWindowState() {
  try {
    if (existsSync(WINDOW_STATE_PATH)) {
      return JSON.parse(readFileSync(WINDOW_STATE_PATH, "utf8"));
    }
  } catch {
    // ignore corrupt state
  }
  return {};
}

function saveWindowState() {
  try {
    mkdirSync(dirname(WINDOW_STATE_PATH), { recursive: true });
    writeFileSync(
      WINDOW_STATE_PATH,
      JSON.stringify({ mode: hudConfig.mode, hudConfig, pill: { x: stagePos.x, y: stagePos.y } }, null, 2) + "\n",
      "utf8"
    );
  } catch {
    // ignore write failure
  }
}

function clampStageToWorkArea(x, y, mode = hudConfig.mode) {
  const display = screen.getDisplayMatching({ x, y, width: STAGE.width, height: STAGE.height });
  const wa = display.workArea;
  const minY = mode === "notch" ? wa.y : wa.y + 4;
  const clampedX = Math.max(wa.x + 4, Math.min(x, wa.x + wa.width - STAGE.width - 4));
  const clampedY = Math.max(minY, Math.min(y, wa.y + wa.height - STAGE.height - 4));
  return { x: Math.round(clampedX), y: Math.round(clampedY) };
}

function ensureStageInitialized() {
  if (typeof stagePos.x === "number" && typeof stagePos.y === "number") {
    const clamped = clampStageToWorkArea(stagePos.x, stagePos.y);
    stagePos = clamped;
    return clamped;
  }
  const wa = screen.getPrimaryDisplay().workArea;
  stagePos = clampStageToWorkArea(
    Math.round(wa.x + (wa.width - STAGE.width) / 2),
    hudConfig.mode === "notch" ? wa.y : wa.y + 6
  );
  return stagePos;
}

function applyEdgeSnapForMode() {
  if (!pillWindow || pillWindow.isDestroyed()) return;
  const base = ensureStageInitialized();
  const wa = screen.getDisplayMatching({ x: base.x, y: base.y, width: STAGE.width, height: STAGE.height }).workArea;
  if (hudConfig.mode === "notch") {
    stagePos = clampStageToWorkArea(base.x, wa.y, "notch");
    pillWindow.setPosition(stagePos.x, stagePos.y, false);
    saveWindowState();
  } else if (base.y === wa.y) {
    stagePos = clampStageToWorkArea(base.x, wa.y + 6, hudConfig.mode);
    pillWindow.setPosition(stagePos.x, stagePos.y, false);
    saveWindowState();
  }
}

function createTrayIcon() {
  const w = 16;
  const h = 16;
  const raw = Buffer.alloc((w * 4 + 1) * h, 0);
  for (let y = 0; y < h; y += 1) {
    const rowStart = y * (w * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < w; x += 1) {
      const px = rowStart + 1 + x * 4;
      const dx = x - 7.5;
      const dy = y - 7.5;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist <= 7.2) {
        if (dist >= 5.5) {
          raw[px] = 61;
          raw[px + 1] = 220;
          raw[px + 2] = 132;
          raw[px + 3] = 255;
        } else if (x < 8 && Math.hypot(x - 5, y - 8) <= 2.2) {
          raw[px] = 56;
          raw[px + 1] = 189;
          raw[px + 2] = 248;
          raw[px + 3] = 255;
        } else if (x >= 8 && Math.hypot(x - 10, y - 8) <= 2.2) {
          raw[px] = 61;
          raw[px + 1] = 220;
          raw[px + 2] = 132;
          raw[px + 3] = 255;
        } else {
          raw[px] = 11;
          raw[px + 1] = 12;
          raw[px + 2] = 16;
          raw[px + 3] = 255;
        }
      }
    }
  }

  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c ^= buf[i];
      for (let k = 0; k < 8; k += 1) {
        c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
      }
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = zlib.deflateSync(raw);
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return nativeImage.createFromBuffer(png);
}

async function isServerHealthy() {
  try {
    const res = await fetch(`${BASE_URL}/api/health`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

function resolveNodeExecutable() {
  if (process.env.MY_AGENT_HUD_NODE) return process.env.MY_AGENT_HUD_NODE;
  if (process.platform === "win32") {
    const localNode = join(homedir(), ".local", "node", "node.exe");
    return existsSync(localNode) ? localNode : "node";
  }
  const candidates = [
    join(homedir(), ".local", "node", "bin", "node"),
    join(homedir(), ".local", "node", "node"),
    join(homedir(), ".local", "bin", "node"),
  ];
  if (process.platform === "darwin") {
    candidates.push("/opt/homebrew/bin/node", "/usr/local/bin/node", "/opt/local/bin/node");
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "node";
}

function buildServerEnv() {
  if (process.platform !== "darwin") return process.env;
  const extraDirs = ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin")];
  const current = (process.env.PATH || "").split(delimiter).filter(Boolean);
  const merged = [...new Set([...current, ...extraDirs])].join(delimiter);
  return { ...process.env, PATH: merged };
}

async function ensureServerRunning() {
  if (await isServerHealthy()) return;
  if (serverStartPromise) return serverStartPromise;

  serverStartPromise = (async () => {
    const repoRoot = resolve(__dirname, "../../..");
    const distEntry = join(repoRoot, "packages", "server", "dist", "index.js");
    const srcEntry = join(repoRoot, "packages", "server", "src", "index.ts");
    const nodeExe = resolveNodeExecutable();

    const args = existsSync(distEntry)
      ? [distEntry]
      : ["--import", "tsx", srcEntry];

    let logFd = "ignore";
    try {
      mkdirSync(HUD_HOME, { recursive: true });
      const flag = existsSync(SERVER_LOG_PATH) && statSync(SERVER_LOG_PATH).size > 1024 * 1024 ? "w" : "a";
      logFd = openSync(SERVER_LOG_PATH, flag);
    } catch {
      logFd = "ignore";
    }

    serverChild = spawn(nodeExe, args, {
      cwd: join(repoRoot, "packages", "server"),
      env: buildServerEnv(),
      shell: false,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
    });

    serverChild.on("error", (err) => {
      console.error("Failed to spawn HUD server:", err.message);
      serverChild = null;
    });

    serverChild.on("exit", () => {
      serverChild = null;
    });

    for (let i = 0; i < 25; i += 1) {
      if (await isServerHealthy()) return;
      await new Promise((r) => setTimeout(r, 250));
    }
  })().finally(() => {
    serverStartPromise = null;
  });

  return serverStartPromise;
}

function startPointerBridge() {
  if (pointerTimer) clearInterval(pointerTimer);
  lastPointerKey = "";
  pointerTimer = setInterval(() => {
    if (!pillWindow || pillWindow.isDestroyed() || !pillWindow.isVisible()) return;
    const cursor = screen.getCursorScreenPoint();
    const bounds = pillWindow.getBounds();
    const lx = cursor.x - bounds.x;
    const ly = cursor.y - bounds.y;
    const inside = lx >= 0 && lx <= bounds.width && ly >= 0 && ly <= bounds.height;
    const key = `${inside}:${Math.round(lx)}:${Math.round(ly)}`;
    if (key === lastPointerKey) return;
    lastPointerKey = key;
    pillWindow.webContents.send("hud:native-pointer", {
      inside,
      point: { x: lx, y: ly },
      buttons: null,
      altKey: null,
      ctrlKey: null,
      metaKey: null,
      shiftKey: null,
    });
  }, 33);
}

function configurePillWindowLevel() {
  if (!pillWindow || pillWindow.isDestroyed()) return;
  pillWindow.setAlwaysOnTop(true, "screen-saver");
  if (process.platform === "darwin") {
    pillWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    if (typeof pillWindow.setHiddenInMissionControl === "function") {
      pillWindow.setHiddenInMissionControl(true);
    }
  }
}

function reconcilePillPosition() {
  if (!pillWindow || pillWindow.isDestroyed()) return;
  const base = ensureStageInitialized();
  const clamped = clampStageToWorkArea(base.x, base.y, hudConfig.mode);
  stagePos = clamped;
  pillWindow.setPosition(clamped.x, clamped.y, false);
  saveWindowState();
}

function createPillWindow() {
  const saved = readWindowState();
  if (saved?.hudConfig && typeof saved.hudConfig === "object") {
    hudConfig = { ...hudConfig, ...saved.hudConfig };
  }
  if (VALID_MODES.has(saved.mode)) {
    hudConfig.mode = saved.mode;
  } else if (!VALID_MODES.has(hudConfig.mode)) {
    hudConfig.mode = "notch";
  }
  if (typeof saved?.pill?.x === "number" && typeof saved?.pill?.y === "number") {
    stagePos = { x: saved.pill.x, y: saved.pill.y };
  }

  const initialPos = ensureStageInitialized();

  pillWindow = new BrowserWindow({
    width: STAGE.width,
    height: STAGE.height,
    x: initialPos.x,
    y: initialPos.y,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    thickFrame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: false,
    hasShadow: false,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  configurePillWindowLevel();
  pillWindow.setIgnoreMouseEvents(true, { forward: true });
  pillWindow.loadURL(`${BASE_URL}/#/hud-pill`);

  pillWindow.on("close", (e) => {
    if (!isQuitting) {
      e.preventDefault();
      pillWindow.hide();
    }
  });

  startPointerBridge();
}

function showDashboardWindow() {
  if (dashboardWindow && !dashboardWindow.isDestroyed()) {
    if (dashboardWindow.isMinimized()) dashboardWindow.restore();
    dashboardWindow.show();
    if (process.platform === "darwin") app.focus({ steal: true });
    dashboardWindow.focus();
    return;
  }

  dashboardWindow = new BrowserWindow({
    width: 1140,
    height: 780,
    minWidth: 420,
    minHeight: 540,
    title: "My Agent HUD",
    backgroundColor: "#282828",
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  dashboardWindow.loadURL(`${BASE_URL}/`);

  dashboardWindow.on("close", (e) => {
    if (!isQuitting) {
      e.preventDefault();
      dashboardWindow.hide();
    }
  });
}

async function copyRemotePairingUrl() {
  try {
    const res = await fetch(`${BASE_URL}/api/pairing`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return false;
    const data = await res.json();
    const url =
      data?.urls?.tailscaleUrls?.[0] ||
      data?.urls?.lanUrls?.[0] ||
      data?.urls?.localUrl;
    if (url) {
      clipboard.writeText(url);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function updateHudConfig(patch, notifyRenderer = true) {
  hudConfig = { ...hudConfig, ...patch };
  if (!VALID_MODES.has(hudConfig.mode)) hudConfig.mode = "notch";
  saveWindowState();
  applyEdgeSnapForMode();
  if (notifyRenderer && pillWindow && !pillWindow.isDestroyed()) {
    pillWindow.webContents.send("hud:config-changed", hudConfig);
    pillWindow.webContents.send("hud:mode-changed", hudConfig.mode);
  }
  refreshTrayMenu();
  return hudConfig;
}

function refreshTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    {
      label: "Open Full Dashboard",
      click: () => showDashboardWindow(),
    },
    {
      label: "Toggle Floating HUD",
      click: () => {
        if (!pillWindow || pillWindow.isDestroyed()) {
          createPillWindow();
        } else if (pillWindow.isVisible()) {
          pillWindow.hide();
        } else {
          pillWindow.showInactive();
        }
      },
    },
    {
      label: "HUD Mode",
      submenu: [
        {
          label: "Notch (Top Edge + Glow)",
          type: "radio",
          checked: hudConfig.mode === "notch",
          click: () => updateHudConfig({ mode: "notch" }, true),
        },
        {
          label: "Simple (Floating Marks)",
          type: "radio",
          checked: hudConfig.mode === "simple",
          click: () => updateHudConfig({ mode: "simple" }, true),
        },
      ],
    },
    {
      label: "Simple Style",
      submenu: [
        {
          label: "Segments",
          type: "radio",
          checked: hudConfig.simpleStyle === "segments",
          click: () => updateHudConfig({ simpleStyle: "segments" }, true),
        },
        {
          label: "Rings",
          type: "radio",
          checked: hudConfig.simpleStyle === "rings",
          click: () => updateHudConfig({ simpleStyle: "rings" }, true),
        },
        {
          label: "Bars",
          type: "radio",
          checked: hudConfig.simpleStyle === "bars",
          click: () => updateHudConfig({ simpleStyle: "bars" }, true),
        },
        {
          label: "Numbers",
          type: "radio",
          checked: hudConfig.simpleStyle === "numbers",
          click: () => updateHudConfig({ simpleStyle: "numbers" }, true),
        },
      ],
    },
    {
      label: "Glow Enabled",
      type: "checkbox",
      checked: Boolean(hudConfig.glowEnabled),
      click: () => updateHudConfig({ glowEnabled: !hudConfig.glowEnabled }, true),
    },
    {
      label: "Copy Remote Pairing URL",
      click: () => void copyRemotePairingUrl(),
    },
    { type: "separator" },
    {
      label: "Quit",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  tray = new Tray(createTrayIcon());
  tray.setToolTip("My Agent HUD");
  refreshTrayMenu();
  tray.on("click", () => showDashboardWindow());
}

ipcMain.handle("hud:get-mode", () => hudConfig.mode);
ipcMain.handle("hud:set-mode", (_event, nextMode) => {
  if (!VALID_MODES.has(nextMode)) return hudConfig.mode;
  return updateHudConfig({ mode: nextMode }, false).mode;
});
ipcMain.handle("hud:get-hud-config", () => hudConfig);
ipcMain.handle("hud:save-hud-config", (_event, patch) => updateHudConfig(patch || {}, false));

let lastInteractive = false;
let lastFocusable = false;

ipcMain.on("hud:set-interactive", (_event, payload) => {
  if (!pillWindow || pillWindow.isDestroyed()) return;
  const interactive = Boolean(payload?.interactive);
  const focusable = Boolean(payload?.focusable);
  if (interactive !== lastInteractive) {
    lastInteractive = interactive;
    if (interactive) {
      pillWindow.setIgnoreMouseEvents(false);
    } else {
      pillWindow.setIgnoreMouseEvents(true, { forward: true });
    }
  }
  if (focusable !== lastFocusable) {
    lastFocusable = focusable;
    if (focusable) {
      pillWindow.setFocusable(true);
      if (process.platform === "darwin") {
        pillWindow.focus();
      }
    } else {
      if (process.platform === "darwin" && pillWindow.isFocused()) {
        pillWindow.blur();
      }
      pillWindow.setFocusable(false);
    }
  }
});

ipcMain.on("hud:move-by", (_event, payload) => {
  if (!pillWindow || pillWindow.isDestroyed()) return;
  const dx = Math.round(Number(payload?.dx || 0));
  const dy = Math.round(Number(payload?.dy || 0));
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return;
  const base = ensureStageInitialized();
  const next = clampStageToWorkArea(base.x + dx, hudConfig.mode === "notch" ? base.y : base.y + dy);
  if (next.x === stagePos.x && next.y === stagePos.y) return;
  stagePos = next;
  pillWindow.setPosition(next.x, next.y, false);
});

ipcMain.on("hud:snap-to-edge", () => {
  if (!pillWindow || pillWindow.isDestroyed()) return;
  const base = ensureStageInitialized();
  const wa = screen.getDisplayMatching({ x: base.x, y: base.y, width: STAGE.width, height: STAGE.height }).workArea;
  if (hudConfig.mode === "notch" || Math.abs(base.y - wa.y) <= 24) {
    stagePos.y = hudConfig.mode === "notch" ? wa.y : wa.y + 6;
  }
  const clamped = clampStageToWorkArea(stagePos.x, stagePos.y);
  stagePos = clamped;
  pillWindow.setPosition(clamped.x, clamped.y, false);
  saveWindowState();
});

ipcMain.on("hud:open-dashboard", () => showDashboardWindow());
ipcMain.handle("hud:copy-pairing-url", () => copyRemotePairingUrl());
ipcMain.on("hud:quit", () => {
  isQuitting = true;
  app.quit();
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showDashboardWindow();
  });

  async function handleSystemResume() {
    await ensureServerRunning();
    configurePillWindowLevel();
    reconcilePillPosition();
    lastPointerKey = "";
    if (pillWindow && !pillWindow.isDestroyed() && pillWindow.webContents.isCrashed()) {
      pillWindow.reload();
    }
  }

  app.whenReady().then(async () => {
    await ensureServerRunning();
    createTray();
    createPillWindow();

    screen.on("display-added", () => reconcilePillPosition());
    screen.on("display-removed", () => reconcilePillPosition());
    screen.on("display-metrics-changed", () => reconcilePillPosition());
    powerMonitor.on("resume", () => { void handleSystemResume(); });
    powerMonitor.on("unlock-screen", () => { void handleSystemResume(); });
  });

  app.on("activate", () => {
    showDashboardWindow();
  });

  app.on("window-all-closed", (e) => {
    e.preventDefault();
  });

  app.on("before-quit", () => {
    isQuitting = true;
    if (pointerTimer) clearInterval(pointerTimer);
    if (serverChild && !serverChild.killed) {
      serverChild.kill();
    }
  });
}
