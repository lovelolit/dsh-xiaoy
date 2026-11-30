// 小Y 星空播放器 —— 无边框置顶悬浮框（用 DSH 自带的 electron 跑）
const { app, BrowserWindow, screen, ipcMain } = require("electron");
const fs = require("fs");
const path = require("path");

const URL_PAGE = process.env.PLAYER_URL || "http://127.0.0.1:8770/";
const RUNTIME = process.env.PLAYER_RUNTIME || path.join(__dirname, "..", "..", "runtime");
const PANEL_FILE = process.env.PLAYER_PANEL_FILE || path.join(RUNTIME, "ui-panel.txt");
const SIZES = { none: 380, dialog: 540, settings: 600 };  // settings 正好五行的设置卡
const HEAD_H = 140;   // 人物占的高度：关掉人物时窗口往上收这么多（顶上留 8px）
const W = 640;
const HIDDEN = process.env.PLAYER_HIDDEN === "1";
const LOG = process.env.PLAYER_LOG || path.join(RUNTIME, "player-shell.log");
function log(m) { try { fs.appendFileSync(LOG, new Date().toISOString() + " " + m + "\n"); } catch (e) {} }
const SCALE = { l: 1.0, m: 0.78, s: 0.60 };   // 大 / 中 / 小三档，整套等比缩

let win = null;
let lastPanel = null;
let lastHit = null;
let hidden = false;   // 藏起来时，改尺寸/重载不许把窗口又露出来

// 对话框 / 设置不再是主窗的一部分：主窗永远只放「人物 + 播放器 + 箭头」，
// 点开哪一块就另开一扇贴在它下面的小窗（用户 2026-11-28：屏幕小的时候
// 主窗往上长会跑出屏幕，所以改成不占位置、不受窗口区域影响）。
let panelWin = null;
let panelPane = "none";
let panelSize = "";
let panelManual = false;   // 用户把面板手动拖开过，就别再自动拽回去
let lastMainKey = null;

// 光标在窗口里时，问渲染进程"这一点是不是落在人物/胶囊/箭头/抽屉上"，
// 是就吃鼠标，不是就穿透。轮询而不是靠 forwarded mousemove，透明窗更稳。
function pollHit() {
  if (!win || win.isDestroyed() || !win.isVisible()) return;
  const p = screen.getCursorScreenPoint();
  const b = win.getBounds();
  const inside = p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
  if (!inside) {
    if (lastHit !== false) { lastHit = false; win.setIgnoreMouseEvents(true, { forward: true }); }
    return;
  }
  // 设置/对话框展开时，整个窗口都要挡手，免得点到背后的东西
  const pane = String(lastPanel || "none").split("|")[0];
  if (pane === "dialog" || pane === "settings") {
    if (lastHit !== true) { lastHit = true; win.setIgnoreMouseEvents(false); log("poll force-on pane=" + pane); }
    return;
  }
  win.webContents.send("shell:probe", { x: p.x - b.x, y: p.y - b.y });
}
setInterval(pollHit, 80);

// 第一次开窗：贴右下角；之后改大小：把右下角钉住，位置不动（窗口可以拖走）
function place(h, k, first) {
  const area = screen.getPrimaryDisplay().workArea;
  const w = Math.round(W * k);
  const hh = Math.round(h * k);
  const b = win.getBounds();
  win.setContentSize(w, hh);
  const nb = win.getBounds();
  let nx, ny;
  if (first) {
    nx = Math.round(area.x + area.width - nb.width - 36);
    ny = Math.round(area.y + area.height - nb.height - 52);
  } else {
    nx = Math.round(b.x + b.width - nb.width);
    ny = Math.round(b.y + b.height - nb.height);
  }
  // 永远别把自己推到屏幕外（多屏/任务栏高度不同时会算歪）
  nx = Math.max(area.x + 4, Math.min(nx, area.x + area.width - nb.width - 4));
  ny = Math.max(area.y + 4, Math.min(ny, area.y + area.height - nb.height - 4));
  win.setPosition(nx, ny);
}

