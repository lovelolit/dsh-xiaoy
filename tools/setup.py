# -*- coding: utf-8 -*-
"""小Y 播放器环境检查 / 一键安装。

用法：
  python tools/setup.py --check          看缺什么（人读）
  python tools/setup.py --check --json   给插件 /api/check 用
  python tools/setup.py --install        缺的包用 pip 装上（不装系统软件）
"""
import argparse
import json
import os
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.dirname(HERE)

# 包名 -> import 名
PKGS = [
    ("numpy", "numpy"),
    ("soundcard", "soundcard"),
    ("Pillow", "PIL"),
    ("rapidocr_onnxruntime", "rapidocr_onnxruntime"),
    ("faster-whisper", "faster_whisper"),
    ("edge-tts", "edge_tts"),
]


def have(mod):
    try:
        __import__(mod)
        return True
    except Exception:
        return False


def which(cmd):
    return os.environ.get("XIAOY_FFMPEG") if cmd == "ffmpeg" and os.environ.get("XIAOY_FFMPEG") else shutil.which(cmd)


def electron_path():
    p = os.environ.get("XIAOY_ELECTRON")
    if p and os.path.exists(p):
        return p
    p = os.path.join(os.path.expanduser("~"), ".dsh", "electron", "electron.exe")
    return p if os.path.exists(p) else ""


def check():
    items = []
    ok = sys.version_info >= (3, 9)
    items.append({"key": "python", "ok": ok, "label": "Python",
                  "detail": "%d.%d.%d" % sys.version_info[:3] + ("" if ok else "（需要 3.9+）")})
    miss = [p for p, m in PKGS if not have(m)]
    items.append({"key": "pkgs", "ok": not miss, "label": "Python 包",
                  "detail": "齐全" if not miss else "缺 " + "、".join(miss),
                  "missing": miss})
    ff = which("ffmpeg")
    items.append({"key": "ffmpeg", "ok": bool(ff), "label": "ffmpeg",
                  "detail": ff or "没找到（装到 PATH，或设 XIAOY_FFMPEG）"})
    el = electron_path()
    items.append({"key": "electron", "ok": bool(el), "label": "Electron",
                  "detail": el or "没找到（DSH 自带一份，或设 XIAOY_ELECTRON）"})
    shell = os.path.join(HERE, "player-shell", "main.js")
    items.append({"key": "shell", "ok": os.path.exists(shell), "label": "播放器壳",
                  "detail": "在" if os.path.exists(shell) else "缺 tools/player-shell/main.js"})
    ref = os.environ.get("XIAOY_OWN_REF") or os.path.join(PLUGIN, "assets", "voice", "XiaoY-0011.wav")
    items.append({"key": "voice_ref", "ok": os.path.exists(ref), "label": "参考音频",
                  "detail": ref if os.path.exists(ref) else "缺（设 XIAOY_OWN_REF 指向你自己的参考音频）"})
    fab = os.environ.get("XIAOY_FAB", "")
    items.append({"key": "gpt_sovits", "ok": not fab or os.path.isdir(fab), "optional": True,
                  "label": "GPT-SoVITS", "detail": (fab or "没配，用自己的音色时需要") + "（可选）"})
    bad = [i for i in items if not i["ok"] and not i.get("optional")]
    return {"ok": not bad, "items": items}


def install():
    r = check()
    miss = []
    for it in r["items"]:
        if it["key"] == "pkgs":
            miss = it.get("missing", [])
    if not miss:
        print("没有要装的 Python 包。")
        return 0
    names = [p for p, m in PKGS if m in miss]
    print("装：" + " ".join(names))
    cmd = [sys.executable, "-m", "pip", "install", "--upgrade"] + names
    return subprocess.call(cmd)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--install", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    if a.install:
        return install()
    r = check()
    if a.json:
        print(json.dumps(r, ensure_ascii=False))
        return 0 if r["ok"] else 1
    for it in r["items"]:
        mark = "OK  " if it["ok"] else ("可选" if it.get("optional") else "缺  ")
        print("[%s] %-12s %s" % (mark, it["label"], it["detail"]))
    print("\n结论：" + ("都能用" if r["ok"] else "还有缺的，按上面 [缺] 那几行处理"))
    return 0 if r["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
