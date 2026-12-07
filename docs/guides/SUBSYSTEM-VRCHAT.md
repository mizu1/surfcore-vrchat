# VRChat 子系统

> 状态：**实验**。支持场景观察、语音输入与输出、角色移动和自然语言动作生成。
> 案例与完整逻辑：[`../cases/2026-11-08-vrchat-vision-step1.md`](../cases/2026-11-08-vrchat-vision-step1.md)。

## 1. 它能做什么

| 能力 | 触发 | 结果 |
| --- | --- | --- |
| **新进程 → 新对话** | 启动 VRChat（或插件重启后检测到已开着的进程） | 新建一条 DSH 会话 `vrchat-<角色>-<PID>-<时间>`，preset = `vrchat`；旧会话只取消在途回合，不删除 |
| **AI 自己看** | 模型调用 `mcp__vrchat__vrchat_observe` | 截 VRChat 客户区（1280 宽 JPEG）→ 以图像块返回模型 |
| **用户按 P 给 AI 看** | VRChat 在前台时按 `P` | 截图 + “主人按了 P”提示 → 送进当前 VRChat 会话（图文一轮）；P 被系统热键截获，不会同时触发 VRChat 自己的按键 |
| **听到语音** | VRChat 侧一句话结束，POST `/vrchat-api/asr` | 调兼容 ASR 得到“谁、什么时间、说了什么”（说话人可选）→ 作为上下文 + 同时截一张游戏画面 → 送进会话 |
| **听游戏里的人说话** | VRChat 进程存在时自动启动「耳朵」 | WASAPI Loopback 录扬声器输出 → VAD 切句 → 自动 POST `/asr`；不需要麦克风 |
| **在游戏里说话** | 模型调用 `mcp__vrchat__vrchat_say` | OSC `/chatbox/input` 打印到聊天框 + TTS 播放到 CABLE Input（虚拟麦克风）；语音失败忽略 |
| **生成并表演动作** | 模型调用 `mcp__vrchat__vrchat_perform` | ARDY 生成一段动作，SurfCore 经 GlassVR 和 OSC 播放一次，再平滑回到起始姿势 |
| **每轮知道自己在 VRChat** | 每一轮提示词 | 注入【VRChat 现场】：PID/窗口/前台、能看什么、看不到什么、这一轮为什么被叫醒 |
| **外部注入器** | 本地令牌接口 | `/attach` `/say` `/asr` `/observe` `/hotkey` `/events` `/status` |

## 2. 安装 / 生效

```powershell
cd <surfcore 仓库根>
node scripts/setup-dsh.mjs desktop   # 4 条 MCP + 3 个 agent preset patch
# 然后重启 DSH
```

- 新 preset（`vrchat`）和 `mcp-vrchat` **只在 DSH 启动时装配**；只改代码不重启 = 旧 schema。
- 插件本身是通过 junction 装进 profile 的；PowerShell 脚本在 `plugins/surfcore/runtime/`，
  发布包也已把 `runtime` 加进 `files`。
- 不装/不玩 VRChat 的用户不受影响：没有 VRChat 进程时监视器只是空转；
  想彻底关掉见 §6。

## 3. 设置页「VRChat」标签

DSH → 设置 → SurfCore → **VRChat**（排在「桌宠」之后）：

| 区域 | 内容 |
| --- | --- |
| 运行状态 | 接入开关、游戏 PID/前台、当前会话、监视器、热键、截图参数、最近错误 |
| 操作 | **测试截图**（页内预览）、**开新对话**（同一进程强制换会话）、**重启监视器**（改热键后用）、**打开截图目录** |
| 接入设置 | 启用接入 / 自动检测（带「重启」badge）、P 热键开关/单字符键/节流、截图目标/宽度/格式/质量/要求前台、回复上限、主人私聊提示、只读 preset |
| 动作生成 | ARDY 推理服务 URL、重定向身高、测试推理服务和本机播放器 |
| 失败显示 | 截图失败会显示 `code + error + 下一步`；不会只写 console |

- `enabled` / `autoDetect` 改完需要**重启 DSH**；热键 key 改完点「重启监视器」；截图/回复/提示参数 5 秒内热生效。
- 设置页保存走 DSH 会话 Cookie 的 `/dsh-surfcore/api/vrchat/*`；外部注入器仍用 `/dsh-surfcore/vrchat-api/*`（令牌口），两套不混用。