// 面板小窗：按 URL 里 only=dialog|settings 让页面只画那一块，高度量完再定尺寸
function ensurePanelWin() {
  if (panelWin && !panelWin.isDestroyed()) return panelWin;
  panelWin = new BrowserWindow({
    width: W,
    height: 300,
    frame: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    transparent: true,
    show: false,
    backgroundColor: "#00000000",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.js"),
    },
  });
  panelWin.setAlwaysOnTop(true, "screen-saver");
  panelWin.on("moved", () => { panelManual = true; log("panel moved manual " + JSON.stringify(panelWin.getBounds())); });
  panelWin.on("closed", () => { panelWin = null; panelPane = "none"; panelSize = ""; panelManual = false; });
  return panelWin;
}

function panelHide() {
  if (panelWin && !panelWin.isDestroyed()) panelWin.hide();
}

// 用户 2026-11-30 定：面板**固定在播放器下面**，被屏幕边挡掉也不要自己翻上去，
// 播放器永远不动；挡到了他们自己把面板拖开就行（所以面板窗 movable:true）。
function panelPlace(w, h) {
  if (!panelWin || panelWin.isDestroyed() || !win || win.isDestroyed()) return;
  const b = win.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  const pw = Math.round(w), ph = Math.round(h);
  const x = Math.max(area.x + 4, Math.min(Math.round(b.x + b.width - pw), area.x + area.width - pw - 4));
  const y = Math.round(b.y + b.height - 2);
  panelWin.setBounds({ x, y, width: pw, height: ph });
}

// 面板窗尺寸固定（用户 2026-11-30：边框大小固定成「大约三条设置」，不要一次全展开）。
// 内容超出就在卡片内部滚动，窗口本身不跟着长。
const PANEL_H = { dialog: 232, settings: 208 };

function panelShow(pane, size) {
  const w = ensurePanelWin();
  const k = SCALE[size] || 1.0;
  panelSize = size;
  panelManual = false;   // 每次点开都重新贴回播放器下面
  const url = URL_PAGE + (URL_PAGE.indexOf("?") >= 0 ? "&" : "?")
    + "only=" + pane + "&k=" + size + "&v=" + Date.now();
  const done = () => {
    if (!panelWin || panelWin.isDestroyed()) return;
    setTimeout(() => {
      if (!panelWin || panelWin.isDestroyed()) return;
      const hh = PANEL_H[pane] || 240;
      panelPlace(W * k, hh * k);
      if (!hidden) panelWin.showInactive();
      log("panel " + pane + " size=" + size + " h=" + hh + " " + JSON.stringify(panelWin.getBounds()));
    }, 260);
  };
  w.webContents.removeAllListeners("did-finish-load");
  w.webContents.once("did-finish-load", done);
  w.loadURL(url);
}

function watch() {
  if (hidden && win && !win.isDestroyed() && win.isVisible()) win.hide();
  let panel = "none", size = "l", head = true;
  try {
    const raw = fs.readFileSync(PANEL_FILE, "utf8").trim();
    const [p, k, hd] = raw.split("|");
    if (p && SIZES[p]) panel = p;
    if (k && SCALE[k]) size = k;
    head = hd !== "0";
  } catch (e) {}
  try {
    fs.writeFileSync(path.join(RUNTIME, "shell-state.txt"),
      "panel=" + panel + " size=" + size + " head=" + head + " last=" + lastPanel + " t=" + Date.now());
  } catch (e) {}
  // 主窗只为「人物开关 / 大小档」改高度，面板不再动它
  const mainKey = size + "|" + (head ? 1 : 0);
  if (mainKey !== lastMainKey) {
    const first = lastMainKey === null;
    lastMainKey = mainKey;
    log("main size=" + size + " head=" + head + " first=" + first);
    place(SIZES.none - (head ? 0 : HEAD_H), SCALE[size], first);
    log("after " + JSON.stringify(win.getBounds()) + " visible=" + win.isVisible());
    if (win && !win.isDestroyed()) {
      win.webContents.reloadIgnoringCache();
      if (!hidden) win.showInactive();
    }
  }
  lastPanel = panel + "|" + size + "|" + (head ? 1 : 0);
  if (panel !== panelPane || (panel !== "none" && size !== panelSize)) {
    panelPane = panel;
    if (panel === "none") panelHide(); else panelShow(panel, size);
  }
  if (hidden) panelHide();
  // 播放器被拖走时，面板小窗跟着走（用户自己拖开过就不再拽回来）
  if (!panelManual && panelWin && !panelWin.isDestroyed() && panelWin.isVisible() && win && !win.isDestroyed()) {
    const b = win.getBounds(), pb = panelWin.getBounds();
    if (pb.y !== b.y + b.height - 2 || pb.x !== b.x + b.width - pb.width) panelPlace(pb.width, pb.height);
  }
}

