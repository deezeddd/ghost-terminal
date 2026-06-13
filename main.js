// ghost-term v2 — native macOS floating terminal for Claude Code
const { app, BrowserWindow, ipcMain, globalShortcut, screen, Menu } = require("electron");
const os = require("os");
const path = require("path");
const fs = require("fs");
const { exec } = require("child_process");
const pty = require("node-pty");

let win = null;
let docked = true;
const ptys = new Map(); // id -> pty process
let nextId = 1;

// ── Keybindings: data-driven so they can be viewed and rebound at runtime ──
// Each action has a label (shown in the Shortcuts panel) and a default accelerator
// (Electron accelerator syntax). User overrides are merged from keybindings.json.
const KB_ACTIONS = [
  { id: "toggle",     label: "Toggle terminal (global)", accelerator: "Control+`",   global: true },
  { id: "new-tab",    label: "New terminal tab",         accelerator: "Cmd+Shift+`" },
  { id: "close-tab",  label: "Close tab",                accelerator: "Cmd+W" },
  { id: "next-tab",   label: "Next tab",                 accelerator: "Ctrl+Tab" },
  { id: "prev-tab",   label: "Previous tab",             accelerator: "Ctrl+Shift+Tab" },
  { id: "clear-line", label: "Clear whole input line",   accelerator: "Cmd+Backspace" },
  { id: "clear",      label: "Clear terminal",           accelerator: "Cmd+K" },
  { id: "find",       label: "Find in terminal",         accelerator: "Cmd+F" },
  { id: "zoom-in",    label: "Zoom in",                  accelerator: "Cmd+=" },
  { id: "zoom-out",   label: "Zoom out",                 accelerator: "Cmd+-" },
  { id: "zoom-reset", label: "Reset zoom",               accelerator: "Cmd+0" },
  { id: "shortcuts",  label: "View shortcuts",           accelerator: "Cmd+/" },
];

function kbConfigPath() {
  return path.join(app.getPath("userData"), "keybindings.json");
}

// Current bindings = defaults overlaid with whatever the user saved.
function loadKeybindings() {
  const map = {};
  for (const a of KB_ACTIONS) map[a.id] = a.accelerator;
  try {
    const saved = JSON.parse(fs.readFileSync(kbConfigPath(), "utf8"));
    for (const id of Object.keys(saved)) {
      if (id in map && typeof saved[id] === "string" && saved[id]) map[id] = saved[id];
    }
  } catch { /* no file yet → defaults */ }
  return map;
}

function saveKeybindings(map) {
  try { fs.writeFileSync(kbConfigPath(), JSON.stringify(map, null, 2)); } catch {}
}

let keybindings = {}; // id -> accelerator, populated on app ready

// ── Settings: window/UI state that survives restarts ──
// Persisted to settings.json in userData. Same pattern as keybindings, but for
// values that change as you use the app (size, opacity, font, stick).
const DEFAULT_SETTINGS = { bounds: null, opacity: 1, stickMode: "float", fontSize: 13 };
let settings = { ...DEFAULT_SETTINGS };

function settingsPath() {
  return path.join(app.getPath("userData"), "settings.json");
}
function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(settingsPath(), "utf8")) };
  } catch { return { ...DEFAULT_SETTINGS }; }
}
// Debounced write — resize/move fire rapidly, so we coalesce to one disk write.
let saveTimer = null;
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2)); } catch {}
  }, 300);
}

function dockToCursorScreen() {
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { x, y, width, height } = d.workArea;
  win.setBounds({ x, y, width, height: Math.round(height * 0.4) });
}

// Window "stick" mode — three behaviors:
//   float   → always on top + present on every Space. Stays visible over other
//             apps; the classic HUD overlay.
//   overlay → not always-on-top, but still present on every Space, so it follows
//             you between Spaces and the hotkey summons it instantly. Drops behind
//             other windows when you click away.
//   normal  → behaves like a regular app window: not on top, not on all Spaces,
//             ⌘-Tab-able and shown in Mission Control. Drops to the background on
//             app switch like Terminal.app.
const STICK_MODES = ["float", "overlay", "normal"];
function setStickMode(mode) {
  if (!STICK_MODES.includes(mode)) mode = "float";
  win.setAlwaysOnTop(mode === "float", "screen-saver");
  win.setVisibleOnAllWorkspaces(mode !== "normal", { visibleOnFullScreen: mode !== "normal" });
}

