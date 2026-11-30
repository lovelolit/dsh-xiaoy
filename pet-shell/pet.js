// 小Y 桌宠窗口的渲染层：两个视频层交替播（素材自带 alpha，靠滤镜扣一档）+ 冒气泡 + 拖她走
const layers = [document.getElementById('v0'), document.getElementById('v1')];
const bubble = document.getElementById('bubble');
const hit = document.getElementById('hit');

let cur = 0;            // 当前前层下标
let idleFile = null;    // 循环动作（待机）文件
let lastFile = {};      // 每层记自己放的什么

function playing(el) {
  return el && el.dataset.src && !el.paused;
}

/** 切到某个文件：非循环播完回待机；循环的当作新的待机。 */
function playFile(file, loop, rate) {
  if (!file) return;
  const RATE = Number(rate) > 0 ? Number(rate) : 1;
  const src = decodeURI(file);
  if (loop) idleFile = src;

  // 同一个文件已经在某一层上，直接播它，省一次解码
  for (let i = 0; i < 2; i += 1) {
    if (lastFile[i] === src && layers[i].dataset.src === src) {
      const el2 = layers[i];
      el2.loop = !!loop;
      el2.playbackRate = RATE;
      // 关键：这一层多半是被 swapTo 暂停过的，换回来必须重新播；否则画面停在最后
      // 一帧不动（待机就成了「立正」，用户 2026-11-30 报的就是这个）
      if (!loop && el2.ended) { try { el2.currentTime = 0; } catch {} }
      const p2 = el2.play();
      if (p2 && p2.catch) p2.catch(() => {});
      if (i !== cur) swapTo(i);
      return;
    }
  }

  const next = 1 - cur;
  const el = layers[next];
  el.dataset.src = src;
  el.loop = !!loop;
  el.playbackRate = RATE;
  el.src = src;
  el.currentTime = 0;
  const p = el.play();
  if (p && p.catch) p.catch(() => {});
  lastFile[next] = src;
  swapTo(next);
}

/** 换前层：交叉淡入淡出，旧层停掉省电。 */
function swapTo(i) {
  if (i === cur) return;
  const prev = cur;
  cur = i;
  layers[i].classList.add('front');
  layers[prev].classList.remove('front');
  setTimeout(() => {
    if (cur !== prev) {
      try { layers[prev].pause(); } catch {}
    }
  }, 220);
}

layers.forEach((el) => {

  el.addEventListener('ended', () => {
    // 一次性动作播完 → 回待机循环
    if (idleFile && el.dataset.src !== idleFile) playFile(idleFile, true);
  });
});

// —— 气泡与贴纸排队（用户 2026-11-28：同时显示会互相挡住，前一个收起来再显示下一个）——
const overlayQ = [];
let overlayCur = null;              // { kind, timer }
const BUBBLE_MAX = 6200;
const STICKER_MS = 3000;

function overlayEl(kind) {
  return kind === 'say' ? bubble : document.getElementById('sticker');
}

function overlayNext() {
  if (overlayCur) return;
  const item = overlayQ.shift();
  if (!item) return;
  const el = overlayEl(item.kind);
  if (!el) { overlayCur = null; overlayNext(); return; }
  if (item.kind === 'say') el.textContent = item.text;
  else el.src = item.src;
  el.classList.add('show');
  const timer = setTimeout(() => {
    el.classList.remove('show');
    overlayCur = null;
    overlayNext();
  }, Math.max(900, item.wait));
  overlayCur = { kind: item.kind, timer };
}

function overlayPush(item) {
  // 队列别攒太多，最多留三条，旧的先丢
  if (overlayQ.length > 2) overlayQ.splice(0, overlayQ.length - 2);
  overlayQ.push(item);
  // 贴纸排上队时，正在说的那句最多再留 1.2 秒，别让气泡霸屏到贴纸凉了
  if (overlayCur && overlayCur.kind === 'say' && item.kind === 'sticker') {
    clearTimeout(overlayCur.timer);
    overlayCur = {
      kind: 'say',
      timer: setTimeout(() => { bubble.classList.remove('show'); overlayCur = null; overlayNext(); }, 1200),
    };
  }
  overlayNext();
}

function showBubble(text, hold) {
  const s = String(text || '');
  // 有声音在念时给足 25 秒兜底，正常靠 bubbleOff 收；没声音就按字数算
  const wait = hold ? 25000 : Math.max(2600, Math.min(9000, s.length * 300));
  overlayPush({ kind: 'say', text: s, wait });
}

