// VRChat MCP server（stdio）。由 DSH 的 MCP 客户端按 profile 配置 spawn。
//
// 工具：
//   vrchat_observe —— 截一张 VRChat 画面，直接以图像内容返回给多模态模型
//   vrchat_status  —— 只读：VRChat 是否在运行、当前会话、最近错误
//   vrchat_say     —— 在 VRChat 里说话：OSC chatbox + TTS 到虚拟麦克风（语音失败忽略）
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

async function callVrchat(route, { method = 'GET', body = null, timeoutMs = 30000, startedAt } = {}) {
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
      ...(startedAt === undefined ? {} : { 'x-vrchat-mcp-start-ms': String(startedAt) }),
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
    + '不能截桌面/其它程序。默认要求游戏在前台；不在前台时会返回可操作的错误。先看再描述，不要编造画面。'
    + '要说话就用 vrchat_say：它会把 text 打印到 chatbox，并尝试用 TTS 从虚拟麦克风播放；语音失败自动忽略。'
    + '要让角色挥手、鞠躬或跳舞时用 vrchat_perform，把自然语言动作描述交给 ARDY 生成与播放。',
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

server.tool(
  'vrchat_say',
  '在 VRChat 里说话：把 text 打印到 chatbox，并同时调用 SurfCore 的语音模型通过虚拟麦克风播放。'
    + '聊天框发出即返回，语音在后台处理。要在游戏里回应别人时调用它；不要只在最后输出文字。'
    + '文本会按 VRChat chatbox 的 144 字符上限截断（带省略号）。',
  {
    text: z.string().min(1).max(500).describe('要对 VRChat 里说的话，口语、简短；不要 Markdown'),
  },
  async ({ text }) => {
    const startedAt = Date.now();
    try {
      const data = await callVrchat('/speak', {
        method: 'POST',
        body: { text: String(text), waitForVoice: false },
        timeoutMs: 120000,
        startedAt,
      });
      if (!data || data.ok !== true) {
        const code = String(data?.code || 'vrchat.speak-failed');
        const message = String(data?.error || '没有发出去');
        const hint = String(data?.hint || '确认 VRChat 里 OSC 已开启（默认 9000），再看 plugin.log');
        return { content: [{ type: 'text', text: `这次没说出去：${message}（${code}）\n下一步：${hint}` }], isError: true };
      }
      const chatbox = data.chatbox || {};
      const voice = data.voice || {};
      const clipped = chatbox.truncated ? '（超过 144 字，已截断）' : '';
      let voiceNote = '语音已提交后台处理';
      if (voice.queued !== true) {
        voiceNote = voice.ok === true
          ? `语音已播放到 ${voice.device || '虚拟麦克风'}`
          : `语音没播：${voice.error || voice.code || '未知原因'}（已忽略，不影响 chatbox）`;
      }
      return {
        content: [{
          type: 'text',
          text: `已发到 VRChat chatbox${clipped}：${chatbox.text || text}\n${voiceNote}`,
        }],
      };
    } catch (error) {
      const code = String(error?.code || 'vrchat.speak-failed');
      if (code === 'vrchat.host-missing') return hostError();
      return { content: [{ type: 'text', text: `说不了 VRChat：${String(error?.message ?? error).slice(0, 300)}（${code}）\n下一步：确认插件已加载、OSC 端口 9000 已开，再试一次。` }], isError: true };
    }
  },
);

server.tool(
  'vrchat_move',
  '控制 VRChat 角色移动/跟随/转向/停止。插件只把请求转给外部执行层（可能是内存注入或视觉），不关心内部实现。'
    + '收到跟我走、跟上我或看到我就跟的要求时，知道昵称就直接用 follow + name。有正在跟同一人的任务时先查状态。'
    + 'walk 按指定方向走一次，turn 按指定角度转一次；用 follow 才会持续识别、转头和跟随。follow/scout 返回 task_id，用 action=status 和 taskId 查。'
    + '执行层忙（409）或窗口失焦会返回可行动错误；stop 是急停。',
  {
    action: z.enum(['follow', 'walk', 'turn', 'stop', 'locate', 'scout', 'status']).describe('follow=跟随玩家；walk=走一步；turn=转视角；stop=急停；locate=看名字；scout=侦察附近；status=查任务'),
    name: z.string().min(1).max(60).optional().describe('follow 的完整目标昵称，已知就直接使用'),
    key: z.enum(['W', 'A', 'S', 'D']).optional().describe('walk 的方向，默认 W'),
    seconds: z.number().min(0.1).max(5).optional().describe('walk 按住秒数，默认 0.6'),
    degrees: z.number().min(-180).max(180).optional().describe('turn 的度数，正=右，负=左，默认 45'),
    followSeconds: z.number().min(1).max(600).default(600).describe('follow 锁上后跟多久，默认 600'),
    forever: z.boolean().optional().describe('follow 一直跟到 stop'),
    searchSeconds: z.number().min(5).max(180).optional().describe('follow 搜索阶段上限，默认 45'),
    searchRoute: z.boolean().optional().describe('允许 follow 在原地扫视和局部通道搜索后继续沿预设路线走动'),
    taskId: z.string().min(1).max(64).optional().describe('status 查询指定任务，省略则查最近一次'),
    points: z.number().int().min(1).max(8).optional().describe('scout 查几个点位，默认 4'),
    sweepSteps: z.number().int().min(1).max(16).optional().describe('scout 每个点位扫几步，默认 8'),
    maxCrops: z.number().int().min(1).max(24).optional().describe('locate 最多识别多少个名字框，默认 24'),
  },
  async (args) => {
    try {
      const data = await callVrchat('/move', {
        method: 'POST',
        body: args,
        timeoutMs: 60000,
      });
      if (!data || data.ok !== true) {
        const code = String(data?.code || 'vrchat.move-failed');
        const message = String(data?.error || '移动请求没有成功');
        const hint = String(data?.hint || '先用 action=status 查执行层，并在 VRChat 设置页核对移动服务地址');
        return { content: [{ type: 'text', text: `移动失败：${message}（${code}）\n下一步：${hint}` }], isError: true };
      }
      const action = String(data.action || args.action || '');
      if (action === 'locate') {
        const plates = Array.isArray(data.plates) ? data.plates : [];
        const names = plates.map((p) => String(p?.name || p?.text || p?.label || '').trim()).filter(Boolean);
        return { content: [{ type: 'text', text: names.length ? `看到 ${names.length} 个名字：${names.join('、')}` : (data.message || '当前画面没有识别到名字框') }] };
      }
      const taskId = data.task_id || data.taskId || data.id;
      if (taskId && (action === 'follow' || action === 'scout')) {
        return { content: [{ type: 'text', text: `已提交 ${action} 任务（task_id=${taskId}）。用 action=status 和 taskId=${taskId} 查进度和结果。` }] };
      }
      if (action === 'status') {
        const state = data.status === 'running' ? (data.phase || data.status) : data.status;
        const details = [state, taskId ? `task_id=${taskId}` : '', data.result?.message || data.error, data.result?.hint].filter(Boolean).join(' · ');
        return { content: [{ type: 'text', text: `移动状态：${details || '未知'}` }] };
      }
      const extra = [data.message, data.status, taskId ? `task_id=${taskId}` : ''].filter(Boolean).join(' · ');
      return { content: [{ type: 'text', text: `已执行 ${action}${extra ? `：${extra}` : ''}` }] };
    } catch (error) {
      const code = String(error?.code || 'vrchat.move-failed');
      if (code === 'vrchat.host-missing') return hostError();
      return { content: [{ type: 'text', text: `移动请求失败：${String(error?.message ?? error).slice(0, 300)}（${code}）\n下一步：确认插件已加载，并检查 VRChat 设置页的移动服务地址。` }], isError: true };
    }
  },
);

server.tool(
  'vrchat_perform',
  '让 VRChat 角色挥手、鞠躬、跳舞或表演其它动作。用自然语言描述要做的动作，英文通常更适合 ARDY。'
    + '动作由桌面模拟器播放，等姿态回到桌面控制后返回。一次只执行一段动作。',
  {
    prompt: z.string().trim().min(1).max(500).describe('一段简短的动作描述，例如 A person waves with their right hand'),
    duration: z.number().min(1).max(10).optional().describe('动作时长（秒），默认 4'),
  },
  async (args) => {
    try {
      const data = await callVrchat('/motion', { method: 'POST', body: args, timeoutMs: 110000 });
      if (data?.ok !== true) {
        const code = data?.code || 'vrchat.motion-failed';
        const message = data?.error || '动作请求失败';
        const hint = data?.hint || '检查 SurfCore 的动作生成设置，再试一次';
        return { content: [{ type: 'text', text: `${message}（${code}）\n下一步：${hint}` }], isError: true };
      }
      return { content: [{ type: 'text', text: `桌面模拟器已播放动作，${data.frames} 帧，约 ${data.seconds} 秒。` }] };
    } catch (error) {
      if (error?.code === 'vrchat.host-missing') return hostError();
      return {
        content: [{ type: 'text', text: '动作请求未返回结果（vrchat.motion-host）。\n下一步：确认 DSH 插件仍在运行，检查游戏内是否已经播放，再决定是否重试。' }],
        isError: true,
      };
    }
  },
);

await server.connect(new StdioServerTransport());