// Summon logic. We can't use isVisible() alone: when stick is OFF the window is
// still "visible" but sitting behind other apps, so a plain visible→hide toggle
// desyncs. Instead: if the window isn't the focused/front app, bring it forward;
// only hide it when it's already focused.
function toggleWindow() {
  if (win.isVisible() && win.isFocused()) {
    win.hide();
    return;
  }
  // Summoning must ALWAYS bring the window to where you're working — the current
  // Space and the screen your cursor is on — regardless of stick mode or where it
  // last sat. That cross-Space, follow-the-cursor summon is the whole point.
  if (docked) {
    dockToCursorScreen();
  } else {
    moveToCursorScreen();   // keep the user's size, just re-home it on this screen
  }
  win.show();
  win.moveTop();                 // above the app that currently has focus
  win.focus();
  app.focus({ steal: true });    // make Wisp the active app even when not always-on-top
}

// Move the window onto the screen the cursor is on, preserving its current size.
// Used when summoning in non-docked mode so it appears where you're working
// instead of staying on whatever Space/screen it was last shown.
function moveToCursorScreen() {
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const wa = d.workArea;
  const b = win.getBounds();
  const w = Math.min(b.width, wa.width);
  const h = Math.min(b.height, wa.height);
  win.setBounds({
    x: Math.round(wa.x + (wa.width - w) / 2),
    y: Math.round(wa.y + Math.min(60, wa.height * 0.1)),
    width: w, height: h,
  });
}

// Safely push a message to the renderer. The shell (PTY) lives in the main
// process and keeps producing data even if the renderer reloads or its frame is
// torn down — sending to a disposed frame throws, so guard AND swallow it.
function sendToRenderer(channel, payload) {
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  if (!wc || wc.isDestroyed() || wc.isCrashed()) return;
  try {
    wc.send(channel, payload);
  } catch {
    /* frame disposed mid-send — renderer is gone; drop the message */
  }
}

// Broadcast the ACTIVE TAB's shell resource usage to the title bar every 2s.
// The renderer tells us which tab is active (activeStatsId); we look up that tab's
// PTY pid and measure it (plus its descendants, e.g. a running `claude`) with `ps`.
// CPU/RAM for an arbitrary pid isn't exposed by Electron, so we shell out to `ps`.
let statsTimer = null;
let activeStatsId = null;   // pty id of the currently-shown tab

// Sum %cpu and RSS (KB) for a pid and all its descendants. macOS `ps` lists every
// process with its parent pid; we walk the tree from the shell down.
function measureProcessTree(rootPid) {
  return new Promise((resolve) => {
    exec("ps -axo pid=,ppid=,%cpu=,rss=", { maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) return resolve(null);
      const byParent = new Map();   // ppid -> [{pid, cpu, rss}]
      const self = new Map();       // pid -> {cpu, rss}
      for (const line of stdout.trim().split("\n")) {
        const m = line.trim().split(/\s+/);
        if (m.length < 4) continue;
        const pid = +m[0], ppid = +m[1], cpu = +m[2], rss = +m[3];
        self.set(pid, { cpu, rss });
        if (!byParent.has(ppid)) byParent.set(ppid, []);
        byParent.get(ppid).push(pid);
      }
      let cpu = 0, rss = 0;
      const stack = [rootPid];
      while (stack.length) {
        const pid = stack.pop();
        const s = self.get(pid);
        if (s) { cpu += s.cpu; rss += s.rss; }
        for (const child of byParent.get(pid) || []) stack.push(child);
      }
      resolve({ cpu, memMB: rss / 1024 });
    });
  });
}

function startStatsBroadcast() {
  const tick = async () => {
    const p = activeStatsId != null ? ptys.get(activeStatsId) : null;
    if (!p) { sendToRenderer("sys:stats", null); return; }
    const stat = await measureProcessTree(p.pid);
    if (!stat) { sendToRenderer("sys:stats", { pid: p.pid, cpu: 0, memMB: 0 }); return; }
    sendToRenderer("sys:stats", {
      pid: p.pid,
      cpu: Math.round(stat.cpu),
      memMB: Math.round(stat.memMB),
    });
  };
  tick();
  statsTimer = setInterval(tick, 2000);
}

