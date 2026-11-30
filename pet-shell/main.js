// 小Y 桌宠窗口（Electron 主进程）
// 由 @local/xiaoy 宿主插件 fork 起来，通过 IPC 收状态与命令；不自己读配置文件。
const { app, BrowserWindow, ipcMain, Menu, screen, Tray, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');

const RUNTIME = path.join(__dirname, '..', 'runtime');
const LOG = process.env.PET_LOG || path.join(RUNTIME, 'pet-shell.log');
function logLine() {
  try {
    const tick = new Date().toISOString();
    const args = [...arguments].map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    fs.appendFileSync(LOG, tick + ' ' + args + '\n');
  } catch (e) {}
}
process.on('uncaughtException', (e) => logLine('uncaught', (e && e.stack) || String(e)));
process.on('unhandledRejection', (e) => logLine('reject', String(e)));

const ANIM_DIR = process.env.PET_ANIM_DIR || path.join(__dirname, '..', 'pet', 'anim');
const MEME_DIR = process.env.PET_MEME_DIR || path.join(__dirname, '..', 'pet', 'memes');
const WIN = { w: 0, h: 0 };
let win = null;
let menuOpen = false;
let state = {
  size: 360,
  weights: { idle: 10, turn: 5, move: 0 },
  fixed: false,
  whisper: true,
  voice: true,
  voiceName: 'zh-CN-XiaoyiNeural',
  game: false,
  pos: null,
};
let ignoreMouse = false;
let lastHit = null; // 上一次命中判定，避免每 90ms 反复调 setIgnoreMouseEvents
let idleTimer = null;
let walkTimer = null;
let busy = false;
let dragging = false;
let busyTimer = null;

// ---------------- 素材 ----------------
function animFile(name) {
  const f = path.join(ANIM_DIR, name + '.webm');
  return fs.existsSync(f) ? f : null;
}

// 藏起来不露出的动作：蹲下弹起（和被拖拽是同一段素材）、被拖拽（只在她被拖的时候播，
// 不进动作清单/右键菜单）、东张西望左右（用户 2026-11-30 要去掉这两个）
const HIDDEN_ANIMS = ['小Y-蹲下弹起', '小Y-被拖拽', '小Y-东张西望-右', '小Y-东张西望-左'];

function listAnims() {
  try {
    return fs
      .readdirSync(ANIM_DIR)
      .filter((f) => f.endsWith('.webm'))
      .map((f) => f.replace(/\.webm$/, ''))
      .filter((n) => !HIDDEN_ANIMS.includes(n));
  } catch {
    return [];
  }
}

const ALL = () => listAnims();

function memeManifest() {
  try {
    return JSON.parse(fs.readFileSync(path.join(MEME_DIR, 'manifest.json'), 'utf8'));
  } catch {
    return {};
  }
}

function memePath(name) {
  return path.join(MEME_DIR, name);
}

function sendSticker(name) {
  const file = memePath(name);
  if (!fs.existsSync(file)) return;
  logLine("sticker " + name);
  // 带个时间戳，换过的图片不会被渲染层的缓存留着（黑底那批就被缓存过一次）
  send({ type: 'sticker', file: 'file:///' + encodeURI(file.replace(/\\/g, '/')) + '?v=' + Date.now() });
}

/** 按标签挑一张表情包：七成用小Y自己那套，三成用官方那套。 */
function memeByLabels(spec) {
  const own = (spec && Array.isArray(spec.own)) ? spec.own.map(String).filter(Boolean) : [];
  const other = (spec && Array.isArray(spec.other)) ? spec.other.map(String).filter(Boolean)
    : (Array.isArray(spec) ? spec.map(String).filter(Boolean) : []);
  const m = memeManifest();
  const poolOf = (setName, labels) => {
    const out = [];
    for (const it of (m[setName] || [])) {
      const label = String((it && it.label) || '');
      if (!label) continue;
      if (!labels.length || labels.some((w) => label.includes(w))) out.push(it);
    }
    return out;
  };
  const pick = (arr) => (arr.length ? arr[Math.floor(Math.random() * arr.length)] : null);
  if (Math.random() < 0.7) {
    // 她要说的这个情绪，自己那套里没有对应图，就先退到自己那套随机，再退官方
    return pick(poolOf('小Y', own)) || pick(poolOf('小Y', [])) || pick(poolOf('官方表情包', other));
  }
  return pick(poolOf('官方表情包', other)) || pick(poolOf('官方表情包', [])) || pick(poolOf('小Y', own));
}

function randomMeme() {
  const m = memeManifest();
  // 七成从小Y 自己那套里挑
  const primary = (Math.random() < 0.7 && (m['小Y'] || []).length) ? '小Y' : '官方表情包';
  const groups = m[primary] ? [primary] : Object.keys(m);
  if (!groups.length) return null;
  const g = groups[Math.floor(Math.random() * groups.length)];
  const list = m[g] || [];
  if (!list.length) return null;
  return list[Math.floor(Math.random() * list.length)];
}
const pickOne = (arr) => arr[Math.floor(Math.random() * arr.length)];

// 动作分组（搬自旧桌宠的 categories，只保留小Y 自己的动作）
function groups() {
  const all = ALL();
  const has = (n) => all.includes(n);
  const mini = ['小Y-长哈欠', '小Y-东张西望-右', '小Y-东张西望-左'].filter(has);
  const play = ['小Y-挥手', '小Y-跳着挥手'].filter(has);
  const cute = ['小Y-傲娇', '小Y-开心害羞'].filter(has);
  const walk = all.filter((n) => n.startsWith('小Y-走路'));
  const idle = all.filter((n) => n.startsWith('小Y-待机'));
  const drag = all.filter((n) => n.includes('被拖拽'));
  return { all, idle, mini, play, cute, walk, drag };
}

// ---------------- 窗口尺寸/位置 ----------------
function windowSize() {
  const s = Math.max(160, Math.min(640, Number(state.size) || 360));
  // 视频是 640x360（16:9），顶上一截留给气泡
  return { w: s, h: Math.round((s * 9) / 16) + 88 };
}

function placeDefault() {
  const d = screen.getPrimaryDisplay().workArea;
  const { w, h } = WIN;
  return { x: d.x + d.width - w - 16, y: d.y + d.height - h - 8 };
}

function loadPage() {
  // 加 ?v= 时间戳，避开 Chromium 对 file:// 脚本的缓存（改 pet.js 不生效就坏在这里）
  const url = require('url').pathToFileURL(path.join(__dirname, 'pet.html')).href + '?v=' + Date.now();
  win.loadURL(url).catch((e) => logLine('load-fail', String(e && e.message)));
}

function applySize() {
  const { w, h } = windowSize();
  WIN.w = w;
  WIN.h = h;
  if (!win) return;
  const b = win.getBounds();
  // 改大小的时候把右下角钉住
  const nx = Math.round(b.x + (b.width - w));
  const ny = Math.round(b.y + (b.height - h));
  win.setBounds({ x: nx, y: ny, width: w, height: h });
}

// ---------------- 发消息给页面 ----------------
function animDirUrl() {
  return 'file:///' + encodeURI(ANIM_DIR.replace(/\\/g, '/'));
}

function fileUrl(name) {
  const f = animFile(name);
  return f ? 'file:///' + encodeURI(f.replace(/\\/g, '/')) : null;
}

function send(m) {
  try {
    if (win && win.webContents && !win.webContents.isDestroyed()) win.webContents.send('host:msg', m);
  } catch (e) {}
}

function pushAnims() {
  const payload = { anims: listAnims(), groups: groups(), dir: animDirUrl() };
  try {
    if (win && win.webContents && !win.webContents.isDestroyed()) win.webContents.send('host:anims', payload);
  } catch (e) {}
}

function play(name, opts) {
  const o = typeof opts === 'boolean' ? { loop: opts } : opts || {};
  if (!animFile(name)) return;
  send({ type: 'play', name, file: fileUrl(name), loop: !!o.loop, rate: Number(o.rate) || 1 });
}

function say(text, anim, hold) {
  send({ type: 'say', text: String(text || ''), anim: anim || '', hold: !!hold });
}

function busyOn(ms) {
  busy = true;
  if (busyTimer) clearTimeout(busyTimer);
  busyTimer = setTimeout(() => {
    busy = false;
  }, Math.max(600, Number(ms) || 2200));
}

// ---------------- 待机 / 走动 ----------------
function stopIdle() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (walkTimer) {
    clearTimeout(walkTimer);
    walkTimer = null;
  }
}

