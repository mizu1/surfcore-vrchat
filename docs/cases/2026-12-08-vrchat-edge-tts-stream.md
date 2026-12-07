# VRChat Edge TTS 边合成边播放

## 现象与根因

一轮 `vrchat_say` 从 DSH 的 `tool/call` 到 `tool/result` 为 49,465 ms，其中 29.5 秒发生在正式聊天框发出前，20 秒发生在聊天框发出后。原来的 Edge 播放路径收齐 MP3、转换 WAV，再开始写入 CABLE Input。MCP 在播放结束后返回。

## 完整逻辑

- Edge 缓存未命中时，Python 把 MP3 分块送进 FFmpeg，FFmpeg 将 PCM 增量写入虚拟麦克风，同时生成一份与设备和音量无关的 WAV。完整合成和播放成功后原子写入缓存，后续命中直接播放 WAV。语音任务串行进入设备，聊天框仍独立发送。
- 实时转换减去等待完整下载及转换的时间。按后续要求，MCP 以 `waitForVoice:false` 调用 `/speak`，聊天框发出便返回，语音独立排队。`听到：…` 的文字停留时间由设置决定，之前的语音播放不会阻塞这一段。后台失败写入 VRChat 状态和日志。直接使用 `/speak` 的调用者省略该字段时等到播放结果，设置页语音测试也等到真实结果。
- 直接 stdio 调用 MCP 的状态查询为 66 ms，空文本 `/speak` 为 11 ms。历史会话使用 `workspace-write`，当前证据无法给约 29 秒的 DSH 阶段分配具体耗时。新增 DSH 执行前、分派、MCP 到 HTTP 接入和 Edge 首块计时，均无需记录工具参数。
- DSH 下次加载新版插件后应用变更。回滚可还原 Edge 播放实现，缓存仍使用原有 WAV 格式。

## 验证与发布交接

- `python scripts/test-vrchat-edge-stream.py` 使用真实 FFmpeg 和隔离的音频输出端，只有收到首块 PCM 才发送后半段 MP3。使用真实 Edge 和插件 `testVoice` 时，5.64 秒音频的首块耗时 2.46 秒，重复调用命中 WAV 缓存。
- VRChat 场景、服务、MCP、ASR 回归和 `npm run test:regressions` 通过。全量审计为 158/159，更新测试出现 `verify.bad-archive`。建议 patch 发布。游戏内麦克风输出及 DSH 调度分段仍待新一轮真实调用验收。
- 文本异步返回回归用一个挂起的 TTS 请求，验证两次 `/speak` 仍能把文本发到测试 OSC 接收端。恢复 TTS 后，后台任务依次执行并在状态页保留失败结果。此次全量审计通过 157/159，更新安装测试和云端语音凭据测试失败，后者单独重跑通过。