/** 声音念完了：当前气泡立刻收起来（没声音时靠上面的兜底时长自己收）。 */
function overlayEndSay() {
  if (!overlayCur || overlayCur.kind !== 'say') return;
  clearTimeout(overlayCur.timer);
  bubble.classList.remove('show');
  overlayCur = null;
  overlayNext();
}

function showSticker(src) {
  overlayPush({ kind: 'sticker', src, wait: STICKER_MS });
}

window.pet.onAnims((d) => {
  if (!d) return;
  if (d.groups) window.__groups = d.groups;
  // 记下清单，说话时按情绪挑的动作名要能换算成文件地址
  window.__animList = Array.isArray(d.anims) ? d.anims : [];
  window.__animDir = d.dir || '';
  // 收到动作清单就先把待机循环放起来；没有 dir 就退回旧格式（元素带 file）
  const list = Array.isArray(d.anims) ? d.anims : [];
  if (!idleFile && list.length) {
    const pickIdle = (x) => (typeof x === 'string' ? x.includes('待机') : String(x.name || '').includes('待机'));
    const one = list.find(pickIdle) || list[0];
    const url = typeof one === 'string'
      ? (d.dir ? d.dir + '/' + encodeURIComponent(one) + '.webm' : null)
      : (one.file || null);
    if (url) playFile(url, true);
  }
});

/** 动作名 → 文件地址（清单里没有就不播，别猜）。 */
function animUrl(name) {
  const list = window.__animList || [];
  const dir = window.__animDir || '';
  const key = String(name || '');
  if (!key) return null;
  const hit = list.find((x) => (typeof x === 'string' ? x : String((x && x.name) || '')) === key);
  if (!hit) return null;
  if (typeof hit === 'string') return dir ? dir + '/' + encodeURIComponent(hit) + '.webm' : null;
  return hit.file || null;
}

/** 说一句话时换成对应的动作；一次性播完自动回待机。 */
function playAnim(name) {
  const url = animUrl(name);
  if (url) playFile(url, false);
}

window.pet.onMsg((m) => {
  if (!m) return;
  if (m.type === 'play') playFile(m.file, !!m.loop, m.rate);
  else if (m.type === 'visible') {
    if (m.on) {
      const f = layers.find((l) => l.classList.contains('front')) || layers[0];
      if (f && f.paused) f.play().catch(() => {});
    }
  }
  else if (m.type === 'say') {
    showBubble(m.text, m.hold);
    if (m.anim) playAnim(m.anim);
  }
  else if (m.type === 'sticker') showSticker(m.file);
  else if (m.type === 'bubbleOff') overlayEndSay();
});

// ---- 拖动 / 点击 ----
// 关键：位移用「按下点到现在」的累计距离算，不用每次增量累加（窗口跟着挪时增量会失真）
let down = null;
const DRAG_MIN = 14;   // 超过这么多像素才算拖，避免点一下就被当拖动

hit.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  down = { sx: e.screenX, sy: e.screenY, lx: e.screenX, ly: e.screenY, moved: 0 };
  hit.classList.add('dragging');
  try { hit.setPointerCapture(e.pointerId); } catch {}
  e.preventDefault();
});

hit.addEventListener('pointermove', (e) => {
  if (!down) return;
  const dx = e.screenX - down.lx;
  const dy = e.screenY - down.ly;
  if (!dx && !dy) return;
  down.lx = e.screenX;
  down.ly = e.screenY;
  down.moved = Math.max(down.moved, Math.abs(e.screenX - down.sx) + Math.abs(e.screenY - down.sy));
  if (!down.anim) {
    if (down.moved < DRAG_MIN) return;   // 阈值以下：什么都不做，免得手指抖一下就被当成拖
    down.anim = true;
    down.lx = e.screenX;
    down.ly = e.screenY;
    window.pet.dragstart();
    return;
  }
  window.pet.drag(dx, dy);
});

function finish(e) {
  if (!down) return;
  const moved = down.moved;
  const hadAnim = !!down.anim;
  down = null;
  hit.classList.remove('dragging');
  try { hit.releasePointerCapture(e.pointerId); } catch {}
  if (hadAnim) window.pet.dragend();
  if (moved < DRAG_MIN) window.pet.click();
}
hit.addEventListener('pointerup', finish);
hit.addEventListener('pointercancel', (e) => {
  if (!down) return;
  const hadAnim = !!down.anim;
  down = null;
  hit.classList.remove('dragging');
  try { hit.releasePointerCapture(e.pointerId); } catch {}
  if (hadAnim) window.pet.dragend();
});

window.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  window.pet.menu();
});

window.pet.ready();