## 4. 配置（`~/.dsh/surfcore/config.json` → `vrchat`）

```json
{
  "vrchat": {
    "enabled": true,
    "autoDetect": true,
    "newSessionPerProcess": true,
    "noticeInPrivateChat": true,
    "preset": "vrchat",
    "workspaceTitle": "VRChat",
    "replyMaxChars": 180,
    "capture": {
      "target": "vrchat",
      "requireForeground": true,
      "maxWidth": 1280,
      "format": "jpeg",
      "quality": 82,
      "timeoutMs": 25000
    },
    "hotkey": { "enabled": true, "key": "P", "minGapMs": 1500 },
    "asr": {
      "enabled": true,
      "url": "http://127.0.0.1:8099/v1/audio/transcriptions",
      "timeoutMs": 180000,
      "autoScreenshot": true,
      "diarization": true
    },
    "ear": {
      "enabled": true,
      "device": "",
      "thresholdDb": -38,
      "silenceMs": 700,
      "minSpeechMs": 2000,
      "maxSegmentMs": 15000,
      "python": ""
    },
    "osc": {
      "enabled": true,
      "host": "127.0.0.1",
      "port": 9000,
      "maxChars": 144
    },
    "voiceOut": {
      "enabled": true,
      "device": "CABLE Input",
      "volume": 1,
      "maxChars": 120,
      "echoHeard": true,
      "heardDisplayMs": 2000,
      "provider": "default",
      "edgeVoice": "zh-CN-XiaoxiaoNeural",
      "edgeRate": "+0%",
      "edgePitch": "+0Hz",
      "edgeProxy": ""
    },
    "move": {
      "enabled": true,
      "url": "http://127.0.0.1:8765",
      "timeoutMs": 30000
    },
    "motion": {
      "url": "",
      "height": 1.70
    }
  }
}
```

| 键 | 说明 |
| --- | --- |
| `enabled` | 总开关；`false` 时不监视、不建会话（重启 DSH 生效） |
| `autoDetect` | 是否自己找 VRChat 进程；`false` 时只等外部注入器 `/attach` |
| `newSessionPerProcess` | 预留给后续“同一进程内换世界也换对话”，当前每 PID 一条会话 |
| `noticeInPrivateChat` | 主人在 VRChat 时，是否给**主人 QQ 私聊**加一句场景提示（群聊永远不加） |
| `capture.maxWidth` | 截图缩放宽度；越大越贵。1280 约 100~250KB |
| `capture.requireForeground` | 默认 `true`：只截前台游戏窗口，避免截到别的程序 |
| `hotkey.key` | 单字符（A-Z/0-9）；默认 `P` |
| `hotkey.minGapMs` | 连按/按住的节流窗口 |
| `asr.url` | 任意兼容 ASR 的完整转写端点；只填 `http://127.0.0.1:8099` 会自动补 `/v1/audio/transcriptions` |
| `asr.autoScreenshot` | 收到语音结束时是否自动截一张游戏画面一起给模型（默认开） |
| `asr.diarization` | 接口是否返回说话人标签；`true` 读 `speakers`/`segments[].speaker`，`false` 按单路转写、prompt 不假设说话人 |
| `asr.requestFormat` | `raw`（默认）直接发送音频；`multipart` 使用表单的 `file` 字段 |
| `asr.timeoutMs` | 单次转写超时，默认 180000；长音频/慢机器可加大 |
| `ear.device` | Loopback 设备 index；空 = 默认扬声器。设置页可枚举选择 |
| `ear.thresholdDb` | 语音阈值（dBFS），默认 -38；背景音乐大就调高 |
| `ear.silenceMs` | 句尾静音多久算一句结束，默认 700 |
| `ear.minSpeechMs` | 最短语音，默认/最低 2000；**小于 2 秒的片段直接丢弃**，不送 ASR、不触发 AI |
| `ear.maxSegmentMs` | 单段最长，默认 15000，超过强制切段送 ASR |
| `ear.python` | 自定义 python.exe 路径；空 = 自动找 PATH 里的 python |
| `osc.port` | VRChat OSC 端口，默认 9000 |
| `osc.maxChars` | chatbox 单条上限，默认/最大 144（按 Unicode 码点截断） |
| `voiceOut.device` | 播放 TTS 的输出设备；默认 `CABLE Input`（VB-Cable 播放端），也可填设备 index |
| `voiceOut.volume` | 播放音量 0.1~2；默认 1 |
| `voiceOut.echoHeard` | 回复前单独显示最近一条 ASR「听到：…」（只 chatbox，不念）；默认开 |
| `voiceOut.heardDisplayMs` | 「听到」停留时间，默认 2000ms；之后才发 AI 回复 |
| `voiceOut.provider` | `default` = 语音页的本地/云端 TTS；`edge` = 微软 Edge 在线 TTS（免费、无密钥） |
| `voiceOut.edgeVoice` | Edge 声音，默认 `zh-CN-XiaoxiaoNeural`；也可 `zh-CN-YunxiNeural` / `ja-JP-NanamiNeural` |
| `voiceOut.edgeRate` / `edgePitch` | Edge 语速/音调，默认 `+0%` / `+0Hz` |
| `voiceOut.edgeProxy` | 访问微软需要代理时填，例如 `http://127.0.0.1:7890` |
| `move.enabled` | 是否允许 AI 请求角色移动/跟随；默认开 |
| `move.url` | 执行层地址，默认 `http://127.0.0.1:8765`；只允许回环地址（防 SSRF） |
| `move.timeoutMs` | 单次移动 HTTP 超时，默认 30000 |
| `motion.url` | ARDY HTTP(S) 服务地址。留空停用。可以填 base URL，也可填以 `/generate` 结尾的地址 |
| `motion.height` | 重定向身高，默认 1.70 米。使用全身追踪校准时的身高 |

