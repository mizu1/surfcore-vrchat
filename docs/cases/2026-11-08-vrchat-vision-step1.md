# VRChat 接入第一步：让它看见世界（2026-11-08）

> 范围：**只做“看见”**。语音输入/输出、chatbox 实际播报、OSC 控制、世界名解析都不在本批。
> 本批交付：VRChat 进程 → 新 DSH 会话、每轮现场提示、AI 可主动截图、用户按 P 截图给 AI、
> 仓库外注入器可用的本地令牌接口。

## 现象 / 目标

用户要求：

1. 插件在 VRChat 环境也能用；
2. 每次发送的提示词让模型知道“它可能在 VRChat 里”；
3. 每次检测/注入新的 VRChat 进程都开一条新对话；
4. 截图工具让 AI 自己看世界；
5. 用户侧简单接口：VRChat 在前台时按 **P** 截图，把图片发给 AI。

## 根因 / 为什么不是“补一段提示词”

| 现状 | 直接补提示词会怎样 |
| --- | --- |
| QQ 桥接的会话 key 是 `group:` / `private:`，preset、白名单、发送审计都绑在 QQ 上 | VRChat 消息没有 key；硬塞进 QQ 会话会把 VRChat 里听到的话发到 QQ 群 |
| 模型没有“眼睛”，也没有任何 VRChat 相关工具 | 只写提示词，模型只会假装看见，或把 QQ 的历史当现场 |
| 进程生命周期无人管理 | 一次对话跨多个世界/进程，上下文串场；用户换世界后 AI 还在聊上一张地图 |
| 截图是 Windows 能力（Win32），仓库不引原生依赖 | 在 Node 里加 node-gyp 截图库会抬高安装门槛和崩溃面 |

结论：需要一个新的**平台会话生命周期**（插件侧 `ctx.sessionController`）+ 一个新 preset（安全工具面）
+ 一个 MCP 眼睛 + 一个常驻 PowerShell 监视器/截图器 + 一个本地令牌接口。

## 链路（谁在哪个进程/文件）

```
VRChat.exe（Unity）
   │  窗口/PID/前台/按键
   ▼
runtime/vrchat-watch.ps1（插件拉起的常驻 PowerShell 子进程；每 50ms 问键、每 1s 问进程）
   │  stdout: 一行一个 JSON 事件
   ▼
plugins/surfcore/lib/vrchat.js（DSH 插件进程）
   ├─ src/vrchat-scene.js   纯逻辑：事件解析 / 进程状态机 / 提示词 / 路径 / 节流
   ├─ 新 PID → ctx.sessionController.create({ sessionId:'vrchat-…', agentPreset:'vrchat', workspaceId })
   │            → prompt({ mode:'queue', content:[{type:'text'}] })
   ├─ P 热键 → runtime/vrchat-capture.ps1 → JPEG(base64) + 现场块 → prompt(content:[text,image])
   ├─ session/event(assistant/message + turn/end) → outbox.jsonl（AI 要说的话）
   ├─ state.json（PID/前台/会话/最近错误/心跳）← bridge 只读、注入主人私聊
   └─ host.json + host-token（DSH 端口漂移后注入器仍能发现）
   ▼
src/mcp-vrchat.js（独立 stdio MCP server，DSH 拉起）
   └─ vrchat_observe / vrchat_status → POST 插件 /dsh-surfcore/vrchat-api/observe|status
```

**谁读这些文件**

- `~/.dsh/surfcore/vrchat/state.json`：插件写，`src/bridge.js` 读（只给主人私聊加一句 VRChat 提示）。
- `host.json` / `host-token`：插件写，`src/mcp-vrchat.js` 与仓库外注入器读。
- `outbox.jsonl`：插件写，`/events` 长轮询给注入器；DSH 会话本身也有完整历史。
- `dsh/agent-presets/vrchat/*` → `plugins/surfcore/presets/vrchat.patch.yml`（生成物）→ `setup-dsh.mjs` 写进 profile。

## 机制（为什么这样能成立）

### 1. 新进程 = 新会话

- 监视器只在 **PID 变化**时发 `process start`；同一 PID 的重复上报是 `seen`，不会重复建会话
  （`createVrchatProcessTracker`，`src/vrchat-scene.js`）。
