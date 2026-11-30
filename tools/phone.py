# -*- coding: utf-8 -*-
"""打电话模式的三块零件：常驻麦克风流、VAD 断句、常驻转写。

以前的做法是「录固定 2.5 秒 → 起一个新 python 跑 whisper」，所以：
  · 话没说完就被掐（2.5 秒是死的）
  · 每句都要重新加载模型，等她回应一两秒
  · 她说话时是聋的，不能打断

这里改成：
  · 一个常驻 ffmpeg 进程把麦克风转成 16k 单声道裸流，按 100ms 切片
  · 检测到人声就收，静音 0.7 秒算说完（最长 15 秒，短于 0.35 秒丢掉）
  · 她说的时候继续听，连续 0.3 秒人声就报 interrupt —— 由调用方掐掉她的声音
  · 转写走 asr-worker.py 常驻进程，模型只加载一次
"""
import json
import os
import queue
import struct
import subprocess
import threading
import time
import wave

FF = __import__("_paths").ffmpeg()
DEV = "audio=麦克风 (EH925 Ultra)"
CREATE_NO_WINDOW = 0x08000000

RATE = 16000
CHUNK = 1600                 # 100ms
BYTES = CHUNK * 2            # s16le 单声道
SILENCE_CHUNKS = 7           # 0.7 秒静音算说完
MIN_SPEECH_CHUNKS = 3        # 连续 0.3 秒人声才算开口
MIN_UTTER_SEC = 0.35
MAX_UTTER_SEC = 15.0


def _rms(buf):
    """16 位小端单声道的均方根，够用的电量计。"""
    n = len(buf) // 2
    if not n:
        return 0.0
    if len(buf) > 4000:
        step = n // 800 or 1
    else:
        step = 1
    total = 0
    cnt = 0
    for i in range(0, n, step):
        (v,) = struct.unpack_from("<h", buf, i * 2)
        total += v * v
        cnt += 1
    return (total / max(1, cnt)) ** 0.5


class MicStream:
    """常驻麦克风：一个 ffmpeg 进程，吐 100ms 一包。"""

    def __init__(self, dev=DEV):
        self.dev = dev
        self.proc = None
        self.q = queue.Queue(maxsize=200)
        self.alive = False
        self.err = ""

    def start(self):
        if self.alive:
            return True
        cmd = [FF, "-loglevel", "error", "-f", "dshow", "-i", self.dev,
               "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"]
        try:
            self.proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                         stdin=subprocess.DEVNULL, creationflags=CREATE_NO_WINDOW)
        except Exception as e:
            self.err = "麦克风打不开：%r" % (e,)
            return False
        self.alive = True
        threading.Thread(target=self._pump, daemon=True).start()
        return True

    def _pump(self):
        p = self.proc
        while self.alive and p and p.poll() is None:
            try:
                buf = p.stdout.read(BYTES)
            except Exception:
                break
            if not buf:
                break
            try:
                self.q.put_nowait(buf)
            except queue.Full:
                try:
                    self.q.get_nowait()
                except Exception:
                    pass
                try:
                    self.q.put_nowait(buf)
                except Exception:
                    pass
        self.alive = False

    def read(self, timeout=0.4):
        try:
            return self.q.get(timeout=timeout)
        except Exception:
            return b""

    def close(self):
        self.alive = False
        p, self.proc = self.proc, None
        if p:
            try:
                p.kill()
            except Exception:
                pass


