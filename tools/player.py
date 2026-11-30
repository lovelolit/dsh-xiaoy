# -*- coding: utf-8 -*-
r"""第二模式·星空播放器的本地服务。

- 静态：/            → 工具\player\player.html
        /assets/head.png → 人设\播放器用-小Y头像.png
- 数据：/api/level    → 实时音频频谱（WASAPI 环回，16 段 + 能量 + 峰值 dB）
        /api/state    → 游戏模式/计时/今日话语/是否在说话
        /api/chat     → 收到一句话（写队列、让小Y用嗓子答）
        /api/replies  → 增量取回小Y的回复

跑法：python 工具\player.py --port 8770
"""
import argparse
import json
import os
import sys
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs
import urllib.request
try:
    import noflash  # noqa: F401  子进程统一不弹控制台窗口
except Exception:
    pass

from _paths import HERE, PLUGIN, TMP, ASSETS, ffmpeg  # noqa: E402
ROOT = PLUGIN
BUILD = "2026-11-30-onlygame"   # /api/state 里带出来，确认跑的是不是新代码
PLAYER_DIR = os.path.join(HERE, "player")          # 静态页面放在包里，跟着插件走
HEAD_PNG = os.path.join(ASSETS, "player-head.png")
AUDIO_LIBS = os.path.join(HERE, "audio-libs")
BRAIN_STATE = os.path.join(TMP, "pet-brain-state.json")
MODE_FILE = os.path.join(TMP, "mode.json")

if AUDIO_LIBS not in sys.path:
    sys.path.insert(0, AUDIO_LIBS)

STATE = {
    "game": False,
    "game_manual": None,   # None=跟脑子走；True/False=菜单手动指定
    "game_started_at": time.time(),
    "speaking_until": 0.0,
    "today": 0,
    "per_day": 10,
}
REPLIES = []          # [{id, text, mine, ts}]
REPLY_LOCK = threading.Lock()
LEVEL = {"bands": [0.0] * 16, "energy": 0.0, "peak_db": -100.0}


def measure_loopback():
    """后台线程：WASAPI 环回，产出每帧 16 段能量 + 峰值。"""
    try:
        import numpy as np
        import soundcard as sc
    except Exception as e:
        print("音频库不可用：", e, flush=True)
        return

    spk = sc.default_speaker()
    try:
        mic = sc.get_microphone(id=str(spk.name), include_loopback=True)
    except Exception as e:
        print("环回设备打不开：", e, flush=True)
        return
    print("环回设备：", spk.name, flush=True)

    bands = np.zeros(16)
    while True:
        try:
            data = mic.record(samplerate=48000, numframes=2048)
        except Exception as e:
            print("采集失败，重试：", e, flush=True)
            time.sleep(1.0)
            continue
        mono = data.mean(axis=1) if data.ndim > 1 else data
        rms = float(np.sqrt(np.mean(mono ** 2)) + 1e-9)
        peak = float(np.max(np.abs(mono)) + 1e-9)
        win = np.hanning(len(mono))
        spec = np.abs(np.fft.rfft(mono * win))
        # 16 段对数分箱（80Hz–12kHz）
        freqs = np.fft.rfftfreq(len(mono), 1 / 48000)
        edges = np.logspace(np.log10(80), np.log10(12000), 17)
        cur = np.zeros(16)
        for i in range(16):
            m = (freqs >= edges[i]) & (freqs < edges[i + 1])
            cur[i] = (float(spec[m].mean()) / (len(mono) * 0.25)) if m.any() else 0.0
        # 归一化：按每段幅度的 dB 摊到 -70..0 dB 之间
        db = 20 * np.log10(cur + 1e-9)
        cur = np.clip((db + 70.0) / 70.0, 0, 1)
        bands = bands * 0.55 + cur * 0.45
        LEVEL["bands"] = [round(float(v), 3) for v in bands]
        LEVEL["energy"] = round(min(1.0, rms * 6.0), 3)
        LEVEL["peak_db"] = round(20 * float(np.log10(peak)), 1)


def read_brain():
    """借脑子的状态：今日已说几句、是否在说话、游戏模式。"""
    try:
        with open(BRAIN_STATE, "r", encoding="utf-8") as f:
            st = json.load(f)
        STATE["per_day"] = int(st.get("per_day", STATE["per_day"]))
    except Exception:
        pass
    try:
        with open(MODE_FILE, "r", encoding="utf-8") as f:
            m = json.load(f)
        if "mode" in m:
            STATE["game"] = (m["mode"] == "game")
    except Exception:
        pass


# 情绪 → 动作：用户 2026-11-28 选的「让动作也跟着情绪走」
EMOTION_ANIM = (
    (("开心", "兴奋", "高兴", "惊喜", "欢喜"), "小Y-开心害羞"),
    (("吐槽", "无奈", "坏笑", "得意", "傲娇"), "小Y-傲娇"),
    (("惊讶", "好奇", "紧张"), "小Y-挥手"),
    (("温柔", "认真", "平静", "无聊", "困"), "小Y-待机"),
)


def anim_for(emotion, fallback="小Y-开心害羞"):
    """按情绪挑动作；没匹配上就用 fallback。子串匹配，和插件的 EMOTION_SPEED 一致。"""
    emo = str(emotion or "")
    if not emo:
        return fallback
    for words, anim in EMOTION_ANIM:
        for w in words:
            if w in emo:
                return anim
    return fallback


def pet_say(text, anim="小Y-开心害羞", emotion=""):
    """让小Y说话：气泡与声音都交给「小Y」插件自己的桌宠（/dsh-xiaoy/api/petact）。

    emotion 传「开心/吐槽/温柔…」，插件那边会换算成语速（高兴快一点、吐槽慢一点）；
    动作也跟着情绪走——调用方没指定 anim 时按 EMOTION_ANIM 挑。
    退路：插件不在时退回旧 dsh-pet 的 broadcast。
    """
    if emotion and anim in ("", "小Y-开心害羞"):
        anim = anim_for(emotion, anim or "小Y-开心害羞")
    base = read_pet_base()
    if not base:
        return
    import urllib.request
    mode = str(UI_CFG.get("mode", "bubble"))
    want_voice = bool(PANEL_STATE.get("voice", True)) and mode != "text"
    ok = False
    try:
        body = json.dumps({"do": "say", "text": text, "anim": anim,
                           "voice": want_voice, "emotion": str(emotion or "")}).encode()
        req = urllib.request.Request(base + "/dsh-xiaoy/api/petact", data=body,
                                     headers={"Content-Type": "application/json"})
        r = json.loads(urllib.request.urlopen(req, timeout=12).read().decode("utf-8"))
        ok = bool(r.get("ok"))
    except Exception as e:
        print("插件桌宠说话失败：", repr(e)[:120], flush=True)
    if not ok:
        try:
            b2 = json.dumps({"text": text, "duration": 4200, "speak": False}).encode()
            req = urllib.request.Request(base + "/dsh-pet-7340/broadcast?pet=xiaoy&surface=any",
                                         data=b2, headers={"Content-Type": "application/json"})
            urllib.request.urlopen(req, timeout=8).read()
        except Exception:
            pass
    # 只要开口（气泡也算），HUD 就显示「正在说话」
    STATE["speaking_until"] = time.time() + max(3.0, len(text) / 3.6)
    STATE["today"] += 1   # 只出气泡也算说过一句（进度条按"说过的话"计）


# ---------------- 看：截屏 + 本地 OCR ----------------
_OCR = {"engine": None}


def _ocr_engine():
    if _OCR["engine"] is None:
        import sys as _sys
        lib = os.path.join(HERE, "ocr-libs")
        if os.path.isdir(lib) and lib not in _sys.path:
            _sys.path.insert(0, lib)
        from rapidocr_onnxruntime import RapidOCR
        _OCR["engine"] = RapidOCR()
    return _OCR["engine"]


def _foreground_title():
    try:
        import ctypes
        u = ctypes.windll.user32
        h = u.GetForegroundWindow()
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 2)
        u.GetWindowTextW(h, b, n + 2)
        return b.value.strip()
    except Exception:
        return ""


def fg_rect():
    """前台窗口的屏幕矩形（不含最小化/桌面）。"""
    try:
        import ctypes
        u = ctypes.windll.user32
        h = u.GetForegroundWindow()
        if not h:
            return None
        r = ctypes.wintypes.RECT()
        if not u.GetWindowRect(h, ctypes.byref(r)):
            return None
        w, hh = r.right - r.left, r.bottom - r.top
        if w < 240 or hh < 160:
            return None
        import ctypes as c
        g = c.windll.user32
        x = g.GetSystemMetrics(76)  # 虚拟屏左边界
        y = g.GetSystemMetrics(77)
        return (r.left, r.top, r.right, r.bottom, x, y)
    except Exception:
        return None