- 新会话 id `vrchat-<角色>-<PID>-<base36 时间>`；`agentPreset:'vrchat'`；工作区 `~/.dsh/surfcore/vrchat/agents`（标题 VRChat）。
- 旧会话先 `cancel`（停掉在途回合），**不 archive/不删除**：用户仍能在 DSH 里回看上一张地图聊了什么。
- 插件重启时如果 VRChat 已开着，会重新附着并开新会话（“注入”语义）；同一次运行内不会重复开。

### 2. 每轮提示词都带现场

- 首轮：`buildVrchatFirstTurnBlock`（人格 + 记忆卡 + 目的心事）+ 现场块。
- 后续轮：只加现场块（PID、窗口、前台/后台、这一轮是“新进入 / P 热键 / 主人说话”），
  不重复灌人格——这是 token 预算上的硬取舍。
- 现场块明说：“你只能看到 VRChat 游戏窗口，看不到桌面/浏览器/主人本人；不要假装看到。”
  这是本功能最核心的产品约束：**宁可说没看到，也不要编造画面**。

### 3. 两套截图入口

| 入口 | 触发 | 要求 | 用途 |
| --- | --- | --- | --- |
| `mcp__vrchat__vrchat_observe` | 模型自己决定 | 默认要求 VRChat 前台 | “我想看清眼前” |
| P 热键 | 用户按 P | 监视器已确认 VRChat 前台 | “你看这个” |
| `POST /observe` | 注入器/排障 | 同工具 | 外部客户端复用 |

- 截图由 `runtime/vrchat-capture.ps1` 做：DPI 感知 → 找 `VRChat` 主窗口 → `GetClientRect` + `ClientToScreen`
  → `CopyFromScreen` → 缩到 1280 宽 → JPEG 82。返回一行 JSON。
- 为什么不用 `PrintWindow`：Unity/DX11 窗口在后台经常返回黑图；本功能明确“只截前台游戏画面”，
  把“不在前台”作为可行动错误返回，比截一张黑图更诚实。
- 插件校验脚本返回的路径必须落在 `~/.dsh/surfcore/vrchat/shots` 内、字节数 ≤ 8MB；
  不通过就拒绝读取（防脚本被替换/路径穿越）。
- 同一进程内两次 P 的间隔 < 1.5s 会被节流（按住 P 的自动重复、连点）。

### 4. 失败必须能被看见

- 截图失败：`state.lastError` + `plugin.log` + **下一轮提示词**里告诉模型
  “这次没拿到画面（code/hint），不要编；可以再调 observe”。模型会向主人说明。
- 会话建不起来：`vrchat.preset-missing`（hint: 跑 `setup-dsh.mjs` 后重启）/
  `vrchat.session-unavailable`（DSH 还没装配完，5 秒后自动重试一次）。
- MCP：host.json 缺失/不新鲜 → 工具返回可行动文案；`/observe` 失败保留 `code` 与 `hint`。
- 注入器：所有接口 `{ok:false, code, error, hint}`；`/status` 永远能看到 watcher 的 `running/restarts/lastError`。

### 5. 安全边界

- **不改 QQ 的工具面**：VRChat preset 只允许 `mcp__vrchat__*`、`mcp__web-search-safe__*`、
  `ask_user_question`、`todo_write` 和几个上下文工具；本地执行/文件/派生 agent/开发注入全部
  `tools.restrict` 隐藏 + `tools.guard` 执行期拒绝。
- **QQ 会话拿不到 vrchat 工具**：`qq-tool-restrict` 的 `SAFE_PREFIXES` 不含 `mcp__vrchat__`，执行期直接拒绝。
- **VRChat 拿不到 QQ 发送工具**：`vrchat-tool-guard` 不包含 `mcp__snowluma__` 前缀，
  VRChat 里听到的话无法被转发到 QQ。
- **跨平台提示只给主人私聊**：群聊永远不注入“主人现在在 VRChat”（隐私）；状态 15 秒没心跳就当过期，
  避免插件崩了以后模型一直以为主人在游戏里。