class Phone:
    """听人说话：返回 (kind, payload)。kind = 'utterance' / 'interrupt' / 'error'。"""

    def __init__(self, tmp_dir, dev=DEV):
        self.tmp = tmp_dir
        self.mic = MicStream(dev)
        self.floor = 260.0
        self.speaking = False        # 小Y 正在说话
        self._hot = 0                # 连续有人声的块数
        self._buf = []
        self._sil = 0
        self._in = False
        self._cooldown = 0.0
        self._n = 0
        os.makedirs(self.tmp, exist_ok=True)

    def start(self):
        return self.mic.start()

    def close(self):
        self.mic.close()

    def flush(self):
        """把攒下的麦克风数据倒掉（她回答问题那段时间的收音不算数）。"""
        self._in = False
        self._buf = []
        self._sil = 0
        self._hot = 0
        try:
            while True:
                self.mic.q.get_nowait()
        except Exception:
            pass

    def set_speaking(self, on):
        self.speaking = bool(on)
        if on:
            # 她说话时把半截收音丢掉，免得把她自己的声音录进去
            self._in = False
            self._buf = []
            self._sil = 0
            self._hot = 0

    def poll(self, timeout=0.4):
        if not self.mic.alive and not self.mic.start():
            return "error", self.mic.err or "麦克风断了"
        buf = self.mic.read(timeout)
        now = time.time()
        if not buf:
            return None, None
        rms = _rms(buf)
        hot = rms > max(200.0, self.floor * 2.2)

        if not hot:
            # 安静时慢慢学习环境噪声
            self.floor = self.floor * 0.98 + rms * 0.02
        else:
            self.floor = self.floor * 0.995 + min(rms, self.floor * 3) * 0.005

        # 她说的时候：只关心有没有人接话
        if self.speaking:
            self._hot = self._hot + 1 if hot else 0
            if self._hot >= MIN_SPEECH_CHUNKS and now > self._cooldown:
                self._hot = 0
                self._cooldown = now + 1.0
                return "interrupt", None
            return None, None

        if not self._in:
            self._hot = self._hot + 1 if hot else 0
            self._buf.append(buf)
            self._buf = self._buf[-8:]        # 开口前留 0.8 秒
            if self._hot >= MIN_SPEECH_CHUNKS:
                self._in = True
                self._sil = 0
            return None, None

        self._buf.append(buf)
        self._sil = self._sil + 1 if not hot else 0
        dur = len(self._buf) * 0.1
        if self._sil >= SILENCE_CHUNKS or dur >= MAX_UTTER_SEC:
            data = b"".join(self._buf)
            self._buf = []
            self._in = False
            self._sil = 0
            self._hot = 0
            if dur < MIN_UTTER_SEC or not data:
                return None, None
            self._n += 1
            path = os.path.join(self.tmp, "xy-call-%d.wav" % (self._n % 8))
            try:
                with wave.open(path, "wb") as f:
                    f.setnchannels(1)
                    f.setsampwidth(2)
                    f.setframerate(RATE)
                    f.writeframes(data)
            except Exception as e:
                return "error", "存录音失败：%r" % (e,)
            return "utterance", path
        return None, None


class AsrWorker:
    """常驻转写进程：模型只加载一次。"""

    def __init__(self, py, script, model="base"):
        self.py = py
        self.script = script
        self.model = model
        self.proc = None
        self.err = ""

    def start(self, timeout=90):
        if self.proc and self.proc.poll() is None:
            return True
        try:
            self.proc = subprocess.Popen(
                [self.py, "-X", "utf8", self.script, self.model],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                text=True, encoding="utf-8", errors="replace", bufsize=1,
                creationflags=CREATE_NO_WINDOW)
        except Exception as e:
            self.err = "转写进程起不来：%r" % (e,)
            return False
        line = self._readline(timeout)
        try:
            d = json.loads(line or "{}")
        except Exception:
            d = {}
        if not d.get("ok"):
            self.err = d.get("err") or "转写进程没准备好"
            return False
        return True

    def _readline(self, timeout=60):
        if not self.proc:
            return ""
        box = {}

        def _go():
            try:
                box["v"] = self.proc.stdout.readline()
            except Exception as e:
                box["v"] = ""
                box["e"] = repr(e)

        t = threading.Thread(target=_go, daemon=True)
        t.start()
        t.join(timeout)
        return (box.get("v") or "").strip()

    def text(self, wav, timeout=40):
        if not self.start(timeout=90):
            return "", self.err
        try:
            self.proc.stdin.write(wav + "\n")
            self.proc.stdin.flush()
        except Exception as e:
            self.proc = None
            return "", "转写进程断了：%r" % (e,)
        line = self._readline(timeout)
        try:
            d = json.loads(line or "{}")
        except Exception:
            d = {}
        if not d.get("ok"):
            return "", d.get("err") or "没转出字"
        return (d.get("text") or "").strip(), ""

    def close(self):
        p, self.proc = self.proc, None
        if p:
            try:
                p.stdin.write("\n")
                p.stdin.flush()
            except Exception:
                pass
            try:
                p.wait(timeout=3)
            except Exception:
                try:
                    p.kill()
                except Exception:
                    pass
