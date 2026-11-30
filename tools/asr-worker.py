# -*- coding: utf-8 -*-
"""常驻转写：模型只加载一次，之后一行一个 wav 路径喂进来。

stdin  : 每行一个 wav 绝对路径
stdout : 每行一个 JSON  {"ok":true,"text":"..."} / {"ok":false,"err":"..."}
退出   : stdin 收到空行或 EOF 就正常结束
第一个参数可给模型名（默认 base）。录音那段一直起新 python，一句要等一两秒，
就是因为每句都在重新加载模型；这里只加载一次。
"""
import json
import os
import sys

from faster_whisper import WhisperModel   # 先导入：noflash 会改 subprocess.Popen，顺序反了会连累 ctranslate2

try:
    import noflash  # noqa: F401  子进程统一不弹控制台窗口
except Exception:
    pass


def _load(name):
    root = os.path.join(os.path.expanduser("~"), ".cache", "huggingface", "hub",
                        "models--Systran--faster-whisper-" + name, "snapshots")
    if os.path.isdir(root):
        subs = [os.path.join(root, d) for d in os.listdir(root) if os.path.isdir(os.path.join(root, d))]
        if subs:
            try:
                return WhisperModel(subs[0], device="cpu", compute_type="int8", local_files_only=True)
            except Exception:
                pass
    return WhisperModel(name, device="cpu", compute_type="int8", local_files_only=True)


def main():
    name = (sys.argv[1] if len(sys.argv) > 1 else "base").strip() or "base"
    try:
        model = _load(name)
    except Exception as e:
        sys.stdout.write(json.dumps({"ok": False, "err": "模型加载失败：%r" % (e,)[:100]}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return
    sys.stdout.write(json.dumps({"ok": True, "ready": True, "model": name}) + "\n")
    sys.stdout.flush()
    for line in sys.stdin:
        path = line.strip().strip('"')
        if not path:
            break
        if not os.path.exists(path):
            out = {"ok": False, "err": "文件不在：" + path}
        else:
            try:
                segs, _info = model.transcribe(path, language="zh", vad_filter=True, beam_size=1)
                text = "".join(s.text for s in segs).strip().replace(" ", "")
                out = {"ok": True, "text": text}
            except Exception as e:
                out = {"ok": False, "err": repr(e)[:100]}
        sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