- **本地接口**：只回环 + 写操作 JSON + 同源 + `x-vrchat-token`（0600 文件，32+ hex，定时比较）。

### 6. 爆炸半径

- 进程数：+1 常驻 PowerShell（约 15~25MB；没有 VRChat 时每 1s 一次 `Get-Process`，每 50ms 一次 `GetAsyncKeyState`）；
  +1 MCP stdio 进程（只在 DSH 启动时）。
- 静默失败：截图/会话失败都会出现在 `state.lastError`、MCP 错误文案或下一轮提示词里——
  按“静默=3 / 报错=1”的口径，本功能的**静默面**只有“监视器没起来”这一种，由 `/status` 与 overview 暴露。
- 用户数据：新增 `~/.dsh/surfcore/vrchat/`（shots/outbox/state/host）；不改 QQ/B站配置与记忆；
  `outbox.jsonl` 超过 2MB 轮转一份 `.1`，截图只保留最近 200 张。
- 花钱：每次截图/回合都会消耗模型 token；首轮人格只发一次，后续只发小块，避免每轮重复计费。

### 7. 取舍（为什么不是别的路线）

| 路线 | 收益 | 成本/风险 | 结论 |
| --- | --- | --- | --- |
| A. 新 preset + 插件侧会话（本方案） | 会话生命周期、工具面、提示词都可控；与 B站 scheduler 同构 | 需要 setup + 重启；新增一个 preset 与 MCP | **选它** |
| B. 复用 `qq-chat-v2` preset，只加提示词 | 不改装在 DSH 里的东西 | 工具面是 QQ 的（发送工具可把 VRChat 语音发到群）；人格说“你在 QQ 群”自相矛盾 | 否 |
| C. 直接用 `standard` preset | 最省事，模型有完整工具 | 把 shell/文件能力暴露给一个会听到陌生人说话的麦克风 | 否（安全红线） |
| D. 纯提示词、不截图 | 零成本 | 模型必然编造画面，整个“看见”是假的 | 否 |
| E. Node 原生截图库 | 单进程 | node-gyp/ABI/安装门槛；仓库没有原生依赖先例 | 否（PowerShell 已验证可行） |

## 生效与重启

1. `node scripts/setup-dsh.mjs desktop`（写入 4 条 MCP + 3 条 preset patch + profile 依赖）；
2. **重启 DSH**（新 preset 与 MCP 只在启动时装配）；
3. 启动 VRChat：插件日志出现 `[vrchat] 监视器已启动`，随后 `新会话 vrchat-…`；
4. 在 DSH 会话列表里能看到这条会话；按 P 应看到图片进入该会话。

只改 `plugins/surfcore/lib/*` 不会让已装进 profile 的 preset/MCP 生效；只改 preset 源文件也同样，必须重新生成 patch + 重启。

## 验证

```powershell
# 纯逻辑 + 接口 + preset/setup 静态契约（不连 VRChat、不写 ~/.dsh）
node scripts/test-vrchat.mjs

# 服务端假 ctx：新进程→新会话→首轮人格/现场→say→outbox→换 PID→缺 preset fail-closed
node scripts/test-vrchat-service.mjs

# 仓库门禁（本次跑过：156/156 scripts）
npm run test:audit

# 真实截图（不需要 VRChat；截桌面验证脚本本身）
powershell -NoProfile -ExecutionPolicy Bypass -File plugins/surfcore/runtime/vrchat-capture.ps1 -Target screen -OutDir $env:TEMP\vrchat-shots -MaxWidth 1280 -Format jpeg
# 预期：一行 {"ok":true,...}，生成 ~100KB JPEG

# 真实接口（DSH 重启后）
$host = Get-Content "$env:USERPROFILE\.dsh\surfcore\vrchat\host.json" | ConvertFrom-Json
curl.exe -H "x-vrchat-token: $($host.token)" "$($host.baseUrl)/dsh-surfcore/vrchat-api/status"
```

真实环境手工验收（需要 VRChat）：启动游戏 → 看插件日志/`/status` 有 PID → DSH 出现新会话 →
按 P → 会话里出现一张图 + 模型描述（模型不能提“截图工具”）。

### 实测补记（2026-11-08 04:40）

