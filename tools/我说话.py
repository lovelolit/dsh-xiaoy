# -*- coding: utf-8 -*-
"""我说话.py —— 用 GPT-SoVITS 里训练好的音色合成语音。

用法：
    python tools/我说话.py "你好呀，今天过得怎么样"
    python tools/我说话.py "我换回来了" -o voice-out/test.wav
    python tools/我说话.py "慢一点说" --speed 0.92 --steps 48
    python tools/我说话.py "换成日语说" --char mika

要点：
  * 参考音频要 3~10 秒，太短会直接 400「参考音频不在 3~10 秒范围内」；
  * 参考音频对应的文字必须与它逐字一致（XIAOY_OWN_REF_TEXT）；
  * 服务没起就自己拉起来（用 GPT-SoVITS Fabric 自带的 CUDA python），起一次约 40 秒；
  * 同一句 + 同一组参数只合成一次，按 hash 缓存到 voice-out/；
  * --char 指定角色，角色表在 tools/voice-chars.json；带 "translate" 的角色会先把中文翻成目标语言再念。
"""
import argparse
import hashlib
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

from _paths import HERE, PLUGIN, TMP, ASSETS  # noqa: E402
FAB = os.environ.get("XIAOY_FAB", "")
FAB_PY = os.path.join(FAB, r"User_Data\runtimes\nvidia\python.exe")
FAB_API = os.path.join(FAB, "api_v2.py")
FAB_CFG = os.path.join(FAB, r"GPT_SoVITS\configs\tts_infer.yaml")
BASE = os.environ.get("XIAOY_VOICE_DIR") or os.path.join(ASSETS, "voice")
REF = os.environ.get("XIAOY_OWN_REF") or os.path.join(BASE, "XiaoY-0011.wav")  # 3~10 秒
PROMPT = os.environ.get("XIAOY_OWN_REF_TEXT", "呵呵，不过现在想来，也是很有意思的一件事吧")
SEED = 1993
TEMPERATURE = 0.75
SPEED = 0.90
STEPS = 48
REP = 1.25
SPLIT = "cut0"      # 整句一次生成；cut5 会按标点切碎再拼，人机感就是从缝里来的
HOME = PLUGIN
OUTDIR = os.path.join(HOME, "voice-out")
LOG = os.path.join(TMP, "tts-server.log")
HOST, PORT = "127.0.0.1", 9880

# ---- 多音色：角色表与权重切换（2026-11-30 加）----
CHARS_CFG = os.path.join(HERE, "voice-chars.json")
CUR_FILE = os.path.join(TMP, "tts-current.json")


def _expand(p):
    """把 <Fabric> 换成 XIAOY_FAB；相对路径按插件根目录解析。"""
    p = str(p or "")
    if p.startswith("<Fabric>"):
        return os.path.join(os.environ.get("XIAOY_FAB", ""), p[len("<Fabric>"):].lstrip("/\\"))
    if p and not os.path.isabs(p):
        return os.path.normpath(os.path.join(HOME, p))
    return p


def load_chars():
    try:
        return json.load(open(CHARS_CFG, encoding="utf-8"))
    except Exception:
        return {}


def _mark_char(key):
    try:
        os.makedirs(os.path.dirname(CUR_FILE), exist_ok=True)
        json.dump({"key": key, "at": time.strftime("%Y-%m-%d %H:%M:%S")},
                  open(CUR_FILE, "w", encoding="utf-8"), ensure_ascii=False)
    except Exception:
        pass


def current_char():
    try:
        return json.load(open(CUR_FILE, encoding="utf-8")).get("key", "")
    except Exception:
        return ""


def _get(path, params, timeout=300):
    url = "http://%s:%d%s?%s" % (HOST, PORT, path, urllib.parse.urlencode(params))
    t0 = time.time()
    with urllib.request.urlopen(url, timeout=timeout) as r:
        r.read()
    return time.time() - t0


def set_char(key):
    """切到某个角色；需要时重新加载 t2s / vits 权重。返回 {ref,prompt,prompt_lang,text_lang,name}。"""
    chars = load_chars()
    if key not in chars:
        key = "own"
    c = chars[key]
    for f in (c["gpt"], c["sovits"]):
        if not os.path.exists(f):
            raise SystemExit("缺权重文件：%s" % f)
    if current_char() != key:
        t1 = _get("/set_gpt_weights", {"weights_path": c["gpt"]})
        t2 = _get("/set_sovits_weights", {"weights_path": c["sovits"]})
        _mark_char(key)
        sys.stderr.write("[voice] 切到「%s」（gpt %.1fs / sovits %.1fs）\n"
                         % (c.get("name", key), t1, t2))
    c = dict(c)
    c["key"] = key
    return c


def port_open():
    s = socket.socket()
    s.settimeout(1)
    try:
        s.connect((HOST, PORT))
        return True
    except OSError:
        return False
    finally:
        s.close()


