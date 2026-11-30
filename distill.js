/**
 * 小Y · 桌宠记忆提炼（独立进程）
 *
 * 为什么要独立进程：提炼要调一次模型（几秒），而它只在 DSH 关闭时触发——
 * 插件进程那时正在被销毁，等不到 fetch 回来。所以由宿主 spawn 一个 detached
 * 的 node 子进程，宿主立刻可以退出，子进程自己跑完、写盘、走人。
 *
 * 输入：环境变量（宿主把已经解好的接口配置传进来，子进程不再读凭证）
 *   XIAOY_BASE     https://api.example.com/v1
 *   XIAOY_MODEL    your-model-name
 *   XIAOY_KEY      Bearer token（可为空）
 *   XIAOY_PETDIR   <插件目录>/data/memory/pet
 *   XIAOY_DAYS     回溯天数（默认 7）
 *   XIAOY_MAX      摘要条数上限（默认 8）
 *   XIAOY_DRY      1 = 只算不写（排障用）
 *   XIAOY_STATE    上次提炼状态文件路径（由宿主传，默认 <PETDIR>/../../runtime/distill.state.json）
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const BASE = (process.env.XIAOY_BASE || '').replace(/\/+$/, '');
const MODEL = process.env.XIAOY_MODEL || '';
const KEY = process.env.XIAOY_KEY || '';
const HERE = dirname(fileURLToPath(import.meta.url));
const PETDIR = process.env.XIAOY_PETDIR || join(HERE, 'data', 'memory', 'pet');
const DAYS = Math.max(1, Math.min(60, Number(process.env.XIAOY_DAYS) || 7));
const MAXN = Math.max(1, Math.min(20, Number(process.env.XIAOY_MAX) || 8));
const DRY = process.env.XIAOY_DRY === '1';
const INTER = join(PETDIR, '互动');
const ARCH = join(INTER, '归档');
const SUMMARY = join(PETDIR, '摘要.md');
const FACTS = join(PETDIR, '事实卡.md');
const STATE = process.env.XIAOY_STATE || join(PETDIR, '..', '..', 'runtime', 'distill.state.json');
const LOG = join(dirname(STATE), 'distill.log');

const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const log = (msg) => {
  try {
    mkdirSync(dirname(LOG), { recursive: true });
    appendFileSync(LOG, `[${stamp()}] ${msg}\n`, 'utf8');
  } catch {}
};
const writeState = (obj) => {
  try {
    mkdirSync(dirname(STATE), { recursive: true });
    writeFileSync(STATE, JSON.stringify(obj, null, 2), 'utf8');
  } catch {}
};
const readText = (f) => {
  try { return readFileSync(f, 'utf8'); } catch { return ''; }
};

function collect() {
  if (!existsSync(INTER)) return { files: [], lines: [] };
  const cutoff = Date.now() - DAYS * 86400000;
  const files = readdirSync(INTER)
    .filter((n) => n.endsWith('.md'))
    .map((n) => {
      const f = join(INTER, n);
      try { return { n, f, t: statSync(f).mtimeMs }; } catch { return null; }
    })
    .filter((x) => x && x.t >= cutoff)
    .sort((a, b) => a.n.localeCompare(b.n));
  const lines = [];
  for (const it of files) {
    for (const raw of readText(it.f).split(/\r?\n/)) {
      const s = raw.trim();
      if (s.startsWith('- ')) lines.push(s);
    }
  }
  // 只送最近的一段，避免一次塞几十万字
  let cap = 14000;
  const picked = [];
  for (let i = lines.length - 1; i >= 0 && cap > 0; i -= 1) {
    picked.unshift(lines[i]);
    cap -= lines[i].length + 1;
  }
  return { files, lines: picked, total: lines.length };
}

const SYS = [
  '你是小Y的「记忆整理员」，负责把她和用户之间的互动流水压成能长期用的记忆。',
  '输出必须是 JSON，形如 {"summary":["…"],"facts":["…"]}，不要别的话、不要代码块围栏。',
  'summary：最多 ' + MAXN + ' 条，每条不超过 40 个汉字。写「发生了什么 / 用户的偏好 / 答应过的事 / 没做完的事」，',
  '要能当作以后聊天的背景。寒暄、重复、一次性的应答不要单独成条。',
  'facts：只放关于用户的长期稳定事实（身份、习惯、设备、约定、正在做的事），每条不超过 30 字；没有就给空数组。',
  '不要用「用户」「他」这种第三人称写，直接写事实陈述。不要编造没有出现在流水里的东西。',
  '流水里「你：」＝用户说的话，「她：」＝小Y自己说的话；别把两句的主语弄反。',
].join('');

async function callModel(userContent) {
  const messages = [{ role: 'system', content: SYS }, { role: 'user', content: userContent }];
  const url = BASE.endsWith('/chat/completions') ? BASE : BASE + '/chat/completions';
  const headers = { 'content-type': 'application/json' };
  if (KEY) headers.authorization = 'Bearer ' + KEY;
  const body = { model: MODEL, messages, temperature: 0.2, max_tokens: 2000, stream: false };
  let r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  let text = await r.text();
  if (!r.ok && (r.status === 404 || r.status === 400)) {
    const rurl = BASE.replace(/\/+$/, '') + '/responses';
    const r2 = await fetch(rurl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: MODEL, input: messages, max_output_tokens: 2000 }),
    });
    text = await r2.text();
    r = r2;
  }
  if (!r.ok) throw new Error(`HTTP ${r.status}：${text.slice(0, 300)}`);
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('接口返回的不是 JSON：' + text.slice(0, 200)); }
  const content =
    data?.choices?.[0]?.message?.content ||
    data?.choices?.[0]?.text ||
    data?.output_text ||
    (data?.output || []).map((o) => (o?.content || []).map((c) => c?.text).join('')).join('') ||
    '';
  return String(content).trim();
}

function parseJson(raw) {
  const s = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try {
      const j = JSON.parse(s.slice(a, b + 1));
      const summary = (Array.isArray(j.summary) ? j.summary : []).map((x) => String(x).trim()).filter(Boolean).slice(0, MAXN);
      const facts = (Array.isArray(j.facts) ? j.facts : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 6);
      if (summary.length) return { summary, facts };
    } catch {}
  }
  // 截断/半个 JSON 也尽量捞：把 summary 段里的字符串抠出来
  const key = s.indexOf('"summary"');
  if (key >= 0) {
    const tail = s.slice(key);
    const got = [...tail.matchAll(/"([^"\\]{6,80})"/g)].map((m) => m[1].trim());
    const summary = got.filter((x) => x !== 'summary' && x !== 'facts' && !/^[a-z]+$/i.test(x)).slice(0, MAXN);
    const fk = s.indexOf('"facts"');
    const facts = fk >= 0
      ? [...s.slice(fk).matchAll(/"([^"\\]{4,60})"/g)].map((m) => m[1].trim()).filter((x) => x !== 'facts').slice(0, 6)
      : [];
    if (summary.length) return { summary, facts };
  }
  // 兜底：把像条目的行当摘要
  const summary = s
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s\-*•\d.、)]+/, '').trim())
    .filter((l) => l && !/^[[{]/.test(l) && !/^["}]|"$/.test(l) && l.length >= 6)
    .slice(0, MAXN);
  return { summary, facts: [] };
}

const norm = (s) => String(s).replace(/[\s，。、；：！？,.!?;:"'「」（）()]/g, '');

/** 两条事实说的是不是同一件事：一边包含另一边，或二元组重合度够高。 */
function samey(a, b) {
  const clean = (s) => norm(s).replace(/(正在|最近|已经|一直|现在|的|了)/g, '');
  const x = clean(a);
  const y = clean(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.includes(y) || y.includes(x)) return true;
  if (Math.min(x.length, y.length) < 10) return false;
  const grams = (s) => {
    const out = new Set();
    for (let i = 0; i + 2 <= s.length; i += 1) out.add(s.slice(i, i + 2));
    return out;
  };
  const gx = grams(x);
  const gy = grams(y);
  let inter = 0;
  for (const g of gx) if (gy.has(g)) inter += 1;
  const union = gx.size + gy.size - inter;
  return union > 0 && inter / union >= 0.62;
}