function startIdle() {
  stopIdle();
  const w = state.weights || {};
  const total = Math.max(1, (Number(w.idle) || 0) + (Number(w.turn) || 0) + (Number(w.move) || 0));
  const tick = () => {
    idleTimer = setTimeout(() => {
      if (!win || !win.isVisible() || dragging || busy) {
        tick();
        return;
      }
      const r = Math.random() * total;
      if (false) walk(); // 2026-11-25 用户要求：先固定位置，不走动
      else if (r < (Number(w.move) || 0) + (Number(w.turn) || 0)) {
        const g = groups();
        const one = g.mini.length ? pickOne(g.mini) : null;
        if (one) {
          play(one, { loop: false });
          busyOn(3600);
        }
      }
      tick();
    }, 5200 + Math.round(Math.random() * 6200));
  };
  tick();
}

// 走路整段时长（rate=1 时的秒数），用来算前奏/移动/收步的比例
const WALK_DUR = { '小Y-走路-朝左': 10.75, '小Y-走路-朝右': 13.92 };

function walk() {
  if (!win || dragging || busy || state.fixed) return;
  const g = groups();
  if (!g.walk.length) return;
  const dir = Math.random() < 0.5 ? -1 : 1;
  const name = dir < 0 ? '小Y-走路-朝左' : '小Y-走路-朝右';
  if (!animFile(name)) return;
  const b = win.getBounds();
  const wa = screen.getDisplayNearestPoint({ x: b.x + Math.round(b.width / 2), y: b.y }).workArea;
  const rate = 1.35;
  const total = ((WALK_DUR[name] || 10.75) / rate) * 1000;
  const INTRO = 1000;   // 前奏：1 秒内原地起势，不挪位置
  const TAIL = 900;     // 收步：到了位置继续播，等这段动画走完
  const moveMs = Math.max(1200, total - INTRO - TAIL);
  const dist = (150 + Math.round(Math.random() * 90)) * dir;
  const tx = Math.max(wa.x + 8, Math.min(b.x + dist, wa.x + wa.width - b.width - 8));
  busy = true;
  play(name, { loop: true, rate });
  const t0 = Date.now();
  walkTimer = setInterval(() => {
    const el = Date.now() - t0;
    const p = Math.min(1, Math.max(0, (el - INTRO) / moveMs));
    if (p > 0) {
      const e = 0.5 - 0.5 * Math.cos(Math.PI * p);
      win.setPosition(Math.round(b.x + (tx - b.x) * e), b.y);
    }
    if (el >= INTRO + moveMs + TAIL) {
      clearInterval(walkTimer);
      walkTimer = null;
      const idleName = g.idle[0] || '小Y-待机';
      play(idleName, { loop: true });
      busy = false;
    }
  }, 33);
}