SELF_TITLE = "星空播放器"
SELF_TITLES = ("星空播放器", "小Y", "小Y · 星空播放器")


def _is_self(h):
    """是不是我们自己的窗口（播放器、桌宠、以及 electron 的壳）。"""
    t = _win_title(h)
    if t in SELF_TITLES or "星空播放器" in t:
        return True
    try:
        import ctypes
        from ctypes import wintypes
        u = ctypes.windll.user32
        pid = wintypes.DWORD()
        u.GetWindowThreadProcessId(h, ctypes.byref(pid))
        import subprocess
        out = subprocess.run(["tasklist", "/FI", "PID eq %d" % pid.value, "/FO", "CSV", "/NH"],
                             capture_output=True, text=True, encoding="gbk", errors="ignore", timeout=4).stdout
        return "electron.exe" in (out or "").lower() and ("小Y" in t or not t)
    except Exception:
        return False


def _win_title(h):
    try:
        import ctypes
        u = ctypes.windll.user32
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 2)
        u.GetWindowTextW(h, b, n + 2)
        return b.value.strip()
    except Exception:
        return ""


def _win_rect(h):
    try:
        import ctypes
        import ctypes.wintypes as wt
        u = ctypes.windll.user32
        r = wt.RECT()
        if not u.GetWindowRect(h, ctypes.byref(r)):
            return None
        if r.right - r.left < 240 or r.bottom - r.top < 160:
            return None
        return (r.left, r.top, r.right, r.bottom)
    except Exception:
        return None


_LAST = {"h": 0, "t": ""}


def fg_target():
    """要看的那个窗口：前台不是自己就用前台；是自己/桌面就用"上次真正在用的那个"。"""
    import ctypes
    u = ctypes.windll.user32
    fg = u.GetForegroundWindow()
    if fg:
        t = _win_title(fg)
        if t and not _is_self(fg) and _win_rect(fg):
            _LAST["h"], _LAST["t"] = fg, t
            return fg, t
    lh = _LAST["h"]
    if lh and u.IsWindow(lh) and u.IsWindowVisible(lh):
        rc = _win_rect(lh)
        if rc:
            return lh, _LAST["t"]
    h = fg
    seen = 0
    while h and seen < 20:
        title = _win_title(h)
        if title and not _is_self(h) and _win_rect(h):
            return h, title
        h = u.GetWindow(h, 2)
        seen += 1
    return 0, ""


def fg_rect():
    h, title = fg_target()
    if not h:
        return None
    r = _win_rect(h)
    return r if r else None


def see_screen(region=True):
    """看一眼：只看"该看的那个窗口"（会跳过自己）或整屏 → OCR。返回 (title, lines)。"""
    from PIL import ImageGrab
    import numpy as np
    title, im = "", None
    if region:
        h, title = fg_target()
        rc = _win_rect(h) if h else None
        if rc:
            try:
                im = ImageGrab.grab(rc)
            except Exception:
                im = None
    if im is None:
        title = title or _foreground_title()
        im = ImageGrab.grab()
    w, h2 = im.size
    if w > 1500:
        k = 1500.0 / w
        im = im.resize((int(w * k), int(h2 * k)))
    eng = _ocr_engine()
    res, _ = eng(np.array(im.convert("RGB")))
    lines = []
    for item, txt, score in (res or []):
        s = (txt or "").strip()
        if len(s) < 2 or s in lines:
            continue
        if score is not None and float(score) < 0.55:
            continue
        lines.append(s)
        if len(lines) >= 40:
            break
    return title, lines


NOISE_WORDS = ("星空播放器", "看一眼", "今日", "峰值", "频谱", "游戏模式", "ciallo",
               "说点什么", "暂停", "小Y")


def pet_comment(title, lines):
    """把屏上文字交给插件里那个会说话的脑子，让它顺口说一句。失败返回空串。"""
    if not lines:
        return ""
    try:
        import petapi
        base = petapi.discover()
        body = json.dumps({"title": title, "lines": lines[:24]}).encode()
        req = urllib.request.Request(base + "/dsh-xiaoy/api/comment", data=body,
                                     headers={"Content-Type": "application/json"})
        d = json.loads(urllib.request.urlopen(req, timeout=25).read().decode())
        return (d.get("text") or "").strip()
    except Exception as e:
        print("看一眼·模型回话失败：", repr(e)[:80], flush=True)
        return ""


SEE_STATE = {"busy": False, "ts": 0.0}
SEE_LOCK = threading.Lock()


def see_kick():
    """看一眼：立刻应一声，想好了再补一句。返回 (马上说出口的那句, 是否真的开始了)。"""
    with SEE_LOCK:
        if SEE_STATE["busy"]:
            return "还在看呢", False
        SEE_STATE["busy"] = True
        SEE_STATE["ts"] = time.time()
    quick = "嗯，我看看"
    try:
        pet_say(quick)  # 这句也要出声
    except Exception:
        pass
    add_note(quick, False)

    def work():
        try:
            txt = see_reply()
            if txt:
                pet_say(txt)
                add_note(txt, False)
                SEE_STATE["last"] = txt
        except Exception as e:
            print("看一眼失败：", repr(e)[:100], flush=True)
        finally:
            SEE_STATE["busy"] = False

    threading.Thread(target=work, daemon=True).start()
    return quick, True


def see_reply():
    """把"看到了什么"编成一句能说出口的话（≤40 字）。"""
    title, lines = see_screen()
    busy = [s for s in lines
            if not s.isdigit() and len(s) <= 18 and not any(w in s for w in NOISE_WORDS)]
    if not busy:
        return "屏幕这块我什么都没读出来，可能全是图。"
    said = pet_comment(title, busy)
    if said:
        return said[:40]
    pick = busy[:3]
    tail = "、".join(pick)
    if title:
        who = title if len(title) <= 14 else title[:14] + "…"
        txt = "你在%s，%s" % (who, tail)
    else:
        txt = "屏上写着%s" % tail
    return txt[:40]


# ---------------- 听：麦克风录音 + 本地 whisper ----------------
FABRIC_PY = os.environ.get("XIAOY_FABRIC_PY", "")
ASR_PY = os.path.join(HERE, "asr.py")
ASR_WORKER = os.path.join(HERE, "asr-worker.py")
_PHONE = {"stream": None, "asr": None}



# ---------------- 录音开关（点一下开始、再点一下结束，最多 20 秒） ----------------
REC = {"proc": None, "wav": None, "src": "mic", "at": 0.0}


