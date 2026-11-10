# VRChat 语音识别接上下文（ASR，兼容 MOSS/其它实现）

日期：2026-11-08（2026-11-10 解耦）
范围：**语音 → 文本 → 上下文 + 截图**；不做 TTS 回播、不做 OSC。

## 现象 / 目标

最初按 MOSS 部署方案跑 ASR（`POST /v1/audio/transcriptions`，返回 `text + segments[{start,end,speaker,text}]`）。
现在**不绑定 MOSS**：只要输入音频、输出同样形状的 JSON，任何 ASR 都能换；是否带说话人由开关控制。
要求：

1. 设置页留一个「语音识别 API 地址」；
2. VRChat 侧一句话接收结束后，把音频发过来；
3. 识别结果（几个人、谁在什么时间说了什么）作为上下文交给 LLM；单路 ASR 不编造说话人；
4. 同时截一张 VRChat 画面，一起发给 LLM。

## 链路

```
VRChat 侧 VAD「一句话结束」+ 该段音频
  → POST /dsh-surfcore/vrchat-api/asr?sampleRate=&channels=&speaker=&isTarget=&confidence=
       Header: x-vrchat-token（host.json）
       Body:  audio/wav 或 PCM16LE
  → plugins/surfcore/lib/vrchat-api.js（二进制 body → handleAudio）
  → plugins/surfcore/lib/vrchat.js
       ├─ capture()（与转写并行，先按快门）
       ├─ transcribeAudio() → POST 设置页里的 ASR 地址
       ├─ src/vrchat-asr.js：normalizeAsrResult / buildAsrContextBlock / pcm16ToWav
       └─ sendPromptNow({ reason:'voice', text: 上下文, image: 截图 })
  → DSH 会话里出现一轮：语音上下文 + 图片
```

## 机制 / 关键取舍

### 1. 音频格式

- ASR 的 raw 模式通常只吃音频文件；VRChat 侧常见 **16k 单声道 PCM16LE**，没有 WAV 头。
- 收到 PCM（`audio/pcm` / `application/octet-stream` / 错误标成 wav）时，用 44 字节 WAV 头包一层；
  已经是 RIFF/WAVE 的原样转发。MP3/FLAC/OGG 直接按原 content-type 转发。
- 大小上限 32MB（`AUDIO_BODY_LIMIT`）；超了返回 `vrchat.asr-too-large` + hint。

### 2. 上下文格式

```
【VRChat 语音｜刚刚听到的一段对话】
- 这是语音识别（ASR）结果，可能有错字/漏字/断句错误；不要把它当成绝对准确的原话，也不要逐字复述。
- S01 / S02 只是本次音频里的临时说话人编号，不代表真实身份；不要凭编号推断是谁。
- 这次识别到的是主人（声纹匹配，声纹相似度 0.91）。
- 说话人 S01（0.2–4.6s）：各位好，今天的会议主要讨论路线图。
- 说话人 S02（5.8–9.9s）：技术团队这边有个风险。
```

`diarization=false` 时改为：

```
- 这次识别没有说话人分离；不要假设是谁说的。
- 整段：各位好，今天的会议主要讨论路线图。技术团队这边有个风险。
```

为什么强调“ASR 可能有错 / 编号临时”：说话人标签只在单次请求内有效，不做跨段身份；
识别错字会让模型把错话当事实。把边界写进 prompt，比事后纠正便宜。

### 3. 截图时机

`handleAudio` 收到音频后**立刻**启动 `capture()`，同时调 ASR；ASR 通常 1~8 秒，等它回来再截图
画面已经变了。截图失败不阻断转写：上下文里写“这次没截到（code），不要编造画面”，模型可以再调
`vrchat_observe`。

### 3.5 回复前单独显示听到的话

`handleAudio` 把非空 ASR 文本记到 `pendingHeard`；下一次 `vrchat_say` 时，`speak` 先把这段
**单独发 chatbox**（不念），再发 AI 回复：