function dragAnim(name) {
  stopIdle();
  dragging = !!name;
  if (name) {
    play(name, { loop: true });
  } else {
    const g = groups();
    play(g.idle[0] || '小Y-待机', { loop: true });
    busy = false;
    startIdle();
  }
}

// ---------------- 鼠标穿透 ----------------
const HIT = { x0: 0.16, x1: 0.84, y0: 0.04, y1: 1.0 };
function startHitTest() {
  setInterval(() => {
    if (!win || win.isDestroyed()) return;
    if (menuOpen || dragging) return;
    const pt = screen.getCursorScreenPoint();
    const b = win.getBounds();
    const inside =
      pt.x >= b.x + b.width * HIT.x0 &&
      pt.x <= b.x + b.width * HIT.x1 &&
      pt.y >= b.y + b.height * HIT.y0 &&
      pt.y <= b.y + b.height * HIT.y1;
    if (inside === lastHit) return;
    lastHit = inside;
    try {
      win.setIgnoreMouseEvents(!inside, { forward: true });
      ignoreMouse = !inside;
    } catch (e) {}
  }, 90);
}

// ---------------- 右键菜单 ----------------
function showMenu() {
  if (!win) return;
  const g = groups();
  const mm = memeManifest();
  const memeGroups = Object.keys(mm).map((gr) => ({
    label: gr,
    submenu: (mm[gr] || []).map((it) => ({ label: it.label, click: () => sendSticker(it.file) })),
  }));
  const actionItems = [
    ...g.idle.map((n) => ({ label: n.replace('小Y-', ''), click: () => { play(n, { loop: true }); } })),
    ...g.mini.map((n) => ({ label: n.replace('小Y-', ''), click: () => { play(n); busyOn(3200); } })),
    ...g.play.map((n) => ({ label: n.replace('小Y-', ''), click: () => { play(n); busyOn(3600); } })),
    ...g.cute.map((n) => ({ label: n.replace('小Y-', ''), click: () => { play(n); busyOn(3000); } })),
    // 走路动作已下线（2026-11-25 用户要求固定位置）
    ...g.drag.map((n) => ({ label: n.replace('小Y-', ''), click: () => { play(n, { loop: true }); } })),
  ];
  const sizeItems = [280, 360, 440].map((s) => ({
    label: String(s),
    type: 'radio',
    checked: Number(state.size) === s,
    click: () => toHost({ action: 'size', size: s }),
  }));
  const walkRate = (m) => ({
    label: m === 0 ? '不走动' : m <= 5 ? '偶尔' : '常走动',
    type: 'radio',
    checked: Number(state.weights && state.weights.move) === m,
    click: () => toHost({ action: 'weights', weights: { ...(state.weights || {}), move: m } }),
  });
  const template = [
    { label: '说句话', click: () => toHost({ action: 'talk' }) },
    { label: '看一眼屏幕', click: () => toHost({ action: 'look' }) },
    { label: '今天用了多少（用量）', click: () => toHost({ action: 'balance' }) },
    {
      label: '表情包',
      submenu: [
        { label: '随机来一张', click: () => { const it = randomMeme(); if (it) sendSticker(it.file); } },
        { type: 'separator' },
        ...memeGroups,
      ],
    },
    { label: '随便做个动作', click: () => { const one = pickOne([...g.cute, ...g.mini, ...g.play]); if (one) { play(one); busyOn(3200); } } },
    { label: '动作', submenu: actionItems.length ? actionItems : [{ label: '（没有动作文件）', enabled: false }] },
    { label: '大小', submenu: sizeItems },
    {
      label: '位置',
      submenu: [
        { label: '回右下角', click: () => toHost({ action: 'place' }) },
        {
          label: '钉住不动',
          type: 'checkbox',
          checked: !!state.fixed,
          click: (mi) => toHost({ action: 'fixed', on: mi.checked }),
        },
      ],
    },
    { label: '自己走动（暂缓）', enabled: false },
    {
      label: '碎碎念',
      type: 'checkbox',
      checked: !!(state.whisper && state.whisper.on),
      click: (mi) => toHost({ action: 'whisper', on: mi.checked }),
    },
    {
      label: '碎碎念间隔',
      submenu: [10, 20, 30, 60].map((m) => ({
        label: String(m) + ' 分钟',
        type: 'radio',
        checked: Number(state.whisper && state.whisper.everyMin) === m,
        click: () => toHost({ action: 'whisperEvery', min: m }),
      })),
    },
    {
      label: '说话出声',
      type: 'checkbox',
      checked: state.voice !== false,
      click: (mi) => toHost({ action: 'voice', on: mi.checked }),
    },
    { label: '去设置里改（DSH设置→插件→小Y）', click: () => toHost({ action: 'settings' }) },
    { label: '关于小Y 0.1.0', click: () => toHost({ action: 'about' }) },
    {
      label: '游戏模式',
      type: 'checkbox',
      checked: !!state.game,
      click: (mi) => toHost({ action: 'game', on: mi.checked }),
    },
    { label: '先躲一下', click: () => toHost({ action: 'hide' }) },
  ];
  menuOpen = true;
  try {
    win.focus();
  } catch (e) {}
  const menu = Menu.buildFromTemplate(template);
  const b = win.getBounds();
  const wa = screen.getDisplayNearestPoint({ x: b.x + Math.round(b.width / 2), y: b.y }).workArea;
  // popup 的 x/y 是**窗口内坐标**。先往小Y 右边摆，右边放不下就摆左边。
  const MW = 268;
  const MH = Math.min(560, 40 * (template.length + 6));
  let rx = b.width + 6;
  if (b.x + rx + MW > wa.x + wa.width - 4) rx = -MW - 6;
  let ry = -30;
  ry = Math.max(wa.y - b.y + 4, Math.min(ry, wa.y + wa.height - b.y - MH - 4));
  menu.popup({
    window: win,
    x: Math.round(rx),
    y: Math.round(ry),
    callback: () => {
      menuOpen = false;
    },
  });
}