首次真机（VRChat PID 6208 / 20120）暴露出一个 DSH 0.2.1-rc.5 的签名问题：

```text
[vrchat] 新会话 vrchat-char-...-6208-...
[vrchat] 新进程建会话失败： Cannot read properties of undefined (reading 'throwIfAborted')
[vrchat] P 截图失败： Cannot read properties of undefined (reading 'throwIfAborted')
```

- 工作区「VRChat」已创建、会话也已创建（日志在 `ctl.create` 之后），但第一条 prompt 抛错，
  所以 GUI 里像“空文件夹”；P 的截图本身可能已成功，失败发生在送图进会话这一步。
- 根因：DSH rc.5 的 `sessionController.prompt(request, signal)` 第一行 `signal.throwIfAborted()`，
  不传第二个参数就是 TypeError。
- 修法：显式传 `AbortSignal.timeout(120000)`；`test-vrchat-service` 的假 controller 改成真实签名，
  不传 signal 就复现同样的 TypeError。详见 `docs/PITFALLS.md` #127。
- 验证方式：重启 DSH → 启动 VRChat，日志应只有 `新会话 ...` 而不再有 `throwIfAborted`。

第二次真机（04:44）截图已经能生成（`vrchat_vrchat_*.jpg`，~70KB，画面正常），但发现
**按 P 会把 VRChat 自己的表情菜单一起打开**，截图里带着菜单：

- 根因：第一版用 `GetAsyncKeyState` 只“偷看” P，按键仍传给游戏；P 在 VRChat 里有绑定。
- 修法：监视器改成 WinForms 消息循环 + `RegisterHotKey`，只在 VRChat 前台时注册 P、离开即注销；
  注册失败发 `hotkey.register-failed` 到 `/status`。详见 `docs/PITFALLS.md` #128。
- 代价：VRChat 前台时不能在它的文本框里打字母 P；需要打字就把 `vrchat.hotkey.key` 改成 `F9`。
- 验证方式：重启 DSH → 切到 VRChat 按 P，截图里不应再有表情菜单。

## 回滚

- 代码：回退本批提交；`plugins/surfcore/presets/vrchat.patch.yml` 与 3 个 preset 源文件一起回退。
- 已装 profile：`setup-dsh.mjs` 有备份（`~/.dsh/profiles/desktop/cordis.patch.yml.bak-*`），可手工恢复；
  或删除 `mcp-vrchat` 条目 / `preset-vrchat` 行后重启。
- 担心影响 QQ：把 `~/.dsh/surfcore/config.json` 的 `vrchat.enabled` 设为 `false` 并重启 DSH，
  监视器不再启动，QQ 侧完全不受影响；VRChat 旧会话仍留 DSH 可回看。
- 删数据：`~/.dsh/surfcore/vrchat/` 只含运行态（截图/outbox/host/state），不删也不影响其他平台。

## 残余 / 下一步

- **没有真实 VRChat 进程的端到端验证**（本机未启动游戏）：进程检测、前台判定、Unity 客户区截图
  的黑边/DPI 需要实机确认；截图脚本已用 `-Target screen` 验证 PowerShell 链路。
- 没有做 VRChat 语音输入（`DSH_vrchat_agent` 的 ASR 还没接 `/say`）；本批只留了 `/say` 接口。
- 没有把 AI 回复写回 chatbox/OSC；注入器可轮询 `/events` 或看 DSH 会话。
- 没有解析世界名/实例；模型只能从画面里认。
- VRChat 会话首轮带的是 **QQ 记忆卡**（同一角色）。本步没有语音输出，风险有限；但接 TTS/chatbox 之前
  必须决定“哪些记忆能对 VRChat 里的陌生人说”——已在 preset 里加了“私事不要对旁人讲”的规则，
  但这只是提示词层，不是硬边界。建议下一步做 VRChat 专用 public-safe 记忆 scope。
- P 键可能和 VRChat 自带键位冲突（配置项 `vrchat.hotkey.key` 可改，但监视脚本只支持单字符）。
- 每次进程变化都会多一条 DSH 会话，长期会积累；是否需要自动归档旧会话，等用户实际使用后定。