> ⚠️ **P 是“截获”而不是“旁听”**：监视器只在 VRChat 位于前台时用 Windows `RegisterHotKey` 注册 P，
> 所以按 P 不会同时打开 VRChat 的表情菜单/其它 P 键功能；离开游戏立刻注销，其它程序里打 P 正常。
> 代价：VRChat 前台时不能往它的文本框里打字母 P。要保留打字就改 `hotkey.key`（例如 `F9`）。

### 4.1 语音识别（ASR，兼容任意实现）

不绑定某个具体 ASR。只要服务满足下面的输入/输出契约，就可以直接换（本地/远程、MOSS/Whisper/
其它自制服务都行），插件不改：

```text
VRChat 侧 VAD 判定一句话结束
  → POST /dsh-surfcore/vrchat-api/asr  （原始音频字节 + 令牌）
  → surfcore POST 到配置的完整转写端点（audio/wav 原始字节）
  → {text, segments:[{start,end,speaker,text}], speakers, ...}
  → 格式化成【VRChat 语音】上下文
  → 同时截一张 VRChat 画面
  → 作为一轮 prompt 送进当前 VRChat 会话
```

**输入/输出契约**：

```bash
curl -X POST http://127.0.0.1:8099/v1/audio/transcriptions \
  -H "Content-Type: audio/wav" \
  --data-binary @audio.wav
```

```json
{
  "text": "各位好，今天的会议主要讨论第三季度的产品路线图。技术团队这边有个风险…",
  "segments": [
    {"start": 0.16, "end": 4.64, "speaker": "S01", "text": "各位好，今天的会议主要讨论第三季度的产品路线图。"},
    {"start": 5.78, "end": 9.88, "speaker": "S02", "text": "技术团队这边有个风险，核心模块的重构还没完成。"}
  ],
  "speakers": ["S01", "S02"],
  "duration": 12.0,
  "elapsed": 1.592,
  "rtf": 0.133
}
```

- 只有 `text` 也能用；`segments`/`speakers` 可选。
- 路径不必是 `/v1/audio/transcriptions`：设置页填**完整端点**；只填 origin 时才自动补这个默认路径。
- `/health` 可选；没有 `/health` 的接口，测试按钮会提示“直接转写”，不阻塞保存/使用。

本地 Qwen3-ASR（llama.cpp）可用 `http://127.0.0.1:8080/v1/audio/transcriptions`。在设置页选择「表单上传（file 字段）」并关闭说话人识别。ASR 连接测试仅检查 `/health`，可用实际语音确认转写接口。

**说话人开关**：

- `asr.diarization=true`（默认）：接口返回 `speakers` 或 `segments[].speaker` 时，prompt 会带
  S01/S02 临时编号和“编号不代表真实身份”的提醒。