// ---------------- 托盘（一直留着，桌宠和悬浮窗都藏了也能点回来） ----------------
let tray = null;

function trayIcon() {
  const p = path.join(__dirname, '..', 'pet', 'tray.png');
  const img = nativeImage.createFromPath(p);
  return img.isEmpty() ? nativeImage.createEmpty() : img;
}

function rebuildTray() {
  if (!tray) return;
  try {
    const onPet = state.visible !== false;
    const onGame = !!state.game;
    tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: '桌宠',
          type: 'checkbox',
          checked: onPet,
          click: (mi) => {
            toHost({ action: 'trayPet', on: !!mi.checked });
          },
        },
        {
          label: '游戏模式',
          type: 'checkbox',
          checked: onGame,
          click: (mi) => {
            toHost({ action: 'game', on: !!mi.checked });
          },
        },
        { type: 'separator' },
        {
          label: '说句话',
          click: () => toHost({ action: 'trayHello' }),
        },
        { type: 'separator' },
        { label: '退出小Y', click: () => toHost({ action: 'quit' }) },
      ])
    );
    tray.setToolTip(onGame ? '小Y · 游戏模式' : '小Y');
  } catch (e) {
    logLine('tray-menu-fail', String(e));
  }
}

function createTray() {
  if (tray) return;
  try {
    tray = new Tray(trayIcon());
    tray.on('click', () => {
      // 左键点一下：桌宠显/隐
      toHost({ action: 'trayPet', on: state.visible === false });
    });
    rebuildTray();
    logLine('tray ready');
  } catch (e) {
    logLine('tray-fail', String(e));
  }
}

