/**
 * 小Y 的桌宠窗口：自己起一个 Electron 壳（pet-shell/），不再依赖 dsh-pet。
 * - 动作资源在插件自己的 pet/anim/*.webm
 * - 状态存在 ~/.dsh/xiaoy/pet.json
 * - 与壳之间走 child_process 的 IPC 通道
 */
import { spawn, spawnSync, execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const STORE = join(HOME, 'xiaoy');
const TOOLS = process.env.XIAOY_TOOLS || join(HERE, 'tools');
const RUNTIME = process.env.XIAOY_RUNTIME || join(HERE, 'runtime');
try { mkdirSync(RUNTIME, { recursive: true }); } catch { /* ignore */ }
const STATE_FILE = join(STORE, 'pet.json');
const ANIM_DIR = join(HERE, 'pet', 'anim');
const SHELL = join(HERE, 'pet-shell', 'main.js');
const ELECTRON = join(HOME, 'electron', 'electron.exe');
const BRAIN = join(TOOLS, 'pet-brain.py');

const DEFAULTS = {
  display: 'on',
  size: 360,
  weights: { idle: 10, turn: 5, move: 5 },
  fixed: false,
  voice: true,
  voiceName: 'zh-CN-XiaoyiNeural',
  voiceChar: 'own',   // own / kotone / arona / mika（见 tools/voice-chars.json）
  game: false,
  whisper: { on: true, everyMin: 20, prompt: '' },
  pos: null,
};

const PLAYER_SHELL = join(TOOLS, 'player-shell');
const PLAYER_SERVER = join(TOOLS, 'player.py');
const PANEL_FILE = join(RUNTIME, 'ui-panel.txt');
const PLAYER_STATE = join(RUNTIME, 'ui-panel.txt');
let playerChild = null;
let strayCleaned = false;
let playerReady = false;

const PYTHON = join(HOME, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe');
// pythonw.exe 不带控制台窗口：桌宠/播放器/脑子/说话都用它，避免黑窗口一闪而过
const PYW = join(HOME, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'pythonw.exe');
const SAYTOOL = join(TOOLS, 'say.py');
let voiceChild = null;
let pendingSpeak = null;   // 排队等前一句念完的那一句（只有一格，最新优先）
let pendingMeme = null;
let lastAnimAt = 0;        // 上一次换动作的时间（动作别切太勤）
let lastWarmChar = '';     // 上一次预热的是哪副嗓子（换角色才重新热）

function noteChat(text, mine) {
  // 桌宠自己开口（点击台词、右键说话、碎碎念）也要进对话框历史
  try {
    const body = JSON.stringify({ text: String(text || ""), mine: !!mine });
    fetch("http://127.0.0.1:8770/api/note", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body
    }).catch(() => {});
  } catch (e) {}
}

// 情绪 → 语速倍数：开心快一点，吐槽/无奈带点懒，认真平静照常
const EMOTION_SPEED = {
  开心: 1.08, 兴奋: 1.08, 高兴: 1.08, 惊喜: 1.06, 惊讶: 1.05,
  吐槽: 0.92, 无奈: 0.92, 叹气: 0.9, 难过: 0.93, 心疼: 0.94,
  坏笑: 0.96, 温柔: 0.95, 认真: 1.0, 平静: 1.0,
};

function emotionSpeed(emotion) {
  const e = String(emotion || '').trim();
  if (!e) return 1.0;
  for (const k of Object.keys(EMOTION_SPEED)) {
    if (e.includes(k)) return EMOTION_SPEED[k];
  }
  return 1.0;
}

// 情绪 → 表情包标签。小Y 自己那套（用户 2026-11-28 做的 22 张）优先，官方那套兜底。
// 比例由壳决定：七成自己、三成官方。
const EMOTION_MEME_OWN = {
  开心: ['好耶', '害羞', '贴贴', '加油'],
  兴奋: ['好耶', '必杀', '暴富', '猫猫'],
  惊喜: ['好耶', '震惊', '必杀', '暴富'],
  惊讶: ['震惊', '无语'],
  吐槽: ['无语', '宕机', '摆烂', '摸鱼'],
  无奈: ['摆烂', '无语', '加载'],
  坏笑: ['吃瓜', '猫猫', '必杀'],
  温柔: ['贴贴', '晚安', '感谢', '害羞'],
  认真: ['收到', '加油'],
  平静: ['摸鱼', '吃瓜', '加载'],
  难过: ['委屈', '拒绝'],
  心疼: ['贴贴', '委屈', '感谢'],
};

const EMOTION_MEME_OTHER = {
  开心: ['欢呼', '大笑', '比耶', '星星眼', '樱花笑脸'],
  兴奋: ['欢呼', '星星眼', '应援', '惊喜万分'],
  惊喜: ['惊喜万分', '星星眼', '震惊'],
  惊讶: ['震惊', '满头问号', '抱雷惊讶'],
  吐槽: ['无语', '不爽', '沉默无语', '摇扇'],
  无奈: ['行吧', '无语', '沉默无语'],
  坏笑: ['捂嘴偷笑', '耍酷', '灵光一闪'],
  温柔: ['比心', '贴贴', '心动', '卖萌'],
  认真: ['托腮思考', '沉思', '调查'],
  平静: ['喝茶', '品酒', '沉默'],
  难过: ['委屈', '委屈落泪', '泪目'],
  心疼: ['委屈落泪', '担忧抱雷', '双手合十'],
};

function emotionMemeLabels(emotion) {
  const e = String(emotion || '').trim();
  if (!e) return null;
  for (const k of Object.keys(EMOTION_MEME_OWN)) {
    if (e.includes(k)) {
      return { own: EMOTION_MEME_OWN[k], other: EMOTION_MEME_OTHER[k] || [] };
    }
  }
  return null;
}

function speakNow(text, emotion, onPlay) {
  if (!state.voice) return false;
  const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!t) return false;
  if (voiceChild) {
    // 上一句还没念完：把最新的一句存下来，等这句念完接着念（用户 2026-11-30 选的「排队最新一句」）。
    // 队列只有一格：排队期间又来新的一句，旧的那句就当真丢掉（但字要照常摆出来，由 onPlay(false) 兜）。
    if (pendingSpeak) {
      const old = pendingSpeak;
      pendingSpeak = null;
      try { old.onPlay && old.onPlay(false); } catch { /* ignore */ }
    }
    pendingSpeak = { text, emotion, onPlay };
    plog('speak queue（排在上一句后面） emo=' + String(emotion || ''));
    return 'queued';
  }
  try {
    const voice = state.voiceName || 'zh-CN-XiaoyiNeural';
    const sp = emotionSpeed(emotion);
    const chr = String(state.voiceChar || 'own');
    const args = ['-X', 'utf8', SAYTOOL, '--voice', voice, '--quiet'];
    if (chr && chr !== 'own') args.push('--char', chr);
    args.push(t);
    if (Math.abs(sp - 1) > 0.001) args.push('--speed', sp.toFixed(2));
    // 气泡跟声音对齐（用户 2026-11-30）：合成要几秒，所以先说给 say.py 听，
    // 等它把 wav 合成完、真正要出声前打一行 PLAY，再让气泡冒出来。
    const c = spawn(PYW, args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    voiceChild = c;
    plog('speak emo=' + String(emotion || '-') + ' sp=' + sp.toFixed(2) + ' pid=' + c.pid);
    let fired = false;
    let played = false;
    const fire = (ok) => {
      if (fired) return;
      fired = true;
      played = ok;
      try { onPlay && onPlay(ok); } catch { /* ignore */ }
    };
    let buf = '';
    if (c.stdout) {
      c.stdout.setEncoding('utf8');
      c.stdout.on('data', (d) => {
        buf += String(d);
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const ln of lines) {
          if (ln.startsWith('PLAY')) {
            plog('speak play');
            fire(true);
          } else if (ln.startsWith('own-fail') || ln.startsWith('say-fail')) {
            plog('speak ' + ln.slice(0, 80));
          }
        }
      });
    }
    c.on('exit', (code) => {
      plog('speak exit code=' + code);
      if (voiceChild === c) voiceChild = null;
      fire(false);                       // 没等到 PLAY（合成失败）也要把气泡显示出来
      // 念完了就让气泡收起来，免得字早早消失、声音还在响（用户 2026-11-28 提的遮挡那回）
      if (played) send({ type: 'bubbleOff' });
      // 念完了再把压住的贴纸丢出来（说话期间不跟贴纸抢屏幕）
      const pm = pendingMeme;
      pendingMeme = null;
      if (pm) setTimeout(() => { try { pm(); } catch { /* ignore */ } }, 700);
      // 排队的那一句接着念
      const q = pendingSpeak;
      pendingSpeak = null;
      if (q) {
        try { speakNow(q.text, q.emotion, q.onPlay); } catch { /* ignore */ }
      }
    });
    c.on('error', () => {
      if (voiceChild === c) voiceChild = null;
      fire(false);
    });
    return true;
  } catch {
    return false;                        // 没嗓子也照常显示气泡
  }
}

