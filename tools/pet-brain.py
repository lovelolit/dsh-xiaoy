# -*- coding: utf-8 -*-
r"""小Y 的脑子（A 段）：找到桌宠、按模式说话、把每次决定写清楚。

    python 工具\pet-brain.py --status        看现状（模式/预算/端口）
    python 工具\pet-brain.py --once          跑一轮就退出（不真说话除非加 --live）
    python 工具\pet-brain.py --once --live   真说一句
    python 工具\pet-brain.py --dry-run       常驻但不真发动作
    python 工具\pet-brain.py                 常驻

设计要点：
  · 桌宠的 HTTP 服务只在它有窗口时活着，端口每次重启都变 → 发现 + 缓存 + 连不上就等
  · 说话用三级来源：模板 → 拼接 →（可选）LLM；默认前两级，零成本
  · 一切可调参数在 pet-brain.config.json，改完自动重读
  · 独一无二的东西（人设/记忆）只读路径、不写进代码
"""
import argparse
import ctypes
import ctypes.wintypes as wt
import json
import os
import random
import subprocess
import sys
import time
import urllib.error
import urllib.request
try:
    import noflash  # noqa: F401  子进程统一不弹控制台窗口
except Exception:
    pass

from _paths import HERE, PLUGIN, TMP  # noqa: E402
HOME = PLUGIN
CONFIG = os.path.join(HERE, "pet-brain.config.json")
PET_KEY = "dsh-xiaoy/api"


# ───────────────────────── 基础设施 ─────────────────────────

def now():
    return time.strftime("%Y-%m-%d %H:%M:%S")


def load_config():
    with open(CONFIG, encoding="utf-8") as f:
        return json.load(f)


def cfg_mtime():
    try:
        return os.path.getmtime(CONFIG)
    except OSError:
        return 0


def resolve(p):
    return p if os.path.isabs(p) else os.path.join(HOME, p)


