# -*- coding: utf-8 -*-
"""把一段 wav 转成中文文字（本地 faster-whisper base，走本地缓存，不联网）。"""
import os
import sys

from faster_whisper import WhisperModel
try:
    import noflash  # noqa: F401  子进程统一不弹控制台窗口
except Exception:
    pass

path = sys.argv[1]
root = os.path.join(os.path.expanduser("~"), ".cache", "huggingface", "hub",
                    "models--Systran--faster-whisper-base", "snapshots")
model = None
if os.path.isdir(root):
    subs = [os.path.join(root, d) for d in os.listdir(root)]
    subs = [d for d in subs if os.path.isdir(d)]
    if subs:
        try:
            model = WhisperModel(subs[0], device="cpu", compute_type="int8", local_files_only=True)
        except Exception:
            model = None
if model is None:
    model = WhisperModel("base", device="cpu", compute_type="int8", local_files_only=True)
segs, info = model.transcribe(path, language="zh", vad_filter=True, beam_size=1)
text = "".join(s.text for s in segs).strip().replace(" ", "")
with open(os.path.splitext(path)[0] + ".txt", "w", encoding="utf-8") as f:
    f.write(text)
print("ok")