- `asr.diarization=false`：忽略说话人标签，按 `text` 整段处理；prompt 明确“没有说话人分离，
  不要假设是谁说的”。适合单路/单说话人 ASR。
- 即使开关打开，接口没返回标签时也会自动按单路处理，不会编造说话人。

**给 VRChat 侧调用的接收口**：

```bash
TOKEN=$(python -c "import json,os;print(json.load(open(os.path.expanduser('~/.dsh/surfcore/vrchat/host.json')))['token'])")
BASE=$(python -c "import json,os;print(json.load(open(os.path.expanduser('~/.dsh/surfcore/vrchat/host.json')))['baseUrl'])")
curl -X POST "$BASE/dsh-surfcore/vrchat-api/asr?sampleRate=16000&channels=1&speaker=主人&isTarget=1&confidence=0.91" \
  -H "x-vrchat-token: $TOKEN" \
  -H "Content-Type: audio/wav" \
  --data-binary @sentence.wav
```

- 支持 `audio/wav` / `audio/mpeg` / `audio/flac` / `audio/ogg`；`application/octet-stream` 或 `audio/pcm` + `sampleRate`/`channels` 会自动包 WAV（PCM16LE）。
- 可选查询参数：`speaker`（声纹名）、`isTarget=1`（是否主人）、`confidence`（声纹相似度）。
- 返回 `{ok, sessionId, transcription:{text,segments,speakers}, diarization, latencyMs, shot, shotError}`。
- ASR 失败/超时：返回 `code+hint` 并写 `state.lastError`/plugin.log，但**完全静默**，不投 prompt、不叫醒模型。
- ASR 成功但没有 `text`/`segments`（推理端过滤、静音、坏段）→ 返回 `skipped:"empty-asr"`，**不触发模型回合**，不烧 token。
- 设置页 **VRChat → 语音识别** 可以填地址、测试 `/health`、开关自动截图、开关说话人识别。

Python（VRChat 侧 VAD 一句话结束后的最小发送示例）：

```python
import json, os, urllib.request

host = json.load(open(os.path.expanduser("~/.dsh/surfcore/vrchat/host.json"), encoding="utf-8"))
url = (f"{host['baseUrl']}{host['api']}/asr"
       "?sampleRate=16000&channels=1&speaker=主人&isTarget=1&confidence=0.91")
req = urllib.request.Request(
    url,
    data=wav_bytes,                       # 整段单句音频；PCM 也可，带 sampleRate/channels
    headers={"x-vrchat-token": host["token"], "Content-Type": "audio/wav"},
    method="POST",
)
with urllib.request.urlopen(req, timeout=180) as response:
    print(json.load(response))            # {ok, transcription:{segments...}, shot...}
```

### 4.2 耳朵：听 VRChat 里的人说话（WASAPI Loopback）

**不是麦克风**：VRChat 里别人说话的声音从你的扬声器出来，耳朵录的是**扬声器输出**（WASAPI Loopback），
所以不需要对着麦说话，也不需要把 VRChat 改到 VB-Cable。

```
扬声器输出（VRChat 人声 + 系统其它声音）
  → runtime/vrchat-ear.py（pyaudiowpatch WASAPI Loopback，48k/2ch）
  → 30ms 帧 → 能量 VAD（自适应噪声底 + 700ms 静音收尾）
  → 16k 单声道 PCM16 → POST /dsh-surfcore/vrchat-api/asr
  → ASR 返回文本（可选 S01/S02 说话人）→ 上下文 + 截图 → 送进 VRChat 会话
```

- 只在 **VRChat 进程存在**时启动；游戏退出即停，避免把浏览器/音乐当对话。
- 设置页可以选设备、调阈值/静音/最长段、刷新设备、重装依赖、重启耳朵。
- 依赖 `pyaudiowpatch` 装在 `~/.dsh/surfcore/vrchat/ear-vendor`（设置页「安装耳朵依赖」按钮，
  或 `python -m pip install --target ... pyaudiowpatch`）；`numpy` 用系统 Python 的。
- **系统 Loopback 会听到所有应用**：玩 VRChat 时把音乐/浏览器静音，或把 VRChat 音频单独送到一个设备再选它。
- 当前采集端只做**能量 VAD 切句**（不区分人声/音乐）；**人声/非人声过滤在推理端做**，
  这里不再内置 Silero/频谱过滤（2026-11-08 用户决定，避免重复维护和 20MB 依赖）。
