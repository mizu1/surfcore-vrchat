# Qwen3-ASR 接收原始 WAV 返回 HTTP 400

耳朵录到的 WAV 由 Surfcore 插件转发给本机 llama.cpp。使用 Qwen3-ASR 时，原始 WAV 以 `RIFF` 开头，服务在 JSON 解析阶段读到 `R` 后返回 HTTP 400。同一 WAV 用 `multipart/form-data` 的 `file` 字段上传，服务返回 HTTP 200 和 `transcript.text.done`。

## 完整逻辑

- 采集脚本仍向 Surfcore 发送 WAV，插件根据 `asr.requestFormat` 编码上游请求。Qwen 的 `language Chinese<asr_text>` 前缀在收敛转写结果时去掉，游戏会话收到正文。
- 影响范围为选用表单格式的 VRChat ASR 后端。旧配置默认发送原始音频。失败仍报 `vrchat.asr-http`，界面提示检查 ASR 地址和请求格式。
- 在插件中选定请求格式即可连接现有 llama.cpp 端点。加本地转接进程也能实现转换，但会增加一个端口和一套启动流程。插件新增格式可以在设置页切回「原始音频」。
- DSH 加载新版插件后生效，修改格式可通过设置页保存。Qwen 使用 `/v1/audio/transcriptions` 和表单上传，按单路转写。

## 验证与发布交接

- `node scripts/test-vrchat-asr.mjs` 覆盖原始音频和表单字节、纯文本输出及 HTTP 失败提示。`node scripts/test-vrchat.mjs` 和 `npm run test:regressions` 通过。
- 同一份真实 WAV 已复现 HTTP 400。修改后的 Surfcore 插件调用真实 llama.cpp 服务，在 166 ms 内得到干净的转写正文。DSH 重启后，本机 VRChat 采集状态为运行中，尚未收到新的游戏语音片段。
- `npm run test:audit` 为 157/159，其中更新安装测试出现 `verify.bad-archive`。
- 建议作为 patch 发布。变更涉及插件发送逻辑、设置页和配置默认值、正文处理及 ASR 回归。现有采集接口和配置兼容。