function toHost(obj) {
  try {
    if (typeof process.send === 'function') process.send(obj);
  } catch (e) {}
}

// ---------------- IPC ----------------
ipcMain.on('pet:dragstart', () => {
  if (!win) return;
  logLine('dragstart');
  dragAnim('小Y-被拖拽');
});
ipcMain.on('pet:dragend', () => {
  if (!win) return;
  logLine('dragend');
  dragAnim(null);
});
ipcMain.on('pet:drag', (_e, d) => {
  if (!win || !d) return;
  const b = win.getBounds();
  win.setPosition(Math.round(b.x + (d.dx || 0)), Math.round(b.y + (d.dy || 0)));
});
ipcMain.on('pet:click', () => {
  logLine('click');
  const g = groups();
  const a = pickOne([...g.cute, ...g.mini, '小Y-待机']);
  play(a);
  busyOn(2600);
  toHost({ action: 'click', anim: a });
});
ipcMain.on('pet:menu', () => {
  logLine('menu-popup');
  showMenu();
});
ipcMain.on('pet:ready', () => pushAnims());

process.on('message', (m) => {
  if (!m || typeof m !== 'object') return;
  if (m.type === 'state') {
    const before = WIN.w;
    state = { ...state, ...m.state };
    rebuildTray();
    applySize();
    if (WIN.w !== before) pushAnims();
  } else if (m.type === 'say') {
    say(m.text, m.anim, m.hold);
  } else if (m.type === 'bubbleOff') {
    // 声音念完了：气泡跟着收起来，别让字先消失、声还在响
    send({ type: 'bubbleOff' });
  } else if (m.type === 'sticker') {
    send({ type: 'sticker', file: m.file });
  } else if (m.type === 'memeRandom') {
    const it = randomMeme();
    if (it) sendSticker(it.file);
  } else if (m.type === 'memeByLabel') {
    const it = memeByLabels(m.labels);
    if (it) sendSticker(it.file);
  } else if (m.type === 'play') {
    play(m.name, { loop: !!m.loop });
  } else if (m.type === 'place') {
    if (win) win.setPosition(placeDefault().x, placeDefault().y);
  } else if (m.type === 'visible') {
    try {
      if (m.on) {
        win.showInactive();
        send({ type: 'visible', on: true });   // 让页面把暂停的视频接着放
      }
      else { win.hide(); }
    } catch (e) {}
    state.visible = !!m.on;
    rebuildTray();
    send({ type: 'state', state: { visible: !!m.on } });
  } else if (m.type === 'walk') {
    // 已停用走动
  } else if (m.type === 'quit') {
    app.quit();
  }
});