- **短于 2 秒的片段直接丢弃**：`ear.minSpeechMs` 默认/最低 2000；不够 2 秒不 POST `/asr`，
  不进 ASR、不触发模型（2026-11-09 用户要求，过滤短促噪声/半句话）。
- 背景音乐/游戏音效可能被能量 VAD 当成语音；用 `thresholdDb` 调高（如 -30）、`silenceMs` 调大减少切碎，
  或把音乐/浏览器静音。

### 4.3 说话：OSC chatbox + TTS 到虚拟麦克风

如果 VRChat 会话目录位于上级 Git 仓库内，Surfcore 会为专用 `agents` 目录创建空 Git 边界，并忽略其中的运行文件。DSH 的工作区快照只检查这个专用目录。已存在的 DSH 会话会缓存原 Git 根，新 VRChat 会话加载新的边界。

模型通过 MCP 工具 `mcp__vrchat__vrchat_say` 说话：

```text
vrchat_say({ text: "要说的话" })
  ├─ OSC /chatbox/typing false（先关输入框；输入框打开时 VRChat 会吞掉 input）
  ├─ 等 300ms
  ├─ OSC /chatbox/input [text, true]（官方 wiki 的 2 参数；最多 144 字，超出截断）
  └─ 同时跑 TTS（voiceOut.provider）：
       ├─ default：语音页服务 → 完整 WAV → pyaudiowpatch 播放
       └─ edge：MP3 分块 → FFmpeg 边解码边写 CABLE Input，同时存 WAV 缓存
       → VRChat 通过 CABLE Output 收音，MCP 在聊天框发出后返回
```

- **文本和语音并行**。MCP 返回聊天框结果，语音在后台按顺序播放。合成或播放失败时，设置页显示最近语音错误，日志保留详情。
- **回复前单独显示听到的话**。默认 `voiceOut.echoHeard=true`。`vrchat_say` 发一条只显示的 `听到：…`，
  停留 `heardDisplayMs`（默认 2000ms）后再发 AI 回复。这个停留时间独立于语音播放，TTS 只念回复。
  设置页可关。
- **Edge TTS**：`voiceOut.provider=edge` 时直接走微软在线语音，不需要云端包密钥；
  云端 503 时可切到它。需要网络 + `python -m pip install edge-tts imageio-ffmpeg`；
  设置页可选声音/语速/音调/代理。缓存已有完整 WAV 时直接播放。
- VRChat 侧设置：
  1. 打开 **OSC**（默认端口 9000）；
  2. 麦克风选 **CABLE Output**（VB-Audio Virtual Cable）；
  3. 不需要把系统默认播放改成 CABLE；TTS 直接写到 CABLE Input，正常耳机/扬声器仍走原设备。
- 设置页 **OSC / 聊天框与语音** 可以改 OSC 地址/端口、测试聊天框、选 TTS 引擎/播放设备、测试语音。
- `chatbox/input` 是 UDP，没有回执；“测试聊天框”显示“已发送”只代表包发出去了，是否显示取决于 VRChat 是否开了 OSC。
- **不要在 input 前发 `/chatbox/typing true`**：那会打开聊天输入框，VRChat 在输入框打开期间会吞掉 `/chatbox/input`。正确顺序是 typing false → 300ms → input（2 参数）。
- 默认引擎要真的出声，先到 **设置 → 语音** 开 TTS 并启动对应服务（voxd/GPT-SoVITS 或云端语音包）；
  不想折腾密钥/服务就选 **Edge TTS**。

### 4.4 移动/跟随：插件只发请求，执行层解耦

插件不实现移动，也不假设执行层是内存注入还是纯视觉；它只把 AI 的动作请求转给一个本机
HTTP 执行层（默认 `http://127.0.0.1:8765`，即 `vrchat-follow-agent` 的契约）。

```text
mcp__vrchat__vrchat_move
  → POST /dsh-surfcore/vrchat-api/move（带 token）
  → 插件按 action 映射到执行层：
       follow → POST /follow（wait=false，返回 task_id）
       walk   → POST /move   {key, seconds}
       turn   → POST /look   {degrees}
       stop   → POST /stop
       locate → POST /locate {max_crops}
       scout  → POST /scout  {points, sweep_steps, wait=false}
       status → GET  /status
  → 插件把 {ok, code, error, hint, ...} 原样交给 AI
```