const FACTS_MAX = 40;

const PLACEHOLDER = /（还没提炼过）|（还没攒下）/;

function appendLines(file, lines, header) {
  let cur = readText(file);
  cur = cur.split(/\r?\n/).filter((l) => !PLACEHOLDER.test(l)).join('\n');
  if (!cur.trim()) cur = '';
  const add = [];
  if (header) add.push('', header);
  for (const l of lines) add.push('- ' + l);
  writeFileSync(file, cur.replace(/\n*$/, '\n') + add.join('\n') + '\n', 'utf8');
}

function addFacts(facts) {
  const cur = readText(FACTS).split(/\r?\n/).filter((l) => !PLACEHOLDER.test(l)).join('\n');
  const olds = cur.split(/\r?\n/).filter((l) => /^- /.test(l)).map((l) => l.replace(/^- (\[A\] )?/, '').trim());
  const add = [];
  for (const f of facts) {
    const k = norm(f);
    if (!k || k.length < 4) continue;
    if (olds.some((o) => samey(o, f)) || add.some((o) => samey(o, f))) continue;
    add.push('- [A] ' + f);
  }
  if (!add.length) return 0;
  let out = (cur.trim() ? cur.replace(/\n*$/, '\n') : '') + add.join('\n') + '\n';
  // 太长就只留最近 40 条（事实卡是给对话当背景的，不是流水账）
  const lines = out.split(/\r?\n/);
  const head = lines.filter((l) => !/^- /.test(l));
  const items = lines.filter((l) => /^- /.test(l));
  if (items.length > FACTS_MAX) out = head.join('\n').replace(/\n*$/, '\n') + items.slice(-FACTS_MAX).join('\n') + '\n';
  writeFileSync(FACTS, out, 'utf8');
  return add.length;
}

