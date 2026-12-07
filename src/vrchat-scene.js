/**
 * VRChat 场景纯逻辑（无宿主依赖，可离线单测）。
 *
 * 谁在用：
 *   · plugins/surfcore/lib/vrchat.js —— 服务端（进程监视、截图、会话、热键）
 *   · src/bridge.js                  —— 跨平台提示：主人在 VRChat 里时，私聊会话要知道
 *   · src/mcp-vrchat.js              —— 工具侧只看捕获结果，不读这里的 prompt
 *   · scripts/test-vrchat.mjs        —— 本文件的所有分支都在测试里被钉住
 *
 * 为什么单独拆出来：这些字符串是**产品本体**（模型看到的世界描述），
 * 放进服务里就没法在测试里逐字断言；而这个功能最怕的输出是“AI 假装看到了画面”。
 */

import path from 'node:path';

export const VRCHAT_EVENT_TYPES = Object.freeze(['hello', 'process', 'foreground', 'hotkey', 'error', 'bye']);

export const DEFAULT_VRCHAT_CONFIG = Object.freeze({
  enabled: true,
  // 插件启动时自动找 VRChat 进程（不等外部注入器调用 /attach）。
  autoDetect: true,
  // 每次检测到新的 VRChat 进程（或服务重新附着）就换一条新 DSH 会话。
  newSessionPerProcess: true,
  // 主人在 VRChat 里时，QQ 私聊（只对主人）也带一句场景提示；群聊永远不带，避免泄露。
  noticeInPrivateChat: true,
  preset: 'vrchat',
  workspaceTitle: 'VRChat',
  replyMaxChars: 180,
  capture: Object.freeze({
    target: 'vrchat',
    requireForeground: true,
    maxWidth: 1280,
    format: 'jpeg',
    quality: 82,
    timeoutMs: 25000,
  }),
  hotkey: Object.freeze({
    enabled: true,
    key: 'P',
    // 按住 P 时 Windows 会持续回报按下；只认第一次，且 1.5 秒内不重复触发。
    minGapMs: 1500,
  }),
  // 语音识别（ASR）：任意兼容 HTTP 接口即可；url 是完整转写端点，
  // 只填 base 时自动补 /v1/audio/transcriptions。
  asr: Object.freeze({
    enabled: true,
    url: 'http://127.0.0.1:8099/v1/audio/transcriptions',
    requestFormat: 'raw',
    timeoutMs: 180000,
    // 收到语音结束时，顺手截一张 VRChat 画面一起交给模型。
    autoScreenshot: true,
    // 接口是否返回 speakers / segments[].speaker；关掉后 prompt 按单路转写处理。
    diarization: true,
  }),
  // “耳朵”：WASAPI Loopback 听默认扬声器（VRChat 里的人声），VAD 切句后送 ASR。
  // 注意是系统输出，不是麦克风；VRChat 走哪个扬声器就选哪个设备。
  ear: Object.freeze({
    enabled: true,
    device: '',
    thresholdDb: -38,
    silenceMs: 700,
    minSpeechMs: 2000,
    maxSegmentMs: 15000,
    python: '',
  }),
  // 说话：OSC chatbox + TTS 到虚拟麦克风（VB-Cable 的 CABLE Input）。
  osc: Object.freeze({
    enabled: true,
    host: '127.0.0.1',
    port: 9000,
    maxChars: 144,
  }),
  voiceOut: Object.freeze({
    enabled: true,
    device: 'CABLE Input',
    volume: 1,
    maxChars: 120,
    // 回复前单独显示「听到：…」（不念出来）；固定内容只给对方看，AI 上下文本来就有。
    echoHeard: true,
    heardDisplayMs: 2000,
    // default = 设置 → 语音 的 TTS（本地/云端包）；edge = 微软 Edge 在线 TTS（免费、无密钥）
    provider: 'default',
    edgeVoice: 'zh-CN-XiaoxiaoNeural',
    edgeRate: '+0%',
    edgePitch: '+0Hz',
    edgeProxy: '',
  }),
  // 角色移动/跟随：插件只发 HTTP 请求，执行层（内存注入/视觉/其它）完全解耦。
  // 默认本机 8765 的 vrchat-follow-agent；只允许回环地址，避免变成通用 SSRF。
  move: Object.freeze({
    enabled: true,
    url: 'http://127.0.0.1:8765',
    timeoutMs: 30000,
  }),
  motion: Object.freeze({ url: '', height: 1.70 }),
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function intIn(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function boolOr(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function strIn(value, fallback, allowed) {
  const text = String(value ?? '').trim();
  return allowed.includes(text) ? text : fallback;
}

/**
 * ASR 地址收敛：只填 base（如 http://127.0.0.1:8099）时自动补默认转写端点；
 * 填完整端点则原样保留。非法值回落默认，避免把坏地址写进配置后整段保存失败。
 */
export function normalizeAsrUrl(value, fallback = DEFAULT_VRCHAT_CONFIG.asr.url) {
  const raw = value === undefined ? String(fallback ?? '') : String(value ?? '').trim();
  if (!raw) return '';
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const parsed = new URL(withScheme);
    if (!['http:', 'https:'].includes(parsed.protocol)) return fallback;
    let pathname = parsed.pathname.replace(/\/+$/, '');
    if (!pathname || pathname === '/') pathname = '/v1/audio/transcriptions';
    return `${parsed.origin}${pathname}${parsed.search}`;
  } catch {
    return fallback;
  }
}

/** 从完整转写 URL 推出 /health 地址（只认 origin）。 */
export function asrHealthUrl(transcriptionsUrl) {
  try {
    const parsed = new URL(String(transcriptionsUrl ?? ''));
    return `${parsed.origin}/health`;
  } catch {
    return '';
  }
}

/** 移动执行层只允许本机回环；换执行层只改 URL，不把插件变成 SSRF 代理。 */
export function normalizeMoveUrl(value, fallback = DEFAULT_VRCHAT_CONFIG.move.url) {
  const raw = value === undefined ? String(fallback ?? '') : String(value ?? '').trim();
  if (!raw) return fallback;
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const parsed = new URL(withScheme);
    if (!['http:', 'https:'].includes(parsed.protocol)) return fallback;
    const host = parsed.hostname.toLowerCase();
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) return fallback;
    return parsed.origin;
  } catch {
    return fallback;
  }
}

/** 配置收敛：任何脏值都只影响自己那一项，不会让整个功能起不来。 */
export function normalizeVrchatConfig(raw = {}) {
  const source = isPlainObject(raw) ? raw : {};
  const capture = isPlainObject(source.capture) ? source.capture : {};
  const hotkey = isPlainObject(source.hotkey) ? source.hotkey : {};
  const asr = isPlainObject(source.asr) ? source.asr : {};
  const ear = isPlainObject(source.ear) ? source.ear : {};
  const osc = isPlainObject(source.osc) ? source.osc : {};
  const voiceOut = isPlainObject(source.voiceOut) ? source.voiceOut : {};
  const move = isPlainObject(source.move) ? source.move : {};
  const motion = isPlainObject(source.motion) ? source.motion : {};
  const height = Number(motion.height);
  const key = String(hotkey.key ?? DEFAULT_VRCHAT_CONFIG.hotkey.key).trim().toUpperCase();
  return {
    enabled: boolOr(source.enabled, DEFAULT_VRCHAT_CONFIG.enabled),
    autoDetect: boolOr(source.autoDetect, DEFAULT_VRCHAT_CONFIG.autoDetect),
    newSessionPerProcess: boolOr(source.newSessionPerProcess, DEFAULT_VRCHAT_CONFIG.newSessionPerProcess),
    noticeInPrivateChat: boolOr(source.noticeInPrivateChat, DEFAULT_VRCHAT_CONFIG.noticeInPrivateChat),
    preset: String(source.preset ?? DEFAULT_VRCHAT_CONFIG.preset).trim().slice(0, 40) || DEFAULT_VRCHAT_CONFIG.preset,
    workspaceTitle: String(source.workspaceTitle ?? DEFAULT_VRCHAT_CONFIG.workspaceTitle).trim().slice(0, 60) || DEFAULT_VRCHAT_CONFIG.workspaceTitle,
    replyMaxChars: intIn(source.replyMaxChars, DEFAULT_VRCHAT_CONFIG.replyMaxChars, 20, 600),
    capture: {
      target: strIn(capture.target, DEFAULT_VRCHAT_CONFIG.capture.target, ['vrchat', 'screen']),
      requireForeground: boolOr(capture.requireForeground, DEFAULT_VRCHAT_CONFIG.capture.requireForeground),
      maxWidth: intIn(capture.maxWidth, DEFAULT_VRCHAT_CONFIG.capture.maxWidth, 320, 3840),
      format: strIn(capture.format, DEFAULT_VRCHAT_CONFIG.capture.format, ['jpeg', 'png']),
      quality: intIn(capture.quality, DEFAULT_VRCHAT_CONFIG.capture.quality, 30, 95),
      timeoutMs: intIn(capture.timeoutMs, DEFAULT_VRCHAT_CONFIG.capture.timeoutMs, 3000, 120000),
    },
    hotkey: {
      enabled: boolOr(hotkey.enabled, DEFAULT_VRCHAT_CONFIG.hotkey.enabled),
      // 只支持单个字母/数字：监视脚本把字符直接转成虚拟键码，别在这里放开功能键。
      key: /^[A-Z0-9]$/.test(key) ? key : DEFAULT_VRCHAT_CONFIG.hotkey.key,
      minGapMs: intIn(hotkey.minGapMs, DEFAULT_VRCHAT_CONFIG.hotkey.minGapMs, 300, 10000),
    },
    asr: {
      enabled: boolOr(asr.enabled, DEFAULT_VRCHAT_CONFIG.asr.enabled),
      url: normalizeAsrUrl(asr.url, DEFAULT_VRCHAT_CONFIG.asr.url),
      requestFormat: asr.requestFormat === 'multipart' ? 'multipart' : DEFAULT_VRCHAT_CONFIG.asr.requestFormat,
      timeoutMs: intIn(asr.timeoutMs, DEFAULT_VRCHAT_CONFIG.asr.timeoutMs, 5000, 600000),
      autoScreenshot: boolOr(asr.autoScreenshot, DEFAULT_VRCHAT_CONFIG.asr.autoScreenshot),
      diarization: boolOr(asr.diarization, DEFAULT_VRCHAT_CONFIG.asr.diarization),
    },
    ear: {
      enabled: boolOr(ear.enabled, DEFAULT_VRCHAT_CONFIG.ear.enabled),
      device: String(ear.device ?? '').trim().slice(0, 24),
      thresholdDb: intIn(ear.thresholdDb, DEFAULT_VRCHAT_CONFIG.ear.thresholdDb, -80, -10),
      silenceMs: intIn(ear.silenceMs, DEFAULT_VRCHAT_CONFIG.ear.silenceMs, 200, 5000),
      minSpeechMs: intIn(ear.minSpeechMs, DEFAULT_VRCHAT_CONFIG.ear.minSpeechMs, 2000, 5000),
      maxSegmentMs: intIn(ear.maxSegmentMs, DEFAULT_VRCHAT_CONFIG.ear.maxSegmentMs, 1000, 60000),
      python: String(ear.python ?? '').trim().slice(0, 260),
    },
    osc: {
      enabled: boolOr(osc.enabled, DEFAULT_VRCHAT_CONFIG.osc.enabled),
      host: String(osc.host ?? DEFAULT_VRCHAT_CONFIG.osc.host).trim().slice(0, 120) || DEFAULT_VRCHAT_CONFIG.osc.host,
      port: intIn(osc.port, DEFAULT_VRCHAT_CONFIG.osc.port, 1, 65535),
      maxChars: intIn(osc.maxChars, DEFAULT_VRCHAT_CONFIG.osc.maxChars, 20, 144),
    },
    voiceOut: {
      enabled: boolOr(voiceOut.enabled, DEFAULT_VRCHAT_CONFIG.voiceOut.enabled),
      device: String(voiceOut.device ?? DEFAULT_VRCHAT_CONFIG.voiceOut.device).trim().slice(0, 120) || DEFAULT_VRCHAT_CONFIG.voiceOut.device,
      volume: Number.isFinite(Number(voiceOut.volume)) ? Math.min(2, Math.max(0.1, Number(voiceOut.volume))) : DEFAULT_VRCHAT_CONFIG.voiceOut.volume,
      maxChars: intIn(voiceOut.maxChars, DEFAULT_VRCHAT_CONFIG.voiceOut.maxChars, 20, 300),
      echoHeard: boolOr(voiceOut.echoHeard, DEFAULT_VRCHAT_CONFIG.voiceOut.echoHeard),
      heardDisplayMs: intIn(voiceOut.heardDisplayMs, DEFAULT_VRCHAT_CONFIG.voiceOut.heardDisplayMs, 0, 5000),
      provider: strIn(voiceOut.provider, DEFAULT_VRCHAT_CONFIG.voiceOut.provider, ['default', 'edge']),
      edgeVoice: String(voiceOut.edgeVoice ?? DEFAULT_VRCHAT_CONFIG.voiceOut.edgeVoice).trim().slice(0, 80) || DEFAULT_VRCHAT_CONFIG.voiceOut.edgeVoice,
      edgeRate: String(voiceOut.edgeRate ?? DEFAULT_VRCHAT_CONFIG.voiceOut.edgeRate).trim().slice(0, 12) || DEFAULT_VRCHAT_CONFIG.voiceOut.edgeRate,
      edgePitch: String(voiceOut.edgePitch ?? DEFAULT_VRCHAT_CONFIG.voiceOut.edgePitch).trim().slice(0, 12) || DEFAULT_VRCHAT_CONFIG.voiceOut.edgePitch,
      edgeProxy: String(voiceOut.edgeProxy ?? '').trim().slice(0, 200),
    },
    move: {
      enabled: boolOr(move.enabled, DEFAULT_VRCHAT_CONFIG.move.enabled),
      url: normalizeMoveUrl(move.url, DEFAULT_VRCHAT_CONFIG.move.url),
      timeoutMs: intIn(move.timeoutMs, DEFAULT_VRCHAT_CONFIG.move.timeoutMs, 3000, 120000),
    },
    motion: {
      url: typeof motion.url === 'string' ? motion.url.trim() : DEFAULT_VRCHAT_CONFIG.motion.url,
      height: height >= 1 && height <= 2.5 ? height : DEFAULT_VRCHAT_CONFIG.motion.height,
    },
  };
}

/**
 * 解析监视脚本的一行 JSON。
 * 脚本自己保证一行一个对象；这里仍然做白名单，避免坏行/半行把服务状态带歪。
 * @returns {null | {type:string, pid?:number, hwnd?:number, foreground?:boolean, key?:string, event?:string, version?:number}}
 */
export function parseVrchatEventLine(line) {
  const text = String(line ?? '').trim();
  if (!text.startsWith('{') || text.length > 4096) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(value) || !VRCHAT_EVENT_TYPES.includes(value.type)) return null;
  if (value.type === 'hello') return { type: 'hello', version: intIn(value.version, 1, 0, 100) };
  if (value.type === 'bye') return { type: 'bye' };
  if (value.type === 'error') {
    return {
      type: 'error',
      code: String(value.code ?? 'vrchat.watcher-error').trim().slice(0, 80) || 'vrchat.watcher-error',
      error: String(value.error ?? value.message ?? '监视器错误').trim().slice(0, 300),
    };
  }
  const pid = intIn(value.pid, 0, 0, 2 ** 31 - 1);
  if (!pid) return null;
  if (value.type === 'process') {
    const event = value.event === 'start' || value.event === 'exit' ? value.event : '';
    if (!event) return null;
    const hwnd = intIn(value.hwnd, 0, 0, Number.MAX_SAFE_INTEGER);
    return { type: 'process', event, pid, hwnd };
  }
  if (value.type === 'foreground') {
    return { type: 'foreground', pid, foreground: value.foreground === true };
  }
  if (value.type === 'hotkey') {
    const key = String(value.key ?? '').trim().toUpperCase();
    if (!/^[A-Z0-9]$/.test(key)) return null;
    return { type: 'hotkey', pid, key };
  }
  return null;
}

