# -*- coding: utf-8 -*-
r"""在「第一模式（桌宠）」「第二模式（星空播放器）」之间切换。

用法：
  python 工具\mode.py second    # 藏桌宠、开播放器
  python 工具\mode.py first     # 关播放器、放回桌宠
  python 工具\mode.py status

注意：改桌宠显隐**不要**用 PUT /config——那会重写 main-config.jsonc，2026-11-25 已经踩过一次。
这里改成直接改 pet\xiaoy-config.json 的 display，再 POST /reload。
"""
import json
import os
import subprocess
import sys
import time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import petapi  # noqa: E402
try:
    import noflash  # noqa: F401  子进程统一不弹控制台窗口
except Exception:
    pass

from _paths import HERE, PLUGIN, TMP  # noqa: E402
ROOT = PLUGIN
SHELL = os.path.join(HERE, "player-shell")
ELECTRON = os.environ.get("XIAOY_ELECTRON") or os.path.join(os.path.expanduser("~"), ".dsh", "electron", "electron.exe")
PORT = 8770
URL = "http://127.0.0.1:%d/" % PORT
PROFILE = os.path.join(TMP, "chrome-player")
PY = os.environ.get("XIAOY_PYTHON") or sys.executable
SRV = os.path.join(HERE, "player.py")
PET_CFG = os.path.join(os.environ["USERPROFILE"], ".dsh", "dsh-pet", "pet", "xiaoy-config.json")


def set_pet_display(display):
    """藏/放桌宠：现在由「小Y」插件自己的桌宠管，调 /dsh-xiaoy/api/pet。"""
    base = petapi.discover(use_cache=False) or petapi.discover()
    if not base:
        return "没找到宿主接口"
    want = "on" if display in ("desktop", "on", True) else "off"
    try:
        body = json.dumps({"display": want}).encode()
        req = urllib.request.Request(base + "/dsh-xiaoy/api/pet", data=body,
                                     headers={"Content-Type": "application/json"})
        r = json.loads(urllib.request.urlopen(req, timeout=15).read().decode("utf-8"))
        if not r.get("ok"):
            return "桌宠没切过去：%s" % r.get("error")
    except Exception as e:
        return "切桌宠失败：%s" % e
    time.sleep(1.5)
    return "桌宠 %s" % ("到桌上" if want == "on" else "躲起来")


def server_up():
    try:
        with urllib.request.urlopen(URL + "api/state", timeout=2) as r:
            return r.status == 200
    except Exception:
        return False


def start_server():
    if server_up():
        return "已在运行"
    subprocess.Popen([PY, "-X", "utf8", SRV, "--port", str(PORT)],
                     creationflags=0x00000008,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(40):
        time.sleep(0.3)
        if server_up():
            return "已启动"
    return "启动超时"


def edge_pids():
    """找悬浮框进程（electron 起的播放器 shell）。"""
    out = subprocess.run(["powershell", "-NoProfile", "-Command",
                          "(Get-CimInstance Win32_Process -Filter \"name='electron.exe'\" | "
                          "Where-Object { $_.CommandLine -like '*player-shell*' } | "
                          "Select-Object -ExpandProperty ProcessId) -join ','"],
                         capture_output=True, text=True).stdout.strip()
    return [int(x) for x in out.split(",") if x.strip().isdigit()]


def kill_extra_players():
    """开窗前先清掉上一次留下的播放器窗口，避免叠两个。"""
    try:
        pids = edge_pids()
        for pid in pids:
            subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True)
        if pids:
            time.sleep(1.2)
    except Exception:
        pass


def open_player():
    """用 DSH 自带的 electron 起一个无边框、置顶、不进任务栏的悬浮框。"""
    kill_extra_players()
    env = dict(os.environ)
    # 关键：宿主环境里 ELECTRON_RUN_AS_NODE=1 会让 electron 退化成纯 node，必须清掉
    env.pop("ELECTRON_RUN_AS_NODE", None)
    env["PLAYER_URL"] = URL
    env["PLAYER_PANEL_FILE"] = os.path.join(TMP, "ui-panel.txt")
    subprocess.Popen([ELECTRON, SHELL], env=env, creationflags=0x00000008,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def close_player():
    pids = edge_pids()
    for pid in pids:
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True)
    return pids


def main():
    cmd = (sys.argv[1] if len(sys.argv) > 1 else "status").lower()
    if cmd == "second":
        print("服务：", start_server())
        print("藏桌宠：", set_pet_display("none"))
        open_player()
        try:
            import urllib.request
            time.sleep(3)
            urllib.request.urlopen(URL.rstrip('/') + '/api/ui?panel=none', timeout=8).read()
        except Exception as _e:
            print('提示：开窗后校正失败', _e)
    elif cmd == "first":
        print("关播放器：", close_player())
        print("放回桌宠：", set_pet_display("desktop"))
    else:
        base = petapi.discover()
        print("桌宠接口：", base)
        try:
            import urllib.request
            d = json.loads(urllib.request.urlopen(base + "/dsh-xiaoy/api/pet", timeout=8).read())
            pet = d.get("pet") or {}
            print("小Y display：", pet.get("display"), " running=", pet.get("running"),
                  " game=", pet.get("game"), " voiceName=", pet.get("voiceName"))
        except Exception as e:
            print("读桌宠状态失败：", e)
        print("播放器服务在跑：", server_up(), " 窗口进程：", edge_pids())


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
