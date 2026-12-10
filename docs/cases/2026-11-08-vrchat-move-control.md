# VRChat 角色移动：插件只发请求，执行层解耦

日期：2026-11-08
状态：已完成（待发布）
范围：AI 通过 MCP 请求角色移动/跟随/转向/停止；插件只做 HTTP 适配，不实现执行层。

## 现象 / 目标

- 执行层已有独立的 `vrchat-follow-agent`（本机 8765）：视觉识别名字框、按昵称跟随、手动走/转、
  侦察、急停；内部可能是内存注入或纯视觉。
- 需求：把它接进插件，让 AI **觉得需要移动时自己请求**；以后换执行层不影响插件和对话协议。
- 不做：插件内自己按键/注入、自动每轮移动、把执行层源码或实现细节暴露给模型。

## 链路

```text
模型
  → mcp__vrchat__vrchat_move（src/mcp-vrchat.js）
  → POST /dsh-surfcore/vrchat-api/move（token，vrchat-api.js）
  → vrchat.moveControl()（plugins/surfcore/lib/vrchat.js）
  → HTTP 执行层（默认 http://127.0.0.1:8765）
       follow / walk / turn / stop / locate / scout / status
  → 结果原样回给模型（ok / code / error / hint / task_id / plates）
```

## 契约（插件与执行层之间）

| 工具 action | 执行层请求 | 说明 |
| --- | --- | --- |
| `follow` | `POST /follow {name, search_seconds, follow_seconds, forever, wait:false, timeout:30}` | 异步；返回 `task_id` |
| `scout` | `POST /scout {points, sweep_steps, wait:false, timeout:30}` | 异步 |
| `walk` | `POST /move {key, seconds}` | 同步短动作 |
| `turn` | `POST /look {degrees}` | 同步短动作 |
| `stop` | `POST /stop` | 急停 |
| `locate` | `POST /locate {max_crops}` | 不移动，返回 `plates` |
| `status` | `GET /status` | 查任务 |

- 执行层忙：HTTP 409 → `vrchat.move-busy` + hint（先 `status`/`stop`）。
- 服务不可达/非 2xx/`ok:false`：`vrchat.move-unreachable` / `vrchat.move-http` / `vrchat.move-failed`，均带 hint。
- 插件不等待异步任务结束；模型用 `status` 查，避免 MCP 长时间阻塞。

## 解耦与安全

- `vrchat.move` 配置：`enabled`、`url`、`timeoutMs`；默认 `http://127.0.0.1:8765`。
- `normalizeMoveUrl` 只允许回环地址（127.0.0.1 / localhost / ::1），非回环回退默认，避免被当 SSRF 代理。
- 插件**不读取执行层源码**、不假设内存注入/视觉；只依赖上面的 HTTP 契约和返回字段。
- 执行层没有鉴权，因此插件只在回环转发；不暴露到公网。
- 移动是真实动作：`stop` 随时可用；preset 明确“只有确实想移动才用，不要每轮都动，不要把主人带丢”。

## 设置页

```text
VRChat → 角色移动（外部执行层）
  · 启用角色移动
  · 移动服务地址（默认 http://127.0.0.1:8765）
  · 测试移动服务（GET /health）
  · 急停（POST /stop）
```

不轮询执行层；测试按钮才查 `/health`（control/device/window_foreground/busy）。

## 验证

```text
node scripts/test-vrchat.mjs        # 默认 URL / 回环校验 / UI 字段
node scripts/test-vrchat-move.mjs   # 假执行层：health、walk、follow(wait=false)、locate、status、409、关闭
node scripts/test-vrchat-mcp.mjs    # MCP 四个工具、follow task_id、locate 名字、409 失败 code/hint
node scripts/test-agent-preset-patches.mjs
npm run test:audit                  # 158/158
```

真实健康检查（只读，不移动）：

```powershell
Invoke-RestMethod http://127.0.0.1:8765/health
```

## 回滚

- 关 `vrchat.move.enabled` 即完全不发移动请求；AI 工具会返回 `vrchat.move-disabled`。
- 删除 MCP 工具或 preset 行即可从工具面移除；插件其余功能不受影响。
- 执行层可独立停止/替换，插件只会在请求时得到不可达错误。

## 残余

- 执行层任务结果字段（`task_id`/`plates`）按当前契约做兼容读取；换执行层时需保持或改适配器。
- `follow`/`scout` 异步，模型需要自己 `status`；不自动轮询是刻意取舍。
- 插件不校验执行层真的动了；只保证请求送达和返回可见。
