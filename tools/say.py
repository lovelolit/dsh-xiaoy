# -*- coding: utf-8 -*-
r"""用 Edge TTS 说一句话（小Y 的临时嗓子）。

用法：
  python -X utf8 tools/say.py "你好呀"
  python -X utf8 tools/say.py --voice zh-CN-XiaoyiNeural --rate +0% --pitch +0Hz "…"
  python -X utf8 tools/say.py --out out.wav --keep "…"    # 只生成不播放

做三件事：edge-tts 合成 mp3 → ffmpeg 转 wav → winsound 播放。
合成结果按文本+音色+语速缓存，同一句不重复请求。
"""
import argparse
import asyncio
import hashlib
import shutil
import os
import subprocess
import sys
import tempfile
import time
import winsound

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "libs"))

import edge_tts  # noqa: E402
try:
    import noflash  # noqa: F401  子进程统一不弹控制台窗口
except Exception:
    pass

FFMPEG = os.environ.get("XIAOY_FFMPEG") or (shutil.which("ffmpeg") or "ffmpeg")
CACHE = os.path.join(HERE, "..", ".tmp", "say-cache")


def key_of(text, voice, rate, pitch, speed=1.0, char=""):
    # own 的键保持旧格式（不带角色），这样 2026-11-30 加角色之前缓存的 500 多句继续命中；
    # 只有额外角色才把 char 拼进键里，避免不同嗓子串用同一个 wav。
    ch = (char or "").strip()
    if ch in ("", "own"):
        raw = "%s|%s|%s|%s|%.2f" % (text, voice, rate, pitch, speed)
    else:
        raw = "%s|%s|%s|%s|%.2f|%s" % (text, voice, rate, pitch, speed, ch)
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


def synth(text, voice, rate, pitch, mp3_path):
    async def run():
        com = edge_tts.Communicate(text, voice, rate=rate, pitch=pitch)
        await com.save(mp3_path)

    asyncio.run(run())


def to_wav(mp3_path, wav_path):
    cmd = [FFMPEG, "-y", "-loglevel", "error", "-i", mp3_path,
           "-ar", "44100", "-ac", "1", wav_path]
    subprocess.run(cmd, check=True, creationflags=0x08000000)


OWN_PY = os.environ.get("XIAOY_OWN_PY") or os.path.join(HERE, "我说话.py")
OWN_PYTHON = os.environ.get("XIAOY_OWN_PYTHON") or ""


CHARS_CFG = os.path.join(HERE, "voice-chars.json")
CUR_FILE = os.path.join(HERE, "..", ".tmp", "tts-current.json")


def char_info(char):
    """读角色表；没有表或没有这个角色就按小Y 处理。"""
    try:
        import json as _j
        ch = _j.load(open(CHARS_CFG, encoding="utf-8"))
    except Exception:
        return {"key": "own"}
    if char not in ch:
        char = "own"
    c = dict(ch[char]); c["key"] = char
    return c


def loaded_char():
    """服务端此刻挂的是哪个角色的权重（新起的服务＝own）。"""
    try:
        import json as _j
        return _j.load(open(CUR_FILE, encoding="utf-8")).get("key", "own")
    except Exception:
        return "own"


OWN_SPEED = 0.9   # 小Y自己嗓子的基准速度（原来的写死值），情绪在它上面乘倍数
TTS_STEPS = int(os.environ.get("XIAOY_TTS_STEPS", "8"))   # 声码器采样步数：32→8 能快 3 倍（2026-11-30 实测）


def own_speed(speed=1.0):
    """自己的嗓子：基准 0.9 再乘情绪倍数（0.92 懒一点、1.08 快一点）。"""
    try:
        f = float(speed)
    except (TypeError, ValueError):
        f = 1.0
    return max(0.6, min(1.6, OWN_SPEED * f))


