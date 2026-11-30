# -*- coding: utf-8 -*-
"""把中文译成别的语言（现在只需要日语）。

为什么单独一个文件：日语声那三位（渊上琴音／阿洛娜／圣园未花）要用日语念，
使用要求：「他们都是说日语的，不是读中文，先翻译为日语再说」。

- 翻译用设置页里配好的模型接口（和插件同一个 baseURL / model / key），不用另外申请；
- 结果按原文缓存到 .tmp/translate-cache.json，同一句话只翻一次；
- 翻不出来就返回空串，让调用方决定回落谁，绝不硬塞中文进去念。
"""
import hashlib
import json
import os
import re
import sys
import time
import urllib.request

HOME = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.path.join(HOME, ".tmp", "translate-cache.json")
CRED = os.path.join(os.environ.get("USERPROFILE") or os.path.expanduser("~"), ".dsh", ".credentials.yaml")
SETTINGS = os.path.join(os.environ.get("DSH_HOME", os.path.join(os.environ.get("USERPROFILE", ""), ".dsh")),
                        "xiaoy", "settings.json")

DEFAULT_BASE = ""
DEFAULT_MODEL = ""

LANG_NAME = {"ja": "日语", "en": "英语", "ko": "韩语"}


def _key():
    k = os.environ.get("YOUYUN_API_KEY") or os.environ.get("DSH_YOUYUN_API_KEY") or ""
    if k:
        return k
    try:
        for line in open(CRED, encoding="utf-8"):
            m = re.match(r"^\s{2}([A-Z0-9_]+):\s*(\S+)\s*$", line)
            if m and m.group(1) in ("YOUYUN_API_KEY", "XIAOY_API_KEY"):
                return m.group(2)
    except Exception:
        pass
    try:
        j = json.load(open(SETTINGS, encoding="utf-8"))
        return str(j.get("apiKey") or "")
    except Exception:
        return ""


def _endpoint():
    """只用设置里配好的接口；没配就不翻，别去猜一个服务商。"""
    base, model = DEFAULT_BASE, DEFAULT_MODEL
    try:
        j = json.load(open(SETTINGS, encoding="utf-8"))
        if str(j.get("baseURL") or "").strip():
            base = str(j["baseURL"]).strip().rstrip("/")
        if str(j.get("model") or "").strip():
            model = str(j["model"]).strip()
    except Exception:
        pass
    return base, model


def _load_cache():
    try:
        return json.load(open(CACHE, encoding="utf-8"))
    except Exception:
        return {}


def _save_cache(c):
    try:
        os.makedirs(os.path.dirname(CACHE), exist_ok=True)
        json.dump(c, open(CACHE, "w", encoding="utf-8"), ensure_ascii=False, indent=0)
    except Exception:
        pass


def translate(text, lang="ja", timeout=90):
    """中文 → lang。命中缓存直接返回；网络/解析失败返回空串。"""
    text = (text or "").strip()
    if not text:
        return ""
    h = hashlib.sha1(("%s|%s" % (lang, text)).encode("utf-8")).hexdigest()[:16]
    c = _load_cache()
    if c.get(h):
        return c[h]
    key = _key()
    if not key:
        return ""
    base, model = _endpoint()
    if not base or not model:
        return ""
    name = LANG_NAME.get(lang, lang)
    body = {
        "model": model,
        "messages": [
            {"role": "system",
             "content": "你是翻译。把用户给的中文翻译成自然、口语化的%s，保持原句的语气和情绪。"
                        "只输出译文本身，不要解释、不要引号、不要括号、不要罗马音。" % name},
            {"role": "user", "content": text},
        ],
        "temperature": 0.2,
        "max_tokens": 600,
    }
    req = urllib.request.Request(base + "/chat/completions",
                                 data=json.dumps(body).encode("utf-8"),
                                 headers={"Content-Type": "application/json",
                                          "Authorization": "Bearer " + key})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            j = json.loads(r.read().decode("utf-8"))
        out = (j.get("choices", [{}])[0].get("message", {}) or {}).get("content") or ""
    except Exception:
        return ""
    out = re.sub(r"^[\s\"'「『]+|[\s\"'」』]+$", "", out.strip())
    out = out.replace("\n", " ").strip()
    if not out:
        return ""
    c[h] = out
    _save_cache(c)
    return out


def main():
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("text", nargs="+")
    ap.add_argument("--lang", default="ja")
    a = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    for t in a.text:
        t0 = time.time()
        r = translate(t, a.lang)
        print("%s  %.1fs  %s -> %s" % ("OK " if r else "ERR", time.time() - t0, t, r or "（没翻出来）"))


if __name__ == "__main__":
    main()
