/**
 * 小Y · 插件主体（Host 端）
 * - 设置与接口保存在 ~/.dsh/xiaoy/settings.json，不写 profile 的 cordis.patch.yml
 * - 一套本地 HTTP 接口给客户端设置页用：/dsh-xiaoy/api/*
 * - 模型：优先用当前 DSH 配置里的 provider/model；可改成任意 OpenAI 兼容地址（含本地模型）
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  petInit,
  petShutdown,
  petStart,
  petStop,
  petState,
  petSet, petGame, handleAction,
  petMeme,
  petMemeRandom,
  petSay,
  petTaskReact,
  petHush,
  petPlay,
  restartServer,
} from './pet-host.js';
import { MEM_DEFAULTS, logInteract, memoryBlock, memoryInfo } from './memory.js';

export const inject = ['webServer'];

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const STORE = join(HOME, 'xiaoy');
const SETTINGS_FILE = join(STORE, 'settings.json');
const SESSION_FILE = join(STORE, 'session.json');
const ROUTE = '/dsh-xiaoy';

const DEFAULTS = {
  baseURL: '',
  apiKey: '',
  model: '',
  provider: '',
  personaFiles: [],
  personaText: '',
  temperature: 0.7,
  maxTokens: 400,
  /* 记忆：memoryDir 只读，翻到的几行当背景；她自己的互动记在 petMemoryDir */
  ...MEM_DEFAULTS,
  /* 关掉 DSH（或退出小Y）时自动提炼一次桌宠记忆；没新互动就跳过，不花 token */
  distillOnExit: true,
  /* 桌宠跟着 DSH 的活儿回应（任务开始 / 进行中 / 结束），只出气泡不出声 */
  reactTask: true,
  reactTaskProgress: true,
  /* 只在游戏模式看屏幕：非游戏模式下播放器完全不去截屏（省 CPU） */
  watchOnlyGame: true,
  pet: { display: 'desktop', size: 360, weights: { idle: 10, turn: 5, move: 5 } },
};

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}


/** 让播放器把对话框也清掉（上下文清了、画面还留着会很怪）。 */
async function clearPlayerDialog() {
  try {
    const r = await fetch('http://127.0.0.1:8770/api/clear', { signal: AbortSignal.timeout(4000) });
    const j = await r.json();
    return !!j?.ok;
  } catch {
    return false;
  }
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

function loadSettings() {
  return { ...DEFAULTS, ...readJson(SETTINGS_FILE, {}) };
}

function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch };
  writeJson(SETTINGS_FILE, next);
  return next;
}

/* ── 陪看只看游戏模式 ───────────────────────────────────────────────
 * 开关放在 DSH 设置里，但真正执行的是播放器服务（它每 3 秒截一次屏）。
 * 所以每次保存设置、以及插件启动时，都把当前值推给它一次。 */
function pushWatchOnlyGame() {
  const on = loadSettings().watchOnlyGame === false ? 0 : 1;
  try {
    fetch('http://127.0.0.1:8770/api/ui?onlygame=' + on).catch(() => {});
  } catch { /* 播放器没起就算了，它默认也是开 */ }
  return on;
}

/* 桌宠跟着 DSH 的活儿回应（用户 2026-11-30）：开始 / 进行中 / 结束。
 * 监听 agent/status 的 idle⇄running，用 Set 记有哪些 agent 在跑，
 * 从 0→1 说一句「开工」，跑着的时候每 90 秒最多念 8 次「还在弄」，全停下来收尾。 */
const TASK_STAT = { seen: 0, running: 0, start: 0, during: 0, done: 0, fail: 0, lastStatus: '', lastAt: '' };

/* ── 提炼：关闭时自动跑一次 ─────────────────────────────────────────
 * 提炼要调一次模型，而触发点是「DSH 正在退出」——插件进程等不到 fetch 回来。
 * 所以 spawn 一个 detached 的 node 子进程去做，宿主立刻可以走，子进程自己收尾。
 * 没新互动就跳过（零成本），所以「每次关闭都试一次」不会白烧 token。 */
const DISTILL_JS = join(dirname(fileURLToPath(import.meta.url)), 'distill.js');
const BUNDLED_NODE = process.env.XIAOY_NODE || '';
const PET_DIR_DEFAULT = (MEM_DEFAULTS && MEM_DEFAULTS.petMemoryDir) || '';