/**
 * VRChat 进程状态机：只认「pid 变化 = 新进程」，重复的 start 不会重复开对话。
 * 输入来自脚本事件；输出给服务层决定要不要建新会话。
 */
export function createVrchatProcessTracker({ now = () => Date.now() } = {}) {
  const state = {
    active: false,
    pid: 0,
    hwnd: 0,
    foreground: false,
    startedAt: 0,
    lastEventAt: 0,
  };

  function snapshot() {
    return { ...state };
  }

  /**
   * @returns {{kind:string, pid?:number, previousPid?:number, foreground?:boolean, key?:string, at:number}}
   */
  function feed(event) {
    const at = now();
    const parsed = event?.type ? event : null;
    if (!parsed) return { kind: 'ignored', at };
    state.lastEventAt = at;
    if (parsed.type === 'hello') return { kind: 'hello', at };
    if (parsed.type === 'error') return { kind: 'error', code: parsed.code, error: parsed.error, at };
    if (parsed.type === 'bye') return { kind: 'bye', at };

    if (parsed.type === 'process') {
      if (parsed.event === 'exit') {
        if (state.pid && parsed.pid === state.pid) {
          const previousPid = state.pid;
          state.active = false;
          state.pid = 0;
          state.hwnd = 0;
          state.foreground = false;
          state.startedAt = 0;
          return { kind: 'exit', pid: previousPid, at };
        }
        return { kind: 'ignored', at };
      }
      // start
      if (parsed.pid === state.pid && state.active) {
        // 同一个进程重复上报（脚本重启 / 两次轮询撞车）：不是新进程。
        if (parsed.hwnd) state.hwnd = parsed.hwnd;
        return { kind: 'seen', pid: parsed.pid, at };
      }
      const previousPid = state.pid || 0;
      state.active = true;
      state.pid = parsed.pid;
      state.hwnd = parsed.hwnd || 0;
      state.foreground = false;
      state.startedAt = at;
      return { kind: previousPid ? 'switch' : 'start', pid: parsed.pid, previousPid, at };
    }

    if (parsed.type === 'foreground') {
      if (!state.active || parsed.pid !== state.pid) return { kind: 'ignored', at };
      const changed = state.foreground !== parsed.foreground;
      state.foreground = parsed.foreground;
      return { kind: changed ? 'foreground' : 'seen', pid: state.pid, foreground: state.foreground, at };
    }

    if (parsed.type === 'hotkey') {
      if (!state.active || parsed.pid !== state.pid) return { kind: 'ignored', at };
      return { kind: 'hotkey', pid: state.pid, key: parsed.key, at };
    }

    return { kind: 'ignored', at };
  }

  return { feed, snapshot };
}

