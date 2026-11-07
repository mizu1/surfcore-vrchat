// VRChat MCP server（stdio）。由 DSH 的 MCP 客户端按 profile 配置 spawn。
//
// 工具：
//   vrchat_observe —— 截一张 VRChat 画面，直接以图像内容返回给多模态模型
//   vrchat_status  —— 只读：VRChat 是否在运行、当前会话、最近错误
//
// 为什么工具进程不自己截图：
//   截图需要知道“哪条 DSH 会话属于 VRChat / 当前进程 / 是否前台”，这些状态在插件进程里；
//   MCP 只通过本机回环接口（host.json 的 token）拿结果，避免两份状态互相漂移。
//
// 安全：MCP 工具只在带 `mcp__vrchat__` 白名单的 preset 里可用（dsh/agent-presets/vrchat），
// QQ 两个 preset 的 qq-tool-restrict 执行期白名单不放行这个前缀。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const HOST_FILE = path.join(DSH_HOME, 'surfcore', 'vrchat', 'host.json');

function readHost() {
  try {
    let text = fs.readFileSync(HOST_FILE, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object') return null;
    if (!value.token || !value.baseUrl) return null;
    return value;
  } catch {
    return null;
  }
}

function hostError() {
  return {
    content: [{
      type: 'text',
      text: `VRChat 接口还没就绪：读不到 ${HOST_FILE}（或其中缺少 baseUrl/token）。\n`
        + '可能原因：插件没加载 / VRChat 功能被关闭 / DSH 刚启动还在装配。\n'
        + '下一步：等几秒再试；仍失败就看 ~/.dsh/surfcore/plugin.log 里的 [vrchat] 日志，必要时重启 DSH。',
    }],
    isError: true,
  };
}

async function callVrchat(route, { method = 'GET', body = null, timeoutMs = 30000 } = {}) {
  const host = readHost();
  if (!host) throw Object.assign(new Error('VRChat host.json 不存在或缺少 token'), { code: 'vrchat.host-missing' });
  const base = String(host.baseUrl || '').replace(/\/+$/, '');
  const api = String(host.api || '/dsh-surfcore/vrchat-api');
  const url = `${base}${api}${route}`;
  const response = await fetch(url, {
    method,
    headers: {
      'x-vrchat-token': String(host.token),
      ...(body === null ? {} : { 'content-type': 'application/json' }),
    },
    body: body === null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 30000)),
  });
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok && !data) throw Object.assign(new Error(`VRChat 接口 HTTP ${response.status}`), { code: 'vrchat.http' });
  return data ?? { ok: false, code: 'vrchat.empty-response', error: `VRChat 接口返回了空响应（HTTP ${response.status}）` };
}

const server = new McpServer({
  name: 'vrchat',
  version: '0.1.0',
  instructions:
    '你在 VRChat 里通过眼睛看世界。想看清眼前就调用 vrchat_observe；它只截 VRChat 游戏窗口，'
    + '不能截桌面/其它程序。默认要求游戏在前台；不在前台时会返回可操作的错误。先看再描述，不要编造画面。',
});

server.tool(
  'vrchat_observe',
  '截取一张 VRChat 画面并直接以图像返回（多模态模型可“看到”）。'
    + '当你要描述眼前、确认位置/人物/界面，或主人说“看/这里/那边/画面”时调用。'
    + '默认 target=vrchat 且要求游戏在前台；target=screen 会截整个桌面（只在主人明确要求时用）。'
    + '不要凭想象描述未看到的画面；失败就如实说没看到，并把错误里的下一步告诉主人。',
  {
    target: z.enum(['vrchat', 'screen']).optional().describe('vrchat（默认，游戏客户区）或 screen（整个桌面）'),
    requireForeground: z.boolean().optional().describe('VRChat 目标下是否要求游戏在前台，默认 true；截图失败时不要盲目改成 false'),
  },
  async ({ target, requireForeground }) => {
    try {
      const data = await callVrchat('/observe', {
        method: 'POST',
        body: { target: target || 'vrchat', requireForeground: requireForeground !== false },
        timeoutMs: 60000,
      });
      if (!data || data.ok !== true || !data.image?.data || !data.image?.mimeType) {
        const code = String(data?.code || 'vrchat.observe-failed');
        const message = String(data?.error || '没有拿到画面');
        const hint = String(data?.hint || '切到 VRChat 窗口后重试；还失败就看 plugin.log');
        return { content: [{ type: 'text', text: `这次看不了：${message}（${code}）\n下一步：${hint}` }], isError: true };
      }
      const meta = data.meta || {};
      const size = meta.width && meta.height ? `${meta.width}×${meta.height}` : '未知尺寸';
      const when = meta.foreground === false ? '（截图时游戏不在前台）' : '';
      return {
        content: [
          { type: 'text', text: `VRChat 画面 ${size}${when}。这是刚刚截到的游戏窗口，不是桌面；只按这张图描述。` },
          { type: 'image', mimeType: data.image.mimeType, data: data.image.data },
        ],
      };
    } catch (error) {
      const code = String(error?.code || 'vrchat.observe-failed');
      if (code === 'vrchat.host-missing') return hostError();
      return { content: [{ type: 'text', text: `看不了 VRChat：${String(error?.message ?? error).slice(0, 300)}（${code}）\n下一步：确认 DSH 插件已加载，再试一次。` }], isError: true };
    }
  },
);

server.tool(
  'vrchat_status',
  '只读检查 VRChat 接入状态：游戏是否在运行、当前 DSH 会话、前台状态、监视器与最近错误。'
    + '在你不确定“现在能不能看”时先调用它，比盲目截图省一次失败。',
  {},
  async () => {
    try {
      const data = await callVrchat('/status', { timeoutMs: 8000 });
      if (!data || data.ok !== true) {
        return { content: [{ type: 'text', text: `读不到 VRChat 状态：${data?.error || '接口返回异常'}` }], isError: true };
      }
      const payload = {
        enabled: data.enabled,
        active: data.active,
        pid: data.pid,
        foreground: data.foreground,
        sessionId: data.sessionId,
        preset: data.preset,
        hotkey: data.hotkey,
        watcher: data.watcher,
        lastError: data.lastError,
      };
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
    } catch (error) {
      const code = String(error?.code || 'vrchat.status-failed');
      if (code === 'vrchat.host-missing') return hostError();
      return { content: [{ type: 'text', text: `读不到 VRChat 状态：${String(error?.message ?? error).slice(0, 300)}` }], isError: true };
    }
  },
);

await server.connect(new StdioServerTransport());
