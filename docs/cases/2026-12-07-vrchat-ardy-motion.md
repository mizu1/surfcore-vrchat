# VRChat 自然语言动作

## 需求

在 SurfCore 中配置 ARDY 推理 URL，让 VRChat 会话把「挥挥右手」之类的自然语言指令变成角色动作。原来的移动工具只处理走、转、跟随和侦察。

## 完整逻辑

- **链路**。VRChat preset 提示模型调用 `vrchat_perform`。MCP 进程向本机带令牌的 `/vrchat-api/motion` 发 JSON。插件进程读取 `vrchat.motion.url`，向 `/generate` 发送文本和生成参数，再把 SOMA77 NPZ 从 stdin 交给 Python 播放器。播放器重定向到 GlassVR 的头和双手及 VRChat OSC 的身体追踪点。
- **机制**。插件在生成到播放结束之间占用一个并发名额。播放前从当前进程状态确认游戏 PID；如果配置的 URL 或 PID 已变，丢弃本次生成结果。NPZ 限长，校验归档与数组尺寸，关闭 pickle。播放器发一遍，再平滑回到片段的首帧。
- **影响面**。MCP、插件和播放器三个本机进程参与此次动作，只有配置的 ARDY 服务接收本次动作描述、时长、步数和种子。动作文件经过内存，设置保存在现有统一配置。需要鉴权时从 DSH 进程环境读取 `ARDY_MOTION_TOKEN`。
- **方案**。复用随插件分发的 DeskVR 播放代码，增加一个 Python 子进程和 NumPy 依赖。另一条可行路线是单独运行 DeskVR 的 `/perform` 服务，由它维护推理地址和播放器状态，需要部署额外服务与协调端口。当前实现让 SurfCore 设置直接管理推理地址，回滚时可清空 URL。
- **生效**。启用新版代码后重启 DSH，重新装配预设和 MCP 工具。URL 和身高保存后在下次动作调用生效。

## 验证与回滚

- `node scripts/test-vrchat-motion.mjs` 覆盖鉴权、配置、HTTP 参数、并发锁、响应格式、PID 变化和失败提示。MCP、preset、存储、客户端契约、宿主 smoke、HTTP 守卫和 `npm run test:regressions` 均通过。
- 用 ARDY 仓库原始 `MotionServer` 回放此前真实生成的 180 帧 NPZ，片段长 5.97 秒。UDP 测试套接字在头、右手、左手与 OSC 端口分别收到 2768 / 4152 / 4152 / 6920 个包。损坏 NPZ 返回 `vrchat.motion-bad-clip` 和下一步，四路端口均未出现姿态包。
- 全量验证中，桌宠 ZIP 更新和 SurfCore 安装包解压相关失败在原始基线上可复现。单独运行了插件相关用例，确认本次功能通过。
- 尚待 DSH 设置页与游戏画面的联调，以及实时模型推理。UDP 接收测试使用本机测试程序。
- 清空动作推理 URL 可停用。代码可逆序 revert 动作集成与播放器提交。配置和 DSH 运行数据不需要迁移。

## 发布交接

```text
范围：SurfCore VRChat 设置、ARDY HTTP 适配、vrchat_perform、DeskVR SOMA77 播放器。
分支：feat/vrchat-motion。运行时代码提交：fae2243、85d4afb。
版本建议：minor。接口新增 /vrchat-api/motion 与 /api/vrchat/motion-test。
验证：动作 HTTP、MCP、插件契约和协议回归通过。真实 SOMA77 文件的四路 UDP 发送通过。
门禁：原始基线已有安装包解压用例失败。插件全量在既有桌宠 ZIP 更新用例停止。
失败路径：设置页与 MCP 显示原因和下一步。损坏动作不发送姿态包。
待验收：在 DSH 加载新版本，配置真实 ARDY 地址后进 VRChat VR 模式播一次。

## 2026-12-08 播放排查

- 同样的挥手描述、3 秒、10 步和种子 0，Studio 与 `/generate` 均为 90 帧、30 FPS。髋部位置一致，旋转差在浮点舍入范围内。
- 同一份 NPZ 经插件播放器发往隔离 UDP 端口，共收到 421 帧，右手最大相邻位置变化约 3.2 cm，最大帧间隔约 12.4 ms。交替混入静止姿态的对照中，右手最大跳变接近 80 cm。对照包只发送到隔离端口。
- 桌面模拟器 `run.py` 和插件都向 GlassVR 9100、9101、9102 及 VRChat OSC 9000 发送。鼠标输入暂停时，`run.py` 仍持续输出姿态。同一动作应由单一姿态发送端驱动，排查时应完全停止桌面模拟器的姿态输出后再验收游戏动作。
案例：docs/cases/2026-12-07-vrchat-ardy-motion.md
```
