/**
 * 小Y · 记忆（宿主侧，纯本地）
 *
 * 两件事，互不打扰：
 *   1. 长期记忆（memoryDir）只读 —— 扫成行级索引，按这句话挑几行当背景。
 *   2. 她跟用户的互动（petMemoryDir\互动\日期.md）只追加 —— 不进上下文，
 *      除非用户点一次「提炼」，提炼结果进摘要.md / 事实卡.md 才被读到。
 *
 * 这里不碰模型：挑行靠两字索引 + 词频权重，几十毫秒。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

export const MEM_DEFAULTS = {
  memoryDir: join(HERE, 'data', 'memory'),
  petMemoryDir: join(HERE, 'data', 'memory', 'pet'),
  memoryTopK: 5,
  distillDays: 7,
};

// 归档/收件箱是流水与旧料，bili/douyin 日报不是给她读的——都不进索引
const SKIP_DIRS = new Set(['归档', '收件箱', '互动', 'bili-reports', 'douyin-reports', 'node_modules']);

const cache = { key: '', at: 0, lines: [], df: new Map() };

function walkMd(dir, out, depth = 0) {
  if (depth > 4 || out.length > 8000) return;
  let ents = [];
  try {
    ents = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of ents) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walkMd(p, out, depth + 1);
    } else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) {
      out.push(p);
    }
  }
}

/** 两字一组做索引词；中文够用，英文短句也能沾上边。 */
function bigrams(text) {
  const t = String(text || '')
    .toLowerCase()
    .replace(/[^\u4e00-\u9fa5a-z0-9]+/g, '');
  const out = new Set();
  for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
  return out;
}

/** 把记忆 md 拆成条目行，顺手算每个二字词出现在多少行（用来压低"今天""怎么"这种大众词）。 */
function memIndex(dir) {
  let stamp = '';
  const files = [];
  walkMd(dir, files);
  const lines = [];
  const df = new Map();
  for (const f of files) {
    let mt = 0;
    try {
      mt = statSync(f).mtimeMs;
    } catch {}
    stamp += f + ':' + mt + ';';
    let text = '';
    try {
      text = readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    const base = f.slice(dir.length).replace(/^[\\/]/, '');
    const leaf = base.split(/[\\/]/).pop();
    // 日记/资料是流水，权重低一档；观察、状态、主题这些提炼过的满权重
    const low = /(^|[\\/])(日记|资料)[\\/]/.test(base) || /^\d{4}-\d{2}-\d{2}\.md$/.test(leaf) ? 0.6 : 1;
    for (const raw of text.split(/\r?\n/)) {
      let s = raw.trim();
      if (!s || s.startsWith('#') || s.startsWith('|') || s.startsWith('```')) continue;
      s = s
        .replace(/^[-*+]\s+/, '')
        .replace(/^\[[ABCD]\]\s*/, '')
        .replace(/\*\*/g, '')
        .trim();
      if (s.length < 8 || s.length > 160) continue;
      lines.push({ s, f: base, w: low });
      for (const g of bigrams(s)) df.set(g, (df.get(g) || 0) + 1);
    }
  }
  return { stamp, lines, df };
}

function refresh(dir) {
  const fresh = memIndex(dir);
  if (cache.key !== fresh.stamp) {
    cache.key = fresh.stamp;
    cache.at = Date.now();
    cache.lines = fresh.lines;
    cache.df = fresh.df;
  }
  return cache;
}

/** 按这句话挑几行最相关的。挑不到就返回空数组，不乱凑。 */
export function pickMemories(query, settings = {}) {
  const dir = settings.memoryDir || MEM_DEFAULTS.memoryDir;
  const k = Math.max(0, Math.min(12, Number(settings.memoryTopK ?? MEM_DEFAULTS.memoryTopK)));
  if (!k || !dir || !existsSync(dir)) return [];
  const idx = refresh(dir);
  const qs = bigrams(query);
  if (!qs.size) return [];
  // 长句只要求命中两组、短句一组即可；准不准靠词频权重，不靠命中数量
  const need = Math.max(1, Math.min(2, Math.round(qs.size * 0.25)));
  const scored = [];
  for (const it of idx.lines) {
    const lowText = it.s.toLowerCase();
    let hit = 0;
    let raw = 0;
    for (const g of qs) {
      if (!lowText.includes(g)) continue;
      hit += 1;
      raw += 1 / Math.log10(2 + (idx.df.get(g) || 1));
    }
    if (hit < need) continue;
    const score = (raw * (it.w || 1)) / Math.log10(12 + it.s.length);
    if (score < 0.35) continue;
    scored.push({ ...it, hit, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const out = [];
  const seen = new Set();
  for (const it of scored) {
    const sig = it.s.slice(0, 24);
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(it);
    if (out.length >= k) break;
  }
  return out;
}

/** 拼成往 system prompt 末尾贴的一段；挑不到就空串。 */
export function memoryBlock(query, settings = {}) {
  const got = pickMemories(query, settings);
  if (!got.length) return '';
  const body = got
    .map((it) => '- ' + (it.s.length > 110 ? it.s.slice(0, 110) + '…' : it.s) + '（' + it.f.replace(/\\/g, '/') + '）')
    .join('\n');
  return '\n\n【你脑子里翻到的事，只当背景，别照念原话】\n' + body;
}

/** 她和用户说过的话，一行一条追加进自己的互动账。 */
export function logInteract(settings, tag, user, pet) {
  try {
    const dir = join(settings.petMemoryDir || MEM_DEFAULTS.petMemoryDir, '互动');
    mkdirSync(dir, { recursive: true });
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const day = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
    const hm = pad(now.getHours()) + ':' + pad(now.getMinutes());
    const cut = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const file = join(dir, day + '.md');
    let out = '';
    if (cut(user)) out += `- ${hm} [${tag}] 你：${cut(user)}\n`;
    if (cut(pet)) out += `- ${hm} [${tag}] 她：${cut(pet)}\n`;
    if (!out) return;
    // 陪看先说一句、播放器又把它当"说话"记一遍 → 同一句在 2 分钟内只留一条
    try {
      const tail = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-4);
      const saidTail = tail.filter((l) => / 她：/.test(l)).map((l) => l.slice(l.indexOf('她：') + 2).trim());
      if (cut(pet) && saidTail.includes(cut(pet))) return;
    } catch {}
    appendFileSync(file, out, 'utf8');
  } catch {}
}

/** 给设置页看的：索引规模、这次能翻到什么。 */
export function memoryInfo(settings = {}, query = '') {
  const dir = settings.memoryDir || MEM_DEFAULTS.memoryDir;
  const files = [];
  let lines = 0;
  if (dir && existsSync(dir)) {
    walkMd(dir, files);
    lines = memIndex(dir).lines.length;
  }
  return {
    dir,
    petDir: settings.petMemoryDir || MEM_DEFAULTS.petMemoryDir,
    topK: settings.memoryTopK ?? MEM_DEFAULTS.memoryTopK,
    files: files.length,
    lines,
    picks: query ? pickMemories(query, settings) : [],
  };
}