| action | 用途 | 同步/异步 |
| --- | --- | --- |
| `follow` | 按昵称跟随玩家（`name` 必填） | 异步，返回 `task_id`，用 `status` 查 |
| `scout` | 自动走点位找附近可跟随的人 | 异步，返回 `task_id` |
| `walk` | 走一步（`key` W/A/S/D，`seconds`） | 同步短动作 |
| `turn` | 转视角（`degrees`，正=右） | 同步短动作 |
| `stop` | 急停并松开所有按键 | 同步 |
| `locate` | 看当前画面识别名字框，不移动 | 同步，返回 `plates` |
| `status` | 查当前/最近任务 | 同步 |

- 执行层同一时刻只跑一个任务；忙时返回 409，插件转成 `vrchat.move-busy` + “先 status/stop”提示。
- 窗口失焦/服务没起会返回 `vrchat.move-unreachable` / `vrchat.move-http`，都带下一步。
- **只允许本机回环 URL**：`normalizeMoveUrl` 会拒绝非 `127.0.0.1/localhost/::1`，避免插件变成 SSRF 代理。
- 设置页 **角色移动（外部执行层）**：开关、URL、测试服务、急停；不会轮询执行层。
- 换执行层（内存注入/视觉/其它）只改 URL 和适配映射，AI 工具与对话协议不变。

### 4.5 自然语言动作（ARDY）

1. 在推理机的 ARDY Python 环境中，从 `ardy-0.5b-infer` 运行 `python motion_server.py`。默认地址为 `http://127.0.0.1:7880`。跨机器使用时，ARDY 服务的 `--host` 指向推理机的局域网地址。两端进程读取同一个 `ARDY_MOTION_TOKEN`，令牌只写入各自的进程环境。
2. 在运行 DSH 的机器上，用 SurfCore 的 Python 安装 NumPy。默认是 PATH 中的 `python.exe`，自定义解释器由 `vrchat.ear.python` 指定。用该解释器运行 `python -m pip install numpy`。
3. 启动 GlassVR、SteamVR 和 VRChat VR 模式，开启 VRChat 的 OSC，完成 FBT 校准。校准后关闭参考项目的鼠标模拟器（`run.py`）及独立动作播放器，让 SurfCore 使用 GlassVR 的姿态通道。默认端口为头部 9100、右手 9101、左手 9102。身体追踪使用设置里的 VRChat OSC 地址和端口，默认 `127.0.0.1:9000`。
4. 在 **SurfCore → VRChat → 动作生成** 填 URL，保存后点击「测试动作服务」。在 VRChat 会话中说「挥挥右手，持续三秒」。地址和身高在下一次请求生效，首次加载新版工具和预设需要重启 DSH。

测试按钮检查 `GET /health` 的 `ardy-motion/1` 协议及本机播放器依赖。实际表演时，插件用 `POST /generate` 发送动作描述和秒数，接收 SOMA77 NPZ 并本机重定向。工具支持 1–10 秒，默认 4 秒。播放完成返回发送的帧数，游戏内的动作效果以画面为准。局域网推理端只接收本次动作描述、时长和生成参数。

外部本机调用使用 `POST /dsh-surfcore/vrchat-api/motion`、现有 `x-vrchat-token` 和 JSON 请求体，例如 `{"prompt":"A person waves with their right hand","duration":3}`。忙碌、HTTP/协议错误、缺少依赖和无效动作以 `code`、`error`、`hint` 返回。

## 5. 本地接口（给仓库外的 VRChat 注入器）

发现文件：`~/.dsh/surfcore/vrchat/host.json`

```json
{
  "version": 1,
  "baseUrl": "http://127.0.0.1:<DSH 端口>",
  "token": "<48 hex>",
  "api": "/dsh-surfcore/vrchat-api",
  "sessionId": "vrchat-...",
  "pid": 1234,
  "active": true,
  "pluginVersion": "0.8.9"
}
```