let child = null;
let state = { ...DEFAULTS };
let hooks = { chat: null, base: null };
let whisperTimer = null;
let startedAt = 0;

function readJson(file, fb) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fb;
  }
}

function save() {
  mkdirSync(STORE, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

export function animList() {
  try {
    return readdirSync(ANIM_DIR)
      .filter((f) => f.endsWith('.webm'))
      .map((f) => f.replace(/\.webm$/, ''))
      // 「蹲下弹起」与被拖拽是同一段素材；被拖拽只在她被拖的时候播、不进清单
      // 东张西望左右两个动作用户 2026-11-30 要去掉
      .filter((n) => !['小Y-蹲下弹起', '小Y-被拖拽', '小Y-东张西望-右', '小Y-东张西望-左'].includes(n))
      // 2026-11-25 用户要求：先固定位置，走路动作下线
      .filter((n) => !n.startsWith('小Y-走路'));
  } catch {
    return [];
  }
}

export function petState() {
  return {
    ...state,
    running: !!child,
    anims: animList(),
    electron: existsSync(ELECTRON),
    shell: existsSync(SHELL),
  };
}

function send(m) {
  if (child && child.connected) {
    try {
      child.send(m);
    } catch {
      /* ignore */
    }
  }
}

function pushState() {
  send({ type: 'state', state: { size: state.size, weights: state.weights, fixed: state.fixed, whisper: state.whisper.on, voice: state.voice, voiceName: state.voiceName, game: !!state.game } });
}

/** 随机一张：交给壳自己从 manifest 里挑。 */
export function petMemeRandom() {
  if (!child) return { ok: false, error: '桌宠没在跑' };
  try {
    child.send({ type: 'memeRandom' });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

/** 把一张表情包丢到桌宠窗口上（3.2 秒后自己收起）。 */
export function petMeme(file) {
  if (!child || !file) return { ok: false, error: '桌宠没在跑，或没给文件名' };
  try {
    child.send({ type: 'sticker', file });
    return { ok: true, file };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

export function petSay(text, anim, opts = {}) {
  if (!text) return;
  const want = opts.voice === undefined ? state.voice : !!opts.voice;
  const show = String(text).slice(0, 120);
  // 动作别切太勤（用户 2026-11-30）：十秒内已经换过一次，这次就先用待机，不抢动作
  let useAnim = anim || '';
  if (useAnim) {
    if (Date.now() - lastAnimAt < 10000) useAnim = '';
    else lastAnimAt = Date.now();
  }
  anim = useAnim;
  // 情绪够明显的时候顺手丢一张表情包（不是每句都丢，四成左右，免得糊屏）
  const meme = emotionMemeLabels(opts.emotion);
  const dropMeme = () => {
    if (meme && opts.meme !== false && Math.random() < 0.45) {
      send({ type: 'memeByLabel', own: meme.own, other: meme.other });
    }
  };
  // 有声音的时候不跟声音抢屏幕：先压住，等这句念完再丢（用户 2026-11-30 的要求）
  const maybeMeme = () => { pendingMeme = dropMeme; };
  let started = false;
  let shown = false;
  let fallback = null;
  const showBubble = (hold) => {
    if (shown) return;
    shown = true;
    send({ type: 'say', text: show, anim, hold: !!hold });
  };
  if (want) {
    // 有声音时：等 say.py 真正要出声那一刻再冒气泡，两边同步
    const r = speakNow(text, opts.emotion, (ok) => {
      if (fallback) clearTimeout(fallback);
      showBubble(!!ok);
      if (ok) maybeMeme();
    });
    started = r === 'playing';
    const queued = r === 'queued';
    // 预热过的句子 0.25 秒就出声；真正的新句子合成要 2.5 秒左右，
    // 干等会让屏幕上一个字都没有，所以 1.2 秒还没动静就先把话摆出来（声音随后跟上）。
    // 排队等前一句念完的，等的是整句时长，兜底时间放宽到 20 秒，免得字早早冒出来。
    if (started) fallback = setTimeout(() => showBubble(true), 1200);
    else if (queued) fallback = setTimeout(() => showBubble(true), 20000);
    if (!started && !queued) {
      // 起不来（没嗓子 / say.py 崩了）：气泡照常立刻显示
      showBubble(false);
      dropMeme();   // 没声音就直接丢
    }
  } else {
    // 没开声音：气泡立刻显示，节奏自己计时
    showBubble(false);
    dropMeme();     // 没开声音就直接丢
  }
  noteChat(text, false);
}

export function petHush() {
  // 电话模式里用户一开口，正在念的那句要马上停（气泡还会自然消失，不管它）
  const q = pendingSpeak;
  pendingSpeak = null;
  if (q) { try { q.onPlay && q.onPlay(false); } catch { /* ignore */ } }
  const c = voiceChild;
  voiceChild = null;
  if (c && c.pid) {
    try {
      execFile('taskkill', ['/PID', String(c.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } catch { /* ignore */ }
  }
  return { stopped: !!c };
}

export function petPlay(name, loop) {
  send({ type: 'play', name, loop: !!loop });
}

let brainChild = null;

function brainKill() {
  if (!brainChild) return;
  const c = brainChild;
  brainChild = null;
  try { c.kill(); } catch { /* ignore */ }
}

function brainStart() {
  if (brainChild) return;
  if (!existsSync(BRAIN)) return;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  brainChild = spawn(PYW, ['-X', 'utf8', BRAIN, '--live'], {
    env,
    stdio: 'ignore',
    windowsHide: true,
    detached: false,
  });
  const bc = brainChild;
  bc.on('exit', () => { if (brainChild === bc) brainChild = null; });
  bc.on('error', () => { if (brainChild === bc) brainChild = null; });
}

export function petStart() {
  if (child) return { ok: true, already: true };
  if (!existsSync(ELECTRON)) return { ok: false, error: '找不到 electron：' + ELECTRON };
  if (!existsSync(SHELL)) return { ok: false, error: '找不到 pet-shell/main.js' };
  const env = { ...process.env, PET_ANIM_DIR: ANIM_DIR, PET_SIZE: String(state.size) };
  // 用户点了「躲起来」时，重启也不能自己跑出来（托盘照常留着）
  if (state.display !== 'on') env.PET_HIDDEN = '1';
  delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(ELECTRON, [SHELL], {
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
    detached: false,
  });
  startedAt = Date.now();
  const pc = child;
  child.on('message', (m) => {
    if (m && m.action) handleAction(m).catch(() => {});
  });
  child.on('exit', () => {
    if (child === pc) child = null;
  });
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', () => {});
  setTimeout(() => pushState(), 1500);
  brainStart();
  return { ok: true, pid: child.pid, brain: !!brainChild };
}

/**
 * 收桌宠进程。
 * persist=true（默认）才算"用户要它别出来"：菜单/托盘/接口都走这条。
 * DSH 退出、插件热重载走 persist:false —— 那只是关机，不是用户的意思，
 * 下次开机要照旧出来。（旧版这里无条件写 display=off，于是每次开 DSH 都看不到小Y。）
 */
export function petStop(opts = {}) {
  const persist = opts.persist !== false;
  const c = child;
  if (c) send({ type: 'quit' });
  child = null;
  try { brainKill(); } catch { /* ignore */ }
  if (persist) {
    state.display = 'off';
    state.displayLocked = true;
    save();
  }
  if (!c) return { ok: true, already: true };
  setTimeout(() => {
    try {
      execFile('taskkill', ['/PID', String(c.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } catch {
      try { c.kill(); } catch { /* ignore */ }
    }
  }, 600);
  return { ok: true };
}

export function petSet(patch = {}) {
  const prevChar = String(state.voiceChar || 'own');
  if (patch.display === 'on' || patch.display === 'off') {
    state.display = patch.display;
    // 用户亲手点了"到桌上来/躲起来"，这个意思要记住，开机照办
    state.displayLocked = true;
  }
  if (Number.isFinite(Number(patch.size))) state.size = Math.max(160, Math.min(640, Number(patch.size)));
  if (patch.weights && typeof patch.weights === 'object') {
    state.weights = { ...state.weights, ...patch.weights };
  }
  if (typeof patch.fixed === 'boolean') state.fixed = patch.fixed;
  if (typeof patch.voice === 'boolean') state.voice = patch.voice;
  if (typeof patch.voiceName === 'string' && patch.voiceName.trim()) state.voiceName = patch.voiceName.trim();
  if (typeof patch.voiceChar === 'string' && patch.voiceChar.trim()) state.voiceChar = patch.voiceChar.trim();
  if (typeof patch.game === 'boolean') state.game = patch.game;
  if (patch.whisper && typeof patch.whisper === 'object') {
    state.whisper = { ...state.whisper, ...patch.whisper };
  }
  save();
  petVisible(state.display === 'on');
  pushState();
  // 换了嗓子就把新那副的常用台词热起来（用户 2026-11-30：切换声音的时候同时缓存）
  if (String(state.voiceChar || 'own') !== prevChar && state.voice !== false && state.display === 'on') {
    setTimeout(() => petWarmVoice(state.voiceChar), 3000);
  }
  return petState();
}

/** 每种动作配的话：语气要对得上动作，别拿一句通用台词糊过去。 */
const LINES = {
  '小Y-傲娇': ['哼', '哼，才不是特意给你看的', '别、别看了'],
  '小Y-开心害羞': ['嘿嘿', '开心～', '有点不好意思'],
  '小Y-长哈欠': ['啊——好困', '再躺一会儿', '唔…困'],
  '小Y-挥手': ['嗨～', '来啦'],
  '小Y-跳着挥手': ['嗨嗨～', '看见我啦'],
  '小Y-蹲下弹起': ['嘿咻', '弹一下'],
  default: ['嗯？', '在呢在呢', '别戳啦'],
};

const BRAIN_CFG = join(TOOLS, 'pet-brain.config.json');
const PREWARM = join(TOOLS, 'prewarm-voice.py');
const PREWARM_LIST = join(HERE, '.tmp', 'voice-prewarm.json');

/** 提前把要念的固定台词合成好（2026-11-30）。
 *  自己嗓子冷合成一句 2.5 秒，缓存命中 0.5 秒；固定台词每天要说很多遍，预热一次就一直快。
 *  只预热真会出声的池子（开场 + 切模式），任务回应默认不出声，不占 GPU。 */
function petWarmVoice(charOverride) {
  try {
    if (!existsSync(SAYTOOL) || !existsSync(PREWARM)) return false;
    const chr = String(charOverride || state.voiceChar || 'own').trim() || 'own';
    if (chr === lastWarmChar && Date.now() - lastWarmAt < 240000) {
      plog('prewarm skip char=' + chr + '（4 分钟内已经热过一趟）');
      return false;
    }
    const lines = [];
    for (const k of Object.keys(GREET_LINES)) lines.push(...GREET_LINES[k]);
    lines.push(...MODE_ON_LINES, ...MODE_OFF_LINES);
    const seen = new Set();
    const items = [];
    for (const t of lines) {
      const s = String(t || '').trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      items.push({ text: s, speed: 1 });
    }
    if (!items.length) return false;
    mkdirSync(dirname(PREWARM_LIST), { recursive: true });
    writeFileSync(PREWARM_LIST, JSON.stringify(items, null, 1), 'utf8');
    // 日语角色每句要「翻成日语 + 合成」，单句 8～12 秒，先热一批够用的量就收
    const limit = chr === 'own' ? '60' : '18';
    const ch = spawn(PYW, ['-X', 'utf8', PREWARM, '--char', chr, '--limit', limit], {
      windowsHide: true, stdio: 'ignore', detached: true,
      env: { ...process.env, XIAOY_VOICE: state.voiceName || 'own', XIAOY_CHAR: chr },
    });
    ch.unref();
    lastWarmChar = chr;
    plog('prewarm spawn char=' + chr + ' n=' + items.length + ' limit=' + limit);
    return true;
  } catch (e) {
    plog('prewarm fail ' + e.message);
    return false;
  }
}

/** 按时间挑一句开场/切换台词（用户 2026-11-28：别说模板套话，多几种随机）。 */
function pickLine(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

const GREET_LINES = {
  morning: ['来啦来啦，今天想先干嘛', '早呀，睡够没有', '睁眼就看见你了', '早上好，先喝口水吧', '来了来了，今天从哪开始'],
  afternoon: ['来啦来啦，今天要玩什么呢', '下午了，还挺有精神嘛', '这个点上线，先摸会儿鱼？', '我在这儿，忙你的', '来啦，刚想找你'],
  evening: ['晚上好呀，今天还顺利吗', '这个点回来，吃饭了没', '忙完了？那玩会儿吧', '来啦，灯的亮度要不要调低点'],
  night: ['这么晚还不睡？', '夜猫子又上线了', '陪你待一会儿就睡吧', '这个点了，别熬太狠', '小声点，我陪你'],
};

const MODE_ON_LINES = [
  '来啦来啦，今天要玩什么呢', '还要打吗~', '这就位，开打', '我搬好小板凳了',
  '游戏模式，我盯着你打', '好，这局我陪你看', '开打吧，我在这儿', '哟，今晚手气怎么样',
  '来了来了，看你操作', '这局赢了记得喊我',
];
const MODE_OFF_LINES = [
  '不打了呀', '那先歇会儿', '好，收工', '我回桌上待着', '打完了？赢了没',
  '歇着吧，坐久了腰疼', '这就撤？也行', '喝水去，我在这儿等', '那我安静待着', '不玩啦，那陪你干别的',
];

/** 任务状态回应（用户 2026-11-30）：DSH 开始干活 / 干着 / 干完了，桌宠冒一句 + 动作 + 表情包。
 *  只在她站在桌上时才闹；躲起来了就安静。默认只出气泡不出声（免得打断用户）。 */
const TASK_LINES = {
  start: ['开工啦，我在这儿看着', '来活儿了，我先坐好', '开始忙吧，我不吵你', '这活儿交给你，我盯着', '开动了开动了'],
  during: ['还在弄呀，我盯着进度', '这一堆还没完呢', '慢慢来，我在这儿', '敲半天了，喝口水？', '还在跑，别急'],
  done: ['搞定了，收工', '完事了，可以歇会儿', '这一轮跑完了', '漂亮，结束咯', '忙完了？那玩会儿吧'],
  fail: ['好像出错了，看一眼？', '这一步没走通', '报错了，要不我们看看'],
};
// 状态回应只出声/出字，不换动作
const TASK_ANIM = { start: '', during: '', done: '', fail: '' };
const TASK_EMO = { start: '加油', during: '平静', done: '开心', fail: '吐槽' };
const taskLast = {};

export function petTaskReact(kind, opts = {}) {
  const lines = TASK_LINES[kind];
  if (!lines) return false;
  if (state.display !== 'on') return false;          // 躲起来就别冒头
  const now = Date.now();
  const gap = kind === 'during' ? 60000 : 15000;     // 同类回应别连着来
  if (now - (taskLast[kind] || 0) < gap) return false;
  taskLast[kind] = now;
  petSay(pickLine(lines), TASK_ANIM[kind] || '', {
    // 工作开始/进行/结束也要念出来（用户 2026-11-30）；他说过不要时才静音
    voice: opts.voice !== false,
    emotion: TASK_EMO[kind],
  });
  return true;
}

function greetLine() {  const h = new Date().getHours();
  const key = h < 6 ? 'night' : h < 12 ? 'morning' : h < 18 ? 'afternoon' : h < 23 ? 'evening' : 'night';
  return pickLine(GREET_LINES[key]);
}

/** 让桌宠脑子切到/退出游戏模式（force_mode），失败就算了。 */
function setBrainForce(force) {
  // 1) 让桌宠脑子（如果它在跑）切模式
  try {
    const raw = readFileSync(BRAIN_CFG, 'utf8');
    const cfg = JSON.parse(raw);
    cfg.force_mode = force;
    writeFileSync(BRAIN_CFG, JSON.stringify(cfg, null, 2), 'utf8');
  } catch {
    /* 脑子没配也没关系 */
  }
  // 2) 直接告诉播放器：游戏模式的显示与计时归它
  const on = force === 'game' ? 1 : 0;
  fetch(`http://127.0.0.1:8770/api/ui?game=${on}`, { method: 'GET' })
    .then((r) => r.json())
    .catch(() => {});
}

function petVisible(on) {
  if (on) {
    if (!child) petStart();
    else send({ type: 'visible', on: true });
  } else if (child) {
    send({ type: 'visible', on: false });
  }
}

async function ensureServer() {
  const probe = async () => {
    try {
      const r = await fetch('http://127.0.0.1:8770/api/state', { signal: AbortSignal.timeout(700) });
      return r.ok;
    } catch {
      return false;
    }
  };
  if (await probe()) return true;
  try {
    const c = spawn(PYW, ['-X', 'utf8', PLAYER_SERVER, '--port', '8770'], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    c.unref();
  } catch {
    /* ignore */
  }
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 150));
    if (await probe()) return true;
  }
  return false;
}

/**
 * 重启 8770 的 python 服务：改完 player.py 要它跑新代码只能重开。
 * 这里用 powershell 按端口号找 pid 再杀——我们在 DSH 进程里，看得见那些 pythonw；
 * 沙箱里的 shell 看不见（Get-Process/taskkill 都报"找不到进程"），所以只能从这里下手。
 */
export async function restartServer() {
  const kill = () => new Promise((res) => {
    let done = false;
    const fin = () => { if (!done) { done = true; res(); } };
    try {
      const ps = spawn(PS_EXE, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        "$c = Get-NetTCPConnection -LocalPort 8770 -State Listen -ErrorAction SilentlyContinue; " +
        "if ($c) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue; 'killed' } else { 'none' }"],
      { windowsHide: true, stdio: 'ignore' });
      ps.on('exit', fin);
      ps.on('error', fin);
      setTimeout(fin, 10000);
    } catch { fin(); }
  });
  await kill();
  await new Promise((r) => setTimeout(r, 700));
  const ok = await ensureServer();
  return { ok, port: 8770 };
}

const PLAYER_PID = join(RUNTIME, 'player-shell.pid');
const KILL_PLAYER_PS1 = join(TOOLS, 'kill-player-shell.ps1');
// Electron 的 PATH 里可能没有 System32：写死绝对路径，别靠 powershell 这个名字
const PS_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

/** 排障日志：以前这里用 require('node:fs')，ESM 里没有 require，日志一直是空的。 */
function plog(msg) {
  try {
    appendFileSync(join(RUNTIME, 'player-kill.log'),
      new Date().toISOString() + ' ' + msg + '\n');
  } catch { /* ignore */ }
}

/** 只按 pid 文件收掉上一回留下的那一只：不扫全表、不阻塞开机、也不会误杀刚起的新窗口。 */
function killStrayFast() {
  const pid = Number(readFileSyncSafe(PLAYER_PID)) || 0;
  if (!pid) return 0;
  try {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    plog('fast-kill stale pid=' + pid);
  } catch { /* ignore */ }
  return 1;
}

/** 彻底扫一遍（按命令行认）。只在用户主动收窗口时用，异步跑，不等结果、不卡界面。 */
function killStrayPlayer() {
  try {
    const p = spawn(PS_EXE, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', KILL_PLAYER_PS1],
      { windowsHide: true, stdio: 'ignore', detached: true });
    p.on('error', () => {});
    p.unref();
    plog('stray scan fired');
  } catch (e) {
    plog('stray throw ' + e);
  }
  return 1;
}

function countPlayerShells() {
  try {
    const r = spawnSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command',
      "@(Get-CimInstance Win32_Process -Filter \"name='electron.exe'\" | Where-Object { $_.CommandLine -like '*player-shell*' -and $_.CommandLine -notlike '*--type=*' }).Count"],
      { windowsHide: true, encoding: 'utf8', timeout: 20000 });
    return Number(String(r.stdout || '').trim()) || 0;
  } catch {
    return -1;
  }
}

function readFileSyncSafe(p) {
  try {
    return readFileSync(p, 'utf8').trim();
  } catch {
    return '';
  }
}

function playerAlive() {
  // 只看句柄在不在会被僵尸骗：进程死了句柄还在，于是永远不再拉起新窗口
  const c = playerChild;
  return !!(c && c.exitCode === null && c.signalCode === null && !c.killed);
}

function ensurePlayer() {
  if (playerAlive()) return playerChild;
  playerChild = null;
  if (!existsSync(ELECTRON) || !existsSync(join(PLAYER_SHELL, 'main.js'))) return null;
  // 每次 spawn 前都确认没有旧窗口，否则会出现两个「游戏模式」、退出只收掉一个。
  // 这里只按 pid 文件收（快、不阻塞开机）；全表扫描留给用户主动收窗口时。
  killStrayFast();
  const env = { ...process.env, PLAYER_URL: 'http://127.0.0.1:8770/?v=' + Date.now(), PLAYER_PANEL_FILE: PANEL_FILE, PLAYER_HIDDEN: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  playerChild = spawn(ELECTRON, [PLAYER_SHELL], {
    env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  });
  playerReady = false;
  const plc = playerChild;
  playerChild.on('message', (m) => {
    if (m && m.type === 'ready') playerReady = true;
  });
  try {
    writeFileSync(PLAYER_PID, String(playerChild.pid || 0));
  } catch {
    /* ignore */
  }
  playerChild.on('exit', () => {
    if (playerChild === plc) {
      playerChild = null;
      playerReady = false;
    }
  });
  playerChild.stdout?.on('data', () => {});
  playerChild.stderr?.on('data', () => {});
  return playerChild;
}

function playerSend(msg) {
  const c = ensurePlayer();
  if (!c) return;
  const go = () => {
    try {
      c.send(msg);
    } catch {
      /* ignore */
    }
  };
  if (playerReady) go();
  else setTimeout(go, 1500);
}

async function playerShow(panel) {
  await ensureServer();
  playerSend({ type: 'show', panel: panel || 'none' });
}


function playerKill() {
  plog('playerKill alive=' + playerAlive());
  const c = playerAlive() ? playerChild : null;
  playerChild = null;
  playerReady = false;
  if (c) {
    try { c.send && c.send({ type: 'hide' }); } catch { /* ignore */ }
    try {
      execFile('taskkill', ['/PID', String(c.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } catch { /* ignore */ }
  }
  // 句柄可能早就变僵尸（外部 kill 过），再扫一遍兜底；异步，不等
  killStrayPlayer();
  return { ok: true, already: !c };
}

function playerHide() {
  if (playerChild) {
    try {
      playerChild.send({ type: 'hide' });
    } catch {
      /* ignore */
    }
  }
}

/** 游戏模式：两边都常驻，只切可见性 —— 走这条路不用起进程、不闪命令框。 */
async function fastSwitch(on) {
  if (on) brainKill(); else brainStart();
  if (on) {
    petVisible(false);
    await playerShow('none');
  } else {
    playerHide();
    petVisible(true);
  }
}

/** 让插件那边按「桌宠说话」设定生成一句（走 /api/petline）。 */
async function petLine(kind) {
  try {
    const r = await fetch('http://127.0.0.1:8770/dsh-xiaoy/api/petline', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind }),
      signal: AbortSignal.timeout(25000),
    });
    const d = await r.json();
    if (d?.ok && d.text) return d.text;
  } catch {
    /* 拿不到就退到旧路子 */
  }
  if (hooks.chat) {
    const r = await hooks.chat('自己找个话题跟我说一句，一句话，别解释自己。');
    if (r?.ok) return r.reply;
  }
  return '';
}

export async function handleAction(m) {
  switch (m.action) {
    case 'player': {
      if (m.on) {
        await ensureServer();
        playerShow(m.panel || 'none');
      } else {
        playerHide();
      }
      break;
    }
    case 'talk': {
      const r = await petLine('talk');
      if (r) petSay(r, '小Y-开心害羞');
      break;
    }
    case 'look': {
      try {
        const r = await fetch('http://127.0.0.1:8770/api/see', { signal: AbortSignal.timeout(20000) });
        const d = await r.json();
        if (d?.ok && d.text) petSay(d.text, '小Y-挥手');
        else petSay('看不清楚…', '小Y-长哈欠');
      } catch {
        petSay('我这边看不见屏幕', '小Y-长哈欠');
      }
      break;
    }
    case 'size':
      petSet({ size: m.size });
      break;
    case 'fixed':
      petSet({ fixed: !!m.on });
      break;
    case 'place':
      send({ type: 'place' });
      break;
    case 'whisper':
      petSet({ whisper: { on: !!m.on } });
      break;
    case 'whisperEvery':
      petSet({ whisper: { everyMin: Math.max(5, Math.min(240, Number(m.min) || 20)) } });
      break;
    case 'weights':
      if (m.weights && typeof m.weights === 'object') petSet({ weights: m.weights });
      break;
    case 'meme':
      if (m.file) petMeme(m.file);
      else send({ type: 'memeRandom' });
      break;
    case 'balance': {
      try {
        const b = (typeof hooks.base === 'function' ? hooks.base() : hooks.base) || 'http://127.0.0.1:8770';
        const r = await fetch(b + '/dsh-xiaoy/api/balance', { signal: AbortSignal.timeout(8000) });
        const d = await r.json();
        petSay(d?.text || '查不到用量');
      } catch {
        petSay('用量我这边查不到');
      }
      break;
    }
    case 'voiceName':
      petSet({ voiceName: m.voice, voiceChar: m.char || 'own' });
      break;
    case 'voice':
      petSet({ voice: !!m.on });
      break;
    case 'hide':
      petSet({ display: 'off' });
      break;
    case 'trayPet':
      // 托盘里点「桌宠」：只切可见性，不重启进程
      petSet({ display: m.on ? 'on' : 'off' });
      break;
    case 'walk':
      send({ type: 'walk' });
      break;
    case 'trayHello':
      petSay('在呢，叫我干嘛？', '小Y-开心害羞');
      break;
    case 'quit':
      petStop();
      try { playerKill(); } catch { /* ignore */ }
      try { brainKill(); } catch { /* ignore */ }
      try { killStrayPlayer(); } catch { /* ignore */ }
      break;
    case 'click': {
      const lines = LINES[m.anim] || LINES.default;
      if (Math.random() < 0.6) petSay(lines[Math.floor(Math.random() * lines.length)], m.anim || '小Y-待机');
      break;
    }
    case 'game': {
      const on = !!m.on;
      petSet({ game: on });
      setBrainForce(on ? 'game' : 'auto');
      // 游戏模式＝桌宠先躲，悬浮窗出来；退出时反过来（只切可见性，不起新进程）
      await fastSwitch(on);
      wakePlayerGame(on);
      petSay(on ? pickLine(MODE_ON_LINES) : pickLine(MODE_OFF_LINES), '小Y-开心害羞');
      break;
    }
    default:
      break;
  }
}

const MODE_TOOL = join(TOOLS, 'mode.py');

/** 切第二模式/第一模式（起或收悬浮窗，second 会顺手把桌宠藏起来）。 */
function runMode(which) {
  try {
    const c = spawn(PYW, ['-X', 'utf8', MODE_TOOL, which], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    c.on('error', () => {});
    c.unref();
    return true;
  } catch (e) {
    return false;
  }
}

/** 通知播放器切换游戏模式（窗口可能刚起来，失败就算了）。 */
function wakePlayerGame(on) {
  try {
    const url = 'http://127.0.0.1:8770/api/ui?game=' + (on ? '1' : '0');
    fetch(url).catch(() => {});
  } catch (e) {}
}

/** 碎碎念：按间隔自己说一句，内容交给宿主的 chat 通道（带人设）。 */
/** 游戏模式开关：菜单和接口都走这里。 */
export function petGame(on) {
  return handleAction({ action: 'game', on: !!on });
}

export function startWhisper() {
  stopWhisper();
  const tick = async () => {
    const mins = Math.max(3, Number(state.whisper.everyMin) || 20);
    whisperTimer = setTimeout(async () => {
      try {
        if (state.display === 'on' && state.whisper.on) {
          const line = await petLine('whisper');
          if (line) petSay(line, '小Y-待机');
        }
      } catch {
        /* ignore */
      }
      tick();
    }, mins * 60 * 1000);
  };
  tick();
}

export function stopWhisper() {
  if (whisperTimer) clearTimeout(whisperTimer);
  whisperTimer = null;
}

export function petInit({ chat, base }) {
  hooks.chat = chat || null;
  hooks.base = base || null;
  state = { ...DEFAULTS, ...readJson(STATE_FILE, {}), running: undefined };
  delete state.running;
  // 旧版本每次退出/热重载都把 display 写成 off，把"关机"当成"用户让它躲起来"，
  // 于是每次开 DSH 都看不到小Y（声音照旧响）。只有用户亲手关过（displayLocked）才认。
  // 另外：上次若停在第二模式（game=true），那时桌宠是被 mode.py 藏起来的，
  // 关机后回来一律回第一模式，所以 display 也要跟着恢复。
  const wasGame = !!state.game;
  if (state.game) state.game = false;
  if (state.display !== 'on' && (state.displayLocked !== true || wasGame)) {
    state.display = 'on';
  }
  save();
  plog('boot display=' + state.display + ' locked=' + !!state.displayLocked + ' wasGame=' + wasGame + ' game=' + !!state.game);
  if (state.display === 'on') {
    petStart();
    // 开机打个招呼：十分钟内只打一次，插件热重载不重复念
    const greetedAt = Number(state.greetedAt) || 0;
    if (Date.now() - greetedAt > 10 * 60 * 1000) {
      state.greetedAt = Date.now();
      save();
      setTimeout(() => {
        if (state.display === 'on') petSay(greetLine(), '小Y-挥手');
      }, 7000);
    }
  }
  startWhisper();
  // 预热常用台词（2026-11-30）：第一次开机会占 GPU 两三分钟，之后全是缓存命中。
  // 只在真有自己嗓子的时候做，edge-tts 一秒内就合成完，没必要。
  if (String(state.voiceName || 'own').toLowerCase() !== 'zh-cn-xiaoyineural') {
    // 25 秒后再热：开机那句招呼要先说完，别跟它抢 GPU（同一个 TTS 服务是排队的）
    setTimeout(() => { if (state.display === 'on') petWarmVoice(); }, 25000);
  }
  // 以前这里在开机 2 秒后就把播放器服务和悬浮框进程一起建好（预热点），
  // 结果是每次开 DSH 都多一个 electron、多一个 python 服务，还可能闪一下窗口。
  // 现在改成用到才起：切第二模式时 playerShow()/mode.py 会自己把服务拉起来。
  return petState();
}

export function petShutdown() {
  plog('shutdown');
  stopWhisper();
  try { brainKill(); } catch { /* ignore */ }
  // 退出只是关机，不是"让小Y躲起来"：不写 display=off
  try { petStop({ persist: false }); } catch { /* ignore */ }
  try { playerKill(); } catch { /* ignore */ }
}

export function petUptime() {
  return child ? Date.now() - startedAt : 0;
}
