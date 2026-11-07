// VRChat preset 的安全硬边界（与 qq-tool-restrict 同一套危险工具名单，唯一区别是白名单前缀）。
//
// 为什么不复用 qq-tool-restrict：
//   它的白名单是 QQ MCP（mcp__snowluma__）与搜索 MCP。VRChat 会话需要的正好相反：
//   只允许 mcp__vrchat__（看画面/查状态）与 mcp__web-search-safe__（查事实），
//   绝不能拿到 QQ 发送工具（会把 VRChat 里听到的话发到 QQ 群）。
//
// 仍然是两层：
//   1) 注册期 tools.restrict 隐藏本地执行/文件/派生 agent/开发注入类工具；
//   2) 执行期 tools.guard 白名单兜底，任何不在允许范围的工具调用一律拒绝。
import { RESTRICTED_TOOL_NAMES, SAFE_EXACT_TOOLS } from './qq-tool-restrict.mjs';

// 供测试对账：危险工具名单与 qq 守卫同源，不在这里另抄一份。
export { RESTRICTED_TOOL_NAMES, SAFE_EXACT_TOOLS };

export const name = 'vrchat-tool-guard';
export const inject = ['tools'];

// VRChat 会话允许的 MCP 命名空间：只看画面/查状态 + 只读联网。
const SAFE_PREFIXES = ['mcp__vrchat__', 'mcp__web-search-safe__'];
const SAFE_EXACT = new Set(SAFE_EXACT_TOOLS);

export function apply(ctx) {
  const restricted = new Set();
  const skipped = [];
  function restrictAvailable() {
    for (const tool of RESTRICTED_TOOL_NAMES) {
      if (restricted.has(tool)) continue;
      restricted.add(tool);
      try {
        ctx.tools.restrict({ deny: [tool] });
      } catch (error) {
        restricted.delete(tool);
        skipped.push(tool);
        if (skipped.length === 1) {
          console.error(`[vrchat-tool-guard] restrict 跳过（示例）：${tool} — ${error?.message ?? error}`);
        }
      }
    }
  }
  restrictAvailable();
  ctx.on?.('tools/change', () => {
    try { restrictAvailable(); } catch (error) {
      console.error(`[vrchat-tool-guard] tools/change 补装限制失败：${error?.message ?? error}`);
    }
  });
  if (skipped.length) {
    const list = skipped.length > 8 ? `${skipped.slice(0, 8).join(', ')} 等` : skipped.join(', ');
    console.error(`[vrchat-tool-guard] 跳过 ${skipped.length}/${RESTRICTED_TOOL_NAMES.length} 个当前版本不存在的工具名：${list}（执行期白名单仍生效）`);
  }

  ctx.tools.guard((exec) => {
    const toolName = exec?.name;
    if (typeof toolName !== 'string' || toolName.length === 0) return '工具名无效，已拒绝';
    if (SAFE_EXACT.has(toolName)) return;
    if (SAFE_PREFIXES.some((prefix) => toolName.startsWith(prefix))) return;
    return `工具 "${toolName}" 不在 VRChat 会话白名单内，已拒绝（只允许 vrchat / 只读联网 / 无害模型侧工具）`;
  });
}