def log(cfg, msg, quiet=False):
    line = "%s %s" % (now(), msg)
    if not quiet:
        print(line)
    try:
        path = resolve(cfg["paths"]["log"])
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def load_state(cfg):
    path = resolve(cfg["paths"]["state"])
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save_state(cfg, st):
    path = resolve(cfg["paths"]["state"])
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(st, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


# ───────────────────────── 桌宠客户端 ─────────────────────────

def http(url, data=None, timeout=1.0):
    req = urllib.request.Request(url)
    if data is not None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        req.add_header("Content-Type", "application/json")
        req.data = body
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status, r.read(2000).decode("utf-8", "replace")


def listening_ports():
    out = subprocess.run(
        ["powershell", "-NoProfile", "-Command",
         "Get-NetTCPConnection -State Listen | Select-Object -ExpandProperty LocalPort | Sort-Object -Unique"],
        capture_output=True, text=True, encoding="utf-8", errors="replace")
    return sorted({int(x) for x in out.stdout.split() if x.strip().isdigit()})


def probe(port, timeout):
    try:
        st, body = http("http://127.0.0.1:%d/%s/state" % (port, PET_KEY), timeout=timeout)
        if st == 200 and "pet" in body.lower():
            return port
    except Exception:
        pass
    return None


def discover(cfg, st, force=False):
    """返回 base_url 或 None。命中缓存就不再扫。"""
    pet = cfg["pet"]
    cached = st.get("pet_url") or pet.get("url") or ""
    cached_at = st.get("pet_url_at", 0)
    if cached and not force and (time.time() - cached_at) < pet["cache_sec"]:
        return cached
    ports = [p for p in listening_ports() if 1024 < p < 65536]
    for p in ports:
        if probe(p, pet["discover_timeout"]):
            base = "http://127.0.0.1:%d/%s" % (p, PET_KEY)
            st["pet_url"], st["pet_url_at"] = base, time.time()
            return base
    st["pet_url"], st["pet_url_at"] = "", 0
    return None


def say(cfg, st, base, text, kind="idle", live=True):
    """借它的嘴说话：气泡 + 可选语音 + 一个动作。"""
    text = text[: cfg["say"]["max_chars"]]
    payload = {
        "do": "say",
        "text": text,
        "voice": bool(cfg["say"]["with_voice"]),
        "anim": {"idle": "turn", "switch": "turn", "error": "click-tsun",
                 "watch": "click-happy", "game": "click-shy", "late": "idle"}.get(kind, "idle"),
    }
    if not live:
        return "dry"
    url = base + "/petact"
    try:
        st_code, _ = http(url, payload, timeout=3.0)
        return "ok" if st_code == 200 else "http-%d" % st_code
    except Exception as e:
        return "err:%s" % str(e)[:40]


# ───────────────────────── 感知：前台窗口 ─────────────────────────

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

user32.GetForegroundWindow.restype = wt.HWND
user32.GetWindowTextLengthW.argtypes = [wt.HWND]
user32.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
user32.IsZoomed.argtypes = [wt.HWND]


def foreground():
    """返回 {title, exe, fullscreen}；拿不到就返回空。"""
    hwnd = user32.GetForegroundWindow()
    if not hwnd:
        return {}
    n = user32.GetWindowTextLengthW(hwnd)
    buf = ctypes.create_unicode_buffer(n + 1)
    user32.GetWindowTextW(hwnd, buf, n + 1)
    title = buf.value

    pid = wt.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    exe = ""
    try:
        h = kernel32.OpenProcess(0x1000, False, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
        if h:
            size = wt.DWORD(1024)
            path = ctypes.create_unicode_buffer(1024)
            if kernel32.QueryFullProcessImageNameW(h, 0, path, ctypes.byref(size)):
                exe = os.path.basename(path.value).lower()
            kernel32.CloseHandle(h)
    except Exception:
        pass

    rect = wt.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    sw = user32.GetSystemMetrics(0)
    sh = user32.GetSystemMetrics(1)
    fullscreen = (rect.right - rect.left) >= sw - 2 and (rect.bottom - rect.top) >= sh - 2
    return {"title": title, "exe": exe, "fullscreen": fullscreen, "hwnd": hwnd,
            "rect": (rect.left, rect.top, rect.right, rect.bottom)}


def idle_seconds():
    class LASTINPUTINFO(ctypes.Structure):
        _fields_ = [("cbSize", wt.UINT), ("dwTime", wt.DWORD)]

    li = LASTINPUTINFO()
    li.cbSize = ctypes.sizeof(li)
    if not user32.GetLastInputInfo(ctypes.byref(li)):
        return 0
    return (kernel32.GetTickCount() - li.dwTime) / 1000.0


# ───────────────────────── 决策 ─────────────────────────

def match_any(text, words):
    text = (text or "").lower()
    return any(w.lower() in text for w in words)


def pick_mode(cfg, sense_):
    forced = (cfg.get("force_mode") or "").strip()
    if forced:
        return forced
    m = cfg["modes"]
    if not sense_:
        return "idle"
    if match_any(sense_.get("title"), m.get("ignore_titles", [])):
        return "idle"  # 桌面/壳窗口：当真，不因为它换页而开腔
    if match_any(sense_.get("title"), m["silent_titles"]):
        return "silent"
    if sense_.get("fullscreen"):
        if match_any(sense_.get("exe"), m["game_exes"]):
            return "game"
        if match_any(sense_.get("title"), m["watch_titles"]):
            return "watch"
        return "watch"  # 全屏但认不出：按"陪看"处理，比按"游戏"更保守
    if idle_seconds() > 1800:
        return "sleep"
    return "idle"


def in_night(cfg):
    n = cfg["night"]
    hm = time.strftime("%H:%M")
    return n["from"] <= hm <= n["to"] if n["from"] <= n["to"] else (hm >= n["from"] or hm <= n["to"])


def budget_left(cfg, st):
    hour = time.strftime("%Y-%m-%d %H")
    day = time.strftime("%Y-%m-%d")
    if st.get("budget_hour") != hour:
        st["budget_hour"], st["spent_hour"] = hour, 0.0
    if st.get("budget_day") != day:
        st["budget_day"], st["spent_day"] = day, 0.0
    return cfg["budget"]["per_hour"] - st.get("spent_hour", 0), cfg["budget"]["per_day"] - st.get("spent_day", 0)


def decide(cfg, st, sense_, mode):
    """返回 (要不要说, 类型, 原因)。"""
    left_h, left_d = budget_left(cfg, st)
    if mode in ("silent", "sleep"):
        return False, "", "模式 %s 不说话" % mode
    if left_h <= 0 or left_d <= 0:
        return False, "", "预算用完（本小时剩 %.1f / 今天剩 %.1f）" % (left_h, left_d)
    if in_night(cfg) and not cfg["night"]["allow_urgent"]:
        return False, "", "夜间不开口"
    if st.get("backoff_until", 0) > time.time():
        return False, "", "退避中（到 %s）" % time.strftime("%H:%M", time.localtime(st["backoff_until"]))

    title = sense_.get("title", "") if sense_ else ""
    if match_any(title, cfg["modes"].get("ignore_titles", [])):
        return False, "", "桌面/壳窗口，不值得说"
    cd = cfg["modes"]
    last_kind = st.get("last_kind", "")
    last_at = st.get("last_at", 0)

    if title and title != st.get("last_title"):
        wait = 120 if last_kind != "switch" else 1800
        if time.time() - last_at > wait:
            return True, "switch", "窗口换了：%s → %s" % (st.get("last_title", "（空）")[:20], title[:20])
    if mode == "watch" and time.time() - last_at > cd["watch_say_cooldown_sec"]:
        return True, "watch", "陪看中，隔得够久了"
    if mode == "game" and time.time() - last_at > cd["game_say_cooldown_sec"]:
        return True, "game", "观战中，隔得够久了"
    if mode == "idle" and st.get("spent_hour", 0) == 0 and time.time() - last_at > 3600:
        return True, "idle", "一小时没说过话了"
    return False, "", "不值得开口"


def compose(cfg, kind):
    pool = cfg["say"]["templates"].get(kind) or cfg["say"]["templates"]["idle"]
    return random.choice(pool)


# ───────────────────────── 爬窗口 ─────────────────────────

def climb(cfg, st, base, win, live=True):
    """爬到前台窗口的边上。坐标是 0..1 的相对位置（/position 的口径）。"""
    c = cfg["climb"]
    if not c.get("enabled") or not win:
        return ""
    if c.get("only_idle") and st.get("mode") not in ("idle", "companion"):
        return ""
    if time.time() - st.get("climb_at", 0) < c["cooldown_sec"]:
        return ""
    title = win.get("title") or ""
    if not title or match_any(title, cfg["privacy"]["skip_keywords"]):
        return ""

    rect = win.get("rect")
    if not rect:
        return ""
    sw, sh = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)
    inset = c["inset"]
    size = cfg["pet"].get("size", 360)
    edge = c.get("edge", "top-right")
    # /position 的 x,y 是宠物"中心"在屏幕上的相对位置
    cx = (rect[2] - inset) if edge != "top-left" else (rect[0] + inset)
    if rect[1] < size * 0.5:
        # 窗口顶着屏幕（最大化/贴顶）→ 落到窗口下沿，别把脑袋卡出屏幕
        cy = rect[3] - size * 0.55
    else:
        cy = rect[1] + size * 0.10
    x = min(max(cx / sw, size * 0.5 / sw), 1.0 - size * 0.3 / sw)
    y = min(max(cy / sh, size * 0.5 / sh), 1.0 - size * 0.5 / sh)

    if not live:
        return "dry(%.3f,%.3f)" % (x, y)
    url = "%s/position?pet=%s&surface=desktop" % (base, cfg["pet"]["pet_id"])
    try:
        code, body = http(url, {"x": x, "y": y, "mode": c.get("mode", "instant"),
                                "duration": c["duration_ms"]}, timeout=3.0)
        if code == 200:
            st["climb_at"] = time.time()
            return "爬到（%.2f,%.2f）%s" % (x, y, title[:16])
        return "被拒 http-%d %s" % (code, body[:60])
    except Exception as e:
        return "失败 %s" % str(e)[:40]


# ───────────────────────── 看屏幕说话 ─────────────────────────

OCR = os.path.join(HERE, "ocr.py")


def screen_text(cfg, st):
    """跑一次 rapidocr 拿整屏文字；失败就返回空。"""
    w = cfg["watch_screen"]
    if not w.get("enabled"):
        return ""
    if time.time() - st.get("ocr_at", 0) < w["every_sec"]:
        return st.get("ocr_text", "")
    py = sys.executable
    try:
        out = subprocess.run([py, "-X", "utf8", OCR, "--screen"],
                             capture_output=True, text=True, encoding="utf-8",
                             errors="replace", timeout=40,
                             creationflags=0x08000000 if os.name == "nt" else 0)
        text = (out.stdout or "").strip()
    except Exception:
        text = ""
    st["ocr_at"] = time.time()
    st["ocr_text"] = text[:2000]
    return text[:2000]


def screen_kind(cfg, text, prev):
    """从屏幕文字里挑一句能说的；挑不到就返回空。"""
    w = cfg["watch_screen"]
    if not text or len(text) < w["min_chars"]:
        return ""
    if match_any(text, w["quiet_words"]):
        return "quiet"
    if match_any(text, w["error_words"]):
        return "error"
    if prev and text != prev:
        return "switch"
    return ""


# ───────────────────────── 主循环 ─────────────────────────

def one_round(cfg, st, args):
    sense_ = foreground()
    mode = pick_mode(cfg, sense_)
    st["mode"] = mode

    base = discover(cfg, st)
    if not base:
        log(cfg, "没找到桌宠的接口（窗口没开？）——%d 秒后再试" % cfg["pet"]["retry_sec"], quiet=args.status)
        st["backoff_until"] = 0
        return False

    should, kind, why = decide(cfg, st, sense_, mode)

    # 看屏幕：隔一段时间 OCR 一次，发现报错/换页就想说一句
    prev_text = st.get("ocr_text", "")
    text = screen_text(cfg, st)
    sk = screen_kind(cfg, text, prev_text)
    if sk == "quiet":
        st["mode"] = "silent"
        return False
    if not should and sk in ("error", "switch") and mode in ("idle", "companion"):
        should, kind, why = True, sk, "屏幕上%s" % ("出现报错" if sk == "error" else "换了内容")

    left_h, _ = budget_left(cfg, st)
    text_to_say = compose(cfg, kind) if should else ""
    log(cfg, "[%s] 模式=%s 窗口=%s 预算剩=%.1f → %s｜%s"
        % ("说" if should else "不说", mode, (sense_.get("title") or "（无）")[:26], left_h,
           ("「%s」" % text_to_say) if should else "—", why), quiet=args.status)

    climbed = climb(cfg, st, base, sense_, live=not args.dry_run)
    if climbed:
        log(cfg, "  %s" % climbed, quiet=args.status)

    if not should:
        return False

    text = text_to_say
    result = say(cfg, st, base, text, kind, live=not args.dry_run)
    cost = cfg["budget"]["voice_cost"] if cfg["say"]["with_voice"] else cfg["budget"]["bubble_cost"]
    st["spent_hour"] = st.get("spent_hour", 0) + cost
    st["spent_day"] = st.get("spent_day", 0) + cost
    st["last_at"] = time.time()
    st["last_kind"] = kind
    st["last_said"] = text
    st["last_title"] = sense_.get("title", "")
    log(cfg, "  发声：%s（%s）" % (result, text), quiet=args.status)
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--explain", action="store_true")
    ap.add_argument("--live", action="store_true", help="配合 --once 时真发动作")
    args = ap.parse_args()

    cfg = load_config()
    st = load_state(cfg)

    if args.status:
        args.status = False
        sense_ = foreground()
        mode = pick_mode(cfg, sense_)
        base = discover(cfg, st, force=True)
        left_h, left_d = budget_left(cfg, st)
        print("配置：%s" % CONFIG)
        print("桌宠接口：%s" % (base or "没找到（桌宠窗口没开）"))
        print("前台窗口：%s（%s，全屏=%s）" % (sense_.get("title", "")[:40], sense_.get("exe", ""), sense_.get("fullscreen")))
        print("当前模式：%s   闲置 %.0f 秒" % (mode, idle_seconds()))
        print("预算：本小时剩 %.1f / 今天剩 %.1f" % (left_h, left_d))
        print("上次说话：%s（%s）「%s」" % (
            time.strftime("%H:%M", time.localtime(st.get("last_at", 0))) if st.get("last_at") else "还没说过",
            st.get("last_kind", "-"), st.get("last_said", "-")))
        save_state(cfg, st)
        return

    if args.once:
        args.dry_run = args.dry_run or not args.live
        one_round(cfg, st, args)
        save_state(cfg, st)
        return

    log(cfg, "小Y 的脑子启动：%s" % CONFIG)
    last_mtime = cfg_mtime()
    try:
        while True:
            if cfg_mtime() != last_mtime:
                cfg = load_config()
                last_mtime = cfg_mtime()
                log(cfg, "配置变了，已重读")
            if not cfg.get("enabled", True):
                time.sleep(5)
                continue
            try:
                one_round(cfg, st, args)
            except Exception as e:
                log(cfg, "这一拍出错（不影响下一拍）：%r" % (e,))
            save_state(cfg, st)
            base = st.get("pet_url")
            time.sleep(cfg["sense"]["interval_sec"] if base else cfg["pet"]["retry_sec"])
    except KeyboardInterrupt:
        log(cfg, "收工（Ctrl+C）")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
