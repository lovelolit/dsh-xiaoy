# dsh-xiaoy

DeepSeek Harness（DSH）的桌宠插件：一只住在桌面上的小人，会动、会说话、会看着你的屏幕陪你。

- **桌宠**：Electron 自绘透明窗口，9 段动作，可拖动、托盘、右键菜单
- **对话**：走 DSH 里配置的模型接口，可带人设、带记忆、带历史
- **表情包**：按情绪挑图，自带示例素材（`pet/memes/`，可整个换掉）
- **声音**：默认 `edge-tts`（系统合成音）；也可换成自带的小Y 音色，或自己训练的音色（GPT-SoVITS），见[用自己的声音](#用自己的声音可选)
- **语音通话（测试阶段）**：点开对话就收音，说完自动断句识别并回话，可中途打断
- **陪看**：色差筛帧 → 视觉模型看画面 → 按画面多热闹决定说不说
- **记忆**：一行一条的 markdown；互动账在关机时自动提炼成摘要与事实卡
- **播放器**：可选的「星空播放器」悬浮窗（`tools/player.py` + `tools/player-shell/`）
- **接口**：全部功能都有 HTTP 接口，脚本能直接调

> 仓库只带**代码与示例素材**，不带个人人设、私人记忆或本机路径。人设放 `persona/`（示例见 `persona/example.md`），记忆目录默认在 `data/memory/`。

> **音色**：默认系统合成音（`edge-tts`）。要用自带的小Y 音色，需要 GPT-SoVITS 引擎、
> [Release `v0.1.0`](https://github.com/lovelolit/dsh-xiaoy/releases/tag/v0.1.0) 里的权重、`assets/voice/` 里的参考音频；
> 缺任何一样自动用回 `edge-tts`。步骤见[用自己的声音](#用自己的声音可选)。

## 安装

它是 **DSH 的外置插件**：装在 profile 的 `bundles` 里，和从 npm / 本地装别人的插件同一条路。

方式一，从 Release 下载（推荐）：

到 [Releases](https://github.com/lovelolit/dsh-xiaoy/releases/tag/v0.1.0) 下载 `dsh-xiaoy-0.1.0.zip`，解压到任意目录，再把它装进 DSH：

```json
{ "action": "install_bundle", "target": "link:/abs/path/dsh-xiaoy" }
```

方式二，clone 到本地再链进去：

```bash
git clone <this repo> dsh-xiaoy
```

```json
{ "action": "install_bundle", "target": "link:/abs/path/dsh-xiaoy" }
```

方式三，发布到 npm 之后：

```json
{ "action": "install_bundle", "target": "dsh-xiaoy" }
```

装完 `~/.dsh/profiles/<profile>/package.json` 的 `dsh.profile.bundles` 里会多出 `dsh-xiaoy`，DSH 自动重载。
之后到 **DSH 设置 → 小Y** 就能配置（和 IM 机器人、刷抖音那些插件同一栏）。

桌宠要用 `~/.dsh/electron/electron.exe`（DSH 自带）；没有的话桌宠相关功能跳过，其余照常。

## 装完先做环境检查

配置页最下面那张「环境自查」卡会逐项告诉你哪一环断了：模型接口、人设、桌宠、播放器工具、
参考音频、Python 包、ffmpeg、Electron。缺 Python 包时点 **一键装缺的包**，它跑的是
`tools/setup.py --install`（只装 pip 包，不装系统软件）。

命令行也一样：

```bash
python tools/setup.py --check          # 看缺什么
python tools/setup.py --check --json   # 给脚本用
python tools/setup.py --install        # 装缺的 pip 包
```

需要的 Python 包：`numpy`、`soundcard`、`Pillow`、`rapidocr_onnxruntime`、`faster-whisper`、`edge-tts`。
系统软件只有两个是可选的：`ffmpeg`（转音频、录屏）和 `electron`（DSH 自带一份）。

## 配置

| 项 | 说明 |
|---|---|
| 模型接口 / Key / 模型名 | 留空跟随 DSH 当前默认模型；Key 也可放环境变量 |
| 人设文件 / 人设文本 | 都留空＝没有固定性格；示例见 `persona/example.md` |
| 记忆目录 | 留空＝不启用长期记忆；也可指定自己的 markdown 目录 |
| 桌宠互动账目录 | 默认 `<插件>/data/memory/pet`，关机时自动提炼 |
| 语音 | 默认 `edge-tts`；没有 ffmpeg 就只出气泡不出声 |

### 用自己的声音（可选）

1. 装 [GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS)，训一个音色；要用**自带的小Y 音色**，就从 [Release `v0.1.0`](https://github.com/lovelolit/dsh-xiaoy/releases/tag/v0.1.0) 下载 `xiaoy-voice-0.1.0.zip`，把 `models/gpt.ckpt`、`models/sovits.pth` 放进 `<Fabric>/User_Data/characters/y/models/`；
2. 设 `XIAOY_FAB` 指向它的根目录（里面要有 `api_v2.py` 与 `User_Data/runtimes/nvidia/python.exe`）；
3. 参考音频放 `assets/voice/`（包内自带一个示例），或设 `XIAOY_OWN_REF`；再设 `XIAOY_OWN_REF_TEXT` 为它的逐字文本（换了自己的参考音频就必须一起改）；
4. 配置页「音色」里选「小Y」，`tools/say.py` 会先打本机 9880，没起就自己拉起来。

没用 GPT-SoVITS 就别管这几项，默认音色照常能说话。

### 换成别的音色 / 多音色

包里自带四副嗓子：小Y（自己训练的音色，需 Release 权重）、渊上琴音、阿洛娜、圣园未花（后三条是日语声线）。

三条日语声线要能出声，还需要在 GPT-SoVITS 的 `User_Data/characters/` 里**有对应的角色模型**（包内不带，体积各约 220 MB）；模型不在时会自动回落系统音，不会报错。参考音频已放在 `assets/voice-refs/`。

音色表在 `tools/voice-chars.json`，结构看 `tools/voice-chars.example.json`：

```json
{
  "mika": {
    "name": "圣园未花",
    "dir": "<角色目录>",
    "gpt": "<角色目录>/models/gpt.ckpt",
    "sovits": "<角色目录>/models/sovits.pth",
    "ref": "../assets/voice-refs/mika.wav",
    "prompt": "参考音频里逐字一致的那句话",
    "prompt_lang": "ja",
    "text_lang": "ja",
    "translate": "ja",
    "version": "v5turbo"
  }
}
```

- `ref` 是 3~10 秒的参考音频，放进 `assets/voice-refs/`，`prompt` 必须与它逐字一致。
- `text_lang` 决定用哪种语言的音素；带 `translate` 的角色会先把中文翻成目标语言再念（这里 `ja` 就是先说日语），代价是新句子要多等一次翻译，约 2~9 秒。
- 加完保存，配置页「音色」里就会出现。
- 缓存键含角色，所以每换一副嗓子要重新合成；插件会在开机和换音色后各预热一趟常用台词（小Y 60 句，其它角色 18 句），预热过的句子 0.2~0.4 秒出声。

## 环境变量

| 变量 | 作用 |
|---|---|
| `XIAOY_ROOT` | 插件根目录（默认就是插件所在目录） |
| `XIAOY_RUNTIME` | 运行目录，日志/pid/临时图（默认 `<插件>/runtime`） |
| `XIAOY_PYTHON` | 跑 python 工具用的解释器（默认 `python`） |
| `XIAOY_FFMPEG` | ffmpeg 路径（默认找 PATH） |
| `XIAOY_ELECTRON` | electron 路径（默认 `~/.dsh/electron/electron.exe`） |
| `XIAOY_FAB` / `XIAOY_OWN_PY` / `XIAOY_OWN_PYTHON` | GPT-SoVITS 目录 / 合成脚本 / 它的 python |
| `XIAOY_OWN_REF` / `XIAOY_OWN_REF_TEXT` / `XIAOY_VOICE_DIR` | 参考音频、它的文本、音色目录 |
| `XIAOY_BASE` / `XIAOY_MODEL` / `XIAOY_KEY` | 提炼子进程用的模型（不给就用配置页里的） |

## 接口

前缀 `/dsh-xiaoy`：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/state` | 当前配置、人设、用量 |
| GET/POST | `/api/settings` | 读写设置 |
| GET | `/api/detect` | 探测 DSH 的默认模型与 key |
| GET | `/api/check` | 环境自查（含 `tools/setup.py` 的结果） |
| POST | `/api/setup` | 装缺的 Python 包 |
| GET | `/api/balance` | 今日调用次数与 token |
| POST | `/api/chat` | 对话（带记忆） |
| POST | `/api/reply` | 带会话历史的对话 |
| POST | `/api/petline` | 让她主动说一句 |
| POST | `/api/comment` | 看图说一句话（可带 base64 截图） |
| POST | `/api/memes` | 随机贴一张表情包 |
| GET/POST | `/api/pet` | 读/改桌宠状态（显隐、大小、游戏模式） |
| POST | `/api/petact` | 动作：start/stop/quit/say/click/walk/hush/svcrestart… |
| GET | `/api/memory` | 记忆索引与本次检索 |
| POST | `/api/distill` | 立刻提炼互动账 |
| POST | `/api/session` `/api/clear-dialog` | 会话历史读写 |

## 陪看怎么动

每 3 秒截一张前台窗口 → 缩到 64×36 算色差（0–255）→ 低于门槛就当屏幕没动、连模型都不调
→ 变化够大才把最近两帧拼一张图交给视觉模型 → 模型回 `{场景, 一句话, 强度, 摘要}` →
强度调开口概率（安静就少说、热闹就多说），再乘上你设的每小时/每天上限。

默认「只在游戏模式看屏幕」打开，切到游戏模式才看。门槛、开口概率、看屏间隔、开口间隔都在播放器设置面板里能调。

## 语音通话（测试阶段）

在播放器里点开通话：麦克风常驻，静音 0.7 秒算一句说完 → 本地转写 → 回话并念出来；她说话时你开口会打断。
识别与合成都在本机跑，需要 `soundcard`、`faster-whisper` 与 ffmpeg。

## 跟着 DSH 的活儿回应

开着这个开关时，DSH 里任务开始、进行中、结束会有一句、一个动作，可能还有一张表情包。
在 DSH 设置 → 小Y 里可关；默认开。

## 素材

- `pet/anim/*.webm`：9 段动作（自带 alpha），换同名文件即可
- `pet/memes/`：两套示例表情包 + `manifest.json`
- `assets/voice/XiaoY-0011.wav`：一个参考音频示例

**素材版权**：动作、表情包、参考音频都只是示例，部分为同人二创（角色版权属原作者）。
自己用随意，公开发布请换成你有权使用的素材。

## 制作经验

桌宠壳、动作素材、动效短片三条线怎么做、验收看哪些数字、踩过哪些坑：[`docs/制作经验.md`](docs/制作经验.md)。

## 更新日志

每个版本改了什么见 [CHANGELOG.md](CHANGELOG.md)。

## 许可

代码 MIT（见 LICENSE）。素材不适用 MIT，见上一节。