// ---------------- 启动 ----------------
function createWindow() {
  const { w, h } = windowSize();
  WIN.w = w;
  WIN.h = h;
  const pos = placeDefault();
  win = new BrowserWindow({
    x: pos.x,
    y: pos.y,
    width: w,
    height: h,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    focusable: true,
    title: '小Y',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.on('page-title-updated', (e) => e.preventDefault());
  loadPage();
  win.webContents.on('console-message', (_e, level, message, line, source) => {
    if (level >= 2) logLine('pet-page: ' + message + ' @' + line);
  });
  win.webContents.on('preload-error', (_e, p, err) => logLine('preload-error', String(err)));
  win.webContents.on('did-finish-load', () => {
    
    logLine('loaded', win.getBounds(), 'visible=' + win.isVisible());
    pushAnims();
    say('', '');
  });
  win.on('closed', () => {
    win = null;
  });
  startHitTest();
  startIdle();
}

app.commandLine.appendSwitch('enable-features', 'VaapiVideoDecoder');
// 宿主说「用户把她藏起来了」：进程照起（托盘还在），但窗口先别露
const START_HIDDEN = process.env.PET_HIDDEN === '1';
app.whenReady().then(() => {
  if (process.env.PET_SIZE) state.size = Number(process.env.PET_SIZE);
  createWindow();
  if (START_HIDDEN && win) {
    try { win.hide(); } catch (e) {}
    state.visible = false;
    logLine('start hidden');
  }
  createTray();
});
// 窗口藏起来不算退出：托盘还在，随时能点回来
app.on('window-all-closed', () => {});
