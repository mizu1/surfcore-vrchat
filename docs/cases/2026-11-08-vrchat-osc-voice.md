# VRChat 说话：OSC chatbox + TTS 到虚拟麦克风

日期：2026-11-08
范围：**模型主动说话**（chatbox + 语音）。不做自动朗读所有回复、不做 TTS 模型本体。

## 需求

> 加上连接 OSC 的功能，默认端口 9000，然后加一个发送消息工具，把要说的话传进去后打印到聊天框里，
> 同时调用 surfcore 的语音模型通过虚拟麦克风播放语音。如果语音模型或出错就忽略。

## 链路

```text
模型调用 mcp__vrchat__vrchat_say({text})
  → MCP stdio（src/mcp-vrchat.js）
  → POST /dsh-surfcore/vrchat-api/speak {text}（host.json token）
  → plugins/surfcore/lib/vrchat.js speak()
      ├─ sendChatbox(text)
      │    ├─ UDP /chatbox/typing false（先关输入框）
      │    ├─ 等 300ms
      │    └─ UDP /chatbox/input [text, true] → 127.0.0.1:9000
      └─ playVoice(text)（并行，失败忽略）
           ├─ provider=default：socialV2.voice.tts → voxd /v1/speak/file → WAV
           ├─ provider=edge：runtime/vrchat-edge-tts.py → edge-tts + ffmpeg → WAV
           └─ runtime/vrchat-voice.py → CABLE Input
```

## 机制 / 取舍

### OSC 编码

- 不引第三方 `osc` 包：OSC 1.0 字符串/整数编码很小，`src/vrchat-osc.js` 自己实现，可离线单测。
- `/chatbox/input` 是官方 wiki 的 **2 参数** `(string, bool sendImmediately)`；bool 用 OSC 的 `T/F`，不是 `i + int32`。
  真机验证：2 参数 + `sendImmediately=true` 能显示中英文；第三个提示音参数不是所有版本都吃，已去掉。
- **必须先发 `/chatbox/typing false` 并等 300ms，再发 input**。不要在 input 前发 typing true：
  那会打开聊天输入框，VRChat 在输入框打开期间会吞掉 `/chatbox/input`（真机复现：只弹空输入框、文字不显示）。
- 文本按 **Unicode 码点** 截到 144，超出加 `…`；不是 UTF-8 字节数（中文 144 字仍是 144）。
  wiki 写“必须 ASCII”，但真机中文可以显示；仍保留 UTF-8 编码。
- UDP 无回执：发送成功只代表包离开本机；VRChat 必须开 OSC（默认 9000），否则静默丢弃。
- chatbox 之前先发 `/chatbox/typing false` 关闭输入框，失败不阻断输入；等 300ms 再发 input。

### 语音输出

- `voiceOut.provider` 决定 TTS 来源：
  - `default`：复用 `src/voice-tts.js`（`socialV2.voice.tts`、voxd 8765 / 云端 8767）；
  - `edge`：`src/edge-tts.js` → `runtime/vrchat-edge-tts.py` → `edge-tts` 拉 MP3 → `imageio-ffmpeg` 转 WAV。
    免费、无需密钥；云端 503 时的兜底。需要网络 + `edge-tts`/`imageio-ffmpeg`，可选代理。
- 播放用 `runtime/vrchat-voice.py`：pyaudiowpatch 枚举**输出**设备，按名字/index 选 `CABLE Input`；
  WAV 24k 单声道 → 设备 48k/立体声 → PCM16 写入。
- VRChat 麦克风选 **CABLE Output**；不要把系统默认播放改成 CABLE，否则自己听不到游戏。
- 语音失败只写 `status.voiceOut.lastError` 和 plugin.log，`speak.ok` 仍由 chatbox 决定；
  MCP 返回“语音没播（已忽略）”，让模型知道但不需要补救。
- Edge 设置页可选声音（晓晓/云希/晓伊/七海/Aria）、语速、音调、代理；默认 `zh-CN-XiaoxiaoNeural`。

### 为什么不自动把所有回复送进游戏

用户要的是**工具**：模型决定说什么、什么时候说。自动发送会和“观察后先不说话 / 只对主人说”等场景冲突，
也会让模型失去对 chatbox 内容长度的控制。

### 爆炸半径

- 每次 `vrchat_say`：1 个 UDP 包（typing）+ 1 个 chatbox 包；语音开启时再多一次 TTS（可能 1~10s）+ 一次播放。
- 不改 QQ/B站/桌宠；TTS 配置和缓存共用，但输出设备独立。
- 语音播放会占用 CABLE Input 约音频时长；并发调用会叠加（`speak` 不排队）。当前按一次一句使用。

## 设置页

VRChat → **OSC / 聊天框与语音**：

- 启用 OSC、地址、端口（默认 9000）、测试聊天框；
- 启用虚拟麦克风语音、TTS 引擎（插件默认 / Edge）、播放设备（CABLE Input / 设备 index）、音量、测试语音；
- Edge 声音/语速/音调/代理（选 Edge 时出现）；
- 状态：OSC 地址、虚拟麦克风最近失败（如果有）。

## 验证

```text
node scripts/test-vrchat.mjs          # OSC 编码 / 144 截断 / 默认配置 / Edge 配置
node scripts/test-vrchat-service.mjs  # 真实 UDP：typing + chatbox；TTS 未开启仍 chatbox
node scripts/test-vrchat-mcp.mjs      # vrchat_say → /speak；语音失败忽略；失败 code/hint
echo "你好" | python plugins/surfcore/runtime/vrchat-edge-tts.py --voice zh-CN-XiaoxiaoNeural --out test.wav
python plugins/surfcore/runtime/vrchat-voice.py --list-output
python plugins/surfcore/runtime/vrchat-voice.py --play test.wav --device "CABLE Input"
```

真机：
- VRChat 已监听 UDP 9000（`Get-NetUDPEndpoint -LocalPort 9000` 能看到 VRChat PID）；
- 发测试 chatbox 包后游戏聊天框应出现文字；
- Edge TTS 真机端到端：service `testVoice` → Edge 合成 → CABLE Input 播放 4.9s，`ok:true, provider:"edge"`；
- `--play` 一个 1s 测试音，VRChat 麦克风若为 CABLE Output 应能“听到”（本机用 CABLE 路由验证）。

## 回滚 / 残余

- 关 OSC：设置页关「启用 OSC 聊天框」；语音独立开关。
- 语音失败不影响 chatbox；关「启用虚拟麦克风语音」即完全跳过 TTS/播放。
- 残余：
  - VRChat chatbox 的 144 字是客户端限制，超长截断而不是分条；
  - UDP 无回执，无法确认 VRChat 真的显示；
  - TTS 未配置/未启动时只有 chatbox，不会报错打断对话；
  - Edge TTS 依赖微软在线服务，需要网络；偶发 401/503 时同样只忽略，chatbox 不受影响；
  - Edge 只作用于 VRChat 的 `voiceOut`，不改 QQ/桌宠的全局 TTS 路由；
  - 语音播放使用系统输出设备，蓝牙/WASAPI 独占可能导致播放失败，按“忽略”处理。