def ensure_server(timeout=180):
    if port_open():
        return
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    log = open(LOG, "ab")
    subprocess.Popen([FAB_PY, "-X", "utf8", "api_v2.py", "-a", HOST, "-p", str(PORT), "-c", FAB_CFG],
                     cwd=FAB, stdout=log, stderr=log,
                     creationflags=(getattr(subprocess, "DETACHED_PROCESS", 0)
                                    | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
                                    | getattr(subprocess, "CREATE_NO_WINDOW", 0)))
    t0 = time.time()
    while time.time() - t0 < timeout:
        if port_open():
            time.sleep(3)   # 端口开了还要热机
            _mark_char("own")   # 新起的服务读的是 custom 段（小Y）
            return
        time.sleep(2)
    raise SystemExit("等了 %d 秒服务没起来，看 %s" % (timeout, LOG))


def synth(text, out, speed=SPEED, steps=STEPS, ref=REF, prompt=PROMPT, top_k=15,
          temperature=TEMPERATURE, seed=SEED, prompt_lang="zh", text_lang="all_zh"):
    body = {
        "text": text, "text_lang": text_lang,
        "ref_audio_path": ref, "prompt_text": prompt, "prompt_lang": prompt_lang,
        "top_k": top_k, "top_p": 1, "temperature": temperature,
        "text_split_method": SPLIT, "speed_factor": speed,
        "media_type": "wav", "streaming_mode": False,
        "parallel_infer": False,            # 关键：开了会 OOM 崩服务
        "repetition_penalty": REP,
        "sample_steps": steps, "super_sampling": False,
        "batch_size": 1, "fragment_interval": 0.55,
        "seed": seed,
    }
    req = urllib.request.Request("http://%s:%d/tts" % (HOST, PORT),
                                 data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=300) as r:
        data = r.read()
    if not data.startswith(b"RIFF"):
        raise SystemExit("服务端返回的不是 wav：%r" % data[:120])
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "wb") as f:
        f.write(data)
    return out


def _wav_bytes_params(data):
    import io
    import wave as _w
    with _w.open(io.BytesIO(data)) as w:
        return w.getparams()


