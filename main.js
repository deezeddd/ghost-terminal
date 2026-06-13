// ghost-term v2 — native macOS floating terminal for Claude Code
const { app, BrowserWindow, ipcMain, globalShortcut, screen, Menu } = require("electron");
const os = require("os");
const pty = require("node-pty");

let win = null;
let docked = true;
const ptys = new Map(); // id -> pty process
let nextId = 1;

function dockToCursorScreen() {
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { x, y, width, height } = d.workArea;
  win.setBounds({ x, y, width, height: Math.round(height * 0.4) });
}

function toggleWindow() {
  if (win.isVisible()) {
    win.hide();
  } else {
    if (docked) dockToCursorScreen();
    win.show();
    win.focus();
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
  p.onData((data) => {
    if (win && !win.isDestroyed()) win.webContents.send("pty:data", { id, data });
  });
  p.onExit(() => {
    ptys.delete(id);
    if (win && !win.isDestroyed()) win.webContents.send("pty:exit", { id });
  });
  ptys.set(id, p);
  return id;
}

function createWindow() {
  win = new BrowserWindow({
    width: 760, height: 440, x: 80, y: 60,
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

  win.setAlwaysOnTop(true, "screen-saver");                       // float over everything
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); // every Space

  win.loadFile("index.html");
  win.once("ready-to-show", () => { if (docked) dockToCursorScreen(); });

  // ---- renderer <-> pty plumbing (multi-tab) ----
  ipcMain.handle("pty:create", () => spawnPty(nextId++));
  ipcMain.on("pty:input", (_e, { id, data }) => ptys.get(id)?.write(data));
  ipcMain.on("pty:resize", (_e, { id, cols, rows }) => ptys.get(id)?.resize(cols, rows));
  ipcMain.on("pty:kill", (_e, { id }) => { ptys.get(id)?.kill(); ptys.delete(id); });
  ipcMain.on("win:opacity", (_e, v) => win.setOpacity(Math.min(1, Math.max(0.25, v))));
  ipcMain.on("win:dock", (_e, on) => { docked = on; if (on) dockToCursorScreen(); });

  // Antigravity / VS Code style: Ctrl+` toggles the terminal — globally, from any app
  globalShortcut.register("Control+`", toggleWindow);
  globalShortcut.register("Alt+Space", toggleWindow); // kept as a backup toggle
}

app.whenReady().then(() => {
  // App menu: required on macOS for Cmd shortcuts to work in a frameless window.
  // Accelerators mirror Antigravity's terminal keybindings.
  const sendKey = (cmd) => () => win?.webContents.send("kb", cmd);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "ghost-term", submenu: [{ role: "quit" }] },
    { label: "Shell", submenu: [
      { label: "New Terminal",   accelerator: "Cmd+Shift+`", click: sendKey("new-tab") },
      { label: "Close Terminal", accelerator: "Cmd+W",       click: sendKey("close-tab") },
      { label: "Next Terminal",  accelerator: "Ctrl+Tab",    click: sendKey("next-tab") },
    ]},
    { label: "Edit", submenu: [
      { role: "copy" }, { role: "paste" }, { role: "selectAll" },
      { type: "separator" },
      { label: "Clear Terminal", accelerator: "Cmd+K", click: sendKey("clear") },
      { label: "Find",           accelerator: "Cmd+F", click: sendKey("find") },
    ]},
    { label: "View", submenu: [
      { label: "Zoom In",    accelerator: "Cmd+=", click: sendKey("zoom-in") },
      { label: "Zoom Out",   accelerator: "Cmd+-", click: sendKey("zoom-out") },
      { label: "Reset Zoom", accelerator: "Cmd+0", click: sendKey("zoom-reset") },
    ]},
  ]));
  createWindow();
});

app.on("will-quit", () => { globalShortcut.unregisterAll(); ptys.forEach((p) => p.kill()); });
app.on("window-all-closed", () => app.quit());