- 请求头 `x-vrchat-token: <token>`（或 `?token=`）；只接受回环 Host；POST 必须 JSON。
- 令牌文件 `host-token` 权限 0600；DSH 端口漂移时 `host.json` 每 2 分钟重写。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/status` | 进程/会话/前台/监视器/最近错误 |
| GET | `/events?since=N&wait=ms` | 增量取 AI 回复（默认立即返回；`wait` 最长 30s 长轮询） |
| POST | `/attach` | `{pid, force?}`：附着进程（不同 PID = 开新对话；`force` = 同 PID 也重开） |
| POST | `/say` | `{text}`：把一段话送进 VRChat 会话（接 ASR 时用） |
| POST | `/speak` | `{text}` 发 chatbox 并返回最终尝试播放结果。MCP 传 `waitForVoice:false`，聊天框发出即返回，`voice.queued:true` 表示语音已进后台队列 |
| POST | `/asr` | 原始音频字节（`audio/wav` / PCM）；`?sampleRate=&channels=&speaker=&isTarget=&confidence=`：转写 + 截图 + 送进会话 |
| POST | `/observe` | `{target?, requireForeground?}`：截图 base64（MCP 也用这条） |
| POST | `/hotkey` | `{key?}`：等价于用户按 P |
| POST | `/motion` | `{prompt, duration?}`，生成并播放一段 ARDY 动作 |
| POST | `/reload` | 重读 `vrchat` 配置段（不重启监视器） |

示例：

```powershell
$h = Get-Content "$env:USERPROFILE\.dsh\surfcore\vrchat\host.json" | ConvertFrom-Json
$headers = @{ 'x-vrchat-token' = $h.token; 'Content-Type' = 'application/json' }
Invoke-RestMethod -Method Post -Uri "$($h.baseUrl)$($h.api)/attach" -Headers $headers -Body '{"pid":1234}'
Invoke-RestMethod -Uri "$($h.baseUrl)$($h.api)/events?since=0&wait=20000" -Headers @{ 'x-vrchat-token' = $h.token }
```

## 6. 关闭 / 回滚

- **只关 VRChat**：`vrchat.enabled=false` → 重启 DSH。QQ/B站/桌宠不受影响。
- **连 preset/MCP 一起撤**：把 profile 的 `cordis.patch.yml` 恢复到
  `~/.dsh/profiles/<profile>/cordis.patch.yml.bak-*`，或删掉 `mcp-vrchat` / `preset-vrchat` 行，重启。
- **删运行态**：`~/.dsh/surfcore/vrchat/`（截图、outbox、host、state）可整目录删；不碰角色/记忆/QQ 配置。

## 7. 排障

| 现象 | 先看 | 常见原因 |
| --- | --- | --- |
| 启动 VRChat 没有新会话 | `plugin.log` 的 `[vrchat]`；`/status` 的 `watcher`/`lastError` | `vrchat.enabled=false`、preset 没装（`vrchat.preset-missing`）、DSH 没重启 |
| AI 说“看不了” | 工具返回的 `code` | `vrchat.not-foreground`（切回游戏）、`vrchat.minimized`、游戏没启动 |
| 按 P 没反应 | 监视器是否 running；`/status.lastError` 是否有 `hotkey.register-failed` | 游戏不在前台、按太快被 1.5s 节流、P 被别的程序注册、或插件还是旧代码（需重启 DSH） |
| 截图全黑/错位 | 手工跑 capture 脚本（`-Target screen`） | 多屏/DPI/游戏用了独占全屏；先把 VRChat 改成窗口/无边框 |
| DSH 里会话一条条变多 | 正常（每个进程一条） | 旧会话可在 DSH 归档；`newSessionPerProcess` 目前只按 PID |
| 想看 AI 说了什么 | `/events` 或直接打开那条 DSH 会话 | 本步还没写回 chatbox/OSC |

## 8. 安全边界

- VRChat preset **没有本地工具**（shell/文件/子代理/开发注入全部隐藏 + 执行期拒绝）。
- **VRChat 会话拿不到 QQ 发送工具**；QQ 会话也拿不到 `mcp__vrchat__*`（两套守卫互不放行）。
- 跨平台提示只给**主人私聊**；群聊不注入主人的行踪。
- 截图只认 `~/.dsh/surfcore/vrchat/shots` 下的文件，≤8MB；脚本返回别处路径会被拒绝。
- `P` 截图只在监视器确认 VRChat 前台时触发；工具默认也要求前台。
