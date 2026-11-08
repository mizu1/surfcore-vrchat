# VRChat「耳朵」：WASAPI Loopback 听游戏里的人说话

日期：2026-11-08
范围：**系统输出采集 → VAD 切句 → MOSS ASR → 上下文 + 截图**。不做麦克风、不做 TTS 回播。

## 现象 / 目标

用户明确：

- 不是 `DSH_vrchat_agent`（已废弃）；
- 不是自己对着麦克风说话，而是**听 VRChat 里别人说话**；
- 之前 ASR 接收口已经做好，但 VRChat 侧没有发送端，所以 `/asr` 一直没收到音频。

## 方案

```
扬声器（VRChat 人声 + 系统声音）
  → pyaudiowpatch WASAPI Loopback（默认扬声器；可在设置页选设备）
  → 48k/2ch → 16k 单声道 PCM16，30ms 帧
  → 能量 VAD：自适应噪声底 + 阈值 + 700ms 静音收尾 + 15s 强制切段
  → 人声过滤：Silero VAD 帧占比 + 300–3400Hz 能量占比；不通过直接丢弃
  → 后台线程 POST /dsh-surfcore/vrchat-api/asr?sampleRate=16000&channels=1
  → MOSS 返回 segments/speakers → 上下文 + 截图 → 当前 DSH 会话
```

### 为什么用 Python 子进程

- Node 没有原生 WASAPI loopback；仓库不为采集音频再引 node-gyp 原生模块。
- `pyaudiowpatch` 是带 WASAPI loopback 的 PyAudio 分支，wheel 自带 PortAudio，不要求
  Stereo Mix / VB-Cable 路由。
- 依赖 `pyaudiowpatch` + `webrtcvad-wheels` + `onnxruntime` + Silero 模型（约 20MB），
  装在 `~/.dsh/surfcore/vrchat/ear-vendor`，不污染系统。

### 为什么只在 VRChat 进程存在时启动

系统 Loopback 会录到所有应用。插件在 `handleProcessStart` 启动耳朵、`handleProcessExit` 停止，
避免 DSH 一直把浏览器/音乐当 VRChat 对话。

### 关键实现点

| 点 | 处理 |
| --- | --- |
| 不阻塞采集 | ASR POST 走 `queue.Queue` + daemon 线程；VAD 采集线程只入队 |
| 丢段可见 | 队列满/HTTP 失败发 `segment-error`，插件写 `state.lastError` 与 `plugin.log` |
| 设备枚举 | `vrchat-ear.py --list` → `/api/vrchat/ear-devices` → 设置页下拉 |
| 依赖安装 | 设置页按钮 → `pip install --target ... pyaudiowpatch webrtcvad-wheels onnxruntime` + 下载 Silero 模型；失败给 code/hint |
| 人声过滤 | 段级 Silero VAD（概率>0.5 帧占比）≥ `minVoiceRatio`（默认 0.3），且 300–3400Hz 占比 ≥0.25；否则 `drop`，不送 MOSS |
| 过滤可见 | `drop` 事件带 `reason/sileroRatio/vadRatio/voiceBand/flatness`；设置页显示“丢弃 N 段” |
| 父进程退出 | `--parent-pid` + `OpenProcess/WaitForSingleObject`，DSH 崩了耳朵自己退出 |
| 编码 | Python stdout 强制 UTF-8，Node 按 UTF-8 读 JSON 行（否则中文设备名乱码） |
| 截图 | 由 `/asr` 的 `handleAudio` 在语音结束时拍；与 ASR 并行，失败不阻断转写 |

## 设置页

VRChat → **耳朵（听游戏里的人说话）**：

- 启用耳朵；
- 监听设备（自动/默认扬声器，或枚举出的某个 Loopback）；
- 阈值 dBFS、句尾静音、单段最长；
- 人声过滤阈值（0~1，默认 0.3）、WebRTC VAD 级别（兜底）；
- 刷新设备、安装耳朵依赖、重启耳朵；
- 状态：设备、人声过滤模式（silero / webrtc+spectral）、已识别段数、丢弃段数、最近错误。

## 验证

```text
python plugins/surfcore/runtime/vrchat-ear.py --selftest   # 合成音频切句 + 白噪声过滤
python plugins/surfcore/runtime/vrchat-ear.py --list       # 枚举 Loopback
python .../vrchat-ear.py --check-wav speech.wav            # 人声：ok:true
python .../vrchat-ear.py --check-wav alarm.wav             # 警报：ok:false（silero-ratio）
node scripts/test-vrchat-asr.mjs                           # 假 MOSS + Python selftest
node scripts/test-vrchat.mjs                               # 静态/配置/API
```

真机实测（2026-11-08 08:35，Silero）：

```text
SAPI 英语人声 7.0s：ok:true，sileroRatio 0.717，voiceBand 0.945
Windows Alarm01 5.6s：ok:false，sileroRatio 0.213，voiceBand 0.987
Windows chimes 1.2s：ok:false，sileroRatio 0.0
白噪声 1.0s：ok:false，sileroRatio 0.0

耳朵实跑 20s：ready → filter:silero → 连续 10 段“drop（silero-ratio）”，没有送 MOSS
```

## 回滚 / 残余

- 关耳朵：设置页关「启用耳朵」或 `vrchat.ear.enabled=false`，重启监听器/下次进程启动生效。
- 删依赖：`~/.dsh/surfcore/vrchat/ear-vendor` 和 `models` 可整目录删；不碰 ASR/截图/会话。
- 残余：
  - 系统 Loopback 不能只录 VRChat，会带音乐/其它应用；靠设备选择 + 静音其它应用 + 特征过滤缓解。
  - Silero 仍可能把音乐/音效误判成人声（概率低）；调高 `minVoiceRatio` 或静音音乐。音乐被切成“句子”时不会 100% 拦住。
  - 能量 VAD 先切句；如果音乐连续不断，可能每 15s 切一段再过 Silero，CPU 有少量开销。
  - 设备切换/阈值改动要「重启耳朵」；不会自动热切。
  - 蓝牙耳机切设备/断连后，PyAudio 可能报错，插件会退避重启耳朵。