/** 只有服务进程刚写过状态、且没有崩掉，才让 bridge 认为“主人现在在 VRChat”。 */
export function isVrchatStateFresh(state, now = Date.now(), staleMs = 15000) {
  if (!isPlainObject(state) || state.active !== true) return false;
  const at = Number(state.heartbeatAt ?? state.updatedAtMs ?? 0);
  if (!at) return false;
  return now - at >= -5000 && now - at <= staleMs;
}

function clip(text, max) {
  const value = String(text ?? '').trim();
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(1, max - 1))}…`;
}

function localTimeText(now = Date.now()) {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const VRCHAT_REASON_TEXT = Object.freeze({
  'process-start': '你刚刚进入这个 VRChat 世界（游戏进程是新启动的）。如果游戏在前台，先看一眼周围再自然地说一句；不在前台就先打招呼，不要假装看到。',
  'service-attach': '你刚刚接入这个正在运行的 VRChat 世界。如果游戏在前台，先看一眼周围再自然地说一句；不在前台就先打招呼，不要假装看到。',
  hotkey: '主人刚在 VRChat 里按下了 {key}，想把眼前的画面给你看。',
  voice: '主人在 VRChat 里说话，语音识别刚刚完成。',
  'user-text': '主人在 VRChat 里对你说话。',
  'tool-followup': '你刚才看过画面，继续这一轮。',
  'reply-retry': '这一轮没有拿到画面，主人还在等你。',
});

/**
 * 每轮都注入的现场提示。必须短、必须说清“你能看到什么、看不到什么”，
 * 否则模型会把“游戏画面”说成“桌面/摄像头”。
 */
export function buildVrchatSceneBlock({
  pid = 0,
  foreground = false,
  windowWidth = 0,
  windowHeight = 0,
  reason = 'user-text',
  key = 'P',
  now = Date.now(),
  replyMaxChars = DEFAULT_VRCHAT_CONFIG.replyMaxChars,
} = {}) {
  const lines = [];
  lines.push('【VRChat 现场｜这一轮有效】');
  lines.push(`- 你现在在 VRChat 里：一个 VR 世界，不是 QQ，也不是本地终端。现在是 ${localTimeText(now)}。`);
  lines.push(`- 游戏进程 PID ${pid || '未知'}${windowWidth > 0 ? `，窗口 ${windowWidth}×${windowHeight}` : ''}；游戏窗口${foreground ? '正在前台' : '现在不在前台（在后台）'}。`);
  lines.push('- 你的眼睛只有一个：mcp__vrchat__vrchat_observe 会截一张 VRChat 画面给你。想看就调用它，不要凭想象描述周围。');
  if (!foreground) {
    lines.push('- 现在游戏不在前台：截图会失败（vrchat.not-foreground）。不要硬试；可以先说话，或请主人切回游戏。');
  }
  lines.push('- 你只能看到 VRChat 的游戏窗口；看不到桌面、浏览器、其它程序，也看不到主人本人。不要假装看到这些。');
  lines.push('- 主人按下 P 时，画面会直接以图片形式送进对话：那张图就是他想让你看的东西，先认真看再回应。');
  const template = VRCHAT_REASON_TEXT[reason] ?? VRCHAT_REASON_TEXT['user-text'];
  lines.push(`- 这一轮：${template.replace('{key}', key)}`);
  lines.push(`- 回复会送到主人那边（以后会走 chatbox / 语音）：口语、简短（不超过 ${replyMaxChars} 字），不要 Markdown、不要列清单、不要写动作旁白。`);
  return lines.join('\n');
}

/**
 * 新会话第一条：人格卡 + 记忆 + 惦记的事。后续轮次不再重复，省 token。
 * 传进来的内容由调用方负责读取；这里只做裁剪和排版。
 */
export function buildVrchatFirstTurnBlock({
  roleName = '',
  persona = '',
  memory = '',
  purpose = '',
  now = Date.now(),
} = {}) {
  const name = clip(roleName, 40) || '这个角色';
  const lines = [];
  lines.push(`【你在这个世界里是谁｜${localTimeText(now)}】`);
  lines.push(`你是「${name}」，现在以这个身份待在 VRChat 里。下面是你的设定和记忆；它们就是你自己，不要当成别人的资料。`);
  lines.push('这些是私事：VRChat 里可能有别人，除非主人主动提起，不要把这些细节说给旁人听。');
  if (persona) {
    lines.push('');
    lines.push('【人格卡（按它说话，不要复述它）】');
    lines.push(clip(persona, 4200));
  }
  if (memory) {
    lines.push('');
    lines.push('【记忆卡（越早的事越模糊，别把模糊的事说得很确定）】');
    lines.push(clip(memory, 2600));
  }
  if (purpose) {
    lines.push('');
    lines.push('【你最近心里惦记的事（背景，不主动解释）】');
    lines.push(clip(purpose, 800));
  }
  return lines.join('\n');
}

/**
 * 跨平台提示：只给主人私聊用（群聊注入 = 把主人的私人行踪告诉群友）。
 * 返回空串时调用方原样放行 prompt。
 */
export function buildVrchatCrossPlatformNotice(state, { now = Date.now() } = {}) {
  if (!isVrchatStateFresh(state, now)) return '';
  const pid = Number(state.pid) || 0;
  const foreground = state.foreground === true;
  return `【VRChat】主人现在开着 VRChat（进程 ${pid || '未知'}${foreground ? '，正在前台' : ''}）。你可能同时出现在 QQ 和 VRChat 两个场景里；如果主人提到“看/这里/那边/画面”，先分清他说的是哪个场景，不确定就问一句。`;
}

/** 从 DSH 的 assistant/message 事件里抽出可发送的正文（忽略纯工具调用）。 */
export function extractAssistantText(message) {
  if (!message) return '';
  const content = Array.isArray(message.content) ? message.content : [];
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    }
  }
  if (!parts.length && typeof message.text === 'string' && message.text.trim()) {
    parts.push(message.text.trim());
  }
  return parts.join('\n').trim();
}

/** 文件必须落在指定目录里；防止脚本/接口返回任意路径被当成截图读出来。 */
export function isPathInside(parent, child) {
  try {
    const same = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
    const base = same(path.resolve(String(parent ?? '')));
    const target = same(path.resolve(String(child ?? '')));
    if (!base || !target) return false;
    const relative = path.relative(base, target);
    if (!relative) return true;
    return !relative.startsWith('..') && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

/** 热键同一秒连按/按住不放时的节流判据（服务层保存 lastHotkeyAt）。 */
export function shouldAcceptHotkey(lastAt, now, minGapMs = DEFAULT_VRCHAT_CONFIG.hotkey.minGapMs) {
  const previous = Number(lastAt) || 0;
  const gap = Math.max(300, Number(minGapMs) || 1500);
  return !previous || now - previous >= gap;
}

/**
 * 「听到：…」播报要等上一段 TTS 结束；如果 TTS 结束时间未知，就按上一条消息 +2s 兜底。
 * 返回 0 表示不用等。
 */
export function computeHeardDelay({ now = Date.now(), ttsBusyUntil = 0, lastChatboxAt = 0, fallbackMs = 2000, maxWaitMs = 15000 } = {}) {
  const nowMs = Number(now) || Date.now();
  const busy = Number(ttsBusyUntil) || 0;
  if (busy > nowMs) return Math.min(maxWaitMs, Math.max(0, busy - nowMs));
  const last = Number(lastChatboxAt) || 0;
  const fallback = Math.max(0, Number(fallbackMs) || 2000);
  if (last && nowMs - last < fallback) return Math.min(maxWaitMs, fallback - (nowMs - last));
  return 0;
}

/** 给 /status 用的稳定摘要（不暴露脚本内部细节，但失败能看见）。 */
export function summarizeVrchatStatus({ config, state, watcher, ear, voice, sessionId, lastError, outbox }) {
  const cfg = normalizeVrchatConfig(config);
  return {
    ok: true,
    enabled: cfg.enabled,
    active: state?.active === true,
    pid: Number(state?.pid) || 0,
    hwnd: Number(state?.hwnd) || 0,
    foreground: state?.foreground === true,
    sessionId: String(sessionId || ''),
    preset: cfg.preset,
    watcher: {
      running: watcher?.running === true,
      restarts: Number(watcher?.restarts) || 0,
      lastError: String(watcher?.lastError || ''),
      startedAt: watcher?.startedAt || '',
    },
    ear: {
      enabled: cfg.ear.enabled,
      running: ear?.running === true,
      device: String(ear?.device || ''),
      index: Number(ear?.index) || 0,
      segments: Number(ear?.segments) || 0,
      restarts: Number(ear?.restarts) || 0,
      lastError: String(ear?.lastError || ''),
      startedAt: ear?.startedAt || '',
    },
    asr: { enabled: cfg.asr.enabled, url: cfg.asr.url, diarization: cfg.asr.diarization },
    move: { enabled: cfg.move.enabled, url: cfg.move.url },
    osc: { enabled: cfg.osc.enabled, host: cfg.osc.host, port: cfg.osc.port },
    voiceOut: {
      enabled: cfg.voiceOut.enabled,
      device: cfg.voiceOut.device,
      provider: cfg.voiceOut.provider,
      edgeVoice: cfg.voiceOut.edgeVoice,
      echoHeard: cfg.voiceOut.echoHeard,
      heardDisplayMs: cfg.voiceOut.heardDisplayMs,
      lastError: String(voice?.lastError || ''),
      lastAt: voice?.lastAt || '',
      lastDevice: String(voice?.lastDevice || ''),
      lastMs: Number(voice?.lastMs) || 0,
    },
    hotkey: { enabled: cfg.hotkey.enabled, key: cfg.hotkey.key },
    capture: { ...cfg.capture },
    lastError: String(lastError || ''),
    replies: Number(outbox?.count) || 0,
    updatedAt: new Date().toISOString(),
  };
}