```text
[chatbox] 听到：<最近一条 ASR>      ← 等上一段 TTS 结束 + 停留 2s；只显示，不进 TTS
[chatbox + TTS] <AI 的回复>         ← 这才是 AI 说的话
```

- 等待：`computeHeardDelay` 优先等上一段 TTS 的预计结束；如果结束时间未知，
  按上一条 chatbox +2s 兜底；最多等 15s。
- 停留：`voiceOut.heardDisplayMs`（默认 2000ms），避免「听到」一闪而过。
- 只作用于 chatbox，不进入 `playVoice`；AI 上下文本来就有 ASR，不会因此困惑。
- 180 秒内有效；回复 chatbox 成功后清掉，避免下一条无关回复引用旧话。
- 设置页 `voiceOut.echoHeard` 可关；默认开。

### 4. 失败可见

| 失败 | 调用方看到 | 模型看到 |
| --- | --- | --- |
| ASR 连不上/超时/500 | `{ok:false, code, error, hint}`（`state.lastError`/plugin.log 可见） | **不投递**（完全静默，不叫醒模型、不烧 token） |
| ASR 返回空（无 text/segments） | `{ok:true, skipped:'empty-asr'}` | **不投递**（不叫醒模型、不烧 token） |
| 音频为空/太大/类型不支持 | 400/413/415 + code | 不投递 |
| VRChat 没运行 | `vrchat.not-running` | 不投递 |
| 截图失败 | `shotError`（ASR 仍 ok） | 上下文里注明没画面 |

### 5. 配置与设置页

`unified.vrchat.asr`：

```json
{ "enabled": true, "url": "http://127.0.0.1:8099/v1/audio/transcriptions", "timeoutMs": 180000, "autoScreenshot": true, "diarization": true }
```

- 只填 `http://127.0.0.1:8099` 会自动补 `/v1/audio/transcriptions`；非法地址回落默认。
- 设置页「VRChat → 语音识别（ASR）」：地址、超时、自动截图、**说话人识别（多说话人）**、
  **测试 ASR 连接**（`/health` 可选；404/405 时提示直接转写，不影响使用）。
- 改完保存即热生效（5 秒内/下一次请求），不需要重启 DSH。

**说话人开关**：

- `diarization=true`（默认）：读 `speakers`/`segments[].speaker`，prompt 带 S01/S02 临时编号和
  “编号不代表真实身份”的提醒；接口没返回标签时自动按单路处理。
- `diarization=false`：忽略说话人字段，按 `text` 整段处理；prompt 明确“没有说话人分离，不要假设是谁说的”。
- 换 ASR 实现时只改 URL；如果新实现不返回说话人，把开关关掉即可。

### 6. 爆炸半径

- 每句话一次 ASR HTTP 请求（本机回环）+ 一次截图（~0.5s）+ 一轮模型调用；具体 ASR 的并发能力不同，
  服务单实例串行时会排队。
- 新增 `src/vrchat-asr.js` 纯逻辑；不改 QQ/B站/桌宠。
- 音频只在内存里转发，**不落盘**；截图仍只保留最近 200 张。

## 验证

```text
node scripts/test-vrchat.mjs       # 配置/地址归一化/结果收敛/上下文/WAV 头
node scripts/test-vrchat-asr.mjs   # 假 ASR：WAV、PCM→WAV、失败、关闭、无 /health；断言 prompt 内容
npm run test:audit                 # 全绿
```

真机：设置页点「测试 ASR 连接」→ 应显示 model/backend/延迟；VRChat 说一句话 → DSH 会话里应出现
【VRChat 语音】+ 一张截图。

## 回滚 / 残余

- 关 ASR：设置页关「启用语音识别」或 `vrchat.asr.enabled=false`，不重启 DSH 也生效（下一次请求）。
- 删截图/不自动截图：`vrchat.asr.autoScreenshot=false`。
- 残余：没有把说话人标签跨句合并（上游只保证单次请求内标签）；没有把 ASR 文本写回 VRChat chatbox/TTS；
  极短/静音音频可能触发上游重复生成，本程序按返回文本使用；耳朵侧已加 2 秒最短语音过滤。
