/**
 * SurfCore · VRChat 接入（第一步：看见世界）
 *
 * 职责：
 *   1. 常驻监视 VRChat 进程 / 前台状态 / P 热键（一个 PowerShell 子进程，见 runtime/vrchat-watch.ps1）；
 *   2. 每检测到一个新的 VRChat 进程 → 建一条**新的 DSH 会话**（agent preset = vrchat），
 *      旧会话取消在途回合但不删除（用户仍能在 DSH 里回看）；
 *   3. 每轮提示词都带【VRChat 现场】：模型知道自己在一个 VR 世界里、能看到什么、看不到什么；
 *   4. 截图（runtime/vrchat-capture.ps1）既给 MCP 工具 vrchat_observe 用，也给 P 热键用；
 *   5. 用本地令牌接口把“AI 的回复 / 状态 / 截图”交给仓库外的 VRChat 注入器（以后接语音/OSCAR）。
 *
 * 为什么新会话由插件建、而不是走 QQ 桥接：
 *   · QQ 桥接的会话 key 是 group:/private:，preset/白名单/发送审计都绑在 QQ 上；
 *   · VRChat 是「主人一个人」的场景，需要另一套 preset（无本地工具、只允许 vrchat/web 工具）；
 *   · 插件本来就有 ctx.sessionController（B站生物钟就这么用），不必让 QQ 进程承担 VRChat 生命周期。
 *
 * 失败可见（AGENTS.md §1.7）：
 *   · 所有对外结果都是 {ok:false, code, error, hint}；
 *   · 截图失败会在下一轮提示词里如实告诉模型（模型能向主人说明），同时写 state.lastError；
 *   · watcher 崩溃会按退避重启，状态里能看到 restarts / lastError。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  normalizeAsrResult,
  buildAsrContextBlock,
  pcm16ToWav,
} from '../../../src/vrchat-asr.js';
import {
  DEFAULT_VRCHAT_CONFIG,
  normalizeVrchatConfig,
  parseVrchatEventLine,
  createVrchatProcessTracker,
  buildVrchatSceneBlock,
  buildVrchatFirstTurnBlock,
  extractAssistantText,
  isPathInside,
  shouldAcceptHotkey,
  summarizeVrchatStatus,
  asrHealthUrl,
  computeHeardDelay,
} from '../../../src/vrchat-scene.js';
import { readUnified, writeJsonAtomic } from './store.js';
import { resolvePersonaFile } from './persona.js';
import { memoryCardPromptBlock } from './memory-card.js';
import { readCurrentCharacter, readPersonaLayerText } from '../../../src/character-persona.js';
import { buildPersonaIdentity, personaNameFromCard } from '../../../src/persona-identity.js';
import { synthesizeToFile } from '../../../src/voice-tts.js';
import { synthesizeEdgeToFile } from '../../../src/edge-tts.js';
import { buildChatboxMessage, buildTypingMessage, encodeOscMessage } from '../../../src/vrchat-osc.js';
import { createVrchatMotion } from '../../../src/vrchat-motion.js';
import { isolateVrchatWorkspace } from './vrchat-workspace.js';
import { PLUGIN_ROOT } from './paths.js';

const RUNTIME_DIR = path.join(PLUGIN_ROOT, 'runtime');
const WATCH_SCRIPT = path.join(RUNTIME_DIR, 'vrchat-watch.ps1');
const CAPTURE_SCRIPT = path.join(RUNTIME_DIR, 'vrchat-capture.ps1');
const EAR_SCRIPT = path.join(RUNTIME_DIR, 'vrchat-ear.py');
const VOICE_SCRIPT = path.join(RUNTIME_DIR, 'vrchat-voice.py');
const API_PREFIX = '/dsh-surfcore/vrchat-api';
const HOST_FILE_VERSION = 1;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_SHOTS = 200;
const OUTBOX_LIMIT = 200;
const OUTBOX_FILE_LIMIT = 2 * 1024 * 1024;
const ONE_SECOND = 1000;

const SYSTEM_ROOT = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
const POWERSHELL = (() => {
  const candidate = path.join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    if (fs.existsSync(candidate)) return candidate;
  } catch {}
  return 'powershell.exe';
})();

function codedError(code, message, hint = '', extra = {}) {
  const error = new Error(message);
  error.code = String(code || 'vrchat.failed');
  error.hint = String(hint || '');
  Object.assign(error, extra);
  return error;
}

function textFile(file, fallback = '') {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { return fallback; }
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function clip(text, max) {
  const value = String(text ?? '').trim();
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(1, max - 1))}…`;
}

function safeId(value, fallback = 'default') {
  const text = String(value ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
  return text.slice(0, 40) || fallback;
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * @param {object} opts
 * @param {object} opts.ctx                 Cordis host context
 * @param {string} opts.stateDir            ~/.dsh/surfcore
 * @param {() => string} opts.currentDshUrl DSH 当前 Web 地址（写 host.json 用）
 * @param {(msg:string,...args:any[])=>void} [opts.pluginLog]
 * @param {string} [opts.version]
 */
