# -*- coding: utf-8 -*-
"""找桌宠的本地接口（端口每次重启都会变）。"""
import json
import os
import re
import subprocess
import urllib.request
try:
    import noflash  # noqa: F401  子进程统一不弹控制台窗口
except Exception:
    pass

from _paths import HERE, TMP  # noqa: E402
ROOT = HERE
CFG = os.path.join(HERE, "pet-brain.config.json")
CACHE = os.path.join(TMP, "pet-url.txt")


def _ok(base):
    """谁在说话就算谁：优先「小Y」插件自己的桌宠，再退回旧 dsh-pet。"""
    # 只看 200 不够：QQ 的 4310 对任何路径都回 200，会把端口认成桌宠接口。
    # 必须拿到 JSON 且带 ok/state 字段才算数。
    for path in ("/dsh-xiaoy/api/state", "/dsh-pet-7340/state"):
        try:
            with urllib.request.urlopen(base + path, timeout=1.2) as r:
                if r.status != 200:
                    continue
                ctype = (r.headers.get("Content-Type") or "").lower()
                if "json" not in ctype:
                    continue
                body = r.read(4096).decode("utf-8", "ignore")
                data = json.loads(body)
                if isinstance(data, dict) and ("ok" in data or "pets" in data or "running" in data):
                    return True
        except Exception:
            continue
    return False


def _from_cache():
    try:
        with open(CACHE, "r", encoding="utf-8") as f:
            u = f.read().strip()
        return u if u and _ok(u) else None
    except Exception:
        return None


def _from_config():
    try:
        with open(CFG, "r", encoding="utf-8") as f:
            u = (json.load(f).get("pet_url") or "").rstrip("/")
        return u if u and _ok(u) else None
    except Exception:
        return None


def _from_scan():
    out = subprocess.run(["netstat", "-ano", "-p", "TCP"], capture_output=True, text=True,
                         errors="ignore").stdout
    ports = sorted({int(m.group(1)) for m in re.finditer(r"127\.0\.0\.1:(\d+)\s+.*LISTENING", out)})
    for p in ports:
        base = "http://127.0.0.1:%d" % p
        if _ok(base):
            return base
    return None


def discover(use_cache=True):
    for fn in ((_from_cache, _from_config, _from_scan) if use_cache else (_from_config, _from_scan)):
        u = fn()
        if u:
            try:
                os.makedirs(os.path.dirname(CACHE), exist_ok=True)
                open(CACHE, "w", encoding="utf-8").write(u)
            except Exception:
                pass
            return u
    return None


if __name__ == "__main__":
    print(discover(use_cache=False) or "没找到桌宠接口")