function archiveFiles(files) {
  if (!files.length) return 0;
  const ym = new Date().toISOString().slice(0, 7);
  const dir = join(ARCH, ym);
  mkdirSync(dir, { recursive: true });
  let n = 0;
  for (const it of files) {
    let dest = join(dir, it.n);
    if (existsSync(dest)) dest = join(dir, it.n.replace(/\.md$/, '') + '-' + Date.now() + '.md');
    try {
      renameSync(it.f, dest);
      n += 1;
    } catch (e) {
      log('归档失败 ' + it.n + '：' + (e && e.message));
    }
  }
  return n;
}

async function main() {
  const t0 = Date.now();
  if (!BASE || !MODEL) {
    writeState({ at: stamp(), ok: false, error: '宿主没传 XIAOY_BASE / XIAOY_MODEL' });
    log('跳过：缺接口配置');
    return;
  }
  const got = collect();
  if (!got.lines.length) {
    writeState({ at: stamp(), ok: true, skipped: 'no-lines', files: got.files.length, ms: Date.now() - t0 });
    log('跳过：没有可提炼的互动');
    return;
  }
  const head = `下面是 ${got.files.map((f) => f.n).join('、')} 的桌宠互动流水（共 ${got.total} 行，这里送最近 ${got.lines.length} 行）：\n`;
  const known = readText(FACTS)
    .split(/\r?\n/)
    .filter((l) => /^- /.test(l))
    .map((l) => l.replace(/^- (\[A\] )?/, '').trim())
    .filter(Boolean)
    .slice(-FACTS_MAX);
  const knownBlock = known.length
    ? `\n已知的关于用户的事实（这些不要重复，也不要换个说法再说一遍）：\n${known.map((x) => '- ' + x).join('\n')}\n`
    : '';
  let summary = [];
  let facts = [];
  let raw = '';
  for (let i = 0; i < 2; i += 1) {
    raw = await callModel(head + knownBlock + got.lines.join('\n') + (i ? '\n（只输出 JSON，不要解释）' : ''));
    const p = parseJson(raw);
    summary = p.summary;
    facts = p.facts;
    if (summary.length) break;
    log('第 ' + (i + 1) + ' 次没解析出摘要，重试');
  }
  if (!summary.length) {
    writeState({ at: stamp(), ok: false, error: '模型没给出可用摘要', raw: raw.slice(0, 400) });
    log('失败：模型输出解析不出摘要');
    return;
  }
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}`;
  const nFacts = DRY ? 0 : addFacts(facts);
  if (!DRY) {
    appendLines(SUMMARY, summary, `## ${day} 提炼（覆盖 ${got.lines.length} 行）`);
  }
  const moved = DRY ? 0 : archiveFiles(got.files);
  const out = {
    at: stamp(),
    ok: true,
    dry: DRY,
    model: MODEL,
    days: DAYS,
    files: got.files.length,
    lines: got.lines.length,
    entries: summary.length,
    facts: nFacts,
    archived: moved,
    ms: Date.now() - t0,
    summary: summary.slice(0, 8),
  };
  writeState(out);
  log(`完成：${summary.length} 条 / 新事实 ${nFacts} / 归档 ${moved} 个文件 / ${out.ms}ms`);
  if (DRY) console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  writeState({ at: stamp(), ok: false, error: String((e && e.message) || e) });
  log('出错：' + String((e && e.stack) || e));
  process.exitCode = 1;
});