app.commandLine.appendSwitch("disable-features", "Translate");
app.whenReady().then(() => {
  win = new BrowserWindow({
    width: W,
    height: SIZES.none,
    title: "小Y · 星空播放器",
    frame: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    transparent: true,
    backgroundColor: "#00000000",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: require("path").join(__dirname, "preload.js"),
    },
  });
  win.setAlwaysOnTop(true, "screen-saver");
  win.loadURL(URL_PAGE + (URL_PAGE.indexOf('?') >= 0 ? '&' : '?') + 'only=main&v=' + Date.now());
  win.webContents.on("page-title-updated", (e, t) => { e.preventDefault(); win.setTitle("小Y · 星空播放器"); });
  win.once("ready-to-show", () => {
    try { if (process.send) process.send({ type: "ready" }); } catch (e) {}
    if (HIDDEN) { win.hide(); log("start hidden"); }
    log("ready " + JSON.stringify(win.getBounds())); place(SIZES.none, 1.0, true); lastPanel = "none|l|1"; });
  setInterval(watch, 250);
});

// 由插件宿主直接管：show / hide，不重启进程也就不闪窗
process.on("message", (m) => {
  if (!m || typeof m !== "object") return;
  if (!win || win.isDestroyed()) return;
  if (m.type === "show") {
    hidden = false;
    win.showInactive();
    if (panelPane !== "none") panelShow(panelPane, panelSize || "l");
    log("show");
  } else if (m.type === "hide") {
    hidden = true;
    win.hide();
    panelHide();
    log("hide");
  } else if (m.type === "panel" && m.panel) {
    try { fs.writeFileSync(PANEL_FILE, String(m.panel)); } catch (e) {}
  }
});

ipcMain.on("shell:hit", (ev, on) => {
  if (!win || win.isDestroyed()) return;
  // 设置/对话框展开时整窗挡手：渲染进程说"这一点是空白"也不许穿透
  const pane = String(lastPanel || "none").split("|")[0];
  if (pane === "dialog" || pane === "settings") on = true;
  if (on !== lastHit) {
    lastHit = on;
    win.setIgnoreMouseEvents(!on, { forward: true });
  }
});

ipcMain.on("shell:interactive", (ev, v) => {
  if (!win || win.isDestroyed()) return;
  // 设置/对话框展开时整窗挡手（页面算出来的"空白"也覆盖掉）
  const pane = String(lastPanel || "none").split("|")[0];
  if (pane === "dialog" || pane === "settings") v = true;
  log("hit in=" + v + " pane=" + pane + " last=" + lastHit);
  if (v !== lastHit) { lastHit = v; }
  // 透明的地方让鼠标穿过去；forward:true 保证页面还能收到 mousemove 做命中判断
  win.setIgnoreMouseEvents(!v, { forward: true });
});

ipcMain.on("shell:drag", (ev, dx, dy) => {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  win.setPosition(Math.round(b.x + (dx || 0)), Math.round(b.y + (dy || 0)));
});

ipcMain.on("shell:move", (ev, x, y) => {
  if (!win || win.isDestroyed()) return;
  if (typeof x === "number" && typeof y === "number") win.setPosition(Math.round(x), Math.round(y));
});

app.on("window-all-closed", () => app.quit());