function petDirOf(settings) {
  return settings.petMemoryDir || PET_DIR_DEFAULT;
}
function distillStateFile(settings) {
  return join(dirname(fileURLToPath(import.meta.url)), 'runtime', 'distill.state.json');
}
function readDistillState(settings) {
  return readJson(distillStateFile(settings), null);
}
function latestInteractMs(settings) {
  const dir = join(petDirOf(settings), '互动');
  try {
    let max = 0;
    for (const n of readdirSync(dir)) {
      if (!n.endsWith('.md')) continue;
      try {
        const t = statSync(join(dir, n)).mtimeMs;
        if (t > max) max = t;
      } catch {}
    }
    return max;
  } catch {
    return 0;
  }
}
function startDistill(opts = {}) {
  const auto = !!opts.auto;
  const settings = loadSettings();
  if (auto && settings.distillOnExit === false) return { ok: true, skipped: 'off' };
  const st = readDistillState(settings) || {};
  const lastMs = st.at ? (Date.parse(String(st.at).replace(' ', 'T')) || 0) : 0;
  if (auto && latestInteractMs(settings) <= lastMs) return { ok: true, skipped: 'no-new' };
  const ep = resolveEndpoint(settings);
  if (!ep.baseURL || !ep.model) return { ok: false, error: '模型接口还没配好：缺 baseURL 或 model' };
  const env = {
    ...process.env,
    XIAOY_BASE: ep.baseURL,
    XIAOY_MODEL: ep.model,
    XIAOY_KEY: ep.apiKey || '',
    XIAOY_PETDIR: petDirOf(settings),
    XIAOY_DAYS: String(settings.distillDays || 7),
    XIAOY_MAX: '8',
    XIAOY_STATE: distillStateFile(settings),
  };
  const useNode = process.env.DSH_NODE_BIN || (!process.env.ELECTRON_RUN_AS_NODE && (BUNDLED_NODE && existsSync(BUNDLED_NODE)) ? BUNDLED_NODE : '');
  const bin = useNode || process.execPath;
  if (!useNode) env.ELECTRON_RUN_AS_NODE = '1';
  try {
    const c = spawn(bin, [DISTILL_JS], {
      cwd: dirname(DISTILL_JS),
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    c.unref();
    return { ok: true, started: true, pid: c.pid, model: ep.model };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/** 扫所有 profile，找写了 agent-default-model 的那份，读出现在用的 provider / model。 */
function detectModel() {
  const profilesDir = join(HOME, 'profiles');
  const found = { provider: '', model: '', baseURL: '', apiKeyEnv: '', api: '', profile: '' };
  if (!existsSync(profilesDir)) return found;
  for (const name of ['desktop', 'headless']) {
    const patch = join(profilesDir, name, 'cordis.patch.yml');
    if (!existsSync(patch)) continue;
    const text = readFileSync(patch, 'utf8');
    const m = text.match(/id:\s*agent-default-model[\s\S]{0,400}?provider:\s*([\w.-]+)[\s\S]{0,120}?model:\s*([\w.:-]+)/);
    if (!m) continue;
    found.provider = m[1];
    found.model = m[2];
    found.profile = name;
    // 在该 profile 里找这个 provider 的定义（baseURL / apiKeyEnv / api）
    const fill = (blockText) => {
      found.baseURL = (blockText.match(/baseURL:\s*(\S+)/) || [])[1] || '';
      found.apiKeyEnv = (blockText.match(/apiKeyEnv:\s*(\S+)/) || [])[1] || '';
      found.api = (blockText.match(/api:\s*(\S+)/) || [])[1] || '';
    };
    const esc = found.provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pb = text.match(new RegExp('\\n\\s+' + esc + ':[\\s\\S]{0,800}?(?=\\n\\s{6}\\w|\\n- id:)'));
    if (pb) fill(pb[0]);
    // 这个 provider 名可能只出现在 agent-default-model 里（真定义在别的插件），
    // 那就换成"谁声明了这个模型，就用谁的接口"。
    if (!found.baseURL) {
      const byModel = text.match(
        new RegExp('[\\s\\S]{0,900}' + found.model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s\\S]{0,400}'),
      );
      const idx = text.indexOf(found.model);
      if (idx > 0) {
        const before = text.slice(Math.max(0, idx - 1200), idx + 600);
        const blocks = before.split(/\n\s{6}[\w.-]+:\s*\n/);
        const withBase = blocks.filter((b) => /baseURL:/.test(b)).pop();
        if (withBase) fill(withBase);
      }
      if (!found.baseURL && byModel) fill(byModel[0]);
    }
    break;
  }
  return found;
}

function loadPersona(files) {
  const parts = [];
  for (const f of files || []) {
    try {
      if (existsSync(f)) parts.push(readFileSync(f, 'utf8').trim());
    } catch {
      /* 读不到就跳过，自查里会报 */
    }
  }
  return parts.join('\n\n---\n\n');
}

function personaReport(files) {
  return (files || []).map((f) => {
    try {
      const ok = existsSync(f);
      return { path: f, exists: ok, chars: ok ? readFileSync(f, 'utf8').length : 0 };
    } catch (e) {
      return { path: f, exists: false, chars: 0, error: String(e && e.message) };
    }
  });
}

/** DSH 把各家 key 存在 ~/.dsh/.credentials.yaml 的 refs 段里；环境变量没有时从这里取。 */
function readCredentialRefs() {
  const out = {};
  const file = join(HOME, '.credentials.yaml');
  try {
    const text = readFileSync(file, 'utf8');
    const i = text.indexOf('\nrefs:');
    if (i < 0) return out;
    const lines = text.slice(i).split('\n');
    for (const line of lines.slice(2)) {
      if (/^\S/.test(line)) break;
      const m = line.match(/^\s{2,}([A-Za-z0-9_]+):\s*(\S+)\s*$/);
      if (m) out[m[1]] = m[2];
    }
  } catch {
    /* 读不到就当没有 */
  }
  return out;
}

function lookupKey(name) {
  if (!name) return '';
  if (process.env[name]) return process.env[name];
  return readCredentialRefs()[name] || '';
}

/** 解析"该用哪个接口"：用户自己填了就用自己填的，否则退回 DSH 当前配置。 */
function resolveEndpoint(settings) {
  const det = detectModel();
  const baseURL = (settings.baseURL || det.baseURL || '').replace(/\/+$/, '');
  const model = settings.model || det.model;
  const envName = det.apiKeyEnv || '';
  const apiKey = settings.apiKey || lookupKey(envName);
  return { baseURL, model, apiKey, detected: det, source: settings.baseURL ? 'custom' : 'dsh' };
}

/** 记一笔用量：session.json 里累计 { calls, prompt, completion, day, dayCalls, dayPrompt, dayCompletion }。 */
function addUsage(usage) {
  if (!usage) return;
  const today = new Date().toISOString().slice(0, 10);
  const st = readJson(SESSION_FILE, { history: [] });
  const u = st.usage || { calls: 0, prompt: 0, completion: 0, day: today, dayCalls: 0, dayPrompt: 0, dayCompletion: 0 };
  if (u.day !== today) {
    u.day = today;
    u.dayCalls = 0;
    u.dayPrompt = 0;
    u.dayCompletion = 0;
  }
  u.calls += 1;
  u.dayCalls += 1;
  u.prompt += Number(usage.prompt_tokens || 0);
  u.completion += Number(usage.completion_tokens || 0);
  u.dayPrompt += Number(usage.prompt_tokens || 0);
  u.dayCompletion += Number(usage.completion_tokens || 0);
  writeJson(SESSION_FILE, { ...st, usage: u });
  return u;
}

/** 用量统计：只报"今天调用了多少次、多少 token"，不查余额。 */
function balanceReport() {
  const today = new Date().toISOString().slice(0, 10);
  const st = readJson(SESSION_FILE, { history: [] });
  const u = st.usage || {};
  const fresh = u.day === today ? u : {};
  const settings = loadSettings();
  const calls = Number(fresh.dayCalls || 0);
  const tok = Number(fresh.dayPrompt || 0) + Number(fresh.dayCompletion || 0);
  const note = '这个模型接口没有余额查询，去控制台看；这里只报今天的用量';
  return {
    ok: true,
    provider: settings.provider || '',
    model: settings.model || '',
    day: today,
    calls,
    tokens: tok,
    totalCalls: Number(u.calls || 0),
    totalTokens: Number(u.prompt || 0) + Number(u.completion || 0),
    note,
    text: calls
      ? `今天聊了 ${calls} 次，用了 ${tok > 9999 ? (tok / 1000).toFixed(1) + ' 千' : tok} token。${note}`
      : `今天还没聊过。${note}`,
  };
}

const PET_TALK_FILE = join(dirname(fileURLToPath(import.meta.url)), 'persona', '桌宠说话.md');

function petTalkDoc() {
  try {
    return readFileSync(PET_TALK_FILE, 'utf8').trim();
  } catch {
    return '';
  }
}

/** 模型偶尔会裹代码块、多说话；抠出第一个 {…} 再解析，失败就按字段硬抓。 */
function parseLooseJson(text) {
  const s = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  const raw = i >= 0 && j > i ? s.slice(i, j + 1) : s;
  try {
    const o = JSON.parse(raw);
    if (o && typeof o === 'object') return o;
  } catch { /* 落到硬抓 */ }
  const grab = (k) => {
    const m = raw.match(new RegExp('"' + k + '"\\s*:\\s*"([^"]*)"'));
    if (m) return m[1];
    const n = raw.match(new RegExp('"' + k + '"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)'));
    return n ? Number(n[1]) : undefined;
  };
  return {
    scene: grab('scene'), comment: grab('comment'), intensity: grab('intensity'),
    emotion: grab('emotion'), gist: grab('gist'),
  };
}

/**
 * 看屏幕时"怎么说"的规矩（2026-11-28 照 dsh-companion / dsh-pet-watch 的真实提示词改的）。
 * 三条学来的硬招：①先说清楚他在干什么，再针对"画面里正在发生的事"说一句；
 * ②句子里必须有一个只属于这一屏的具体东西，否则就是废话；③把上一轮的画面和刚说过的话挂回去，
 * 免得每轮都像头一次睁眼、没有重心。
 */
const WATCH_SAY_RULES = [
  '【怎么说】',
  '- 你是坐在他旁边的朋友，不是解说员，也不是教练。别报幕、别指导他玩，除非眼看要翻车才轻声提一句。',
  '- 一句话，18 字以内，口语，能直接念出来。不许带引号、markdown、括号里的动作描写。',
  '- 句子里必须有一个只属于这一屏的东西：谁在做什么、打到哪了、这句台词、这个报错、这张图。',
  '  把这句话原样搬到别的画面上还成立 → 就是废话，重写。',
  '- 情绪跟着画面走：好笑就笑，紧张就替他攥手，卡住了就心疼。一句话只放一个点，别又夸又劝又提问。',
  '- 不说这些套话（放哪儿都成立，一律禁止）：「我在这儿陪着你」「需要我就喊我」「慢慢来就好」「加油哦」',
  '  「别太累」「注意休息」「我一直都在」「有需要随时说」。温柔要落在具体那件事上，不是宣言。',
  '- 不用问句收尾（「对吧」「是不是」「要不要」都不行）。你不是主持人，他也没空答。',
  '- 不念屏：不罗列面板、数字、文件名、按钮；不说「你在…」「我看到…」「根据屏幕」。他看得见屏幕。',
  '- 真没什么可说的（静态菜单、发呆、空白页）：comment 给空字符串，intensity 给 0–2。沉默比硬找话体面。',
].join('\n');

/** 拼这一轮的看图提示词。prevGist/上次说过的话由播放器带上来。 */
function watchPrompt({ title, lines, prevGist, lastSaid }) {
  const sceneHint = 'playing（自己在打游戏）/ watching-show（看番剧影视）/ watching-video（看视频直播）/ '
    + 'coding（写代码或终端）/ writing（写文档改稿）/ chatting（聊天开会）/ browsing（刷网页动态）/ other';
  const blocks = [
    '这是一张屏幕截图（可能两帧拼在一起：左边是刚才，右边是现在）。',
    title ? '窗口标题：' + title : null,
    lines && lines.length ? '屏上认出来的字：' + lines.slice(0, 12).join(' / ') : null,
    '',
    '【第一步】他在干什么，从这些里挑一个写进 scene：' + sceneHint,
    '【第二步】只用一句话说画面里**正在发生**的那件事——谁在做什么、到了哪一步、什么细节。',
    '',
    WATCH_SAY_RULES,
    '',
    prevGist || (lastSaid && lastSaid.length)
      ? '【上文，可接可不接】'
      : null,
    prevGist ? '上一轮画面：' + String(prevGist).slice(0, 40) : null,
    lastSaid && lastSaid.length ? '你刚说：' + lastSaid.slice(0, 2).join(' ／ ') : null,
    prevGist || (lastSaid && lastSaid.length)
      ? '- 这一屏还是同一件事 → 别再把画面描述一遍，接着刚才那句往下聊（像聊天，不像报画面）。'
      : null,
    prevGist || (lastSaid && lastSaid.length)
      ? '- 换了别的事 → 就当上面没写过，只聊眼前。'
      : null,
    '',
    '只回一个 JSON，不要代码块、不要解释：',
    '{"scene":"上面挑的那个词","comment":"那句话（没得说就空字符串）","intensity":0到10的整数,'
      + '"emotion":"开心|兴奋|吐槽|认真|温柔|惊讶|无奈|平静 选一个","gist":"这一屏在发生什么，20字内，留给下一轮的你看"}',
    'intensity = 这一刻值不值得开口：热闹、有进展 7–10；安静、看文档 3–6；没变化 0–2。',
  ];
  return blocks.filter((x) => x !== null).join('\n');
}

async function chatOnce(settings, history, userText, systemOverride, memQuery, images) {
  const ep = resolveEndpoint(settings);
  if (!ep.baseURL || !ep.model) {
    return { ok: false, error: '模型接口还没配好：缺 baseURL 或 model' };
  }
  const persona = systemOverride || loadPersona(settings.personaFiles);
  // 只有真人说的话才去翻记忆；嘀咕、陪看这些自己起的话头不翻，免得乱贴
  const ask = memQuery === undefined ? userText : memQuery;
  const sys = (persona || '你是小Y，说话短、口语、别解释。') + (ask ? memoryBlock(ask, settings) : '');
  // 带图时 user 那条要换成 OpenAI 的多模态 content 数组；图只当这一次输入，不进历史
  const userContent = Array.isArray(images) && images.length
    ? [
        { type: 'text', text: userText },
        ...images.map((im) => ({
          type: 'image_url',
          image_url: { url: `data:${im.mime || 'image/jpeg'};base64,${im.b64}` },
        })),
      ]
    : userText;
  const messages = [
    { role: 'system', content: sys },
    ...history.slice(-10),
    { role: 'user', content: userContent },
  ];
  const url = ep.baseURL.endsWith('/chat/completions') ? ep.baseURL : ep.baseURL + '/chat/completions';
  const headers = { 'content-type': 'application/json' };
  if (ep.apiKey) headers.authorization = 'Bearer ' + ep.apiKey;
  const body = {
    model: ep.model,
    messages,
    temperature: settings.temperature ?? 0.7,
    max_tokens: settings.maxTokens ?? 400,
    stream: false,
  };
  const pick = (data) =>
    data?.choices?.[0]?.message?.content ||
    data?.choices?.[0]?.text ||
    data?.output_text ||
    data?.output?.map?.((o) => (o?.content || []).map?.((c) => c?.text).join('')).join('') ||
    '';

  try {
    let r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    let text = await r.text();
    // 有的网关只认 Responses API：chat/completions 404/400 时换一条路再试
    if (!r.ok && (r.status === 404 || r.status === 400)) {
      const rurl = ep.baseURL.replace(/\/+$/, '') + '/responses';
      const r2 = await fetch(rurl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: ep.model, input: messages, max_output_tokens: settings.maxTokens ?? 400 }),
      });
      text = await r2.text();
      r = r2;
    }
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}：${text.slice(0, 300)}` };
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, error: '接口返回的不是 JSON：' + text.slice(0, 200) };
    }
    const reply = pick(data);
    if (!reply) return { ok: false, error: '接口没有返回正文', raw: text.slice(0, 300) };
    return { ok: true, reply: String(reply).trim(), usage: data?.usage || null };
  } catch (e) {
    return { ok: false, error: '连不上接口：' + String(e && e.message) };
  }
}

/** 桌宠：只改这一只的显示/大小/权重，改完让宿主 reload；绝不 PUT /config。 */
function petPaths() {
  const base = join(HOME, 'dsh-pet');
  return {
    xiaoy: join(base, 'pet', 'xiaoy-config.json'),
    main: join(base, 'main-config.jsonc'),
  };
}

function petRead() {
  const p = petPaths();
  const cfg = readJson(p.xiaoy, null);
  const pets = Array.isArray(cfg?.pets) ? cfg.pets : [];
  const one = pets.find((x) => x.id === 'xiaoy') || pets[0] || null;
  return {
    ok: !!one,
    exists: existsSync(p.xiaoy),
    display: one?.display ?? null,
    size: one?.size ?? null,
    weights: one?.animationWeights ?? null,
    raw: one,
  };
}

function petWrite(patch) {
  const p = petPaths();
  const cfg = readJson(p.xiaoy, null);
  if (!cfg || !Array.isArray(cfg.pets)) return { ok: false, error: '找不到 pet/xiaoy-config.json' };
  const one = cfg.pets.find((x) => x.id === 'xiaoy') || cfg.pets[0];
  if (!one) return { ok: false, error: '配置里没有这只桌宠' };
  if (patch.display) one.display = patch.display;
  if (Number.isFinite(Number(patch.size))) one.size = Number(patch.size);
  if (patch.weights && typeof patch.weights === 'object') {
    one.animationWeights = { ...(one.animationWeights || {}), ...patch.weights };
  }
  writeJson(p.xiaoy, cfg);
  return { ok: true, now: { display: one.display, size: one.size, weights: one.animationWeights } };
}

function sameHost(req) {
  const host = req.headers.host;
  if (!host) return '';
  return 'http://' + host;
}

async function probe(url, ms = 1500, method = 'GET') {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { method, signal: ac.signal });
    const text = await r.text();
    return { ok: r.ok, status: r.status, sample: text.slice(0, 120) };
  } catch (e) {
    return { ok: false, error: String(e && e.message) };
  } finally {
    clearTimeout(t);
  }
}

let LAST_HOST = '';

function routes(ctx) {
  return async function handler(req, res) {
    LAST_HOST = req.headers.host || LAST_HOST;
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    const body = await new Promise((resolve) => {
      if (req.method === 'GET' || req.method === 'HEAD') return resolve({});
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch {
          resolve({ _raw: raw });
        }
      });
    });
    const url = new URL(req.url || '/', 'http://x');
    const path = url.pathname.replace(new RegExp('^' + ROUTE), '') || '/api/state';

    try {
      if (path === '/api/state') {
        const settings = loadSettings();
        const ep = resolveEndpoint(settings);
        return send(200, {
          ok: true,
          settings,
          endpoint: {
            baseURL: ep.baseURL,
            model: ep.model,
            source: ep.source,
            hasKey: !!ep.apiKey,
            detected: ep.detected,
          },
          pet: petState(),
          task: { ...TASK_STAT },
          persona: personaReport(settings.personaFiles),
        });
      }
      if (path === '/api/settings' && req.method === 'POST') {
        const next = saveSettings(body || {});
        pushWatchOnlyGame();
        return send(200, { ok: true, settings: next });
      }
      if (path === '/api/detect') {
        return send(200, {
          ok: true,
          ...detectModel(),
          refNames: Object.keys(readCredentialRefs()),
          home: HOME,
        });
      }

// 播放器环境自查：借 tools/setup.py --check --json，缺什么如实说
function setupItems() {
  const py = process.env.XIAOY_PYTHON || 'python';
  const a = spawnSync(py, [join(HERE, 'tools', 'setup.py'), '--check', '--json'], {
    cwd: HERE,
    encoding: 'utf8',
    timeout: 25000,
    windowsHide: true,
  });
  const out = String(a.stdout || '').trim();
  if (!out) {
    return [{ name: '播放器环境', ok: false, detail: '跑不了 tools/setup.py（没装 Python？）' }];
  }
  try {
    const r = JSON.parse(out);
    return (r.items || [])
      .filter((i) => !i.optional)
      .map((i) => ({ name: '· ' + (i.label || i.key), ok: !!i.ok, detail: i.detail || '' }));
  } catch (e) {
    return [{ name: '播放器环境', ok: false, detail: 'setup.py 的输出看不懂：' + out.slice(0, 80) }];
  }
}
      if (path === '/api/check') {
        const settings = loadSettings();
        const ep = resolveEndpoint(settings);
        const host = sameHost(req);
        const player = await probe('http://127.0.0.1:8770/api/state');
        // 桌宠早就不是老 dsh-pet 那套了（那个插件已经不在 bundles 里，探它必然 404）。
        // 现在看自己的：壳在不在、动作有没有、进程跑没跑。
        const mine = petState();
        const items = [
          {
            name: '模型接口',
            ok: !!ep.baseURL && !!ep.model,
            detail: [ep.baseURL || '（空）', ep.model || '（空）', ep.apiKey ? '有 key' : '没有 key'].join(' · '),
          },
          {
            name: '人设文件',
            ok: personaReport(settings.personaFiles).every((p) => p.exists),
            detail: personaReport(settings.personaFiles)
              .map((p) => (p.exists ? `${p.path.split('\\').pop()} ${p.chars} 字` : `${p.path} 不存在`))
              .join('；'),
          },
          {
            name: '桌宠',
            ok: !!(mine.electron && mine.shell && mine.anims.length) && mine.display === 'on' && mine.running,
            detail: [
              mine.display === 'on' ? '在桌上' : '躲起来了',
              mine.running ? '进程在跑' : '进程没跑',
              `${mine.anims.length} 段动作`,
              mine.electron ? '' : '壳不在',
            ].filter(Boolean).join(' · '),
          },
          { name: '播放器服务', ok: !!player.ok, detail: player.ok ? '8770 在线' : player.error || '没开' },
          {
            name: '播放器工具',
            ok: existsSync(join(HERE, 'tools', 'player.py')) && existsSync(join(HERE, 'tools', 'player-shell', 'main.js')),
            detail: existsSync(join(HERE, 'tools', 'player.py')) ? 'tools/player.py 与播放器壳都在' : '缺 tools/player.py',
          },
          {
            name: '自训音色',
            ok: existsSync(join(HERE, 'assets', 'voice', 'XiaoY-0011.wav')) || !!process.env.XIAOY_OWN_REF,
            detail: existsSync(join(HERE, 'assets', 'voice', 'XiaoY-0011.wav'))
              ? '参考音频在 assets/voice'
              : process.env.XIAOY_OWN_REF || '没有参考音频，用自己的声音要先配',
          },
          ...setupItems(),
        ];
        return send(200, { ok: true, items });
      }
      if (path === '/api/setup' && req.method === 'POST') {
        const py = process.env.XIAOY_PYTHON || 'python';
        // 先看装没装：都齐了就直接回「已安装」，不要去跑 pip
        const chk = spawnSync(py, [join(HERE, 'tools', 'setup.py'), '--check', '--json'], {
          cwd: HERE,
          encoding: 'utf8',
          timeout: 120000,
          windowsHide: true,
        });
        let st = null;
        try {
          st = JSON.parse(String(chk.stdout || '').trim().split('\n').pop());
        } catch {
          st = null;
        }
        if (st && st.ok) return send(200, { ok: true, already: true, code: 0, output: '依赖都装好了，不用再装' });
        const r = spawnSync(py, [join(HERE, 'tools', 'setup.py'), '--install'], {
          cwd: HERE,
          encoding: 'utf8',
          timeout: 300000,
          windowsHide: true,
        });
        const tail = (String(r.stdout || '') + String(r.stderr || '')).trim().split('\n').slice(-14).join('\n');
        return send(200, {
          ok: r.status === 0,
          already: false,
          code: r.status,
          output: tail,
          missing: st && Array.isArray(st.items) ? st.items.filter((i) => !i.ok).map((i) => i.label) : [],
        });
      }
      if (path === '/api/chat' && req.method === 'POST') {
        const settings = loadSettings();
        const text = String(body?.text || '').trim();
        if (!text) return send(400, { ok: false, error: '没有内容' });
        const session = readJson(SESSION_FILE, { history: [] });
        const r = await chatOnce(settings, session.history || [], text);
        if (r.ok) {
          session.history = [...(session.history || []), { role: 'user', content: text }, { role: 'assistant', content: r.reply }].slice(-40);
          writeJson(SESSION_FILE, session);
          addUsage(r.usage);
          logInteract(settings, '桌宠', text, r.reply);
        }
        return send(200, r);
      }
      if (path === '/api/petline' && req.method === 'POST') {
        const settings = loadSettings();
        const kind = String(body?.kind || 'talk');
        const talk = petTalkDoc();
        const ask = kind === 'whisper'
          ? '自己嘀咕一句，二十字以内，不用等我回应。'
          : '主动跟我说一句，一句话，二十字以内，别问我要不要帮忙。';
        const r = await chatOnce(settings, [], ask, talk || undefined, '');
        if (r.ok) {
          addUsage(r.usage);
          logInteract(settings, kind === 'whisper' ? '嘀咕' : '开口', '', r.reply);
        }
        return send(200, { ok: !!r.ok, text: (r.reply || '').trim().replace(/^["「]|["」]$/g, ''), error: r.error });
      }
      if (path === '/api/reply' && req.method === 'POST') {
        const settings = loadSettings();
        const text = String(body?.text || '').trim();
        if (!text) return send(200, { ok: false, text: '' });
        const talk = petTalkDoc();
        const tag = String(body?.tag || '桌宠');
        const session = readJson(SESSION_FILE, { history: [] });
        const r = await chatOnce(settings, session.history || [], text, talk || undefined);
        if (r.ok) {
          session.history = [...(session.history || []), { role: 'user', content: text }, { role: 'assistant', content: r.reply }].slice(-40);
          writeJson(SESSION_FILE, session);
          addUsage(r.usage);
          logInteract(settings, tag, text, r.reply);
        }
        return send(200, { ok: !!r.ok, text: (r.reply || '').trim().replace(/^["「]|["」]$/g, ''), error: r.error });
      }
      if (path === '/api/comment' && req.method === 'POST') {
        const settings = loadSettings();
        const title = String(body?.title || '').trim();
        const lines = Array.isArray(body?.lines) ? body.lines.map((x) => String(x || '')).filter(Boolean) : [];
        const imgB64 = typeof body?.image === 'string'
          ? body.image.replace(/^data:image\/[a-z+]+;base64,/i, '').trim()
          : '';
        if (!lines.length && !imgB64) return send(200, { ok: false, text: '' });
        const talk = petTalkDoc();
        // 有图就走视觉：先看懂在干什么，再说一句话，并用 intensity 反过来定这一轮值不值得开口
        if (imgB64) {
          const ask = watchPrompt({
            title,
            lines,
            prevGist: String(body?.gist || ''),
            lastSaid: Array.isArray(body?.last) ? body.last.map((x) => String(x || '')).filter(Boolean) : [],
          });
          const r = await chatOnce(settings, [], ask, talk || undefined, '', [{ b64: imgB64, mime: body?.mime || 'image/jpeg' }]);
          if (!r.ok) return send(200, { ok: false, text: '', error: r.error });
          addUsage(r.usage);
          const j = parseLooseJson(r.reply);
          const sc = String(j.scene || '').trim();
          let txt = String(j.comment || '').trim();
          // 模型没按 JSON 回（只回了一句话）就用原文
          if (!txt && r.reply && r.reply.indexOf('{') < 0) txt = String(r.reply).trim();
          txt = txt.replace(/^["「]|["」]$/g, '');
          let it = Number(j.intensity);
          if (!Number.isFinite(it)) it = 5;
          it = Math.max(0, Math.min(10, it));
          const emo = String(j.emotion || '').trim().slice(0, 6);
          const gist = String(j.gist || '').trim().slice(0, 40);
          if (txt) logInteract(settings, '陪看' + (sc ? '·' + sc.slice(0, 14) : ''), '', txt);
          return send(200, {
            ok: !!txt, text: txt, intensity: it, scene: sc, emotion: emo, gist,
            error: txt ? undefined : '这一屏没什么可说的',
          });
        }
        const ask = [
          '下面是我刚从屏幕上读到的几行字（可能很碎、有错字，也可能只是标题和菜单）。',
          title ? '窗口标题：' + title : '',
          '屏幕上的字：' + lines.slice(0, 20).join(' / '),
          '',
          '用一句话说说你看到这个的时候心里在想什么，像坐在旁边随口讲一句。',
          '要求：不超过24个字；不要复述原文，不要罗列、不要用「你在…」「我看到…」开头；不要提自己在读屏幕；口语，可以有情绪。',
        ].filter(Boolean).join('\n');
        const r = await chatOnce(settings, [], ask, talk || undefined, '');
        if (r.ok) {
          addUsage(r.usage);
          logInteract(settings, '陪看' + (title ? '·' + title.slice(0, 12) : ''), '', r.reply);
        }
        return send(200, { ok: !!r.ok, text: (r.reply || '').trim().replace(/^["「]|["」]$/g, ''), error: r.error });
      }
      if (path === '/api/memory') {
        // 只读：给设置页与排障看索引规模和这次能翻到什么
        const settings = loadSettings();
        const q = String(url.searchParams.get('q') || '');
        return send(200, { ok: true, ...memoryInfo(settings, q), distill: readDistillState(settings), distillOnExit: settings.distillOnExit !== false });
      }
      if (path === '/api/distill' && req.method === 'POST') {
        // 手动提炼一次（设置页按钮）；auto=1 时按「有没有新互动」判断
        const auto = String(body?.auto || '') === '1';
        return send(200, startDistill({ auto }));
      }
      if (path === '/api/balance') {
        return send(200, balanceReport());
      }
      if (path === '/api/memes' && req.method === 'POST') {
        const f = String(body?.file || '');
        return send(200, { ok: true, ...(f ? petMeme(f) : petMemeRandom()) });
      }
      if (path === '/api/session' && req.method === 'POST') {
        writeJson(SESSION_FILE, { history: [] });
        const playerCleared = await clearPlayerDialog();
        return send(200, { ok: true, cleared: true, dialog: playerCleared });
      }
      if (path === '/api/clear-dialog' && req.method === 'POST') {
        const done = await clearPlayerDialog();
        return send(200, { ok: done });
      }
      if (path === '/api/pet' && req.method === 'POST') {
        return send(200, { ok: true, pet: petSet(body || {}) });
      }
      if (path === '/api/pet') {
        return send(200, { ok: true, pet: petState(), legacy: petRead() });
      }
      if (path === '/api/petact' && req.method === 'POST') {
        const doIt = String(body?.do || '');
        if (doIt === 'start') return send(200, { ok: true, ...petStart() });
        if (doIt === 'quit') {
          await handleAction({ action: 'quit' });
          return send(200, { ok: true });
        }
        if (doIt === 'stop') return send(200, { ok: true, ...petStop() });
        if (doIt === 'say') {
          const said = String(body?.text || '在呢');
          const emo = String(body?.emotion || '');
          petSay(said, String(body?.anim || ''), { voice: body?.voice, emotion: emo });
          logInteract(loadSettings(), String(body?.tag || '说话'), '', said);
          return send(200, { ok: true });
        }
        if (doIt === 'hush') {
          // 电话模式里用户接话，正在说的话要立刻停
          return send(200, { ok: true, ...petHush() });
        }
        if (doIt === 'svcrestart') {
          // 改了 player.py 想让它跑新代码：重开 8770 那个 python 服务
          const r = await restartServer();
          return send(200, { ok: !!r.ok, port: r.port });
        }
        if (doIt === 'click') {
          await handleAction({ action: 'click', anim: String(body?.anim || '') });
          return send(200, { ok: true });
        }
        if (doIt === 'walk') {
          await handleAction({ action: 'walk' });
          return send(200, { ok: true });
        }
        if (doIt === 'player') {
          await handleAction({ action: 'player', on: !!body?.on, panel: String(body?.panel || 'none') });
          return send(200, { ok: true });
        }
        if (doIt === 'game') {
          petGame(!!body?.on);
          return send(200, { ok: true, game: !!body?.on });
        }
        if (doIt === 'play') {
          petPlay(String(body?.name || '小Y-待机'), !!body?.loop);
          return send(200, { ok: true });
        }
        return send(400, { ok: false, error: '不认识的 do：' + doIt });
      }
      return send(404, { ok: false, error: 'no such route: ' + path });
    } catch (e) {
      return send(500, { ok: false, error: String(e && e.stack ? e.stack.split('\n')[0] : e) });
    }
  };
}

export function apply(ctx) {
  petInit({
    base: () => (LAST_HOST ? 'http://' + LAST_HOST : ''),
    chat: async (text) => {
      const settings = loadSettings();
      return chatOnce(settings, [], text);
    },
  });
  ctx.effect(() => {
    // 路由只在进程里注册一次，并且**延后重试**：热重载时新实例先 apply、
    // 旧实例后释放，直接 register 会撞 duplicate prefix route "/dsh-xiaoy"。
    const G = globalThis.__xiaoyRoute
      || (globalThis.__xiaoyRoute = { off: null, handler: null, owners: 0 });
    let closed = false;
    G.handler = routes(ctx);
    G.owners += 1;
    const handler = (req, res) => {
      const h = G.handler;
      if (typeof h !== 'function') {
        try { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"ok":false,"error":"plugin reloading"}'); } catch {}
        return;
      }
      return h(req, res);
    };
    const tryRegister = (left) => {
      if (closed || G.off) return;
      try {
        G.off = ctx.webServer.register({ kind: 'prefix', path: ROUTE, handler });
      } catch (e) {
        if (left > 0) setTimeout(() => tryRegister(left - 1), 200);
        else console.warn('xiaoy: 路由注册失败', String(e));
      }
    };
    tryRegister(50);
    return () => {
      closed = true;
      G.owners = Math.max(0, G.owners - 1);
      // 关掉 DSH / 热重载时提炼一次：子进程 detached，不等它，也不让它拖住退出
      try {
        const r = startDistill({ auto: true });
        if (r && r.skipped) console.log('xiaoy: 提炼跳过（' + r.skipped + '）');
        else if (r && r.started) console.log('xiaoy: 提炼已交给子进程 pid=' + r.pid);
      } catch (e) {
        console.warn('xiaoy: 提炼没起来', String(e && e.message));
      }
      petShutdown();
      if (G.owners === 0 && typeof G.off === 'function') {
        try { G.off(); } catch {}
        G.off = null;
        G.handler = null;
      }
    };
  });

  /* 桌宠跟着 DSH 的活儿回应：开始 / 进行中 / 结束（用户 2026-11-30） */
  ctx.effect(() => {
    const RUN = new Set();
    let timer = null;
    let beats = 0;
    const stopTimer = () => {
      if (timer) clearInterval(timer);
      timer = null;
      beats = 0;
    };
    const beat = () => {
      const s = loadSettings();
      if (s.reactTask === false || s.reactTaskProgress === false) return;
      if (RUN.size === 0 || beats >= 8) {
        if (beats >= 8) stopTimer();
        return;
      }
      beats += 1;
      TASK_STAT.seen += 1;
      TASK_STAT.lastAt = new Date().toLocaleString('zh-CN');
      if (petTaskReact('during')) TASK_STAT.during += 1;
      TASK_STAT.running = RUN.size;
    };
    const onStatus = (p) => {
      try {
        const s = loadSettings();
        const key = String((p && p.agent && (p.agent.id || p.agent.sessionId)) || 'agent');
        const st = String((p && p.status) || '');
        TASK_STAT.lastStatus = st;
        TASK_STAT.lastAt = new Date().toLocaleString('zh-CN');
        if (s.reactTask === false) return;
        if (st === 'running') {
          const first = RUN.size === 0;
          RUN.add(key);
          TASK_STAT.running = RUN.size;
          if (first) {
            TASK_STAT.seen += 1;
            if (petTaskReact('start')) TASK_STAT.start += 1;
            if (!timer) timer = setInterval(beat, 90000);
          }
        } else if (st === 'idle') {
          RUN.delete(key);
          TASK_STAT.running = RUN.size;
          if (RUN.size === 0) {
            stopTimer();
            TASK_STAT.seen += 1;
            if (petTaskReact('done')) TASK_STAT.done += 1;
          }
        }
      } catch { /* ignore */ }
    };
    const onError = () => {
      try {
        if (loadSettings().reactTask === false) return;
        TASK_STAT.seen += 1;
        TASK_STAT.lastAt = new Date().toLocaleString('zh-CN');
        if (petTaskReact('fail')) TASK_STAT.fail += 1;
      } catch { /* ignore */ }
    };
    ctx.on('agent/status', onStatus);
    ctx.on('agent/error', onError);
    // 有的版本只发 api-session/status（{sessionId, running}），一起接上
    const onSession = (p) => onStatus({
      agent: { id: (p && p.sessionId) || 'session' },
      status: p && p.running ? 'running' : 'idle',
    });
    ctx.on('api-session/status', onSession);
    try { pushWatchOnlyGame(); } catch {}
    return () => {
      stopTimer();
      try { ctx.off('agent/status', onStatus); } catch {}
      try { ctx.off('agent/error', onError); } catch {}
      try { ctx.off('api-session/status', onSession); } catch {}
    };
  });
}