def hear_start(src="mic", sec=20.0):
    """开一个 ffmpeg 录音进程；返回 (ok, 说明)。"""
    import subprocess
    p0 = REC.get("proc")
    if p0 is not None and p0.poll() is None:
        return False, "已经在录了"
    wav = os.path.join(os.environ.get("TEMP", ROOT), "xy-hear-%d.wav" % int(time.time()))
    ff = ffmpeg()
    dev = "audio=麦克风 (EH925 Ultra)"
    cmd = [ff, "-y", "-loglevel", "error", "-f", "dshow", "-i", dev,
           "-t", str(int(sec)), "-ar", "16000", "-ac", "1", wav]
    try:
        p = subprocess.Popen(cmd, stdin=subprocess.PIPE,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception as e:
        return False, repr(e)[:100]
    REC.update({"proc": p, "wav": wav, "src": src, "at": time.time()})
    return True, wav


def _asr_wav(wav):
    import subprocess
    try:
        subprocess.run([FABRIC_PY, ASR_PY, wav], capture_output=True, timeout=180)
    except Exception as e:
        return "", repr(e)[:100]
    txt_path = os.path.splitext(wav)[0] + ".txt"
    out = ""
    try:
        with open(txt_path, "r", encoding="utf-8") as f:
            out = f.read().strip()
    except Exception:
        pass
    return out, ("" if out else "没听到声音")


# ---------------- 连续对话（像打电话） ----------------
CALL = {"on": False}


def _similar(a, b):
    try:
        import difflib
        return difflib.SequenceMatcher(None, (a or "").strip(), (b or "").strip()).ratio() >= 0.70
    except Exception:
        return False


def call_worker_legacy():
    while CALL.get("on"):
        try:
            if time.time() < float(STATE.get("speaking_until", 0)):
                time.sleep(0.35)
                continue
            wav = hear_record(2.5, "mic")
            txt, err = _asr_wav(wav)
            txt = (txt or "").strip()
            if len(txt) < 2:
                continue
            with REPLY_LOCK:
                last = REPLIES[-1].get("text") if REPLIES else ""
            if _similar(txt, last):          # 自己的回声
                continue
            add_note(txt, mine=True)
            try:
                _answer(txt)
            except Exception:
                pass
        except Exception as e:
            print("连续对话出错：", repr(e)[:120], flush=True)
            time.sleep(1.0)


def hush_speech():
    """打断：把她正在说的话掐掉（气泡留着，声音停）。"""
    try:
        import winsound
        winsound.PlaySound(None, winsound.SND_PURGE)
    except Exception:
        pass
    STATE["speaking_until"] = 0
    base = read_pet_base()
    if not base:
        return
    try:
        req = urllib.request.Request(base + "/dsh-xiaoy/api/petact",
                                     data=json.dumps({"do": "hush"}).encode("utf-8"),
                                     headers={"Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=6).read()
    except Exception as e:
        log_once("hush-fail", e)


def _phone_get():
    """打电话用的常驻麦克风流和常驻转写进程，整通电话只起一次。"""
    try:
        import phone as _p
    except Exception as e:
        log_once("phone-import", e)
        return None, None
    st = _PHONE.get("stream")
    if st is None:
        st = _p.Phone(os.path.join(ROOT, ".tmp"))
        if not st.start():
            log_once("phone-open", st.mic.err or "麦克风打不开")
            return None, None
        _PHONE["stream"] = st
    asr = _PHONE.get("asr")
    if asr is None:
        asr = _p.AsrWorker(FABRIC_PY, ASR_WORKER)
        _PHONE["asr"] = asr
    return st, asr


def call_worker():
    """打电话：听你说话到静音才收（VAD 断句）→ 常驻转写 → 回一句；她说话时能被打断。"""
    st, asr = _phone_get()
    if st is None:
        print("打电话退回老路子（常驻麦克风没起来）", flush=True)
        return call_worker_legacy()
    while CALL.get("on"):
        try:
            speaking = time.time() < float(STATE.get("speaking_until", 0))
            st.set_speaking(speaking)
            kind, payload = st.poll(0.4)
            if kind == "interrupt":
                hush_speech()
                continue
            if kind == "error":
                log_once("phone", payload)
                time.sleep(1.0)
                continue
            if kind != "utterance":
                continue
            txt, err = asr.text(payload)
            txt = (txt or "").strip()
            if len(txt) < 2:
                continue
            with REPLY_LOCK:
                last = REPLIES[-1].get("text") if REPLIES else ""
            if _similar(txt, last):          # 自己的回声
                continue
            add_note(txt, mine=True)
            try:
                _answer(txt)
            except Exception:
                pass
            try:
                st.flush()                   # 她回答这段时间的麦克风声音不算数
            except Exception:
                pass
        except Exception as e:
            print("连续对话出错：", repr(e)[:120], flush=True)
            time.sleep(0.6)
    try:
        st.close()
    except Exception:
        pass
    try:
        if asr:
            asr.close()
    except Exception:
        pass
    _PHONE.update({"stream": None, "asr": None})


def call_set(on):
    on = bool(on)
    if on and not CALL.get("on"):
        CALL["on"] = True
        import threading
        threading.Thread(target=call_worker, daemon=True).start()
        return True, "开着了，说话就行"
    if not on:
        CALL["on"] = False
        return True, "关了"
    return True, "本来就开着"


def hear_finish():
    """收掉录音进程 → 转文字。"""
    p = REC.get("proc")
    wav = REC.get("wav")
    REC.update({"proc": None, "wav": None})
    if p is None:
        return "", "没在录"
    try:
        if p.poll() is None:
            try:
                p.stdin.write(b"q")
                p.stdin.flush()
            except Exception:
                pass
            try:
                p.wait(timeout=8)
            except Exception:
                p.terminate()
    except Exception:
        pass
    if not wav or not os.path.exists(wav) or os.path.getsize(wav) < 4000:
        return "", "没录到声音（麦克风有没有开？）"
    return _asr_wav(wav)


# ---------------- 对话清理 ----------------
DAY_FILE = os.path.join(TMP, "chat-day.txt")


def chat_clear(reason=""):
    """清空对话：内存里的 REPLIES + 磁盘历史。返回清掉了多少条。"""
    with REPLY_LOCK:
        n = len(REPLIES)
        REPLIES.clear()
    try:
        if os.path.exists(HIST_FILE):
            os.remove(HIST_FILE)
    except Exception:
        pass
    try:
        HIST_SEEN["n"] = 0
    except Exception:
        pass
    try:
        STATE["epoch"] = int(STATE.get("epoch", 0)) + 1
    except Exception:
        pass
    print("对话已清理（%s）：%d 条" % (reason or "-", n), flush=True)
    return n


def daily_guard():
    """跨天自动清一次对话（每天第一次被访问时触发）。"""
    import datetime
    today = datetime.date.today().isoformat()
    old = ""
    try:
        with open(DAY_FILE, "r", encoding="utf-8") as f:
            old = f.read().strip()
    except Exception:
        old = ""
    if old != today:
        chat_clear("new-day" if old else "first-run")
        try:
            with open(DAY_FILE, "w", encoding="utf-8") as f:
                f.write(today)
        except Exception:
            pass


def hear_record(sec=4.0, src="mic"):
    """录一段声音，返回 wav 路径。src=mic 用麦克风（ffmpeg dshow），src=loop 用系统声音（WASAPI 环回）。"""
    wav = os.path.join(os.environ.get("TEMP", ROOT), "xy-hear.wav")
    if src == "loop":
        import sys as _sys
        lib = os.path.join(HERE, "audio-libs")
        if os.path.isdir(lib) and lib not in _sys.path:
            _sys.path.insert(0, lib)
        import numpy as np
        import soundcard as sc
        import wave
        fr = 16000
        spk = sc.default_speaker()
        mic = sc.get_microphone(id=str(spk.name), include_loopback=True)
        buf = []
        with mic.recorder(samplerate=fr, channels=1) as rec:
            need = int(sec * fr)
            while sum(len(b) for b in buf) < need:
                buf.append(rec.record(numframes=min(4096, need)))
        data = np.concatenate(buf)[:need]
        arr = (np.clip(data, -1, 1) * 32767).astype("int16")
        with wave.open(wav, "wb") as f:
            f.setnchannels(1)
            f.setsampwidth(2)
            f.setframerate(fr)
            f.writeframes(arr.tobytes())
        return wav

    import subprocess
    ff = ffmpeg()
    dev = "audio=麦克风 (EH925 Ultra)"
    cmd = [ff, "-y", "-loglevel", "error", "-f", "dshow", "-i", dev,
           "-t", str(sec), "-ar", "16000", "-ac", "1", wav]
    r = subprocess.run(cmd, capture_output=True, timeout=60)
    if not os.path.exists(wav) or os.path.getsize(wav) < 4000:
        err = (r.stderr or b"").decode("utf-8", "ignore").strip().splitlines()
        raise RuntimeError(err[-1][:120] if err else "录音失败")
    return wav


def hear_text(sec=4.0, src="mic"):
    """听一句：录音 → whisper → 文字。"""
    import subprocess
    wav = hear_record(sec, src)
    r = subprocess.run([FABRIC_PY, ASR_PY, wav], capture_output=True, timeout=180)
    txt_path = os.path.splitext(wav)[0] + ".txt"
    out = ""
    try:
        with open(txt_path, "r", encoding="utf-8") as f:
            out = f.read().strip()
    except Exception:
        pass
    if not out:
        err = (r.stderr or b"").decode("utf-8", "ignore").strip().splitlines()
        return "", (err[-1][:120] if err else "没听到声音")
    return out, ""


# ---------------- 动：键鼠操作（默认关，需在设置里打开） ----------------
def _u():
    import ctypes
    return ctypes.windll.user32


def act_do(kind, x=None, y=None, text=""):
    """执行一个动作。kind: move|click|dclick|type|key|scroll。返回一句说明。"""
    if not int(UI_CFG.get("allowAct", 0)):
        return None, "设置里没打开「允许操作电脑」"
    u = _u()
    try:
        import ctypes
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        pass
    if kind in ("move", "click", "dclick"):
        if x is None or y is None:
            return None, "缺坐标"
        u.SetCursorPos(int(x), int(y))
        time.sleep(0.12)
        if kind != "move":
            u.mouse_event(0x0002, 0, 0, 0, 0)
            time.sleep(0.05)
            u.mouse_event(0x0004, 0, 0, 0, 0)
            if kind == "dclick":
                time.sleep(0.06)
                u.mouse_event(0x0002, 0, 0, 0, 0)
                time.sleep(0.05)
                u.mouse_event(0x0004, 0, 0, 0, 0)
        return {"move": "把鼠标挪到（%d,%d）" % (x, y),
                "click": "点了（%d,%d）" % (x, y),
                "dclick": "双击了（%d,%d）" % (x, y)}[kind], ""
    if kind == "type":
        if not text:
            return None, "没给文字"
        # 用剪贴板最稳（中文、标点都能进）
        try:
            import subprocess
            subprocess.run(["powershell", "-NoProfile", "-Command",
                            "Set-Clipboard -Value ([Console]::In.ReadToEnd())"],
                           input=text.encode("utf-8"), capture_output=True, timeout=20)
            time.sleep(0.2)
            u.keybd_event(0x11, 0, 0, 0)      # Ctrl down
            u.keybd_event(0x56, 0, 0, 0)      # V
            u.keybd_event(0x56, 0, 2, 0)
            u.keybd_event(0x11, 0, 2, 0)
            time.sleep(0.15)
            return "敲了：%s" % text[:20], ""
        except Exception as e:
            return None, repr(e)[:80]
    if kind == "key":
        codes = {"enter": 0x0D, "tab": 0x09, "esc": 0x1B, "space": 0x20,
                 "backspace": 0x08, "up": 0x26, "down": 0x28, "left": 0x25, "right": 0x27}
        vk = codes.get((text or "").strip().lower())
        if not vk:
            return None, "这个键不在白名单"
        u.keybd_event(vk, 0, 0, 0)
        u.keybd_event(vk, 0, 2, 0)
        return "按了 %s" % text.strip().lower(), ""
    if kind == "scroll":
        n = int(text or "0")
        u.mouse_event(0x0800, 0, 0, n * 120, 0)
        return "滚了 %d 格" % n, ""
    return None, "不认识的动作"


def _cjk(s):
    """数一数这行里有几个汉字：少于 2 个基本是按钮/符号，不值得念。"""
    return sum(1 for ch in s or "" if "\u4e00" <= ch <= "\u9fff")


def _meaningful(title, lines):
    """挑出"能看懂的那几行"：去纯数字、去过长、去噪声词、去重。

    之前这里直接调了一个不存在的函数，陪看每轮都 NameError，等于从来没跑通过。
    """
    keep = []
    for s in lines or []:
        s = (s or "").strip()
        if not s or s.isdigit():
            continue
        if len(s) > 18:
            continue
        if any(w in s for w in NOISE_WORDS):
            continue
        if _cjk(s) < 2:
            continue
        if s in keep:
            continue
        keep.append(s)
        if len(keep) >= 8:
            break
    return keep


# ---------------- 陪看 B 版：先算画面变化分，变了才交给看图的脑子 ----------------
# 和旧版的区别：旧版每 3 秒截屏做一次 OCR，噪音大、看不到画面、CPU 也重；
# 现在每 tick 秒只抓一张小图算变化分（64×36 网格，约 0.2ms），变化够大才把
# 最近两帧拼成一张 JPEG 交给视觉模型，模型回 {scene, comment, intensity}，
# intensity 反过来决定这一轮开不开口。图只当一次性输入，不进对话历史。
_WATCH = {"last_sig": "", "last_at": 0.0, "said_at": 0.0, "hits": [], "recent": [],
          "buf": [], "score": 0.0, "quiet": 0, "scene": "", "gist": "", "emotion": ""}


def _grab_small(max_w=320):
    """抓"该看的那个窗口"（会跳开自己）的一张小图，顺带拿标题。"""
    from PIL import ImageGrab
    h, title = fg_target()
    rc = _win_rect(h) if h else None
    im = None
    if rc:
        try:
            im = ImageGrab.grab(rc)
        except Exception:
            im = None
    if im is None:
        title = title or _foreground_title()
        im = ImageGrab.grab()
    w, hh = im.size
    if w > max_w:
        k = max_w / float(w)
        im = im.resize((max_w, max(1, int(hh * k))))
    return title, im.convert("RGB")


def _change_score(a, b, gw=64, gh=36):
    """两帧的差别分（0–255）：缩到 64×36 网格，RGB 加权平均绝对差。"""
    import numpy as np
    if a is None or b is None:
        return 255.0
    if a.size != b.size:
        b = b.resize(a.size)
    # PIL 的 resize 是必需的：直接把大图塞进 numpy 会吃到几十 MB
    x = np.asarray(a.resize((gw, gh)), dtype=np.float32)
    y = np.asarray(b.resize((gw, gh)), dtype=np.float32)
    d = np.abs(x - y)
    w = np.array([0.4, 0.4, 0.2], dtype=np.float32)
    return float((d * w).sum(axis=2).mean())


def _stitch(frames, tile_w=640, pad=8):
    """把两帧横着拼成一张：既省 token，又让模型看出"前后变了什么"。"""
    from PIL import Image
    ims = []
    for im in frames:
        w, h = im.size
        k = tile_w / float(w)
        ims.append(im.resize((tile_w, max(1, int(h * k)))))
    hh = max(i.size[1] for i in ims)
    out = Image.new("RGB", (tile_w * len(ims) + pad * (len(ims) - 1), hh), (10, 10, 12))
    x = 0
    for im in ims:
        out.paste(im, (x, 0))
        x += im.size[0] + pad
    return out


def _ask_watch(title, img, gist="", last=None):
    """把整张图交给会看图的脑子，回 (那句话, 强度, 这一屏的摘要, 情绪)。"""
    try:
        import io
        import base64
        import petapi
        im = img
        if im.size[0] > 1280:
            k = 1280.0 / im.size[0]
            im = im.resize((1280, max(1, int(im.size[1] * k))))
        buf = io.BytesIO()
        im.save(buf, format="JPEG", quality=72, optimize=True)
        b64 = base64.b64encode(buf.getvalue()).decode()
        base = petapi.discover()
        body = json.dumps({"title": title, "image": b64, "mime": "image/jpeg",
                           "gist": gist or "", "last": list(last or [])[:2]}).encode()
        req = urllib.request.Request(base + "/dsh-xiaoy/api/comment", data=body,
                                     headers={"Content-Type": "application/json"})
        d = json.loads(urllib.request.urlopen(req, timeout=45).read().decode())
        txt = (d.get("text") or "").strip()
        try:
            it = max(0.0, min(10.0, float(d.get("intensity"))))
        except Exception:
            it = 5.0
        return txt, it, (d.get("gist") or "").strip(), (d.get("emotion") or "").strip(), (d.get("scene") or "").strip()
    except Exception as e:
        print("陪看·看图失败：", repr(e)[:100], flush=True)
        return "", 5.0, "", "", ""


def _remark(title, lines):
    """把看到的东西说成一句人话（短、带一点偏好，不堆形容词）。"""
    import random
    good = [s for s in _meaningful(title, lines) if _cjk(s) >= 3]
    if not good:
        return ""
    said = pet_comment(title, good[:6])
    if said:
        return said[:40]
    pick = random.choice(good[:3])
    who = title if len(title) <= 12 else title[:12] + "…"
    cands = [
        "「%s」这句有意思" % pick,
        "你在%s，我看到「%s」" % (who, pick),
        "%s里「%s」，我跟着看了一会儿" % (who, pick),
        "「%s」——这段我记住了" % pick,
    ]
    return random.choice(cands)[:36]


def watch_loop():
    """陪看：先算画面变化分，变了才看图；强度决定这一轮开不开口。

    节奏靠"内容"不靠"秒数"：屏幕没动就一直闭嘴（现在就安静），
    动起来才可能说话；两次开口至少隔 watchGap 秒，每小时不超过 activity 句。
    """
    import random
    prev = None
    while True:
        try:
            time.sleep(1.0)
            if int(UI_CFG.get("onlygame", 1)) and not STATE.get("game"):
                prev = None
                continue
            if not int(UI_CFG.get("watch", 0)) or int(UI_CFG.get("paused", 0)):
                prev = None
                continue
            tick = max(1, int(UI_CFG.get("watchTick", 3)))
            if time.time() - _WATCH["last_at"] < tick:
                continue
            _WATCH["last_at"] = time.time()
            per_day = int(UI_CFG.get("cap", 10) or 0)
            if per_day and STATE.get("today", 0) >= per_day:
                continue
            if time.time() < STATE.get("speaking_until", 0):
                continue          # 她正在说话，别插嘴
            title, im = _grab_small()
            if prev is None:          # 第一帧只当基准，别拿它当"屏幕变了"而立刻开口
                prev = im
                _WATCH["said_at"] = _WATCH["said_at"] or time.time()   # 沉默计时从开机起算
                continue
            score = _change_score(prev, im)
            prev = im
            _WATCH["score"] = round(score, 1)
            if score < float(UI_CFG.get("watchScore", 6)):
                _WATCH["quiet"] += 1
                continue
            _WATCH["buf"].append(im)
            _WATCH["buf"] = _WATCH["buf"][-2:]
            now = time.time()
            gap = max(5, int(UI_CFG.get("watchGap", 20)))   # 两次开口最短间隔
            if now - _WATCH["said_at"] < gap:
                continue
            hourly = max(1, int(UI_CFG.get("activity", 5)))
            _WATCH["hits"] = [x for x in _WATCH["hits"] if now - x < 3600]
            if len(_WATCH["hits"]) >= hourly:
                continue
            txt, it, gist, emo, sc = _ask_watch(title, _stitch(_WATCH["buf"]),
                                                _WATCH.get("gist", ""), _WATCH["recent"])
            if gist:
                _WATCH["gist"] = gist       # 留给下一轮，串起前后文
            if sc:
                _WATCH["scene"] = sc
            if emo:
                _WATCH["emotion"] = emo
            if not txt:
                continue
            # 说的是同一件事就别再说一遍（近 5 句里有一句像就算了）
            if any(_similar(txt, old) for old in _WATCH["recent"]):
                continue
            base_p = max(0, min(100, int(UI_CFG.get("watchProb", 45)))) / 100.0
            p = base_p * (0.4 + it / 10.0 * 1.2)      # 强度 0→0.4 倍，10→1.6 倍
            if random.random() > min(1.0, p):
                _WATCH["last_sig"] = txt
                continue
            if _is_mute(txt) or txt in _WATCH["recent"]:
                continue
            _WATCH["recent"] = ([txt] + _WATCH["recent"])[:5]
            _WATCH["said_at"] = now
            _WATCH["hits"].append(now)
            _WATCH["buf"] = []
            pet_say(txt, emotion=_WATCH.get("emotion", ""))   # 情绪带去语音：高兴快一点、吐槽带点懒
            add_note(txt, False)   # 桌宠那边也会报一次，去重交给 add_note
        except Exception as e:
            print("陪看出错：", repr(e)[:120], flush=True)


def play_audio(data):
    """mp3 → wav（ffmpeg）→ winsound 播放，播放在后台线程。"""
    import subprocess, tempfile, threading, winsound
    tmp = os.path.join(ROOT, ".tmp")
    os.makedirs(tmp, exist_ok=True)
    mp3 = os.path.join(tmp, "pet-speak.mp3")
    wav = os.path.join(tmp, "pet-speak.wav")
    with open(mp3, "wb") as fh:
        fh.write(data)
    ff = ffmpeg()
    try:
        vol = max(0, min(100, int(UI_CFG.get("volume", 58)))) / 100.0
        af = "volume=%.2f" % vol if vol < 0.999 else "anull"
        subprocess.run([ff, "-y", "-loglevel", "error", "-i", mp3, "-af", af, wav],
                       capture_output=True, timeout=40)
    except Exception as e:
        print("转码失败：", repr(e)[:120], flush=True)
        return
    def _go():
        try:
            winsound.PlaySound(wav, winsound.SND_FILENAME)
        except Exception as e:
            print("播放失败：", repr(e)[:120], flush=True)
    threading.Thread(target=_go, daemon=True).start()


def read_pet_base():
    """端口每次重启都会变，交给 petapi 去找（缓存→配置→扫端口）。"""
    try:
        sys.path.insert(0, HERE)
        import petapi
        return petapi.discover()
    except Exception:
        return None


REPLY_POOL = [
    "在呢，这一局打得挺稳。",
    "先歇口气吧，我看着呢。",
    "这波不错，比刚才那下好。",
    "不用管我，你专心打。",
]


def _watch_mode():
    """跟着 pet-brain 的模式走：只有 game 才算游戏模式，计时按单局算。"""
    last = None
    while True:
        try:
            with open(BRAIN_STATE, encoding="utf-8") as fh:
                mode = (json.load(fh) or {}).get("mode")
        except Exception:
            mode = None
        manual = STATE.get("game_manual")
        if manual is not None:
            mode = "game" if manual else "none"
        if mode != last:
            if mode == "game":
                STATE["game"] = True
                STATE["game_started_at"] = time.time()
            elif last == "game":
                STATE["game"] = False
                STATE["elapsed"] = time.time() - STATE["game_started_at"]
            last = mode
        time.sleep(2)


threading.Thread(target=_watch_mode, daemon=True).start()


WINDOW_TITLE = "星空播放器"
# 内容尺寸（浏览器客户区），窗口外框 = 宽 +16、高 +8
PANEL_STATE = {"panel": "none", "size": "l", "head": True, "voice": True}
UI_FILE = os.path.join(TMP, "ui-settings.json")
HIST_FILE = os.path.join(TMP, "chat-history.json")
HIST_SEEN = {"n": -1}


def add_note(text, mine=False, window=4.0):
    """往对话里记一条；同一条在 4 秒内重复到（气泡/语音各报一次）就只留一条。"""
    text = str(text or "").strip()
    if not text:
        return False
    now = time.time()
    with REPLY_LOCK:
        # 看她/他最近几条：气泡报一次、语音报一次、调用方再补一次，都在几毫秒内，
        # 只看最后一条会漏（中间插进别的行就判不出重），所以扫最近 4 条。
        for prev in reversed(REPLIES[-4:]):
            if prev.get("text") == text and now - float(prev.get("ts") or 0) < window:
                return False
        REPLIES.append({"id": len(REPLIES) + 1, "text": text,
                        "mine": bool(mine), "ts": now})
    return True


def hist_save():
    """把对话记到磁盘，重启也还在（只留最近 200 条）。"""
    try:
        with REPLY_LOCK:
            items = list(REPLIES)[-200:]
        with open(HIST_FILE, "w", encoding="utf-8") as f:
            json.dump(items, f, ensure_ascii=False)
        HIST_SEEN["n"] = len(REPLIES)
    except Exception:
        pass


def hist_load():
    try:
        with open(HIST_FILE, "r", encoding="utf-8") as f:
            items = json.load(f) or []
        with REPLY_LOCK:
            base = len(REPLIES)
            for i, it in enumerate(items[-200:]):
                REPLIES.append({"id": base + i + 1, "text": it.get("text", ""),
                                "mine": bool(it.get("mine")), "ts": it.get("ts", 0)})
        HIST_SEEN["n"] = len(REPLIES)
    except Exception:
        pass


def hist_tick():
    while True:
        time.sleep(2.0)
        if len(REPLIES) != HIST_SEEN["n"]:
            hist_save()

UI_CFG = {"mode": "bubble", "volume": 58, "activity": 10, "look": 20, "alpha": 74, "cap": 10,
          "allowAct": 0, "watch": 0, "actMode": "confirm", "petShow": 1, "paused": 0,
          # 陪看 B 版：watchScore=变化分门槛(0-60)、watchTick=多久瞄一眼(秒)、
          # watchProb=基准开口概率(%)、watchGap=两次开口最短间隔(秒)
          "watchScore": 6, "watchTick": 3, "watchProb": 45, "watchGap": 20,
          # onlygame=只在游戏模式看屏幕（1 开 0 关，默认开）：非游戏模式下不进截图/OCR 流程
          "onlygame": 1}
CAPS = (0, 1, 10, 100, 99999)          # 99999 当"无限"用


def ui_load():
    """把上次的设置读回来（重启也记得）。"""
    try:
        with open(UI_FILE, "r", encoding="utf-8") as f:
            d = json.load(f)
        for k in list(UI_CFG):
            if k in d:
                UI_CFG[k] = d[k]
    except Exception:
        pass
    # 陪看每次开机都从「关」开始（2026-11-30 定）
    UI_CFG["watch"] = 0


    # 陪看每次开机都从「关」开始（2026-11-30 定）
    UI_CFG["watch"] = 0


def ui_save():
    try:
        with open(UI_FILE, "w", encoding="utf-8") as f:
            json.dump(UI_CFG, f, ensure_ascii=False)
    except Exception:
        pass


def pet_ctl(show):
    """show or hide the desktop pet through the plugin API."""
    try:
        import petapi
        base = petapi.discover()
        body = json.dumps({"display": "on" if show else "off"}).encode()
        req = urllib.request.Request(base + "/dsh-xiaoy/api/pet", data=body,
                                     headers={"Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=10).read()
        UI_CFG["petShow"] = 1 if show else 0
        ui_save()
        return True
    except Exception as e:
        try:
            with open(os.path.join(tempfile.gettempdir(), "pet-ctl-error.txt"), "a", encoding="utf-8") as fh:
                fh.write("%s %r" % (time.strftime("%H:%M:%S"), e) + chr(10))
        except Exception:
            pass
        return False


def pet_game(on):
    """切游戏模式 / 退回桌宠模式（走插件的 game 动作）。"""
    try:
        import petapi
        base = petapi.discover()
        body = json.dumps({"do": "game", "on": bool(on)}).encode()
        req = urllib.request.Request(base + "/dsh-xiaoy/api/petact", data=body,
                                     headers={"Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=25).read()
        STATE["game_manual"] = bool(on)
        if not on:
            STATE["game"] = False
        return True
    except Exception as e:
        try:
            with open(os.path.join(tempfile.gettempdir(), "pet-ctl-error.txt"), "a", encoding="utf-8") as fh:
                fh.write("%s pet_game %r" % (time.strftime("%H:%M:%S"), e) + chr(10))
        except Exception:
            pass
        return False


def pet_showing():
    """True when the desktop pet is currently visible (3s cache)."""
    global _PET_CACHE
    now = time.time()
    if _PET_CACHE and now - _PET_CACHE[0] < 3:
        return _PET_CACHE[1]
    val = bool(UI_CFG.get("petShow", 1))
    try:
        import petapi
        d = json.loads(urllib.request.urlopen(petapi.discover() + "/dsh-xiaoy/api/pet", timeout=5).read())
        val = ((d.get("pet") or {}).get("display") == "on")
    except Exception:
        pass
    _PET_CACHE = (now, val)
    return val


def ui_apply_brain():
    """活跃度、看屏间隔直接落进脑子的配置，脑子每轮比 mtime 自己重读。"""
    try:
        p = os.path.join(HERE, "pet-brain.config.json")
        with open(p, "r", encoding="utf-8") as f:
            c = json.load(f)
        a = max(1, min(10, int(UI_CFG.get("activity", 4))))
        cap = int(UI_CFG.get("cap", 10))
        c.setdefault("budget", {})
        c["budget"]["per_hour"] = a
        c["budget"]["per_day"] = 99999 if cap >= 99999 else max(0, cap)
        STATE["per_day"] = cap
        c.setdefault("sense", {})
        c["sense"]["interval_sec"] = max(1, min(600, int(UI_CFG.get("look", 20))))
        with open(p, "w", encoding="utf-8") as f:
            json.dump(c, f, ensure_ascii=False, indent=2)
        return True
    except Exception as e:
        print("写脑子配置失败：", repr(e)[:140], flush=True)
        return False

SCALE = {"l": 1.0, "m": 0.78, "s": 0.60}
UI_SIZES = {"none": (640, 380), "dialog": (640, 540), "settings": (640, 656)}
FRAME_W, FRAME_H = 0, 0     # 无边框后窗口尺寸＝视口尺寸


def ui_frameless(hwnd):
    """去掉标题栏、清掉任务栏项、置顶：做成真正的悬浮框。"""
    try:
        import ctypes
        u = ctypes.windll.user32
        GWL_STYLE, GWL_EXSTYLE = -16, -20
        WS_CAPTION, WS_THICKFRAME = 0x00C00000, 0x00040000
        WS_EX_TOOLWINDOW, WS_EX_APPWINDOW = 0x00000080, 0x00040000
        HWND_TOPMOST = -1
        style = u.GetWindowLongW(hwnd, GWL_STYLE)
        style &= ~(WS_CAPTION | WS_THICKFRAME)
        u.SetWindowLongW(hwnd, GWL_STYLE, style)
        ex = u.GetWindowLongW(hwnd, GWL_EXSTYLE)
        ex = (ex | WS_EX_TOOLWINDOW) & ~WS_EX_APPWINDOW
        u.SetWindowLongW(hwnd, GWL_EXSTYLE, ex)
        SWP_NOMOVE, SWP_NOSIZE, SWP_FRAMECHANGED = 0x0002, 0x0001, 0x0020
        u.SetWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_FRAMECHANGED)
        u.SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE)
    except Exception:
        pass


def ui_dark_titlebar(hwnd):
    """把窗口标题栏染成深色，免得悬浮框顶上挂一条白带。"""
    try:
        import ctypes
        dwm = ctypes.windll.dwmapi
        on = ctypes.c_int(1)
        dwm.DwmSetWindowAttribute(hwnd, 20, ctypes.byref(on), ctypes.sizeof(on))  # IMMERSIVE_DARK_MODE
        col = ctypes.c_int(0x00101A14)  # ABGR: 深蓝黑
        dwm.DwmSetWindowAttribute(hwnd, 35, ctypes.byref(col), ctypes.sizeof(col))  # CAPTION_COLOR
        txt = ctypes.c_int(0x00E8E0D8)
        dwm.DwmSetWindowAttribute(hwnd, 36, ctypes.byref(txt), ctypes.sizeof(txt))   # TEXT_COLOR
    except Exception:
        pass


def ui_write_panel(panel):
    """把当前展开态写成一个文件，electron 悬浮框每 250ms 读它来改自身大小。"""
    try:
        p = os.path.join(TMP, "ui-panel.txt")
        with open(p, "w", encoding="utf-8") as fh:
            fh.write((panel or "none") + "|" + PANEL_STATE.get("size", "l") + "|" + ("1" if PANEL_STATE.get("head", True) else "0") + "|" + ("1" if PANEL_STATE.get("voice", True) else "0"))
    except Exception:
        pass


def ui_resize(panel, size="l", head=None):
    """只记状态并通知壳改大小；真正的窗口尺寸由 electron 壳（player-shell）执行。"""
    PANEL_STATE["panel"] = panel or "none"
    if size in SCALE:
        PANEL_STATE["size"] = size
    if head is not None:
        PANEL_STATE["head"] = bool(head)
    ui_write_panel(PANEL_STATE["panel"])
    return True


PEND = {"id": None, "desc": "", "args": None, "ts": 0.0}
PEND_TTL = 90
PEND_LOCK = threading.Lock()
_PET_CACHE = None


def act_desc(kind, x, y, text):
    """把一次动作说成人话，用来问他「可以吗」。"""
    if kind in ("move", "click", "dclick"):
        if x is None or y is None:
            return None
        w = {"move": "把鼠标挪到", "click": "点一下", "dclick": "双击"}[kind]
        return "%s（%d,%d）" % (w, x, y)
    if kind == "type":
        return ("输入「%s」" % text[:16]) if text else None
    if kind == "key":
        return ("按一下 %s 键" % text) if text else None
    if kind == "scroll":
        return "滚一下滚轮"
    return None


def act_request(kind, x, y, text, owner=False):
    """owner=True：用户当场直接下的命令，不追问。其余都要先问一句。"""
    if not int(UI_CFG.get("allowAct", 0)):
        return {"ok": False, "error": "设置里没打开「允许操作电脑」"}
    desc = act_desc(kind, x, y, text)
    if not desc:
        return {"ok": False, "error": "这个动作我没看懂"}
    auto = owner or str(UI_CFG.get("actMode", "confirm")) == "auto"
    if auto:
        said, err = act_do(kind, x, y, text)
        return {"ok": bool(said), "text": said, "error": err, "confirmed": True}
    with PEND_LOCK:
        PEND.update({"id": uuid.uuid4().hex[:8], "desc": desc,
                     "args": (kind, x, y, text), "ts": time.time()})
        pid = PEND["id"]
    try:
        pet_say("我要%s，可以吗？" % desc, anim="turn")
    except Exception:
        pass
    return {"ok": True, "need_confirm": True, "id": pid, "plan": desc}


def act_confirm(pid, yes=True):
    with PEND_LOCK:
        if not PEND["id"] or PEND["id"] != pid:
            return {"ok": False, "error": "现在没有等我确认的动作"}
        if time.time() - PEND["ts"] > PEND_TTL:
            PEND.update({"id": None, "args": None})
            return {"ok": False, "error": "超过 %d 秒，作废了" % PEND_TTL}
        args = PEND["args"]
        PEND.update({"id": None, "args": None})
    if not yes:
        try:
            pet_say("好，那不动了。")
        except Exception:
            pass
        return {"ok": True, "cancelled": True}
    said, err = act_do(*args)
    return {"ok": bool(said), "text": said, "error": err}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def do_GET(self):
        try:
            daily_guard()
        except Exception:
            pass
        u = urlparse(self.path)
        p = u.path
        if p in ("/", "/index.html"):
            try:
                with open(os.path.join(PLAYER_DIR, "player.html"), "rb") as fh:
                    return self._send(200, fh.read(), "text/html; charset=utf-8")
            except Exception:
                return self._send(500, json.dumps({"ok": False}))
        if p == "/assets/head.png":
            return self._send(200, open(HEAD_PNG, "rb").read(), "image/png")
        if p == "/api/probe":
            q = parse_qs(u.query)
            # 命中上报很频繁，会盖掉量尺寸的上报；两类各写各的文件
            # 命中/量尺寸/进度条各写各的文件，免得互相盖掉
            if "fit" in q:
                name = "ui-fit.json"
            elif "meterw" in q:
                name = "ui-meter.json"
            elif "rects" in q:
                name = "ui-rects.json"
            elif "stage" in q:
                name = "ui-stage.json"
            elif "ctl" in q:
                name = "ui-ctl.json"
            elif "err" in q:
                name = "ui-err.json"
            elif "clk" in q:
                name = "ui-clk.json"
            elif "diag" in q:
                name = "ui-diag.json"
            else:
                name = "ui-probe.json"
            with open(os.path.join(TMP, name), "w", encoding="utf-8") as fh:
                json.dump({k: v[0] for k, v in q.items()}, fh)
            return self._send(200, json.dumps({"ok": True}))
        if p == "/api/ui":
            q = parse_qs(u.query)
            g_raw = q.get("game", [None])[0]
            if g_raw is not None:
                on = g_raw not in ("0", "false", "off", "")
                STATE["game_manual"] = on
                if on and not STATE.get("game"):
                    STATE["game"] = True
                    STATE["game_started_at"] = time.time()
                elif not on and STATE.get("game"):
                    STATE["game"] = False
                    STATE["elapsed"] = time.time() - STATE["game_started_at"]
            pl = q.get("player", [None])[0]
            if pl is not None:
                on = pl not in ("0", "false", "off", "")
                try:
                    import petapi
                    base = petapi.discover()
                    body = json.dumps({"do": "player", "on": on,
                                       "panel": q.get("panel", ["none"])[0]}).encode()
                    req = urllib.request.Request(base + "/dsh-xiaoy/api/petact", data=body,
                                                 headers={"Content-Type": "application/json"})
                    urllib.request.urlopen(req, timeout=20).read()
                except Exception as e:
                    print("播放器显隐失败：", repr(e)[:100], flush=True)
            pz = q.get("pause", [None])[0]
            if pz is not None:
                UI_CFG["paused"] = 0 if pz in ("0", "false", "off", "") else 1
                ui_save()
            panel = q.get("panel", [PANEL_STATE.get("panel", "none")])[0]
            size = q.get("size", [PANEL_STATE.get("size", "l")])[0]
            hd = q.get("head", [None])[0]
            vv = q.get("voice", [None])[0]
            if vv is not None:
                PANEL_STATE["voice"] = vv not in ("0", "false", "off")
            dirty = False
            brain_dirty = False
            if "call" in q:
                try:
                    call_set((q.get("call", ["0"])[0] or "0") in ("1", "on", "true"))
                except Exception:
                    pass
            # 陪看开关被打开时，自动放开「只在游戏模式看屏幕」（2026-11-30 定）
            wraw = q.get("watch", [None])[0]
            if wraw is not None and (wraw or "0") in ("1", "on", "true"):
                if int(UI_CFG.get("onlygame", 1)):
                    UI_CFG["onlygame"] = 0
                    ui_save()
                    print("陪看打开：自动关掉 onlygame", flush=True)
            for key, lo, hi in (("volume", 0, 100), ("activity", 1, 60), ("look", 1, 600), ("alpha", 15, 100),
                                ("watchScore", 0, 60), ("watchTick", 1, 30),
                                ("watchProb", 0, 100), ("watchGap", 5, 600), ("onlygame", 0, 1)):
                raw = q.get(key, [None])[0]
                if raw is None:
                    continue
                try:
                    val = max(lo, min(hi, int(float(raw))))
                except Exception:
                    continue
                if UI_CFG.get(key) != val:
                    UI_CFG[key] = val
                    if key in ("watch", "onlygame", "paused"):
                        try:
                            with open(os.path.join(TMP if 'TMP' in globals() else os.path.join(ROOT, '.tmp'),
                                                   "ui-toggle.log"), "a", encoding="utf-8") as fh:
                                fh.write("%s %s=%s\n" % (time.strftime("%H:%M:%S"), key, val))
                        except Exception:
                            pass
                    dirty = True
                    if key in ("activity", "look", "watchScore", "watchTick", "watchProb", "watchGap"):
                        brain_dirty = True
            cap_raw = q.get("cap", [None])[0]
            if cap_raw is not None:
                try:
                    cap = int(float(cap_raw))
                except Exception:
                    cap = None
                if cap is not None:
                    cap = min(CAPS, key=lambda x: abs(x - cap))
                    if UI_CFG.get("cap") != cap:
                        UI_CFG["cap"] = cap
                        dirty = True
                        brain_dirty = True
                        STATE["per_day"] = cap
            if q.get("reset", [None])[0] in ("1", "true", "yes"):
                STATE["today"] = 0
                try:
                    with open(BRAIN_STATE, "r", encoding="utf-8") as f:
                        bst = json.load(f)
                except Exception:
                    bst = {}
                bst["spent_day"] = 0
                bst["budget_day"] = time.strftime("%Y-%m-%d")
                try:
                    with open(BRAIN_STATE, "w", encoding="utf-8") as f:
                        json.dump(bst, f, ensure_ascii=False)
                except Exception:
                    pass
            pv = q.get("pet", [None])[0]
            if pv is not None:
                pet_ctl(str(pv).lower() in ("1", "true", "on", "yes"))
            if "petgame" in q:
                pet_game(str(q["petgame"][0]).lower() in ("1", "true", "on", "yes"))
            wv = q.get("watch", [None])[0]
            if wv is not None:
                v = 1 if str(wv).lower() in ("1", "true", "on", "yes") else 0
                if UI_CFG.get("watch") != v:
                    UI_CFG["watch"] = v
                    dirty = True
                    try:
                        with open(os.path.join(TMP if 'TMP' in globals() else os.path.join(ROOT, '.tmp'),
                                               "ui-toggle.log"), "a", encoding="utf-8") as fh:
                            fh.write("%s watch=%s\n" % (time.strftime("%H:%M:%S"), v))
                    except Exception:
                        pass
            aa = q.get("allowAct", [None])[0]
            if aa is not None:
                v = 1 if str(aa).lower() in ("1", "true", "on", "yes") else 0
                if UI_CFG.get("allowAct") != v:
                    UI_CFG["allowAct"] = v
                    dirty = True
            am = q.get("actMode", [None])[0]
            if am in ("confirm", "auto") and UI_CFG.get("actMode") != am:
                UI_CFG["actMode"] = am
                dirty = True
            md = q.get("mode", [None])[0]
            if md in ("bubble", "voice", "text") and UI_CFG.get("mode") != md:
                UI_CFG["mode"] = md
                dirty = True
            if dirty:
                ui_save()
            if brain_dirty:
                ui_apply_brain()
            ok = ui_resize(panel, size, None if hd is None else (hd not in ("0", "false", "off")))
            return self._send(200, json.dumps({"ok": ok, "panel": panel, "size": size,
                                               "head": PANEL_STATE.get("head", True),
                                               "voice": PANEL_STATE.get("voice", True),
                                               "ui": dict(UI_CFG)}))
        if p == "/api/see":
            try:
                quick, started = see_kick()
            except Exception as e:
                quick, started = "屏幕我没看清：%s" % repr(e)[:60], False
            return self._send(200, json.dumps({"ok": True, "text": quick, "async": True, "started": started}))
        if p == "/api/hear_start":
            q = parse_qs(u.query)
            src = (q.get("src", ["mic"])[0] or "mic").lower()
            ok, info = hear_start(src)
            return self._send(200, json.dumps({"ok": ok, "info": info}))
        if p == "/api/hear_stop":
            txt, err = hear_finish()
            if txt:
                add_note(txt, mine=True)
                try:
                    _answer(txt)
                except Exception:
                    pass
                return self._send(200, json.dumps({"ok": True, "text": txt}))
            return self._send(200, json.dumps({"ok": False, "error": err or "没听清"}))
        if p == "/api/call":
            q = parse_qs(u.query)
            on = (q.get("on", ["0"])[0] or "0") in ("1", "on", "true")
            ok, msg = call_set(on)
            return self._send(200, json.dumps({"ok": ok, "on": CALL.get("on"), "msg": msg}))
        if p == "/api/clear":
            n = chat_clear("manual")
            return self._send(200, json.dumps({"ok": True, "cleared": n}))
        if p == "/api/hear":
            q = parse_qs(u.query)
            try:
                sec = float(q.get("sec", ["4"])[0] or 4)
            except Exception:
                sec = 4.0
            sec = max(1.0, min(15.0, sec))
            src = (q.get("src", ["mic"])[0] or "mic").lower()
            if src not in ("mic", "loop"):
                src = "mic"
            try:
                txt, err = hear_text(sec, src)
            except Exception as e:
                txt, err = "", repr(e)[:100]
            if txt:
                add_note(txt, True)
                try:
                    _answer(txt)
                except Exception:
                    pass
                return self._send(200, json.dumps({"ok": True, "text": txt}))
            return self._send(200, json.dumps({"ok": False, "error": err or "没听清"}))
        if p == "/api/act":
            q = parse_qs(u.query)
            kind = (q.get("do", [""])[0] or "").strip().lower()
            try:
                ax = int(float(q.get("x", ["0"])[0]))
                ay = int(float(q.get("y", ["0"])[0]))
            except Exception:
                ax = ay = None
            text = q.get("text", [""])[0] or ""
            by = (q.get("by", [""])[0] or "").strip().lower()
            try:
                res = act_request(kind, ax, ay, text, owner=(by == "owner"))
            except Exception as e:
                res = {"ok": False, "error": repr(e)[:100]}
            return self._send(200, json.dumps(res, ensure_ascii=False))
        if p == "/api/act_ok":
            q = parse_qs(u.query)
            try:
                res = act_confirm(q.get("id", [""])[0], True)
            except Exception as e:
                res = {"ok": False, "error": repr(e)[:100]}
            return self._send(200, json.dumps(res, ensure_ascii=False))
        if p == "/api/act_no":
            q = parse_qs(u.query)
            try:
                res = act_confirm(q.get("id", [""])[0], False)
            except Exception as e:
                res = {"ok": False, "error": repr(e)[:100]}
            return self._send(200, json.dumps(res, ensure_ascii=False))
        if p == "/api/level":
            return self._send(200, json.dumps(LEVEL))
        if p == "/api/replies":
            q = parse_qs(u.query)
            after = int(q.get("after", ["0"])[0] or 0)
            with REPLY_LOCK:
                items = [r for r in REPLIES if r["id"] > after]
            return self._send(200, json.dumps({"ok": True, "items": items,
                                               "last_id": REPLIES[-1]["id"] if REPLIES else 0}))
        if p == "/api/state":
            read_brain()
            now = time.time()
            return self._send(200, json.dumps({
                "game": STATE["game"],
                "elapsed": round(now - STATE["game_started_at"], 1) if STATE["game"]
                           else round(STATE.get("elapsed", 0.0), 1),
                "today": STATE["today"],
                "per_day": STATE["per_day"],
                "speaking": now < STATE.get("speaking_until", 0),
                "voice": PANEL_STATE.get("voice", True),
                "ui": dict(UI_CFG), "pending": {"id": PEND["id"], "desc": PEND["desc"]},
                "panel": PANEL_STATE.get("panel", "none"),
                "pet": pet_showing(),
                "size": PANEL_STATE.get("size", "l"),
                "head": PANEL_STATE.get("head", True),
                "paused": int(UI_CFG.get("paused", 0)),
                "epoch": int(STATE.get("epoch", 0)),
                "call": bool(CALL.get("on")),
                # 陪看现场：看得到现在这一帧的变化分、多久没开口、这一小时说了几句
                "watch": {"blocked": ("off" if not int(UI_CFG.get("watch", 0))
                                    else "paused" if int(UI_CFG.get("paused", 0))
                                    else "not-game" if (int(UI_CFG.get("onlygame", 1)) and not STATE.get("game"))
                                    else ""),
                          "score": _WATCH["score"], "quiet": _WATCH["quiet"],
                          "since_said": round(now - _WATCH["said_at"], 1) if _WATCH["said_at"] else -1,
                          "hourly_said": len(_WATCH["hits"]),
                          "scene": _WATCH["scene"], "gist": _WATCH["gist"],
                          "emotion": _WATCH["emotion"]},
                "build": BUILD,
            }))
        return self._send(404, json.dumps({"ok": False, "error": "not found"}))

    def do_POST(self):
        u = urlparse(self.path)
        if u.path == "/api/note":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(n).decode("utf-8", "replace") if n else "{}"
                d = json.loads(raw or "{}") or {}
                txt = str(d.get("text") or "").strip()
                mine = bool(d.get("mine"))
            except Exception:
                txt, mine = "", False
            if txt:
                add_note(txt, mine)
            return self._send(200, json.dumps({"ok": True}))
        if u.path != "/api/chat":
            return self._send(404, json.dumps({"ok": False, "error": "not found"}))
        try:
            n = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(n).decode("utf-8", "replace") if n else "{}"
            text = (json.loads(raw or "{}") or {}).get("text", "").strip()
        except Exception:
            text = ""
        if not text:
            return self._send(400, json.dumps({"ok": False, "error": "text required"}))
        add_note(text, True)   # 我这句只记一条；重复发送也不会叠成两条
        threading.Thread(target=_answer, args=(text,), daemon=True).start()
        return self._send(200, json.dumps({"ok": True}))


def log_once(tag, e):
    try:
        with open(os.path.join(TMP, "player-err.log"), "a", encoding="utf-8") as f:
            f.write("[%s] %s %r\n" % (time.strftime("%H:%M:%S"), tag, e))
    except Exception:
        pass


def _is_mute(txt):
    """模型偶尔回「（不说话）」这种占位，别念出来、也别记进对话。"""
    t = (txt or "").strip()
    if not t:
        return True
    if len(t) <= 12 and t[0] in "（(" and t[-1] in "）)":
        return True
    if t.rstrip("。.") in ("不说话", "沉默", "……", "..."):
        return True
    return False


def _answer(text):
    """回一句：先从 REPLY_POOL 里挑，再让桌宠把它说出来（气泡+声音）。"""
    reply = ""
    try:
        base = read_pet_base()
        if base:
            import json as _json
            req = urllib.request.Request(
                base + "/dsh-xiaoy/api/reply",
                data=_json.dumps({"text": text or ""}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
            d = _json.loads(urllib.request.urlopen(req, timeout=30).read().decode("utf-8"))
            reply = (d.get("text") or "").strip()
            reply = next((ln.strip() for ln in reply.splitlines() if ln.strip()), "")
    except Exception as e:
        log_once("reply-fail", e)
    if not reply:
        reply = REPLY_POOL[int(time.time()) % len(REPLY_POOL)]
    if _is_mute(reply):
        return
    try:
        pet_say(reply)
    except Exception:
        pass
    # 桌宠开口时插件会 POST /api/note 记一条；这里再记就成了两句。交给 add_note 去重。
    add_note(reply, False)



def main():
    try:
        import ctypes
        ctypes.windll.shcore.SetProcessDpiAwareness(2)   # 先声明 DPI 感知，截图才对准窗口
    except Exception:
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8770)
    args = ap.parse_args()
    ui_load()
    hist_load()
    import threading as _th
    _th.Thread(target=hist_tick, daemon=True).start()
    def _warm():
        try:
            _ocr_engine()
            print("看图模型已就绪", flush=True)
        except Exception as e:
            print("看图模型起不来：", repr(e)[:120], flush=True)
    _th.Thread(target=_warm, daemon=True).start()
    _th.Thread(target=watch_loop, daemon=True).start()
    STATE["per_day"] = int(UI_CFG.get("cap", 10))
    threading.Thread(target=measure_loopback, daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print("播放器服务:", "http://127.0.0.1:%d/" % args.port, flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