export function createVrchatService({ ctx, stateDir, currentDshUrl = () => '', pluginLog = () => {}, version = '' } = {}) {
  const root = path.join(stateDir, 'vrchat');
  const shotsDir = path.join(root, 'shots');
  const agentsDir = path.join(root, 'agents');
  const stateFile = path.join(root, 'state.json');
  const hostFile = path.join(root, 'host.json');
  const tokenFile = path.join(root, 'host-token');
  const outboxFile = path.join(root, 'outbox.jsonl');

  let config = normalizeVrchatConfig(readUnified().config?.vrchat);
  // 设置页保存的是 unified config；VRChat 段里除 enabled/autoDetect 外的参数
  // 允许在运行中热生效（截图/热键节流/回复长度）。每 5 秒最多读一次盘。
  let lastConfigReadAt = 0;
  const tracker = createVrchatProcessTracker();
  const motion = createVrchatMotion({
    getConfig: reloadConfig,
    getPid: () => tracker.snapshot().pid,
    pythonExe,
    playerPath: path.join(RUNTIME_DIR, 'vrchat-motion', 'play.py'),
  });
  let state = {
    version: 1,
    active: false,
    pid: 0,
    hwnd: 0,
    foreground: false,
    sessionId: '',
    reason: '',
    startedAt: '',
    lastError: '',
    heartbeatAt: 0,
    updatedAt: '',
    updatedAtMs: 0,
  };

  let watcher = { running: false, restarts: 0, lastError: '', startedAt: '', lastExitCode: null };
  let watcherChild = null;
  let restartTimer = null;
  let restartDelay = ONE_SECOND;
  // “耳朵”：Python pyaudiowpatch 子进程（WASAPI loopback + VAD）。
  const earVendor = path.join(root, 'ear-vendor');
  let ear = { running: false, device: '', index: 0, segments: 0, lastError: '', startedAt: '', restarts: 0 };
  let earChild = null;
  let earRestartTimer = null;
  let earRestartDelay = ONE_SECOND;
  let earStderr = '';
  const voiceDir = path.join(root, 'voice');
  let voiceState = { lastError: '', lastAt: '', lastDevice: '', lastMs: 0 };
  // 最近一条 ASR 文本：AI 思考慢，回复前单独显示「听到：…」。
  let pendingHeard = null;
  let ttsBusyUntil = 0;
  let lastVoiceJob = Promise.resolve();
  let lastChatboxAt = 0;
  let heartbeatTimer = null;
  let hostTimer = null;
  let disposed = false;
  let started = false;

  let sessionId = '';
  let sessionPid = 0;
  let sessionCharacterId = '';
  let sessionPromise = null;
  let workspaceId = '';
  let promptChain = Promise.resolve();
  let requestSeq = 0;
  let lastHotkeyAt = 0;
  let lastError = '';
  let shotCount = 0;
  let hostSeq = 0;

  const pendingReplies = new Map(); // turn -> { text, at }
  const outbox = [];
  const disposers = [];
  let outboxSeq = 0;
  const waiters = new Set();

  // ── 基础 ────────────────────────────────────────────────────────────────
  function ensureDirs() {
    for (const dir of [root, shotsDir, agentsDir]) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    }
  }

  function token() {
    try {
      const existing = textFile(tokenFile);
      if (/^[a-f0-9]{32,96}$/.test(existing)) return existing;
    } catch {}
    ensureDirs();
    const next = crypto.randomBytes(24).toString('hex');
    try {
      fs.writeFileSync(tokenFile, next, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(tokenFile, 0o600); } catch {}
    } catch (error) {
      pluginLog('[vrchat] 写 host-token 失败：', String(error?.message ?? error));
    }
    return next;
  }

  function tokenMatches(candidate) {
    const expected = token();
    if (!expected) return false;
    const given = String(candidate ?? '');
    if (!given || given.length !== expected.length) return false;
    try { return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected)); } catch { return false; }
  }

  function setState(patch = {}) {
    const at = Date.now();
    state = {
      ...state,
      ...patch,
      version: 1,
      heartbeatAt: at,
      updatedAt: new Date(at).toISOString(),
      updatedAtMs: at,
    };
    try { writeJsonAtomic(stateFile, state); } catch (error) {
      pluginLog('[vrchat] 写 state.json 失败：', String(error?.message ?? error));
    }
    return state;
  }

  function hostPayload() {
    hostSeq += 1;
    return {
      version: HOST_FILE_VERSION,
      baseUrl: String(currentDshUrl() || '').replace(/\/+$/, ''),
      token: token(),
      api: API_PREFIX,
      sessionId,
      pid: state.pid || 0,
      active: state.active === true,
      pluginVersion: String(version || ''),
      seq: hostSeq,
      updatedAt: nowIso(),
    };
  }

  function writeHostFile() {
    ensureDirs();
    try {
      const tmp = `${hostFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(hostPayload(), null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, hostFile);
      try { fs.chmodSync(hostFile, 0o600); } catch {}
    } catch (error) {
      pluginLog('[vrchat] 写 host.json 失败：', String(error?.message ?? error));
    }
  }

  function readHostFile() {
    return readJson(hostFile, null);
  }

  // ── 配置 / 角色 / 记忆 ──────────────────────────────────────────────────
  function reloadConfig() {
    config = normalizeVrchatConfig(readUnified().config?.vrchat);
    lastConfigReadAt = Date.now();
    return config;
  }

  /** 热路径：最多每 5 秒重读一次，避免每张截图/每次按键都读盘。 */
  function maybeReloadConfig() {
    if (Date.now() - lastConfigReadAt < 5000) return config;
    try { return reloadConfig(); } catch { return config; }
  }

  function ownerInfo() {
    const unified = readUnified().config ?? {};
    const admin = unified.admin ?? {};
    const name = String(admin.displayName || '').trim() || '主人';
    return { name };
  }

  function roleInfo() {
    let cur = null;
    try { cur = readCurrentCharacter(); } catch {}
    let personaFile = '';
    try { personaFile = resolvePersonaFile() || ''; } catch {}
    const unified = readUnified().config ?? {};
    const split = unified?.persona?.mode === 'split';
    const core = personaFile ? textFile(personaFile) : '';
    const full = split ? core : (readPersonaLayerText('full') || core);
    const persona = composeForVrchat({ full, split, name: cur?.name || '', owner: ownerInfo().name });
    let name = String(cur?.name || '').trim();
    if (!name) {
      const heading = persona.match(/^#\s*([^\n#]{1,40})/m);
      name = heading ? heading[1].trim() : '小肥鱼';
    }
    return { id: cur?.id || '', name, persona, hasPersona: Boolean(persona) };
  }

  function composeForVrchat({ full, split, name, owner }) {
    try {
      if (!full) return '';
      const identity = buildPersonaIdentity({ name: personaNameFromCard(full, name || '这个角色'), owner });
      if (!split) return full;
      return composePersonaLayers({
        core: full,
        identity,
        tone: readPersonaLayerText('tone') || '',
        daily: readPersonaLayerText('daily') || '',
        personaMode: 'tone',
        mode: 'v2',
        maxChars: 4200,
      }).text || full;
    } catch {
      return full || '';
    }
  }

  function memoryBlock() {
    try {
      const unified = readUnified().config ?? {};
      if (unified?.memoryCard?.enabled === false) return '';
      return String(memoryCardPromptBlock('qq') || '').trim();
    } catch {
      return '';
    }
  }

  function purposeBlock() {
    let cur = null;
    try { cur = readCurrentCharacter(); } catch {}
    const file = cur?.id
      ? path.join(stateDir, 'characters', cur.id, 'purpose-outreach.json')
      : path.join(stateDir, 'purpose-outreach.json');
    const value = readJson(file, null);
    if (!value || typeof value !== 'object') return '';
    const bits = [];
    const pending = (Array.isArray(value.pending) ? value.pending : []).filter((p) => p?.text).slice(-4).map((p) => clip(p.text, 80));
    if (pending.length) bits.push(`心里还惦记着：${pending.join('；')}`);
    if (value.lastPurpose) bits.push(`最近在想的：${clip(value.lastPurpose, 100)}`);
    if (value.lastEmotionText) bits.push(`最近的心情：${clip(value.lastEmotionText, 40)}`);
    return bits.join('\n');
  }

  // ── 会话 ────────────────────────────────────────────────────────────────
  function controller() {
    try { return ctx?.sessionController ?? ctx?.get?.('sessionController'); } catch { return null; }
  }

  function service(name) {
    try {
      const direct = ctx?.[name];
      if (direct) return direct;
    } catch {}
    try { return ctx?.get?.(name); } catch { return undefined; }
  }

  async function resolvePreset() {
    const servicePresets = service('agentPresets');
    if (!servicePresets) return config.preset;
    try {
      const rows = typeof servicePresets.list === 'function' ? await servicePresets.list() : null;
      const list = Array.isArray(rows) ? rows : (Array.isArray(rows?.presets) ? rows.presets : []);
      if (!list.length) return config.preset;
      return list.some((item) => String(item?.id ?? '') === config.preset) ? config.preset : '';
    } catch {
      return config.preset;
    }
  }

  async function ensureWorkspace() {
    if (workspaceId) return workspaceId;
    ensureDirs();
    try {
      if (await isolateVrchatWorkspace(agentsDir)) pluginLog('[vrchat] 已隔离会话工作区的 Git 快照范围');
    } catch (error) {
      pluginLog('[vrchat] 会话工作区 Git 隔离失败：', String(error?.message ?? error).slice(0, 240));
    }
    const wsController = service('workspaceController');
    if (!wsController?.create) return '';
    try {
      const value = await wsController.create({ path: agentsDir });
      const workspace = value?.workspace ?? value?.data?.workspace ?? value;
      const id = String(workspace?.workspaceId ?? '').trim();
      if (!id) return '';
      workspaceId = id;
      if (value?.created && typeof wsController.rename === 'function') {
        try { await wsController.rename({ workspaceId: id, title: config.workspaceTitle }); } catch {}
      }
      return id;
    } catch (error) {
      pluginLog('[vrchat] 创建工作区失败，退回专用 cwd：', String(error?.message ?? error));
      return '';
    }
  }

  async function createSessionFor(pid, reason) {
    const ctl = controller();
    if (!ctl?.create) {
      throw codedError('vrchat.session-unavailable', 'DSH 会话服务还没就绪', '等 DSH 完成加载后重试；持续出现就重启 DSH');
    }
    const preset = await resolvePreset();
    if (!preset) {
      throw codedError(
        'vrchat.preset-missing',
        `找不到 agent preset "${config.preset}"，无法在 VRChat 里开始对话`,
        '运行 node scripts/setup-dsh.mjs desktop，然后重启 DSH（新 preset 只在启动时装配）',
      );
    }
    if (sessionId) {
      const previous = sessionId;
      // 先把本地指针清掉：create 失败时不能继续把旧（已 cancel）的会话当成可用会话。
      sessionId = '';
      sessionPid = 0;
      setState({ sessionId: '' });
      try { await ctl.cancel?.({ sessionId: previous }); } catch {}
    }
    const role = roleInfo();
    sessionCharacterId = role.id || '';
    const id = `vrchat-${safeId(role.id || 'default')}-${pid}-${Date.now().toString(36)}`;
    const params = {};
    const ws = await ensureWorkspace();
    if (ws) params.workspaceId = ws;
    else params.cwd = agentsDir;
    params.agentPreset = preset;
    await ctl.create({ sessionId: id, ...params });
    sessionId = id;
    sessionPid = pid;
    pendingReplies.clear();
    setState({ sessionId: id, pid, reason, lastError: '' });
    writeHostFile();
    pluginLog(`[vrchat] 新会话 ${id}（PID ${pid}，preset ${preset}）`);
    // 第一条提示词：人格 + 记忆 + 现场；让 AI 先用眼睛看，再说第一句。
    await sendPromptNow({ reason, first: true, persona: role });
    return id;
  }

  function ensureSession(pid, reason = 'process-start') {
    if (sessionId && sessionPid === pid) return Promise.resolve(sessionId);
    if (sessionPromise) return sessionPromise;
    sessionPromise = createSessionFor(pid, reason).finally(() => { sessionPromise = null; });
    return sessionPromise;
  }

  function promptText({ reason, first, persona, text, key }) {
    const snapshot = tracker.snapshot();
    const role = persona ?? roleInfo();
    const parts = [];
    if (first) {
      parts.push(buildVrchatFirstTurnBlock({
        roleName: role.name,
        persona: role.persona,
        memory: memoryBlock(),
        purpose: purposeBlock(),
      }));
    }
    parts.push(buildVrchatSceneBlock({
      pid: snapshot.pid || state.pid || sessionPid,
      foreground: snapshot.foreground,
      windowWidth: state.windowWidth || 0,
      windowHeight: state.windowHeight || 0,
      reason,
      key: key || config.hotkey.key,
      replyMaxChars: config.replyMaxChars,
    }));
    if (text) parts.push(String(text).trim());
    return parts.filter(Boolean).join('\n\n');
  }

  /**
   * 真正把一轮送进 DSH。所有调用串行，保证“新进程欢迎语”先于热键截图。
   * @param {{reason?:string, first?:boolean, persona?:object, text?:string, image?:object, key?:string}} opts
   */
  function sendPromptNow(opts = {}) {
    const run = async () => {
      if (!sessionId) throw codedError('vrchat.no-session', '还没有 VRChat 会话', '先启动 VRChat，或调用 /attach 附着进程');
      const cfg = maybeReloadConfig();
      const ctl = controller();
      if (!ctl?.prompt) throw codedError('vrchat.session-unavailable', 'DSH 会话服务不可用', '重启 DSH 后重试');
      const snapshot = tracker.snapshot();
      const body = promptText({
        reason: opts.reason || 'user-text',
        first: opts.first === true,
        persona: opts.persona,
        text: opts.text,
        key: opts.key,
      });
      const content = [{ type: 'text', text: body }];
      if (opts.image?.base64 && opts.image?.mimeType) {
        content.push({
          type: 'image',
          mediaType: opts.image.mimeType,
          data: opts.image.base64,
          name: opts.image.name || `vrchat-${Date.now()}.${opts.image.mimeType === 'image/png' ? 'png' : 'jpg'}`,
        });
      }
      requestSeq += 1;
      const requestId = `vrchat-${Date.now()}-${requestSeq}`;
      // 坑（2026-11-08 实测 DSH 0.2.1-rc.5）：sessionController.prompt(request, signal)
      // 第一行就是 signal.throwIfAborted()；不传第二个参数会抛
      // "Cannot read properties of undefined (reading 'throwIfAborted')"，
      // 而它发生在 prompt 内部，看起来像“建会话失败”。这里显式给一个只用于准入/排队取消的信号。
      await ctl.prompt({ requestId, sessionId, mode: 'queue', content }, AbortSignal.timeout(120000));
      setState({ sessionId, pid: snapshot.pid || sessionPid, foreground: snapshot.foreground, reason: opts.reason || 'user-text', lastError: '' });
      return { ok: true, sessionId, requestId };
    };
    promptChain = promptChain.then(run, run);
    return promptChain;
  }

  function sessionEvent(session, event) {
    if (!sessionId || !session || session.id !== sessionId) return;
    const type = event?.type;
    if (type === 'assistant/message') {
      const text = extractAssistantText(event?.data?.message);
      const turn = Number(event?.data?.turn) || 0;
      if (text) pendingReplies.set(turn, { text: clip(text, 2000), at: Date.now() });
      return;
    }
    if (type === 'turn/end') {
      const turn = Number(event?.data?.turn) || 0;
      const pending = pendingReplies.get(turn);
      pendingReplies.delete(turn);
      if (pending?.text) pushReply(pending.text, turn);
    }
  }

  function pushReply(text, turn) {
    outboxSeq += 1;
    const entry = { id: outboxSeq, type: 'reply', text, turn, at: Date.now(), atIso: nowIso() };
    outbox.push(entry);
    if (outbox.length > OUTBOX_LIMIT) outbox.splice(0, outbox.length - OUTBOX_LIMIT);
    try {
      ensureDirs();
      fs.appendFileSync(outboxFile, `${JSON.stringify(entry)}\n`, 'utf8');
      const stat = fs.statSync(outboxFile);
      if (stat.size > OUTBOX_FILE_LIMIT) {
        try { fs.rmSync(`${outboxFile}.1`, { force: true }); } catch {}
        fs.renameSync(outboxFile, `${outboxFile}.1`);
      }
    } catch (error) {
      pluginLog('[vrchat] 写 outbox 失败：', String(error?.message ?? error).slice(0, 160));
    }
    for (const waiter of waiters) {
      try { waiter([entry]); } catch {}
    }
    return entry;
  }

  function eventsSince(since = 0) {
    const cursor = Number(since) || 0;
    return outbox.filter((entry) => entry.id > cursor);
  }

  function waitForEvents(since = 0, waitMs = 0) {
    const pending = eventsSince(since);
    if (pending.length || waitMs <= 0) return Promise.resolve({ events: pending, cursor: outboxSeq });
    const deadline = Date.now() + Math.max(0, Math.min(30000, Number(waitMs) || 0));
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        if (timer) clearTimeout(timer);
        waiters.delete(onEvent);
        resolve({ events: eventsSince(since), cursor: outboxSeq });
      };
      const onEvent = () => done();
      waiters.add(onEvent);
      timer = setTimeout(done, Math.max(0, deadline - Date.now()));
      timer.unref?.();
    });
  }

  // ── 截图 ────────────────────────────────────────────────────────────────
  function capture({ target, requireForeground } = {}) {
    const cfg = maybeReloadConfig();
    const cleanTarget = (target ?? cfg.capture.target) === 'screen' ? 'screen' : 'vrchat';
    const needForeground = requireForeground === undefined ? cfg.capture.requireForeground : requireForeground === true;
    ensureDirs();
    const args = [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', CAPTURE_SCRIPT,
      '-Target', cleanTarget,
      '-OutDir', shotsDir,
      '-MaxWidth', String(cfg.capture.maxWidth),
      '-Format', cfg.capture.format,
      '-Quality', String(cfg.capture.quality),
    ];
    if (needForeground && cleanTarget === 'vrchat') args.push('-RequireForeground');
    return new Promise((resolve, reject) => {
      execFile(POWERSHELL, args, {
        windowsHide: true,
        timeout: cfg.capture.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      }, (error, stdout, stderr) => {
        const line = String(stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
        let payload = null;
        try { payload = JSON.parse(line); } catch {}
        if (!payload || payload.ok !== true) {
          const code = String(payload?.code || (error?.killed ? 'vrchat.capture-timeout' : 'vrchat.capture-failed'));
          const message = String(payload?.error || stderr || error?.message || '截图失败').slice(0, 300);
          reject(codedError(code, message, captureHint(code)));
          return;
        }
        try {
          if (!isPathInside(shotsDir, payload.path)) {
            reject(codedError('vrchat.capture-outside', '截图脚本返回了工作目录之外的路径，已拒绝读取', '检查 runtime/vrchat-capture.ps1 是否被篡改'));
            return;
          }
          const bytes = fs.readFileSync(payload.path);
          if (!bytes.length) { reject(codedError('vrchat.capture-empty', '截图文件是空的', '再按一次 P；若持续出现，检查权限/杀软')); return; }
          if (bytes.length > MAX_IMAGE_BYTES) {
            reject(codedError('vrchat.capture-too-large', `截图太大（${Math.round(bytes.length / 1048576)}MB）`, '把 capture.maxWidth 调小，或格式改成 jpeg'));
            return;
          }
          shotCount += 1;
          if (shotCount % 25 === 0) pruneShots();
          resolve({
            ok: true,
            path: payload.path,
            mimeType: String(payload.mimeType || 'image/jpeg'),
            width: Number(payload.width) || 0,
            height: Number(payload.height) || 0,
            bytes: bytes.length,
            base64: bytes.toString('base64'),
            pid: Number(payload.pid) || 0,
            foreground: payload.foreground === true,
            capturedAt: String(payload.capturedAt || ''),
          });
        } catch (exception) {
          reject(codedError('vrchat.capture-read', `读截图失败：${String(exception?.message ?? exception).slice(0, 160)}`, '检查截图目录权限后重试'));
        }
      });
    });
  }

  function captureHint(code) {
    if (code === 'vrchat.not-running') return '启动 VRChat 再试；如果刚启动，等几秒让窗口出现';
    if (code === 'vrchat.not-foreground') return '先切到 VRChat 游戏窗口再截图；本功能只截游戏画面，不截桌面';
    if (code === 'vrchat.minimized') return '把 VRChat 窗口还原（不要最小化）再试';
    return '再试一次；若持续失败，查看 ~/.dsh/surfcore/plugin.log 里的 [vrchat] 日志';
  }

  function captureErrorText(error) {
    const code = String(error?.code || 'vrchat.capture-failed');
    const message = String(error?.message ?? error ?? '截图失败').slice(0, 200);
    return `${message}（${code}）`;
  }

  function pruneShots() {
    try {
      const files = fs.readdirSync(shotsDir)
        .filter((name) => /^vrchat_.*\.(jpg|png)$/i.test(name))
        .map((name) => {
          const full = path.join(shotsDir, name);
          let mtime = 0;
          try { mtime = fs.statSync(full).mtimeMs; } catch {}
          return { full, mtime };
        })
        .sort((a, b) => b.mtime - a.mtime);
      for (const item of files.slice(MAX_SHOTS)) {
        try { fs.unlinkSync(item.full); } catch {}
      }
    } catch {}
  }

  // ── 进程 / 热键 ─────────────────────────────────────────────────────────
  async function handleProcessStart(pid, kind, retried = false) {
    maybeReloadConfig();
    if (!config.enabled) {
      pluginLog('[vrchat] 检测到 VRChat 进程，但接入已关闭（vrchat.enabled=false），不建会话');
      return;
    }
    const snapshot = tracker.snapshot();
    setState({
      active: true,
      pid,
      hwnd: snapshot.hwnd || 0,
      foreground: snapshot.foreground === true,
      startedAt: nowIso(),
      reason: kind === 'switch' ? 'process-switch' : 'process-start',
      lastError: '',
    });
    // 只有游戏在跑时才听系统输出，避免把浏览器/音乐也当 VRChat 对话。
    if (config.ear.enabled) startEar(); else stopEar();
    try {
      await ensureSession(pid, kind === 'switch' ? 'process-start' : 'process-start');
    } catch (error) {
      lastError = `${String(error?.message ?? error).slice(0, 240)}${error?.hint ? `｜${error.hint}` : ''}`;
      setState({ lastError });
      const stage = sessionId ? '首轮投递失败' : '建会话失败';
      pluginLog(`[vrchat] 新进程${stage}：`, lastError);
      // DSH 刚启动时 sessionController 可能还没就绪（插件先于宿主服务装配）。
      // 只补一次 5 秒重试；preset 缺失这类终态错误不重试，等用户重装/重启。
      if (!retried && String(error?.code || '') === 'vrchat.session-unavailable') {
        const timer = setTimeout(() => {
          if (disposed) return;
          if (tracker.snapshot().pid === pid && !sessionId) void handleProcessStart(pid, kind, true);
        }, 5000);
        timer.unref?.();
      }
    }
  }

  function handleProcessExit(pid) {
    stopEar();
    setState({ active: false, pid: 0, hwnd: 0, foreground: false, sessionId, lastError: '' });
    if (sessionId) {
      try { void controller()?.cancel?.({ sessionId }); } catch {}
    }
    sessionPid = 0;
    pendingReplies.clear();
    pluginLog(`[vrchat] VRChat 已退出（PID ${pid}）；会话 ${sessionId || '（无）'} 保留可回看`);
  }

  async function handleHotkey(key = config.hotkey.key) {
    maybeReloadConfig();
    if (!config.enabled) return disabledResult();
    const pressedAt = Date.now();
    if (!shouldAcceptHotkey(lastHotkeyAt, pressedAt, config.hotkey.minGapMs)) return { ok: true, skipped: 'throttled' };
    lastHotkeyAt = pressedAt;
    const snapshot = tracker.snapshot();
    if (!snapshot.active) return { ok: false, code: 'vrchat.not-running', error: 'VRChat 没在运行', hint: '启动游戏后再按 P' };
    try {
      if (!sessionId || sessionPid !== snapshot.pid) {
        await ensureSession(snapshot.pid, 'hotkey');
      }
      const shot = await capture({ target: 'vrchat', requireForeground: true });
      await sendPromptNow({
        reason: 'hotkey',
        key,
        text: `主人刚才在 VRChat 里按下了 ${key}，把眼前的画面截给你。先说你看到了什么，再自然接一句。`,
        image: shot,
      });
      return { ok: true, sessionId, shot: { width: shot.width, height: shot.height, bytes: shot.bytes } };
    } catch (error) {
      const code = String(error?.code || 'vrchat.hotkey-failed');
      const message = String(error?.message ?? error ?? '按 P 截图失败').slice(0, 240);
      lastError = `${message}${error?.hint ? `｜${error.hint}` : ''}`;
      setState({ lastError });
      pluginLog('[vrchat] P 截图/投递失败：', lastError);
      // 让模型知道这次没看到画面（而不是凭空编），同时把失败说给主人听。
      try {
        await sendPromptNow({
          reason: 'reply-retry',
          text: `主人按了 ${key}，但这次没有拿到画面：${captureErrorText(error)}。不要编造画面；可以调用 mcp__vrchat__vrchat_observe 再试一次，还失败就如实说没看到。`,
        });
      } catch {}
      return { ok: false, code, error: message, hint: String(error?.hint || captureHint(code)) };
    }
  }

  // ── watcher ─────────────────────────────────────────────────────────────
  function handleWatcherLine(line) {
    const event = parseVrchatEventLine(line);
    if (!event) return;
    const result = tracker.feed(event);
    if (result.kind === 'hello') {
      pluginLog(`[vrchat] 监视器就绪（热键 ${config.hotkey.key}）`);
      return;
    }
    if (result.kind === 'error') {
      lastError = `${result.error || '监视器错误'}（${result.code || 'vrchat.watcher-error'}）`;
      setState({ lastError });
      pluginLog('[vrchat] 监视器报告：', lastError);
      return;
    }
    if (result.kind === 'start' || result.kind === 'switch') {
      void handleProcessStart(result.pid, result.kind);
      return;
    }
    if (result.kind === 'exit') {
      handleProcessExit(result.pid);
      return;
    }
    if (result.kind === 'foreground') {
      setState({ foreground: result.foreground === true, active: true, pid: result.pid });
      return;
    }
    if (result.kind === 'hotkey') {
      void handleHotkey(result.key);
    }
  }

  function scheduleWatcherRestart(reason) {
    if (disposed || restartTimer) return;
    watcher.restarts += 1;
    watcher.lastError = String(reason || '').slice(0, 240);
    const delay = restartDelay;
    restartDelay = Math.min(30000, Math.max(1000, restartDelay * 2));
    pluginLog(`[vrchat] 监视器退出（${watcher.lastError || '未知原因'}），${Math.round(delay / 1000)}s 后重启（第 ${watcher.restarts} 次）`);
    setState({ lastError: `监视器退出：${watcher.lastError || '未知原因'}` });
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (!disposed) startWatcher();
    }, delay);
    restartTimer.unref?.();
  }

  function startWatcher() {
    if (disposed) return;
    if (process.platform !== 'win32') {
      watcher = { ...watcher, running: false, lastError: '仅支持 Windows' };
      setState({ lastError: 'VRChat 接入仅支持 Windows' });
      return;
    }
    if (!fs.existsSync(WATCH_SCRIPT)) {
      watcher = { ...watcher, running: false, lastError: `缺少监视脚本 ${WATCH_SCRIPT}` };
      setState({ lastError: watcher.lastError });
      pluginLog('[vrchat] ', watcher.lastError);
      return;
    }
    try {
      const child = spawn(POWERSHELL, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', WATCH_SCRIPT,
        '-ParentPid', String(process.pid),
        '-PollMs', '250',
        '-ProcessEveryMs', '1000',
        '-Key', config.hotkey.key,
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      watcherChild = child;
      watcher = { running: true, restarts: watcher.restarts, lastError: '', startedAt: nowIso(), lastExitCode: null };
      setState({ lastError: '' });
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      lines.on('line', (line) => handleWatcherLine(line));
      let stderrTail = '';
      child.stderr?.on('data', (chunk) => {
        const text = String(chunk ?? '').slice(0, 2000);
        stderrTail = `${stderrTail}${text}`.slice(-2000);
        if (text.trim()) pluginLog('[vrchat] watcher stderr：', text.trim().slice(0, 400));
      });
      child.on('error', (error) => {
        watcher = { ...watcher, running: false, lastError: String(error?.message ?? error) };
        setState({ lastError: watcher.lastError });
        scheduleWatcherRestart(watcher.lastError);
      });
      child.on('exit', (code, signal) => {
        watcherChild = null;
        if (disposed) {
          // 插件卸载时主动 kill 会走到这里；不要把 SIGTERM 记成“异常退出”。
          watcher = { ...watcher, running: false, lastError: '' };
          return;
        }
        watcher = { ...watcher, running: false, lastExitCode: code ?? null, lastError: stderrTail.trim() || (signal ? `signal ${signal}` : `exit ${code}`) };
        scheduleWatcherRestart(watcher.lastError);
      });
      // 稳定运行 30 秒后把退避重置，避免偶发一次崩溃后永远等 30 秒。
      const stabilize = setTimeout(() => { restartDelay = ONE_SECOND; }, 30000);
      stabilize.unref?.();
      pluginLog(`[vrchat] 监视器已启动（热键 ${config.hotkey.key}，自动检测 ${config.autoDetect ? '开' : '关'}）`);
    } catch (error) {
      watcher = { ...watcher, running: false, lastError: String(error?.message ?? error) };
      setState({ lastError: `启动监视器失败：${watcher.lastError}` });
      scheduleWatcherRestart(watcher.lastError);
    }
  }

  // ── 耳朵（WASAPI loopback → VAD → /asr）─────────────────────────────────
  function pythonExe() {
    const configured = String(config.ear.python || '').trim();
    if (configured) return configured;
    return process.platform === 'win32' ? 'python.exe' : 'python3';
  }

  function earDepsReady() {
    try { return fs.existsSync(path.join(earVendor, 'pyaudiowpatch')); } catch { return false; }
  }

  function handleEarLine(line) {
    const text = String(line ?? '').trim();
    if (!text.startsWith('{')) return;
    let event;
    try { event = JSON.parse(text); } catch { return; }
    if (!event || typeof event !== 'object') return;
    if (event.type === 'ready') {
      ear = { ...ear, running: true, device: String(event.device || ''), index: Number(event.index) || 0, lastError: '', startedAt: nowIso() };
      pluginLog(`[vrchat] 耳朵已就绪：${ear.device || `设备 ${ear.index}`}（${event.rate}Hz/${event.channels}ch）`);
      return;
    }
    if (event.type === 'speech') {
      pluginLog(`[vrchat] 听到一句 ${Math.round(Number(event.ms) || 0)}ms，正在识别…`);
      return;
    }
    if (event.type === 'segment') {
      if (event.skipped) {
        pluginLog(`[vrchat] 耳朵空 ASR 跳过：${event.ms}ms（不触发模型）`);
        return;
      }
      ear = { ...ear, segments: ear.segments + 1 };
      pluginLog(`[vrchat] 耳朵已送 ASR：${event.ms}ms / ${event.bytes} bytes${event.ok === false ? '（失败）' : ''}`);
      return;
    }
    if (event.type === 'segment-error') {
      ear = { ...ear, lastError: String(event.error || 'ASR 失败').slice(0, 240) };
      pluginLog('[vrchat] 耳朵送 ASR 失败：', ear.lastError);
      return;
    }
    if (event.type === 'error') {
      ear = { ...ear, lastError: String(event.error || '耳朵错误').slice(0, 240) };
      pluginLog('[vrchat] 耳朵错误：', ear.lastError, event.hint ? `｜${event.hint}` : '');
      return;
    }
    if (event.type === 'bye') {
      ear = { ...ear, running: false };
    }
  }

  function scheduleEarRestart(reason) {
    if (disposed || earRestartTimer) return;
    ear = { ...ear, running: false, restarts: ear.restarts + 1, lastError: String(reason || '').slice(0, 240) };
    const delay = earRestartDelay;
    earRestartDelay = Math.min(30000, Math.max(1000, earRestartDelay * 2));
    pluginLog(`[vrchat] 耳朵退出（${ear.lastError || '未知原因'}），${Math.round(delay / 1000)}s 后重启`);
    earRestartTimer = setTimeout(() => {
      earRestartTimer = null;
      if (!disposed && config.ear.enabled) startEar();
    }, delay);
    earRestartTimer.unref?.();
  }

  function startEar() {
    if (disposed) return;
    if (!config.ear.enabled) { ear = { ...ear, running: false, lastError: '' }; return; }
    if (process.platform !== 'win32') { ear = { ...ear, running: false, lastError: '仅支持 Windows' }; return; }
    if (!fs.existsSync(EAR_SCRIPT)) { ear = { ...ear, running: false, lastError: `缺少 ${EAR_SCRIPT}` }; return; }
    if (!earDepsReady()) {
      ear = { ...ear, running: false, lastError: '缺少 pyaudiowpatch（点「安装耳朵依赖」）' };
      pluginLog('[vrchat] 耳朵未启动：', ear.lastError, `；目录 ${earVendor}`);
      return;
    }
    if (earChild) return;
    try {
      const args = [
        '-u', EAR_SCRIPT,
        '--parent-pid', String(process.pid),
        '--host-file', hostFile,
        '--vendor', earVendor,
        '--threshold-db', String(config.ear.thresholdDb),
        '--silence-ms', String(config.ear.silenceMs),
        '--min-ms', String(config.ear.minSpeechMs),
        '--max-ms', String(config.ear.maxSegmentMs),
        '--asr-timeout', String(config.asr.timeoutMs),
      ];
      if (config.ear.device) args.push('--device', String(config.ear.device));
      const child = spawn(pythonExe(), args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      });
      earChild = child;
      earStderr = '';
      ear = { ...ear, running: true, lastError: '', startedAt: nowIso() };
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      lines.on('line', handleEarLine);
      child.stderr?.on('data', (chunk) => {
        const text = String(chunk ?? '').slice(0, 2000);
        earStderr = `${earStderr}${text}`.slice(-2000);
        if (text.trim()) pluginLog('[vrchat] 耳朵 stderr：', text.trim().slice(0, 400));
      });
      child.on('error', (error) => {
        ear = { ...ear, running: false, lastError: String(error?.message ?? error) };
        pluginLog('[vrchat] 耳朵启动失败：', ear.lastError);
        earChild = null;
        scheduleEarRestart(ear.lastError);
      });
      child.on('exit', (code, signal) => {
        earChild = null;
        if (disposed) return;
        ear = { ...ear, running: false };
        const reason = earStderr.trim() || (signal ? `signal ${signal}` : `exit ${code}`);
        scheduleEarRestart(reason);
      });
      const stabilize = setTimeout(() => { earRestartDelay = ONE_SECOND; }, 30000);
      stabilize.unref?.();
      pluginLog(`[vrchat] 耳朵已启动（设备 ${config.ear.device || '默认扬声器'}，阈值 ${config.ear.thresholdDb}dB，静音 ${config.ear.silenceMs}ms）`);
    } catch (error) {
      ear = { ...ear, running: false, lastError: String(error?.message ?? error) };
      pluginLog('[vrchat] 启动耳朵失败：', ear.lastError);
      scheduleEarRestart(ear.lastError);
    }
  }

  function stopEar() {
    try { if (earRestartTimer) clearTimeout(earRestartTimer); } catch {}
    earRestartTimer = null;
    try { earChild?.kill?.(); } catch {}
    earChild = null;
    ear = { ...ear, running: false };
  }

  function restartEar() {
    stopEar();
    earRestartDelay = ONE_SECOND;
    if (!disposed && config.ear.enabled) startEar();
    return { ok: true, ear };
  }

  function listEarDevices() {
    return new Promise((resolve) => {
      if (!fs.existsSync(EAR_SCRIPT)) {
        resolve({ ok: false, code: 'vrchat.ear-script-missing', error: '缺少耳朵脚本', hint: '重新安装插件' });
        return;
      }
      execFile(pythonExe(), ['-u', EAR_SCRIPT, '--list', '--vendor', earVendor], {
        windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024, encoding: 'utf8',
      }, (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, code: 'vrchat.ear-devices-failed', error: String(stderr || error.message).slice(0, 300), hint: '确认 Python 可用、耳朵依赖已安装' });
          return;
        }
        const line = String(stdout ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).find((s) => s.startsWith('{'));
        try {
          const data = JSON.parse(line);
          resolve({ ok: true, devices: Array.isArray(data.devices) ? data.devices : [] });
        } catch {
          resolve({ ok: false, code: 'vrchat.ear-devices-parse', error: '设备列表不是 JSON', hint: '看 plugin.log 的 [vrchat] 耳朵 stderr' });
        }
      });
    });
  }

  function installEarDeps() {
    return new Promise((resolve) => {
      fs.mkdirSync(earVendor, { recursive: true });
      pluginLog('[vrchat] 开始安装耳朵依赖 pyaudiowpatch…');
      execFile(pythonExe(), [
        '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--no-deps',
        '--target', earVendor,
        '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple',
        'pyaudiowpatch',
      ], { windowsHide: true, timeout: 180000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, code: 'vrchat.ear-install-failed', error: String(stderr || stdout || error.message).slice(-400), hint: '确认网络/Python；也可手动 pip install --target ... pyaudiowpatch' });
          return;
        }
        resolve({ ok: true, output: String(stdout || '').slice(-400), path: earVendor });
      });
    });
  }

  // ── 说话：OSC chatbox + TTS 到虚拟麦克风 ────────────────────────────────
  function sendOscPacket(packet) {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4');
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        try { socket.close(); } catch {}
        fn(value);
      };
      const timer = setTimeout(() => done(reject, codedError('vrchat.osc-timeout', 'OSC 发送超时', '确认 VRChat OSC 已开启、端口正确')), 3000);
      timer.unref?.();
      socket.once('error', (error) => {
        clearTimeout(timer);
        done(reject, codedError('vrchat.osc-send-failed', `OSC 发送失败：${String(error?.message ?? error).slice(0, 160)}`, `确认 ${config.osc.host}:${config.osc.port} 可达`));
      });
      socket.send(packet, config.osc.port, config.osc.host, (error) => {
        clearTimeout(timer);
        if (error) done(reject, codedError('vrchat.osc-send-failed', `OSC 发送失败：${String(error?.message ?? error).slice(0, 160)}`, '确认 VRChat OSC 已开启、端口正确'));
        else done(resolve, { bytes: packet.length });
      });
    });
  }

  /** 只发 chatbox，不碰语音；给测试按钮和 speak 共用。 */
  async function sendChatbox(text) {
    maybeReloadConfig();
    if (!config.osc.enabled) {
      return { ok: false, code: 'vrchat.osc-disabled', error: 'OSC 已关闭', hint: '设置页 VRChat → OSC 打开「启用 OSC」' };
    }
    if (!tracker.snapshot().active) {
      return { ok: false, code: 'vrchat.not-running', error: 'VRChat 没在运行', hint: '启动游戏后再发 chatbox' };
    }
    const message = buildChatboxMessage(text, { maxChars: config.osc.maxChars });
    if (!message.text) {
      return { ok: false, code: 'vrchat.chatbox-empty', error: '要发的话是空的', hint: '传一段非空文本' };
    }
    // 关键：先关掉 chatbox 输入框。VRChat 在输入框打开时会吞掉 /chatbox/input；
    // 不要先发 typing true（那正是打开输入框的包）。真机验证：typing false → 300ms → input 才显示。
    const typingOff = buildTypingMessage(false);
    try { await sendOscPacket(encodeOscMessage(typingOff.address, typingOff.args)); } catch {}
    await new Promise((resolve) => setTimeout(resolve, 300));
    try {
      const sent = await sendOscPacket(encodeOscMessage(message.address, message.args));
      pluginLog(`[vrchat] OSC 已发 chatbox：${message.text.slice(0, 60)}${message.truncated ? '…' : ''}`);
      lastChatboxAt = Date.now();
      return { ok: true, text: message.text, truncated: message.truncated, chars: message.chars, bytes: sent.bytes };
    } catch (error) {
      const code = String(error?.code || 'vrchat.osc-send-failed');
      const hint = String(error?.hint || '确认 VRChat 设置里 OSC 已开启，端口 9000，且没有别的程序占用');
      pluginLog('[vrchat] OSC 发送失败：', String(error?.message ?? error), `｜${hint}`);
      return { ok: false, code, error: String(error?.message ?? error).slice(0, 240), hint };
    }
  }

  function voiceTtsSettings() {
    const cfg = readUnified()?.config ?? {};
    const v = cfg?.socialV2?.voice ?? {};
    const t = v?.tts ?? {};
    const route = ['local', 'cloud'].includes(String(t.route)) ? String(t.route) : 'local';
    const endpoints = {
      local: String(t.endpoints?.local || 'http://127.0.0.1:8765'),
      cloud: String(t.endpoints?.cloud || 'http://127.0.0.1:8767'),
    };
    return {
      enabled: t.enabled === true,
      route,
      baseUrl: endpoints[route] || String(t.baseUrl || 'http://127.0.0.1:8765'),
      timeoutMs: Math.min(180000, Math.max(3000, Number(t.timeoutMs) || 60000)),
      character: String(t.character || ''),
      cacheVersion: Number(t.cacheVersion) || 0,
    };
  }

  function runVoicePlayback(file) {
    return new Promise((resolve, reject) => {
      if (!fs.existsSync(VOICE_SCRIPT)) {
        reject(codedError('vrchat.voice-script-missing', '缺少语音播放脚本', '重新安装插件'));
        return;
      }
      execFile(pythonExe(), [
        '-u', VOICE_SCRIPT,
        '--play', file,
        '--vendor', earVendor,
        '--device', String(config.voiceOut.device || 'CABLE Input'),
        '--volume', String(config.voiceOut.volume),
      ], { windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
        const line = String(stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).find((s) => s.startsWith('{'));
        let data = null;
        try { data = JSON.parse(line); } catch {}
        if (data?.type === 'played' && data.ok === true) {
          resolve({ ok: true, device: String(data.device || ''), ms: Number(data.ms) || 0 });
          return;
        }
        const message = data?.error || stderr || error?.message || '播放失败';
        reject(codedError(String(data?.code || 'vrchat.voice-play-failed'), String(message).slice(0, 300), '确认 VRChat 麦克风选的是 CABLE Output，输出设备选 CABLE Input'));
      });
    });
  }

  /** 串行写入虚拟麦克风，避免同时播放两句。 */
  function playVoice(text, { waitForVoice = true } = {}) {
    if (!config.voiceOut.enabled) {
      return { ok: false, ignored: true, code: 'vrchat.voice-disabled', error: '虚拟麦克风语音已关闭' };
    }
    const job = lastVoiceJob.then(() => playVoiceNow(text)).catch(reportVoiceError);
    lastVoiceJob = job;
    return waitForVoice ? job : { queued: true };
  }

  function reportVoiceError(error) {
    const message = String(error?.message ?? error).slice(0, 240);
    voiceState = { ...voiceState, lastError: message, lastAt: nowIso() };
    pluginLog('[vrchat] 语音失败（已忽略，chatbox 不受影响）：', message);
    return { ok: false, ignored: true, code: String(error?.code || 'vrchat.voice-failed'), error: message };
  }

  /** 语音失败只记录、不抛：chatbox 是主路径，语音是增强。 */
  async function playVoiceNow(text) {
    if (disposed) return { ok: false, ignored: true, code: 'vrchat.voice-stopped', error: 'VRChat 插件已停止' };
    maybeReloadConfig();
    if (!config.voiceOut.enabled) {
      return { ok: false, ignored: true, code: 'vrchat.voice-disabled', error: '虚拟麦克风语音已关闭' };
    }
    const spoken = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, config.voiceOut.maxChars);
    if (!spoken) return { ok: false, ignored: true, code: 'vrchat.voice-empty', error: '要念的内容是空的' };
    const provider = config.voiceOut.provider === 'edge' ? 'edge' : 'default';
    const startedAt = Date.now();
    try {
      let synth;
      let voiceName = '';
      if (provider === 'edge') {
        // Edge TTS 不依赖语音页的 local/cloud 开关，云端 503 时也能兜底。
        voiceName = config.voiceOut.edgeVoice || 'zh-CN-XiaoxiaoNeural';
        synth = await synthesizeEdgeToFile({
          text: spoken,
          voice: voiceName,
          rate: config.voiceOut.edgeRate,
          pitch: config.voiceOut.edgePitch,
          proxy: config.voiceOut.edgeProxy,
          outDir: voiceDir,
          timeoutMs: 100000,
          playback: { vendor: earVendor, device: config.voiceOut.device || 'CABLE Input', volume: config.voiceOut.volume },
        });
      } else {
        const tts = voiceTtsSettings();
        if (!tts.enabled) {
          return { ok: false, ignored: true, code: 'vrchat.voice-tts-disabled', error: '语音合成未开启（设置 → 语音 → TTS）' };
        }
        voiceName = tts.character;
        synth = await synthesizeToFile({
          text: spoken,
          character: tts.character,
          baseUrl: tts.baseUrl,
          timeoutMs: tts.timeoutMs,
          cacheVersion: tts.cacheVersion,
          outDir: voiceDir,
        });
      }
      // 上一段 TTS 大概什么时候结束；下一段「听到：…」要等它。
      if (!synth.played) ttsBusyUntil = Date.now() + (Number(synth.durationMs) || 2000) + 150;
      const played = synth.played || await runVoicePlayback(synth.path);
      voiceState = { lastError: '', lastAt: nowIso(), lastDevice: played.device, lastMs: played.ms };
      const firstAudio = synth.played ? `，流式首块 ${played.firstAudioMs}ms` : '';
      pluginLog(`[vrchat] ${provider === 'edge' ? 'Edge ' : ''}语音已播放：${spoken.slice(0, 40)}…（${played.device || '未知设备'}，播放 ${played.ms}ms，总计 ${Date.now() - startedAt}ms${firstAudio}）`);
      return {
        ok: true,
        provider,
        voice: voiceName,
        durationMs: synth.durationMs,
        device: played.device,
        ms: played.ms,
        cached: synth.cached === true,
        ...(synth.played ? { firstAudioMs: played.firstAudioMs } : {}),
      };
    } finally {
      ttsBusyUntil = Date.now() + 100;
    }
  }

  /** 回复前单独显示「听到：…」。只有同步调用会等上一段语音。 */
  async function announceHeard(heardText, { waitForVoice }) {
    const message = `听到：${String(heardText || '').trim()}`;
    if (message === '听到：') return { ok: false, code: 'vrchat.heard-empty', error: '没有可显示的听到内容' };
    const start = Date.now();
    if (waitForVoice) {
      let timer;
      await Promise.race([lastVoiceJob, new Promise((resolve) => { timer = setTimeout(resolve, 15000); })]);
      clearTimeout(timer);
      const delay = computeHeardDelay({
        now: Date.now(),
        ttsBusyUntil,
        lastChatboxAt,
        fallbackMs: 2000,
        maxWaitMs: Math.max(0, 15000 - (Date.now() - start)),
      });
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    }
    const waitedMs = Date.now() - start;
    if (waitedMs > 0) pluginLog(`[vrchat] 「听到」等待上一段 TTS/消息 ${waitedMs}ms`);
    const sent = await sendChatbox(message);
    if (!sent.ok) return { ...sent, waitedMs, heldMs: 0 };
    const heldMs = Math.min(5000, Math.max(0, Number(config.voiceOut.heardDisplayMs) || 0));
    if (heldMs > 0) await new Promise((resolve) => setTimeout(resolve, heldMs));
    return { ...sent, waitedMs, heldMs };
  }

  async function speak({ text, waitForVoice = true } = {}) {
    maybeReloadConfig();
    if (!config.enabled) return disabledResult();
    const say = String(text ?? '').trim();
    if (!say) return { ok: false, code: 'vrchat.empty-text', error: '要发的话是空的', hint: '传一段非空文本' };
    let heardShown = false;
    let heardText = '';
    const pending = pendingHeard;
    const heard = config.voiceOut.echoHeard !== false ? pending : null;
    const backgroundVoice = waitForVoice ? null : playVoice(say, { waitForVoice: false });
    if (heard && Date.now() - Number(heard.at || 0) <= 180000 && String(heard.text || '').trim()) {
      heardText = String(heard.text).trim();
      const display = await announceHeard(heardText, { waitForVoice });
      heardShown = display.ok === true;
      if (heardShown && pendingHeard === pending) pendingHeard = null;
      if (!heardShown) pluginLog('[vrchat] 「听到」显示失败（不阻断回复）：', display.error || display.code || '未知');
    }
    const [chatbox, voice] = await Promise.all([sendChatbox(say), backgroundVoice ?? playVoice(say)]);
    if (chatbox.ok === true && pendingHeard === pending) pendingHeard = null;
    if (chatbox.ok !== true) {
      return { ok: false, code: chatbox.code, error: chatbox.error, hint: chatbox.hint, chatbox, voice, heardShown, heardText };
    }
    return { ok: true, text: say, chatbox, voice, heardShown, heardText };
  }

  async function testVoice(text = '你好，我是 SurfCore 的 VRChat 语音测试。') {
    maybeReloadConfig();
    const result = await playVoice(String(text ?? '').trim() || '你好，我是 SurfCore 的 VRChat 语音测试。');
    return { ...result, ok: result.ok === true };
  }

  function listVoiceDevices() {
    return new Promise((resolve) => {
      if (!fs.existsSync(VOICE_SCRIPT)) {
        resolve({ ok: false, code: 'vrchat.voice-script-missing', error: '缺少语音播放脚本', hint: '重新安装插件' });
        return;
      }
      execFile(pythonExe(), ['-u', VOICE_SCRIPT, '--list-output', '--vendor', earVendor], {
        windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024, encoding: 'utf8',
      }, (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, code: 'vrchat.voice-devices-failed', error: String(stderr || error.message).slice(0, 300), hint: '确认 Python 可用、耳朵依赖已安装' });
          return;
        }
        const line = String(stdout ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).find((s) => s.startsWith('{'));
        try {
          const data = JSON.parse(line);
          resolve({ ok: true, devices: Array.isArray(data.devices) ? data.devices : [] });
        } catch {
          resolve({ ok: false, code: 'vrchat.voice-devices-parse', error: '设备列表不是 JSON', hint: '看 plugin.log 的 [vrchat] 语音' });
        }
      });
    });
  }

  // ── 角色移动/跟随（外部执行层，插件只发 HTTP）────────────────────────────
  function moveUrl(pathname) {
    return `${String(config.move.url || '').replace(/\/+$/, '')}${pathname}`;
  }

  async function callMove(pathname, { method = 'POST', body = null } = {}) {
    const response = await fetch(moveUrl(pathname), {
      method,
      headers: body === null ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      body: body === null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(config.move.timeoutMs),
    });
    let data = null;
    try { data = await response.json(); } catch {}
    if (response.status === 409) {
      throw codedError('vrchat.move-busy', String(data?.message || data?.error || '移动执行层正忙'), '先查 action=status，必要时 action=stop 急停，再重试');
    }
    if (!response.ok) {
      throw codedError('vrchat.move-http', `移动服务 HTTP ${response.status}${data?.message ? `：${data.message}` : ''}`, '确认 8765 服务在运行、窗口在前台；看服务日志');
    }
    if (data?.ok === false) {
      throw codedError(String(data.code || 'vrchat.move-failed'), String(data.message || data.error || '移动请求失败'), String(data.hint || '先 action=status 看执行层状态'));
    }
    return data ?? { ok: true };
  }

  async function moveControl({ action, ...rest } = {}) {
    maybeReloadConfig();
    if (!config.move.enabled) {
      return { ok: false, code: 'vrchat.move-disabled', error: '角色移动已关闭', hint: '设置页 VRChat → 角色移动 打开' };
    }
    if (!config.move.url) {
      return { ok: false, code: 'vrchat.move-no-url', error: '没配置移动服务地址', hint: '设置页填 http://127.0.0.1:8765' };
    }
    const act = String(action || '').trim().toLowerCase();
    try {
      let result;
      if (act === 'status') {
        result = await callMove('/status', { method: 'GET' });
      } else if (act === 'locate') {
        const maxCrops = Math.min(24, Math.max(1, Number(rest.maxCrops) || 24));
        result = await callMove('/locate', { body: { max_crops: maxCrops } });
      } else if (act === 'follow') {
        const name = String(rest.name || '').trim().slice(0, 60);
        if (!name) return { ok: false, code: 'vrchat.move-name-required', error: 'follow 需要昵称', hint: '先用 action=locate 或 scout 拿到名字，再 follow' };
        const forever = rest.forever === true;
        const followSeconds = forever ? 0 : Math.min(600, Math.max(1, Number(rest.followSeconds) || 20));
        result = await callMove('/follow', {
          body: {
            name,
            search_seconds: Math.min(180, Math.max(5, Number(rest.searchSeconds) || 45)),
            follow_seconds: followSeconds,
            forever,
            wait: false,
            timeout: 30,
          },
        });
      } else if (act === 'scout') {
        result = await callMove('/scout', {
          body: {
            points: Math.min(8, Math.max(1, Number(rest.points) || 4)),
            sweep_steps: Math.min(16, Math.max(1, Number(rest.sweepSteps) || 8)),
            wait: false,
            timeout: 30,
          },
        });
      } else if (act === 'stop') {
        result = await callMove('/stop', { body: {} });
      } else if (act === 'walk') {
        const key = String(rest.key || 'W').trim().toUpperCase();
        if (!['W', 'A', 'S', 'D'].includes(key)) {
          return { ok: false, code: 'vrchat.move-bad-key', error: 'walk 的 key 只能是 W/A/S/D', hint: '例如 {action:"walk",key:"W",seconds:0.6}' };
        }
        result = await callMove('/move', {
          body: {
            key,
            seconds: Math.min(5, Math.max(0.1, Number(rest.seconds) || 0.6)),
          },
        });
      } else if (act === 'turn') {
        const degrees = Number(rest.degrees);
        result = await callMove('/look', {
          body: { degrees: Number.isFinite(degrees) ? Math.min(180, Math.max(-180, degrees)) : 45 },
        });
      } else {
        return { ok: false, code: 'vrchat.move-bad-action', error: `未知移动动作：${act || '（空）'}`, hint: 'action 可选 follow / walk / turn / stop / locate / scout / status' };
      }
      pluginLog(`[vrchat] 移动请求 ${act} → ${config.move.url}`);
      return { ok: true, action: act, ...result };
    } catch (error) {
      const code = String(error?.code || 'vrchat.move-failed');
      const message = String(error?.message ?? error).slice(0, 300);
      const hint = String(error?.hint || '确认移动服务在 127.0.0.1:8765 运行；窗口在前台');
      pluginLog(`[vrchat] 移动请求失败（${act}）：`, message, `｜${hint}`);
      return { ok: false, code, error: message, hint };
    }
  }

  async function testMove() {
    maybeReloadConfig();
    if (!config.move.enabled) return { ok: false, code: 'vrchat.move-disabled', error: '角色移动已关闭', hint: '设置页打开' };
    try {
      const startedAt = Date.now();
      const result = await callMove('/health', { method: 'GET' });
      return {
        ok: true,
        url: config.move.url,
        latencyMs: Date.now() - startedAt,
        status: result?.status || (result?.ok ? 'ok' : ''),
        control: String(result?.control || ''),
        device: String(result?.device || ''),
        windowForeground: result?.window_foreground === true,
        busy: result?.busy === true,
        task: result?.task ?? null,
      };
    } catch (error) {
      return {
        ok: false,
        code: String(error?.code || 'vrchat.move-unreachable'),
        error: String(error?.message ?? error).slice(0, 300),
        hint: String(error?.hint || '确认 8765 服务已启动、地址正确'),
      };
    }
  }

  // ── 对外 ────────────────────────────────────────────────────────────────
  function disabledResult() {
    return {
      ok: false,
      code: 'vrchat.disabled',
      error: 'VRChat 接入已关闭',
      hint: '把 ~/.dsh/surfcore/config.json 的 vrchat.enabled 设为 true，然后重启 DSH',
    };
  }

  function status() {
    try { maybeReloadConfig(); } catch {}
    return summarizeVrchatStatus({
      config,
      state: { ...state, active: state.active === true, foreground: state.foreground === true },
      watcher,
      ear,
      voice: voiceState,
      sessionId,
      lastError,
      outbox: { count: outboxSeq },
    });
  }

  async function attach({ pid = 0, force = false } = {}) {
    maybeReloadConfig();
    if (!config.enabled) return disabledResult();
    const targetPid = Number(pid) || 0;
    const snapshot = tracker.snapshot();
    try {
      if (targetPid && targetPid !== snapshot.pid) {
        if (snapshot.active && snapshot.pid) {
          tracker.feed({ type: 'process', event: 'exit', pid: snapshot.pid });
        }
        const result = tracker.feed({ type: 'process', event: 'start', pid: targetPid, hwnd: 0 });
        setState({ active: true, pid: targetPid, foreground: false, startedAt: nowIso(), reason: 'attach' });
        if (config.ear.enabled) startEar(); else stopEar();
        await ensureSession(targetPid, 'service-attach');
        return { ok: true, ...status(), attached: result.kind };
      }
      if (!snapshot.active && !targetPid) {
        return { ok: false, code: 'vrchat.not-running', error: '没有检测到 VRChat 进程', hint: '先启动 VRChat；或调用 /attach 时带上 pid' };
      }
      if (force && (snapshot.pid || targetPid)) {
        // force = 同一 PID 也要换新对话：直接走 createSessionFor（它会先 cancel 旧会话）。
        await createSessionFor(snapshot.pid || targetPid, 'service-attach');
        return { ok: true, ...status(), attached: 'force' };
      }
      if (!sessionId && snapshot.pid) await ensureSession(snapshot.pid, 'service-attach');
      if (snapshot.active && config.ear.enabled) startEar();
      return { ok: true, ...status() };
    } catch (error) {
      lastError = `${String(error?.message ?? error).slice(0, 240)}${error?.hint ? `｜${error.hint}` : ''}`;
      setState({ lastError });
      throw error;
    }
  }

  async function say(text) {
    maybeReloadConfig();
    if (!config.enabled) return disabledResult();
    const body = String(text ?? '').trim();
    if (!body) return { ok: false, code: 'vrchat.empty-text', error: '文本为空', hint: '传一段非空文本再试' };
    const snapshot = tracker.snapshot();
    if (!snapshot.active) return { ok: false, code: 'vrchat.not-running', error: 'VRChat 没在运行', hint: '启动游戏后再发' };
    if (!sessionId || sessionPid !== snapshot.pid) await ensureSession(snapshot.pid, 'user-text');
    const result = await sendPromptNow({ reason: 'user-text', text: clip(body, 4000) });
    return { ok: true, ...result };
  }

  async function observe({ target, requireForeground } = {}) {
    maybeReloadConfig();
    if (!config.enabled) return disabledResult();
    const shot = await capture({ target, requireForeground });
    return { ok: true, image: { mimeType: shot.mimeType, data: shot.base64 }, meta: { width: shot.width, height: shot.height, bytes: shot.bytes, pid: shot.pid, foreground: shot.foreground } };
  }

  // ── 语音识别（任意兼容 HTTP 接口）──────────────────────────────────────
  /** 设置页「测试 ASR 连接」：优先只读 /health；没有 health 的接口也能直接转写。 */
  async function testAsr() {
    const cfg = maybeReloadConfig();
    if (!cfg.asr.enabled) {
      return { ok: false, code: 'vrchat.asr-disabled', error: '语音识别已关闭', hint: '在设置页打开「启用语音识别」并保存' };
    }
    if (!cfg.asr.url) {
      return { ok: false, code: 'vrchat.asr-no-url', error: '还没填 ASR 地址', hint: '填 ASR 服务地址，例如 http://127.0.0.1:8099' };
    }
    const healthUrl = asrHealthUrl(cfg.asr.url);
    if (!healthUrl) return { ok: false, code: 'vrchat.asr-bad-url', error: `ASR 地址不合法：${cfg.asr.url}`, hint: '地址要带 http:// 或 https://；只填 base 也可以' };
    const startedAt = Date.now();
    try {
      const response = await fetch(healthUrl, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      let data = null;
      try { data = await response.json(); } catch {}
      if (response.status === 404 || response.status === 405) {
        return {
          ok: true,
          url: cfg.asr.url,
          healthUrl,
          health: 'unavailable',
          latencyMs: Date.now() - startedAt,
          diarization: cfg.asr.diarization,
          warning: '该 ASR 没有 /health（404/405），不影响转写；直接发语音即可',
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          code: 'vrchat.asr-http',
          error: `ASR 健康检查 HTTP ${response.status}`,
          hint: '确认 ASR 服务已启动、端口/路径正确；查看该服务的日志',
        };
      }
      return {
        ok: true,
        url: cfg.asr.url,
        healthUrl,
        latencyMs: Date.now() - startedAt,
        diarization: cfg.asr.diarization,
        status: String(data?.status ?? ''),
        model: String(data?.model ?? ''),
        backend: String(data?.backend ?? ''),
        loadSeconds: Number.isFinite(Number(data?.load_seconds)) ? Number(data.load_seconds) : null,
      };
    } catch (error) {
      return {
        ok: false,
        code: 'vrchat.asr-unreachable',
        error: String(error?.message ?? error).slice(0, 200),
        hint: `先启动 ASR 服务；再确认地址 ${cfg.asr.url} 可访问`,
      };
    }
  }

  /**
   * 把一段音频送到 ASR 接口。
   * 支持 WAV/MP3/FLAC/OGG 原样转发；PCM16LE（VRChat 侧常见）自动包 WAV。
   * @returns {Promise<{ok:true, result:object, latencyMs:number, contentType:string, bytes:number}>}
   */
  async function transcribeAudio({ audio, mimeType = 'audio/wav', meta = {} } = {}) {
    const cfg = maybeReloadConfig();
    if (!cfg.asr.enabled) throw codedError('vrchat.asr-disabled', '语音识别已关闭', '在设置页打开「启用语音识别」');
    if (!cfg.asr.url) throw codedError('vrchat.asr-no-url', '还没配置 ASR 地址', '设置页 VRChat → 语音识别 → 填 ASR 地址');
    const input = Buffer.isBuffer(audio) ? audio : Buffer.from(audio ?? []);
    if (!input.length) throw codedError('vrchat.asr-empty', '收到空音频', '检查 VRChat 侧是否真的传了音频字节');

    let body = input;
    let type = String(mimeType || 'audio/wav').split(';')[0].trim().toLowerCase() || 'audio/wav';
    const looksWav = input.length >= 12
      && input.toString('ascii', 0, 4) === 'RIFF'
      && input.toString('ascii', 8, 12) === 'WAVE';
    if (looksWav) {
      type = 'audio/wav';
    } else if (['', 'audio/wav', 'audio/pcm', 'audio/raw', 'application/octet-stream'].includes(type)) {
      body = pcm16ToWav(input, {
        sampleRate: Number(meta.sampleRate) || 16000,
        channels: Number(meta.channels) || 1,
      });
      type = 'audio/wav';
    }

    const headers = { accept: 'application/json' };
    let requestBody = body;
    if (cfg.asr.requestFormat === 'multipart') {
      const form = new FormData();
      const extension = type === 'audio/mpeg' ? 'mp3' : type.slice('audio/'.length);
      const filename = /^audio\/[a-z0-9]+$/.test(type) ? `audio.${extension}` : 'audio';
      form.set('file', new Blob([body], { type }), filename);
      requestBody = form;
    } else {
      headers['content-type'] = type;
    }

    const startedAt = Date.now();
    let response;
    try {
      response = await fetch(cfg.asr.url, {
        method: 'POST',
        headers,
        body: requestBody,
        signal: AbortSignal.timeout(cfg.asr.timeoutMs),
      });
    } catch (error) {
      const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw codedError(
        timeout ? 'vrchat.asr-timeout' : 'vrchat.asr-unreachable',
        timeout ? `ASR 超过 ${Math.round(cfg.asr.timeoutMs / 1000)} 秒没返回` : `连不上 ASR：${String(error?.message ?? error).slice(0, 160)}`,
        `确认 ASR 服务在 ${cfg.asr.url} 运行，并检查网络/防火墙`,
      );
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw codedError(
        'vrchat.asr-http',
        `ASR HTTP ${response.status}${detail ? `：${detail.slice(0, 200)}` : ''}`,
        '检查 ASR 地址和请求格式；Qwen3-ASR（llama.cpp）使用 /v1/audio/transcriptions 和表单上传',
      );
    }
    let data = null;
    try { data = await response.json(); } catch {
      throw codedError('vrchat.asr-bad-response', 'ASR 返回不是 JSON', '确认地址指向 /v1/audio/transcriptions，而不是网页首页');
    }
    const result = normalizeAsrResult(data);
    return { ok: true, result, latencyMs: Date.now() - startedAt, contentType: type, bytes: body.length };
  }

  /**
   * VRChat 侧“一句话说完”的入口：截图（与转写并行）+ 转写 + 作为上下文送进会话。
   * @returns {Promise<{ok:boolean, code?:string, error?:string, hint?:string, transcription?:object, shot?:object}>}
   */
  async function handleAudio({ audio, mimeType = 'audio/wav', meta = {} } = {}) {
    maybeReloadConfig();
    if (!config.enabled) return disabledResult();
    const snapshot = tracker.snapshot();
    if (!snapshot.active) {
      return { ok: false, code: 'vrchat.not-running', error: 'VRChat 没在运行', hint: '启动游戏后再发语音；或先调用 /attach' };
    }
    const cfg = maybeReloadConfig();
    // 新语音进来：旧的“听到”不能再被下一次回复引用。
    pendingHeard = null;
    // 截图与转写并行：先按下快门，避免 ASR 跑了 8 秒后画面已经变了。
    const shotPromise = cfg.asr.autoScreenshot
      ? capture({ target: 'vrchat', requireForeground: true })
        .then((shot) => ({ ok: true, shot }))
        .catch((error) => ({ ok: false, error }))
      : Promise.resolve(null);
    try {
      if (!sessionId || sessionPid !== snapshot.pid) await ensureSession(snapshot.pid, 'voice');
    } catch (error) {
      return {
        ok: false,
        code: String(error?.code || 'vrchat.session-unavailable'),
        error: String(error?.message ?? error).slice(0, 240),
        hint: String(error?.hint || '等 DSH 会话就绪后重试'),
      };
    }

    let asr;
    try {
      asr = await transcribeAudio({ audio, mimeType, meta });
    } catch (error) {
      const code = String(error?.code || 'vrchat.asr-failed');
      const message = String(error?.message ?? error).slice(0, 240);
      const hint = String(error?.hint || '检查 ASR 服务与设置页地址');
      lastError = `${message}${hint ? `｜${hint}` : ''}`;
      setState({ lastError });
      pluginLog('[vrchat] 语音识别失败（不触发模型，仅记日志/状态）：', lastError);
      // 失败也完全静默：不 sendPromptNow，避免每段识别失败都叫醒 AI 烧 token。
      return { ok: false, code, error: message, hint };
    }

    const transcription = {
      text: asr.result.text,
      segments: asr.result.segments,
      speakers: asr.result.speakers,
    };
    // ASR 没识别出文字（推理端过滤/静音/坏段）：不叫醒模型，避免每段空音频都烧一轮 token。
    const hasText = Boolean(String(asr.result.text || '').trim());
    const hasSegments = Array.isArray(asr.result.segments) && asr.result.segments.length > 0;
    if (!hasText && !hasSegments) {
      pluginLog(`[vrchat] ASR 无文字（${asr.latencyMs}ms），跳过本轮，不触发模型`);
      return {
        ok: true,
        skipped: 'empty-asr',
        sessionId,
        transcription,
        diarization: cfg.asr.diarization,
        latencyMs: asr.latencyMs,
        shot: null,
        shotError: null,
      };
    }

    let text = buildAsrContextBlock(asr.result, {
      speaker: meta.speaker,
      isTarget: meta.isTarget === true,
      confidence: meta.confidence,
      diarization: cfg.asr.diarization,
    });
    let shot = null;
    let shotError = null;
    if (shotPromise) {
      const captured = await shotPromise;
      if (captured?.ok) shot = captured.shot;
      else {
        shotError = {
          code: String(captured?.error?.code || 'vrchat.capture-failed'),
          error: String(captured?.error?.message ?? captured?.error ?? '截图失败').slice(0, 200),
        };
      }
    }
    if (shot) {
      text += '\n\n【画面】下面这张图是语音结束时截的 VRChat 画面；结合刚听到的话回应，不要提截图/语音识别工具。';
    } else if (cfg.asr.autoScreenshot) {
      text += `\n\n【画面】这次没截到画面（${shotError?.code || 'vrchat.capture-failed'}）；不要编造看到的画面，需要的话调用 vrchat_observe。`;
    }

    try {
      const heardText = String(transcription.text || transcription.segments.at(-1)?.text || '').trim().slice(0, 200);
      pendingHeard = heardText ? { text: heardText, at: Date.now() } : null;
      const sent = await sendPromptNow({ reason: 'voice', text, image: shot });
      pluginLog(`[vrchat] 语音识别完成：${asr.result.segments.length} 段 / ${cfg.asr.diarization ? `${asr.result.speakers.length} 位说话人` : '单路转写'} / ${asr.latencyMs}ms，已送进会话${shot ? '（含截图）' : '（无截图）'}`);
      return {
        ok: true,
        sessionId: sent.sessionId,
        transcription,
        diarization: cfg.asr.diarization,
        latencyMs: asr.latencyMs,
        shot: shot ? { width: shot.width, height: shot.height, bytes: shot.bytes } : null,
        shotError,
      };
    } catch (error) {
      pendingHeard = null;
      const code = String(error?.code || 'vrchat.prompt-failed');
      const message = String(error?.message ?? error).slice(0, 240);
      lastError = `${message}${error?.hint ? `｜${error.hint}` : ''}`;
      setState({ lastError });
      return {
        ok: false,
        code,
        error: message,
        hint: String(error?.hint || '会话可能刚被换掉；重试一次'),
        transcription: { text: asr.result.text, segments: asr.result.segments, speakers: asr.result.speakers },
      };
    }
  }

  function start() {
    if (started || disposed) return status();
    started = true;
    ensureDirs();
    token();
    setState({ active: false, pid: 0, foreground: false });
    writeHostFile();
    if (!config.enabled) {
      pluginLog('[vrchat] 已关闭（unified config 的 vrchat.enabled=false）');
      return status();
    }
    if (!config.autoDetect) {
      pluginLog('[vrchat] 自动检测已关闭；等待外部注入器调用 /attach');
    } else {
      startWatcher();
    }
    try {
      const off = ctx?.on?.('session/event', (session, event) => {
        try { sessionEvent(session, event); } catch (error) { pluginLog('[vrchat] 会话事件处理失败：', String(error?.message ?? error).slice(0, 160)); }
      });
      if (typeof off === 'function') disposers.push(off);
    } catch (error) {
      pluginLog('[vrchat] 注册会话事件监听失败：', String(error?.message ?? error));
    }
    heartbeatTimer = setInterval(() => {
      if (disposed) return;
      const snapshot = tracker.snapshot();
      setState({ active: snapshot.active === true, pid: snapshot.pid, hwnd: snapshot.hwnd, foreground: snapshot.foreground });
    }, 5000);
    heartbeatTimer.unref?.();
    hostTimer = setInterval(() => { if (!disposed) writeHostFile(); }, 120000);
    hostTimer.unref?.();
    return status();
  }

  function dispose() {
    disposed = true;
    motion.dispose();
    stopEar();
    try { if (restartTimer) clearTimeout(restartTimer); } catch {}
    restartTimer = null;
    try { if (heartbeatTimer) clearInterval(heartbeatTimer); } catch {}
    try { if (hostTimer) clearInterval(hostTimer); } catch {}
    for (const off of disposers) { try { off(); } catch {} }
    disposers.length = 0;
    try { watcherChild?.kill?.(); } catch {}
    watcherChild = null;
    watcher = { ...watcher, running: false };
    setState({ active: false, pid: 0, foreground: false });
    setState({ lastError: '' });
  }

  function stopWatcher() {
    try { watcherChild?.kill?.(); } catch {}
    watcherChild = null;
    watcher = { ...watcher, running: false };
  }

  function restartWatcher() {
    stopWatcher();
    restartDelay = ONE_SECOND;
    if (!disposed && config.enabled && config.autoDetect) startWatcher();
    return status();
  }

  return {
    apiPrefix: API_PREFIX,
    token,
    tokenMatches,
    start,
    dispose,
    status,
    reloadConfig,
    attach,
    say,
    observe,
    testAsr,
    transcribeAudio,
    handleAudio,
    listEarDevices,
    installEarDeps,
    restartEar,
    speak,
    sendChatbox,
    testVoice,
    listVoiceDevices,
    moveControl,
    testMove,
    testMotion: motion.test,
    performMotion: motion.perform,
    capture,
    hotkey: handleHotkey,
    eventsSince,
    waitForEvents,
    pushReply,
    hostFile,
    stateFile,
    shotsDir,
    writeHostFile,
    readHostFile,
    stopWatcher,
    restartWatcher,
    getConfig: () => ({ ...config }),
  };
}