// Send a sync message to both the main window and the settings window (if open),
// so a change made in one place is reflected in the other.
function syncBoth(channel, payload) {
  sendToRenderer(channel, payload);
  if (settingsWin && !settingsWin.isDestroyed()) {
    try { settingsWin.webContents.send(channel, payload); } catch {}
  }
}

function spawnPty(id) {
  const shellPath = process.env.SHELL || (os.platform() === "darwin" ? "/bin/zsh" : "/bin/bash");
  const p = pty.spawn(shellPath, ["-l"], {
    name: "xterm-256color",
    cols: 100, rows: 26,
    cwd: process.env.HOME,
    env: process.env,
  });
  p.onData((data) => sendToRenderer("pty:data", { id, data }));
  p.onExit(() => {
    ptys.delete(id);
    sendToRenderer("pty:exit", { id });
  });
  ptys.set(id, p);
  return id;
}

// Settings opens as its own small window so it's never clipped by the terminal's
// size. We reuse the same kb:* IPC handlers, so the settings page works unchanged.
let settingsWin = null;
function openSettingsWindow() {
  if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({
    width: 480, height: 560,
    resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    title: "Settings",
    titleBarStyle: "hidden",
    trafficLightPosition: { x: 12, y: 14 },
    backgroundColor: "#1e1e20",
    parent: win || undefined,    // tie to the main window
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  settingsWin.loadFile("settings.html");
  settingsWin.on("closed", () => { settingsWin = null; });
}

function createWindow() {
  // Use saved bounds if we have them (and they're still on a real screen),
  // otherwise fall back to the default size/position.
  const b = settings.bounds;
  win = new BrowserWindow({
    width: b?.width ?? 760, height: b?.height ?? 440,
    x: b?.x, y: b?.y,
    // Native macOS material — the real frosted glass, not CSS blur
    vibrancy: "hud",
    visualEffectState: "active",
    backgroundColor: "#00000000",
    transparent: true,
    titleBarStyle: "hidden",                  // native traffic lights, no title bar
    trafficLightPosition: { x: 12, y: 11 },
    hasShadow: true,
    resizable: true,
    fullscreenable: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });

  setStickMode(settings.stickMode);            // restore window-stick mode (owns all-Spaces + always-on-top)
  win.setOpacity(Math.min(1, Math.max(0.25, settings.opacity)));
  docked = !settings.bounds;                   // if we restored a position, don't re-snap on first show

  win.loadFile("index.html");
  win.once("ready-to-show", () => { if (docked) dockToCursorScreen(); });
  win.webContents.once("did-finish-load", () => {
    startStatsBroadcast();
    // Hand the renderer the saved UI prefs it owns (font size, control values).
    sendToRenderer("settings:init", { fontSize: settings.fontSize, opacity: settings.opacity, stickMode: settings.stickMode });
  });

  // Persist window geometry as the user moves/resizes (debounced).
  const rememberBounds = () => { settings.bounds = win.getBounds(); saveSettings(); };
  win.on("resize", rememberBounds);
  win.on("move", rememberBounds);

  // ---- renderer <-> pty plumbing (multi-tab) ----
  ipcMain.handle("pty:create", () => spawnPty(nextId++));
  ipcMain.on("pty:input", (_e, { id, data }) => ptys.get(id)?.write(data));
  ipcMain.on("pty:resize", (_e, { id, cols, rows }) => ptys.get(id)?.resize(cols, rows));
  ipcMain.on("pty:kill", (_e, { id }) => { ptys.get(id)?.kill(); ptys.delete(id); });
  ipcMain.on("win:opacity", (_e, v) => {
    const o = Math.min(1, Math.max(0.25, v));
    win.setOpacity(o);
    settings.opacity = o; saveSettings();
    syncBoth("win:syncOpacity", o);   // mirror to the toolbar / settings window
  });
  ipcMain.on("win:stickMode", (_e, mode) => {
    setStickMode(mode); settings.stickMode = mode; saveSettings();
    syncBoth("win:syncMode", mode);
  });
  ipcMain.on("ui:fontSize", (_e, px) => { settings.fontSize = px; saveSettings(); });
  // Renderer reports which tab is showing so stats track the active shell.
  ipcMain.on("ui:activeTab", (_e, id) => { activeStatsId = id; });
  ipcMain.on("ui:openSettings", openSettingsWindow);
  // Settings window asks for current window prefs (stick mode, opacity).
  ipcMain.handle("settings:get", () => ({ stickMode: settings.stickMode, opacity: settings.opacity }));
}

// Build the app menu + global shortcuts from the current keybindings. Re-run this
// whenever bindings change so a rebind takes effect immediately. The menu is
// required on macOS for Cmd accelerators to fire in a frameless window; each item
// forwards a "kb" action id to the renderer, which performs the action.
function applyKeybindings() {
  const accel = (id) => keybindings[id];
  const sendKey = (cmd) => () => win?.webContents.send("kb", cmd);

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "Wisp", submenu: [{ role: "quit" }] },
    { label: "Shell", submenu: [
      { label: "New Terminal",   accelerator: accel("new-tab"),    click: sendKey("new-tab") },
      { label: "Close Terminal", accelerator: accel("close-tab"),  click: sendKey("close-tab") },
      { label: "Next Terminal",  accelerator: accel("next-tab"),   click: sendKey("next-tab") },
      { label: "Previous Terminal", accelerator: accel("prev-tab"), click: sendKey("prev-tab") },
    ]},
    { label: "Edit", submenu: [
      { role: "copy" }, { role: "paste" }, { role: "selectAll" },
      { type: "separator" },
      { label: "Clear Line",     accelerator: accel("clear-line"), click: sendKey("clear-line") },
      { label: "Clear Terminal", accelerator: accel("clear"),      click: sendKey("clear") },
      { label: "Find",           accelerator: accel("find"),       click: sendKey("find") },
    ]},
    { label: "View", submenu: [
      { label: "Zoom In",    accelerator: accel("zoom-in"),    click: sendKey("zoom-in") },
      { label: "Zoom Out",   accelerator: accel("zoom-out"),   click: sendKey("zoom-out") },
      { label: "Reset Zoom", accelerator: accel("zoom-reset"), click: sendKey("zoom-reset") },
      { type: "separator" },
      { label: "Settings & Shortcuts", accelerator: accel("shortcuts"), click: openSettingsWindow },
    ]},
  ]));

  // Global shortcut (works from any app). Re-register cleanly each time.
  globalShortcut.unregisterAll();
  try { globalShortcut.register(accel("toggle"), toggleWindow); } catch {}
  globalShortcut.register("Alt+Space", toggleWindow); // fixed backup toggle
}

