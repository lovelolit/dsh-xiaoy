# -*- coding: utf-8 -*-
r"""把小Y 常用的台词提前合成进 say.py 的缓存，让她开口时不用等合成。

为什么要这个：自己嗓子走 GPT-SoVITS，一句新话要 2.5 秒左右（32 步是 8 秒，
2026-11-30 把声码器采样步数降到 8）；固定台词每天要说很多遍，提前合成一次就一直是 0.5 秒。

用法：
  python -X utf8 工具\prewarm-voice.py                 # 读 runtime\voice-prewarm.json
  python -X utf8 工具\prewarm-voice.py --limit 10      # 只热前 10 句
  python -X utf8 工具\prewarm-voice.py --dry           # 只数还缺几句，不合成

单句失败不影响后面的；已经有缓存文件的直接跳过，所以重复跑很便宜。
"""
import argparse
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
try:
    import noflash  # noqa: F401  子进程统一不弹控制台窗口
except Exception:
    pass

SAY = os.path.join(HERE, "say.py")
LIST = os.path.join(HERE, "..", ".tmp", "voice-prewarm.json")
CACHE = os.path.abspath(os.path.join(HERE, "..", ".tmp", "say-cache"))
PY = sys.executable


def key_of(text, voice, rate, pitch, speed=1.0, char="own"):
    """和 say.py 的 key_of 必须逐字一致：own 不带角色，其它角色才拼进键里。"""
    import hashlib
    ch = (char or "").strip()
    if ch in ("", "own"):
        raw = "%s|%s|%s|%s|%.2f" % (text, voice, rate, pitch, speed)
    else:
        raw = "%s|%s|%s|%s|%.2f|%s" % (text, voice, rate, pitch, speed, ch)
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0, help="最多合成几句（0=全部）")
    ap.add_argument("--dry", action="store_true", help="只统计缺多少，不合成")
    ap.add_argument("--char", default="", help="角色：own/kotone/arona/mika（默认取环境变量 XIAOY_CHAR）")
    a = ap.parse_args()

    if not os.path.exists(LIST):
        print("没有预热清单：%s" % LIST)
        return 1
    with open(LIST, "r", encoding="utf-8") as fh:
        items = json.load(fh) or []

    voice = os.environ.get("XIAOY_VOICE", "own")
    char = (a.char or os.environ.get("XIAOY_CHAR") or "own").strip() or "own"
    todo = []
    for it in items:
        text = str((it or {}).get("text") or "").strip()
        if not text:
            continue
        speed = float((it or {}).get("speed") or 1.0)
        wav = os.path.join(CACHE, key_of(text, voice, "+0%", "+0Hz", speed, char) + ".wav")
        if os.path.exists(wav) and os.path.getsize(wav) > 2048:
            continue
        todo.append((text, speed))
        if a.limit and len(todo) >= a.limit:
            break

    print("角色 %s｜清单 %d 句，缺 %d 句%s" % (char, len(items), len(todo), "（--dry 不合成）" if a.dry else ""))
    if a.dry:
        return 0

    os.makedirs(CACHE, exist_ok=True)
    done = fail = 0
    t0 = time.time()
    for text, speed in todo:
        cmd = [PY, "-X", "utf8", SAY, "--voice", voice, "--char", char, "--quiet", "--no-play", text]
        if abs(speed - 1.0) > 0.001:
            cmd += ["--speed", "%.2f" % speed]
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                               errors="replace", creationflags=0x08000000, timeout=300)
            if r.returncode == 0:
                done += 1
                print("ok %-18s %.1fs" % (text[:16], time.time() - t0), flush=True)
            else:
                fail += 1
                print("fail %s %s" % (text[:16], (r.stderr or r.stdout or "")[-120:]), flush=True)
        except Exception as e:
            fail += 1
            print("fail %s %r" % (text[:16], e), flush=True)
    print("预热结束（%s）：成 %d / 败 %d，用时 %.1fs" % (char, done, fail, time.time() - t0))
    return 0


if __name__ == "__main__":
    sys.exit(main())
