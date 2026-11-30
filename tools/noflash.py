# -*- coding: utf-8 -*-
"""让所有子进程都别弹黑窗口。

为什么要有这个：这些小工具平时由 pythonw.exe（没有控制台）拉起，
它们再 subprocess 调 console 程序（tasklist / powershell / python.exe / ffmpeg）时，
Windows 会给子进程**新分配**一个控制台，于是桌面上闪出一堆命令行窗口。
统一给子进程加上 CREATE_NO_WINDOW 就不会了。

用法：在会起子进程的脚本里 `import noflash`（放在其它 subprocess 使用之前）。

注意：这里是**就地改 Popen 的 __init__**，不是把 subprocess.Popen 换成函数。
早先那一版直接把 Popen 换成普通函数，结果 asyncio.windows_utils 里
`class Popen(subprocess.Popen)` 一继承就炸（TypeError: function() argument
'code' must be code, not str），连带 ctranslate2 / faster_whisper 全部导入失败。
"""
import os
import subprocess

CREATE_NO_WINDOW = 0x08000000


def _with_flag(flags):
    try:
        return int(flags) | CREATE_NO_WINDOW
    except Exception:
        return CREATE_NO_WINDOW


if os.name == "nt" and not getattr(subprocess.Popen, "_noflash", False):
    _orig_init = subprocess.Popen.__init__

    def _init(self, *args, **kwargs):
        kwargs["creationflags"] = _with_flag(kwargs.get("creationflags", 0))
        return _orig_init(self, *args, **kwargs)

    subprocess.Popen.__init__ = _init
    try:
        subprocess.Popen._noflash = True
    except Exception:
        pass

    _orig_run = subprocess.run

    def run(*args, **kwargs):
        kwargs["creationflags"] = _with_flag(kwargs.get("creationflags", 0))
        return _orig_run(*args, **kwargs)

    subprocess.run = run