def _trim_silence(frames, params, thresh=320):
    """掐掉一段 PCM 首尾的静音（16bit）。模型每段自己会拖半秒尾巴，
    不掐掉的话我插的停顿会叠在它上面，听起来就是"刻意"。"""
    import array
    if params.sampwidth != 2:
        return frames
    a = array.array("h")
    a.frombytes(frames[: len(frames) // 2 * 2])
    ch = params.nchannels or 1
    n = len(a) // ch
    def loud(i):
        base = i * ch
        return max(abs(a[base + k]) for k in range(ch))
    lo, hi = 0, n - 1
    while lo < n and loud(lo) < thresh:
        lo += 1
    while hi > lo and loud(hi) < thresh:
        hi -= 1
    if hi <= lo:
        return b""
    out = array.array("h")
    out.extend(a[lo * ch:(hi + 1) * ch])
    return out.tobytes()


def say_with_pauses(text, out, speed=SPEED, steps=STEPS, ref=REF, prompt=PROMPT,
                    pause_clause=0.16, pause_sentence=0.38, seed=SEED,
                    prompt_lang="zh", text_lang="all_zh"):
    """按标点与意思断句，接缝处插**短**静音。

    2026-11-24 听感结论：0.35/0.65 那版"有点刻意"。改成按标点分档、
    整体砍一半并缩小抖动：逗号顿号 0.16s、分号冒号 0.22s、句末 0.38s，
    每处再按前后字数微调（长了多给一点），抖动收到 ±0.03。
    """
    import io
    import random
    import re
    import wave as _w

    SENT = "。！？!?…"
    CLAUSE = "，,、"
    HALF = "；;：:"

    # 切成 (文本, 后接标点)
    segs, buf = [], ""
    for tok in re.split(r"([，,、；;：:。！？!?…])", text):
        if not tok:
            continue
        if tok in SENT + CLAUSE + HALF:
            segs.append([buf.strip(), tok])
            buf = ""
        else:
            buf += tok
    if buf.strip():
        segs.append([buf.strip(), ""])

    # 太短的并回前一段（保留后一段的标点）
    merged = []
    for t, p in segs:
        t = t.strip(SENT + CLAUSE + HALF)
        if not t:
            if merged:
                merged[-1][1] = p
            continue
        if merged and len(t) <= 3:
            merged[-1][0] = merged[-1][0] + "，" + t
            merged[-1][1] = p
        else:
            merged.append([t, p])
    if len(merged) <= 1:
        return synth(text, out, speed, steps, ref, prompt,
                     prompt_lang=prompt_lang, text_lang=text_lang)

    frames, params = [], None
    for i, (piece, p) in enumerate(merged):
        data = _synth_bytes(piece, speed, steps, ref, prompt, seed,
                            prompt_lang=prompt_lang, text_lang=text_lang)
        with _w.open(io.BytesIO(data)) as w:
            params = w.getparams()
            raw = w.readframes(w.getnframes())
        frames.append(_trim_silence(raw, params))
        if i == len(merged) - 1 or not p:
            continue
        if p in SENT:
            gap = pause_sentence
        elif p in HALF:
            gap = pause_clause + 0.06
        else:
            gap = pause_clause
        # 前后字多给一点，字少收一点，再抖 ±0.03
        gap += min(0.06, 0.004 * max(0, len(piece) - 6))
        gap = max(0.08, gap + random.uniform(-0.03, 0.03))
        n = int(params.framerate * gap)
        frames.append(b"\x00" * (n * params.sampwidth * params.nchannels))

    with _w.open(out, "wb") as w:
        w.setparams(params)
        w.writeframes(b"".join(frames))
    return out


def _synth_bytes(text, speed=SPEED, steps=STEPS, ref=REF, prompt=PROMPT, seed=SEED,
                  prompt_lang="zh", text_lang="all_zh"):
    body = {
        "text": text, "text_lang": text_lang,
        "ref_audio_path": ref, "prompt_text": prompt, "prompt_lang": prompt_lang,
        "top_k": 15, "top_p": 1, "temperature": TEMPERATURE,
        "text_split_method": "cut0", "speed_factor": speed,
        "media_type": "wav", "streaming_mode": False,
        "parallel_infer": False, "repetition_penalty": REP,
        "sample_steps": steps, "super_sampling": False,
        "batch_size": 1, "fragment_interval": 0.55, "seed": seed,
    }
    req = urllib.request.Request("http://%s:%d/tts" % (HOST, PORT),
                                 data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=300) as r:
        data = r.read()
    if not data.startswith(b"RIFF"):
        raise SystemExit("服务端返回的不是 wav：%r" % data[:120])
    return data


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("text")
    ap.add_argument("-o", "--out")
    ap.add_argument("--speed", type=float, default=SPEED)
    ap.add_argument("--steps", type=int, default=STEPS)
    ap.add_argument("--seed", type=int, default=SEED)
    ap.add_argument("--temperature", type=float, default=TEMPERATURE)
    ap.add_argument("--char", default="", help="角色 key：own/kotone/arona/mika（见 工具/voice-chars.json）")
    ap.add_argument("--ref", default=None)
    ap.add_argument("--prompt", default=None)
    ap.add_argument("--pauses", action="store_true",
                    help="按意思断句、接缝处插静音（长句用这个更自然）")
    ap.add_argument("--pause-clause", type=float, default=0.16)
    ap.add_argument("--pause-sentence", type=float, default=0.38)
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--no-start", action="store_true")
    ap.add_argument("--no-translate", action="store_true",
                    help="不翻译（传进来的本来就是日语时用）")
    a = ap.parse_args()

    key = hashlib.sha1(("%s|%s|%s|%d|%d|%.2f|%s" % (a.text, a.char or "own", a.speed, a.steps,
                                                    a.seed, a.temperature, a.pauses)
                        ).encode("utf-8")).hexdigest()[:12]
    out = a.out or os.path.join(OUTDIR, key + ".wav")
    if not a.no_cache and os.path.exists(out) and not a.out:
        print("缓存命中：%s" % out)
        return
    if not a.no_start:
        ensure_server()
    c = set_char(a.char or "own")
    ref = a.ref or c["ref"]
    prompt = a.prompt or c["prompt"]

    # 日语声那几位：先把中文译成日语再念（日语角色说日语，不读中文）
    text = a.text
    if c.get("translate") and not a.no_translate:
        try:
            import translate as _tr
            tr = _tr.translate(text, c["translate"])
        except Exception as e:
            tr = ""
            sys.stderr.write("[voice] 翻译出错：%s\n" % e)
        if not tr:
            sys.stderr.write("[voice] 翻译没成功，这句就不念了（别用日语声去念中文）\n")
            raise SystemExit(2)
        sys.stderr.write("[voice] %s：%s\n" % (c["translate"], tr))
        text = tr

    t0 = time.time()
    if a.pauses:
        say_with_pauses(text, out, a.speed, a.steps, ref, prompt,
                        a.pause_clause, a.pause_sentence, a.seed,
                        prompt_lang=c["prompt_lang"], text_lang=c["text_lang"])
    else:
        synth(text, out, a.speed, a.steps, ref, prompt,
              temperature=a.temperature, seed=a.seed,
              prompt_lang=c["prompt_lang"], text_lang=c["text_lang"])
    size = os.path.getsize(out)
    print("OK %.1fs  %d 字节  -> %s" % (time.time() - t0, size, out))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