app.whenReady().then(() => {
  settings = loadSettings();
  keybindings = loadKeybindings();
  applyKeybindings();
  createWindow();
});

// Renderer asks for the current bindings to render the Shortcuts panel.
// Returns each action with its label + current accelerator.
ipcMain.handle("kb:list", () =>
  KB_ACTIONS.map((a) => ({ id: a.id, label: a.label, accelerator: keybindings[a.id] }))
);

// Renderer saved a rebind: { id, accelerator }. Persist, reapply, return the
// fresh list so the panel updates. Sending an empty/missing accelerator resets
// that action to its default.
ipcMain.handle("kb:set", (_e, { id, accelerator }) => {
  const def = KB_ACTIONS.find((a) => a.id === id);
  if (!def) return null;
  keybindings[id] = accelerator || def.accelerator;
  saveKeybindings(keybindings);
  applyKeybindings();
  return KB_ACTIONS.map((a) => ({ id: a.id, label: a.label, accelerator: keybindings[a.id] }));
});

// Reset every binding to defaults.
ipcMain.handle("kb:reset", () => {
  keybindings = {};
  for (const a of KB_ACTIONS) keybindings[a.id] = a.accelerator;
  saveKeybindings(keybindings);
  applyKeybindings();
  return KB_ACTIONS.map((a) => ({ id: a.id, label: a.label, accelerator: keybindings[a.id] }));
});

app.on("will-quit", () => { globalShortcut.unregisterAll(); clearInterval(statsTimer); ptys.forEach((p) => p.kill()); });
app.on("window-all-closed", () => app.quit());
