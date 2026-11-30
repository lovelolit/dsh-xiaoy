# -*- coding: utf-8 -*-
"""所有工具共用的一份路径。想改目录就设环境变量，不要改这里。"""
import os
import shutil

HERE = os.path.dirname(os.path.abspath(__file__))          # <插件>/tools
PLUGIN = os.path.dirname(HERE)                             # <插件>
ROOT = os.environ.get("XIAOY_ROOT") or PLUGIN
TMP = os.environ.get("XIAOY_RUNTIME") or os.path.join(PLUGIN, "runtime")
ASSETS = os.path.join(PLUGIN, "assets")

for _d in (TMP, os.path.join(TMP, "player"), ASSETS):
    try:
        os.makedirs(_d, exist_ok=True)
    except OSError:
        pass


def ffmpeg():
    return os.environ.get("XIAOY_FFMPEG") or shutil.which("ffmpeg") or "ffmpeg"


def first(*cands):
    for c in cands:
        if c and os.path.exists(c):
            return c
    return cands[-1] if cands else ""