def synth_own_http(text, wav, speed=1.0, char="own"):
    """走 Fabric 的 HTTP 接口（模型常驻）。只在服务端挂的就是这个角色时可用。"""
    if char != "own" or loaded_char() != "own":
        raise RuntimeError("服务端挂的不是小Y 的权重，走子进程切回来")
    import urllib.parse, urllib.request
    ref = os.environ.get("XIAOY_OWN_REF") or os.path.join(HERE, "..", "assets", "voice", "XiaoY-0011.wav")
    q = urllib.parse.urlencode({
        "text": text, "text_lang": "zh",
        "ref_audio_path": ref,
        "prompt_text": "呵呵，不过现在想来，也是很有意思的一件事吧",
        "prompt_lang": "zh", "text_split_method": "cut0",
        "speed_factor": round(own_speed(speed), 3), "temperature": 0.75, "seed": 1993,
        "sample_steps": TTS_STEPS,
        "media_type": "wav", "streaming_mode": "false",
    })
    data = urllib.request.urlopen("http://127.0.0.1:9880/tts?" + q, timeout=120).read()
    if len(data) < 2048:
        raise RuntimeError("HTTP 合成返回太短")
    with open(wav, "wb") as fh:
        fh.write(data)
    return wav


def synth_own(text, wav, speed=1.0, char="own"):
    """用 GPT-SoVITS 合成到 wav；char 不是 own 时由 我说话.py 先切权重。"""
    import subprocess
    r = subprocess.run([OWN_PYTHON, "-X", "utf8", OWN_PY, text, "-o", wav,
                        "--char", char, "--speed", "%.2f" % own_speed(speed)],
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode != 0 or not os.path.exists(wav):
        raise RuntimeError("自己的嗓子没合成出来：%s" % (r.stderr or r.stdout)[-200:])
    return wav


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("text", nargs="+")
    ap.add_argument("--voice", default="zh-CN-XiaoyiNeural")
    ap.add_argument("--rate", default="+0%")
    ap.add_argument("--pitch", default="+0Hz")
    ap.add_argument("--speed", type=float, default=1.0,
                    help="语速倍数：1.0 平常，1.08 快一点（高兴），0.92 慢一点（吐槽）")
    ap.add_argument("--char", default="",
                    help="角色：own/kotone/arona/mika（见 工具/voice-chars.json）")
    ap.add_argument("--out", default="")
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--quiet", action="store_true")
    ap.add_argument("--no-play", dest="no_play", action="store_true", help="只合成不播放（预热缓存）")
    a = ap.parse_args()

    text = " ".join(a.text).strip()
    if not text:
        return 2

    char = (a.char or "own").strip() or "own"
    os.makedirs(CACHE, exist_ok=True)
    k = key_of(text, a.voice, a.rate, a.pitch, a.speed, char)
    wav = a.out or os.path.join(CACHE, k + ".wav")
    mp3 = os.path.join(tempfile.gettempdir(), "say-%s.mp3" % k)

    t0 = time.time()
    hit = os.path.exists(wav) and os.path.getsize(wav) > 2048
    if not hit:
        if str(a.voice).lower() in ('own', 'xiaoy', 'xiaoy-own'):
            try:
                synth_own_http(text, wav, a.speed, char)
            except Exception:
                synth_own(text, wav, a.speed, char)
            except Exception as e:
                if not a.quiet:
                    print('own-fail %s' % e)
                synth(text, 'zh-CN-XiaoyiNeural', a.rate, a.pitch, mp3)
                to_wav(mp3, wav)
        else:
            # edge-tts 只认百分比：把倍数换成 +8% / -8%
            rate = a.rate
            if abs(float(a.speed) - 1.0) > 0.001:
                rate = "%+d%%" % round((float(a.speed) - 1.0) * 100)
            synth(text, a.voice, rate, a.pitch, mp3)
            to_wav(mp3, wav)
        try:
            os.remove(mp3)
        except OSError:
            pass

    if a.out and a.keep:
        print("wav=%s synth=%.1fs cache=%s" % (wav, time.time() - t0, hit))
        return 0

    if not a.no_play:
        print("PLAY", flush=True)          # 宿主读到这行才把气泡显示出来（气泡与声音同步）
        winsound.PlaySound(wav, winsound.SND_FILENAME)
    if not a.quiet:
        print("said=%r ms=%d cache=%s" % (text, int((time.time() - t0) * 1000), hit))
    return 0


if __name__ == "__main__":
    sys.exit(main())
