// VRChat 接入（第一步：看见世界）的离线回归。
//
// 覆盖四层：
//   1. src/vrchat-scene.js 的纯逻辑（事件解析、状态机、提示词、路径、热键节流）；
//   2. preset / patch / 守卫 / setup 的静态契约（防漂移，不依赖 DSH 在跑）；
//   3. 本地令牌接口的行为（假 req/res，不碰 ~/.dsh、不发网络）；
//   4. PowerShell 脚本存在且带 UTF-8 BOM（Windows PowerShell 5.1 读无 BOM 中文会乱码）。
//
// 不覆盖：真实 VRChat 截图 / 真实 DSH 会话创建（需要游戏与外置宿主，手工验证见 case 文档）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_VRCHAT_CONFIG,
  normalizeVrchatConfig,
  parseVrchatEventLine,
  createVrchatProcessTracker,
  buildVrchatSceneBlock,
  buildVrchatFirstTurnBlock,
  buildVrchatCrossPlatformNotice,
  extractAssistantText,
  isPathInside,
  shouldAcceptHotkey,
  summarizeVrchatStatus,
  normalizeAsrUrl,
  asrHealthUrl,
  computeHeardDelay,
  normalizeMoveUrl,
} from '../src/vrchat-scene.js';
import { normalizeAsrResult, buildAsrContextBlock, pcm16ToWav } from '../src/vrchat-asr.js';
import { encodeOscMessage, decodeOscMessage, clampChatboxText, buildChatboxMessage } from '../src/vrchat-osc.js';
import { createVrchatApiService } from '../plugins/surfcore/lib/vrchat-api.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
function ok(cond, label) {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
}

// ── 1. 纯逻辑 ───────────────────────────────────────────────────────────────
console.log('## 1. 配置收敛');
{
  const defaults = normalizeVrchatConfig({});
  ok(defaults.enabled === true && defaults.preset === 'vrchat', '空配置 → 默认开启，preset=vrchat');
  ok(defaults.capture.maxWidth === 1280 && defaults.capture.format === 'jpeg', '截图默认 1280 / jpeg');
  ok(defaults.hotkey.key === 'P', '热键默认 P');
  ok(defaults.asr.enabled === true && defaults.asr.url.endsWith('/v1/audio/transcriptions'), 'ASR 默认开启并指向默认转写端点');
  ok(defaults.asr.diarization === true, 'ASR 默认按带说话人识别处理');
  ok(normalizeVrchatConfig({ asr: { diarization: false } }).asr.diarization === false, '说话人识别开关可关');
  ok(defaults.ear.enabled === true && defaults.ear.thresholdDb === -38 && defaults.ear.silenceMs === 700, '耳朵默认开启（-38dB / 700ms）');
  ok(defaults.ear.minSpeechMs === 2000, '耳朵默认过滤 2 秒以内的短音');
  ok(normalizeVrchatConfig({ ear: { minSpeechMs: 100 } }).ear.minSpeechMs === 2000, '旧配置/脏值也不能低于 2 秒');
  ok(defaults.osc.enabled === true && defaults.osc.port === 9000, 'OSC 默认开启、端口 9000');
  ok(defaults.voiceOut.enabled === true && defaults.voiceOut.device === 'CABLE Input', '语音默认播放到 CABLE Input');
  ok(defaults.voiceOut.provider === 'default' && defaults.voiceOut.edgeVoice === 'zh-CN-XiaoxiaoNeural', 'TTS 默认走语音页，Edge 声音默认晓晓');
  ok(defaults.voiceOut.echoHeard === true, '默认回复前单独显示听到的话');
  ok(defaults.voiceOut.heardDisplayMs === 2000, '「听到」默认停留 2s');
  ok(defaults.move.enabled === true && defaults.move.url === 'http://127.0.0.1:8765', '移动执行层默认 127.0.0.1:8765');
  ok(normalizeMoveUrl('127.0.0.1:9999') === 'http://127.0.0.1:9999', '移动地址补 http://');
  ok(normalizeMoveUrl('http://example.com:8765') === 'http://127.0.0.1:8765', '非回环移动地址回退默认（防 SSRF）');
  ok(normalizeVrchatConfig({ voiceOut: { provider: 'edge', edgeVoice: 'zh-CN-YunxiNeural' } }).voiceOut.provider === 'edge', 'TTS 引擎可选 Edge');
  const dirty = normalizeVrchatConfig({
    enabled: 'yes',
    preset: '  custom  ',
    replyMaxChars: 99999,
    capture: { target: 'desktop', maxWidth: 10, quality: 1000, format: 'webp', timeoutMs: 1 },
    hotkey: { key: 'f12', minGapMs: 1 },
  });
  ok(dirty.enabled === true, '非布尔 enabled 回落默认 true（不因脏值关功能）');
  ok(dirty.capture.target === 'vrchat' && dirty.capture.format === 'jpeg', '非法枚举回落默认');
  ok(dirty.capture.maxWidth === 320 && dirty.capture.quality === 95, '数值夹到安全范围');
  // 'F12' 不是单字符，必须回落 P；否则监视脚本会把 'F' 当键。
  ok(dirty.hotkey.key === 'P', '多字符热键回落 P');
  ok(dirty.replyMaxChars === 600 && dirty.hotkey.minGapMs === 300, '上限/下限夹紧');
  dirty.capture.timeoutMs = 0;
  ok(normalizeVrchatConfig(dirty).capture.timeoutMs === 3000, 'timeout 最小值 3000ms');
}

console.log('## 2. 监视脚本行解析');
{
  ok(parseVrchatEventLine('{"type":"hello","version":1}')?.type === 'hello', 'hello 可解析');
  const start = parseVrchatEventLine('{"type":"process","event":"start","pid":4321,"hwnd":99}');
  ok(start?.pid === 4321 && start?.event === 'start', 'process start 可解析');
  ok(parseVrchatEventLine('{"type":"foreground","pid":4321,"foreground":true}')?.foreground === true, 'foreground 可解析');
  ok(parseVrchatEventLine('{"type":"hotkey","key":"p","pid":4321}')?.key === 'P', '热键小写规范成大写');
  ok(parseVrchatEventLine('not json') === null, '非 JSON → null');
  ok(parseVrchatEventLine('{"type":"process","event":"start","pid":0}') === null, 'pid=0 拒绝');
  ok(parseVrchatEventLine('{"type":"hotkey","key":"F12","pid":4321}') === null, '多字符热键拒绝');
  const errEvent = parseVrchatEventLine('{"type":"error","code":"hotkey.register-failed","error":"P 被占用"}');
  ok(errEvent?.code === 'hotkey.register-failed' && errEvent?.error === 'P 被占用', '监视器 error 事件可解析');
  ok(parseVrchatEventLine('{"type":"hack","pid":4321}') === null, '未知事件类型拒绝');
  ok(parseVrchatEventLine('{"type":"process","event":"start","pid":1}' + 'x'.repeat(5000)) === null, '超长行拒绝');
}

console.log('## 3. 进程状态机：只有新 PID 才算新进程');
{
  const tracker = createVrchatProcessTracker({ now: () => 1000 });
  ok(tracker.feed({ type: 'process', event: 'start', pid: 10, hwnd: 1 }).kind === 'start', '首次 start → start');
  ok(tracker.feed({ type: 'process', event: 'start', pid: 10, hwnd: 1 }).kind === 'seen', '同 PID 重复 start → seen（不重复开对话）');
  ok(tracker.feed({ type: 'foreground', pid: 10, foreground: true }).kind === 'foreground', '前台变化 → foreground');
  ok(tracker.feed({ type: 'hotkey', pid: 10, key: 'P' }).kind === 'hotkey', '匹配 PID 的热键 → hotkey');
  ok(tracker.feed({ type: 'hotkey', pid: 11, key: 'P' }).kind === 'ignored', '不匹配 PID 的热键 → ignored');
  const switched = tracker.feed({ type: 'process', event: 'start', pid: 11, hwnd: 2 });
  ok(switched.kind === 'switch' && switched.previousPid === 10, 'PID 变化 → switch（上一次 PID 带出来）');
  const exited = tracker.feed({ type: 'process', event: 'exit', pid: 11 });
  ok(exited.kind === 'exit' && tracker.snapshot().active === false, 'exit → 非活跃');
  ok(tracker.feed({ type: 'process', event: 'exit', pid: 11 }).kind === 'ignored', '重复 exit → ignored');
  ok(tracker.feed({ type: 'foreground', pid: 11, foreground: true }).kind === 'ignored', '退出后的 foreground → ignored');
  const restarted = tracker.feed({ type: 'process', event: 'start', pid: 11, hwnd: 2 });
  ok(restarted.kind === 'start', '同一 PID 重新启动（先 exit）→ start');
  ok(tracker.feed({ type: 'error', code: 'hotkey.register-failed', error: 'x' }).kind === 'error', 'error 事件透传给服务层');
}

console.log('## 4. 现场提示词：说清“能看到什么/看不到什么”');
{
  const block = buildVrchatSceneBlock({ pid: 4321, foreground: true, windowWidth: 1280, windowHeight: 720, reason: 'hotkey', key: 'P', now: Date.UTC(2026, 10, 8, 3, 0), replyMaxChars: 180 });
  for (const needle of ['【VRChat 现场', 'PID 4321', '正在前台', 'mcp__vrchat__vrchat_observe', '看不到桌面', '按下了 P', '不超过 180 字']) {
    ok(block.includes(needle), `现场提示包含「${needle}」`);
  }
  ok(!block.includes('你可以看到桌面'), '不暗示能看到桌面');
  const background = buildVrchatSceneBlock({ pid: 1, foreground: false, reason: 'user-text' });
  ok(background.includes('在后台') && background.includes('主人在 VRChat 里对你说话'), '后台状态 + 用户文本原因');
  ok(background.includes('vrchat.not-foreground') && background.includes('不要硬试'), '后台时提前说明截图会失败（避免无意义工具调用）');
  const first = buildVrchatFirstTurnBlock({ roleName: '小肥鱼', persona: 'P'.repeat(9000), memory: '还记得主人', purpose: '想问他今天累不累' });
  ok(first.includes('你是「小肥鱼」') && first.includes('【人格卡') && first.includes('【记忆卡') && first.includes('【你最近心里惦记的事'), '首轮带人格/记忆/目的');
  ok(first.includes('不要把这些细节说给旁人听'), '首轮明确：记忆是私事，VRChat 里可能有别人');
  ok(first.includes('…'), '超长人格被裁剪（不无限膨胀）');
  ok(first.length < 9000, '首轮块有总长度上限');
  ok(buildVrchatFirstTurnBlock({}).includes('你在这个世界里是谁'), '没有角色时也有兜底标题');
}

console.log('## 5. 跨平台提示：只在主人私聊、且状态新鲜时出现');
{
  const fresh = { active: true, pid: 42, foreground: true, heartbeatAt: Date.now() };
  const notice = buildVrchatCrossPlatformNotice(fresh);
  ok(notice.includes('【VRChat】') && notice.includes('进程 42') && notice.includes('正在前台'), '新鲜状态 → 有提示');
  ok(buildVrchatCrossPlatformNotice({ ...fresh, heartbeatAt: Date.now() - 60000 }) === '', '心跳过期 → 不提示（进程崩了不误导模型）');
  ok(buildVrchatCrossPlatformNotice({ ...fresh, active: false }) === '', '非活跃 → 不提示');
  ok(buildVrchatCrossPlatformNotice({ active: true, pid: 1 }) === '', '没有 heartbeatAt 的旧状态 → 不提示');
  const behind = buildVrchatCrossPlatformNotice({ active: true, pid: 1, foreground: false, heartbeatAt: Date.now() - 5000 });
  ok(behind.includes('进程 1') && !behind.includes('正在前台'), '后台状态不写“正在前台”');
}

console.log('## 6. 回复抽取 / 路径 / 热键节流');
{
  const text = extractAssistantText({ content: [{ type: 'text', text: ' 你好 ' }, { type: 'tool-call', name: 'x' }, { type: 'text', text: '世界' }] });
  ok(text === '你好\n世界', '只抽 text 块并 trim');
  ok(extractAssistantText({ content: [{ type: 'tool-call' }] }) === '', '纯工具调用 → 空回复');
  ok(extractAssistantText({ text: 'fallback' }) === 'fallback', '兼容 message.text');
  ok(isPathInside('C:\\a\\b', 'C:\\a\\b\\shot.jpg') === true, '子文件在目录内');
  ok(isPathInside('C:\\a\\b', 'C:\\a\\bc\\shot.jpg') === false, '同前缀但不同目录 → 拒绝');
  ok(isPathInside('C:\\a\\b', 'C:\\a\\b\\..\\evil.jpg') === false, '路径穿越 → 拒绝');
  ok(shouldAcceptHotkey(0, 1000, 1500) === true, '第一次热键接受');
  ok(shouldAcceptHotkey(1000, 1400, 1500) === false, '按住/连按在窗口内 → 拒绝');
  ok(shouldAcceptHotkey(1000, 2600, 1500) === true, '超过窗口 → 接受');
}

console.log('## 6.5 ASR 结果收敛 / 上下文 / WAV 封装');
{
  const payload = {
    text: '各位好，讨论路线图。技术团队有风险。',
    segments: [
      { start: 0.16, end: 4.64, speaker: 'S01', text: '各位好，讨论路线图。' },
      { start: 5.78, end: 9.88, speaker: 'S02', text: '技术团队有风险。' },
    ],
    speakers: ['S01', 'S02'],
    duration: 12,
  };
  const r = normalizeAsrResult(payload);
  ok(r.segments.length === 2 && r.speakers.join(',') === 'S01,S02', '按 ASR 响应保留 segments/speakers');
  ok(r.text.startsWith('各位好') && r.duration === 12, '保留整段 text 与 duration');
  const block = buildAsrContextBlock(r, { speaker: '主人', isTarget: true, confidence: 0.93 });
  for (const needle of ['【VRChat 语音', 'S01', 'S02', '0.2–4.6s', '识别', '临时', '主人', '0.93', '2 位说话人']) {
    ok(block.includes(needle), `上下文包含「${needle}」`);
  }
  ok(!block.includes('undefined'), '上下文没有 undefined');
  const plain = buildAsrContextBlock(r, { diarization: false });
  ok(plain.includes('没有说话人分离') && !plain.includes('S01') && !plain.includes('2 位说话人'), '关闭说话人识别后不再提 S01/S02');
  ok(plain.includes('整段：各位好'), '关闭后按整段文本，不按说话人分段');
  const noSeg = normalizeAsrResult({ text: '只有文本', duration: 3 });
  ok(noSeg.segments.length === 0 && buildAsrContextBlock(noSeg).includes('整段：只有文本'), '无 segments 时用整段文本');
  const bad = normalizeAsrResult({ segments: [null, { text: '' }, { start: 'x', end: 'y', speaker: 1, text: '坏字段也能用' }], text: '' });
  ok(bad.segments.length === 1 && bad.segments[0].text === '坏字段也能用' && bad.segments[0].start === 0, '坏字段被收敛');
  const capped = normalizeAsrResult({
    segments: Array.from({ length: 300 }, (_, i) => ({ start: i, end: i + 1, speaker: 'S01', text: 'x' })),
    text: 'x'.repeat(9000),
  });
  ok(capped.segments.length === 200 && capped.truncated === true && capped.text.length <= 6000, '超长结果有上限并标记截断');

  const pcm = Buffer.alloc(320);
  const wav = pcm16ToWav(pcm, { sampleRate: 16000, channels: 1 });
  ok(wav.toString('ascii', 0, 4) === 'RIFF' && wav.toString('ascii', 8, 12) === 'WAVE', 'PCM 包成 WAV');
  ok(wav.length === 44 + pcm.length && wav.readUInt32LE(24) === 16000 && wav.readUInt16LE(22) === 1 && wav.readUInt16LE(34) === 16, 'WAV 头采样率/声道/位深正确');
  ok(pcm16ToWav(wav) === wav, '已是 WAV 不二次包头');

  ok(normalizeAsrUrl('http://127.0.0.1:8099') === 'http://127.0.0.1:8099/v1/audio/transcriptions', '只填 base 自动补端点');
  ok(normalizeAsrUrl('http://host:9000/custom/asr') === 'http://host:9000/custom/asr', '完整端点原样保留');
  ok(normalizeAsrUrl('not a url', 'http://fallback/x') === 'http://fallback/x', '坏地址回落默认');
  ok(asrHealthUrl('http://127.0.0.1:8099/v1/audio/transcriptions') === 'http://127.0.0.1:8099/health', 'health 由 origin 推出');
}

console.log('## 6.6 OSC chatbox 编码');
{
  const clipped = clampChatboxText('a'.repeat(200));
  ok(clipped.truncated === true && Array.from(clipped.text).length === 144 && clipped.text.endsWith('…'), 'chatbox 按 Unicode 码点截到 144 字');
  const message = buildChatboxMessage('你好，VRChat');
  const decoded = decodeOscMessage(encodeOscMessage(message.address, message.args));
  ok(decoded.address === '/chatbox/input' && decoded.tags === 'sT', 'OSC /chatbox/input 是 (string, bool) 两参数（bool 用 T）');
  ok(decoded.args[0] === '你好，VRChat' && decoded.args[1] === true && decoded.args.length === 2, 'OSC chatbox 文本/立即发送参数正确');
  const typing = decodeOscMessage(encodeOscMessage('/chatbox/typing', [true]));
  ok(typing.address === '/chatbox/typing' && typing.args[0] === true, 'OSC /chatbox/typing 编码正确');
  ok(clampChatboxText('a\r\nb').text === 'a\nb', '保留换行、去掉 CR');
}

console.log('## 6.7 听到播报时序');
{
  const now = 100000;
  ok(computeHeardDelay({ now, ttsBusyUntil: now + 5000, lastChatboxAt: now - 1000 }) === 5000, '上一段 TTS 没结束 → 等到结束');
  ok(computeHeardDelay({ now, ttsBusyUntil: 0, lastChatboxAt: now - 1000 }) === 1000, 'TTS 未知 → 上一条消息后补 2s');
  ok(computeHeardDelay({ now, ttsBusyUntil: 0, lastChatboxAt: 0 }) === 0, '没有上一段 → 不等待');
  ok(computeHeardDelay({ now, ttsBusyUntil: now + 99999, lastChatboxAt: 0, maxWaitMs: 15000 }) === 15000, '等待有 15s 上限');
}

console.log('## 7. 状态摘要');
{
  const status = summarizeVrchatStatus({
    config: { enabled: true },
    state: { active: true, pid: 7, foreground: true, hwnd: 8 },
    watcher: { running: true, restarts: 2, lastError: '', startedAt: 'x' },
    sessionId: 'vrchat-a-7-x',
    lastError: 'boom',
    outbox: { count: 3 },
  });
  ok(status.ok === true && status.active === true && status.pid === 7 && status.sessionId === 'vrchat-a-7-x', '核心字段透出');
  ok(status.watcher.running === true && status.watcher.restarts === 2 && status.lastError === 'boom', 'watcher / 最近错误可见');
  ok(status.capture.maxWidth === DEFAULT_VRCHAT_CONFIG.capture.maxWidth, 'capture 使用默认值');
}

// ── 2. preset / patch / setup 静态契约 ─────────────────────────────────────
console.log('## 8. preset / 守卫 / patch / setup');
{
  const presetDir = path.join(ROOT, 'dsh', 'agent-presets', 'vrchat');
  const cordis = fs.readFileSync(path.join(presetDir, 'agent.cordis.yml'), 'utf8');
  ok(cordis.includes('./vrchat-tool-guard.mjs'), 'preset 挂了 vrchat 守卫');
  ok(cordis.includes('mcp__vrchat__vrchat_observe'), 'preset 告诉模型怎么用眼睛');
  ok(cordis.includes('陌生人') && cordis.includes('私密细节'), 'preset 禁止向 VRChat 陌生人泄露私事');
  ok(/id:\s*tool-web[\s\S]{0,160}search:\s*false[\s\S]{0,80}fetch:\s*false/.test(cordis), '关闭内置 web 搜索/抓取（避免绕过安全 MCP）');
  ok(!/id:\s*(tool-fs|tool-pwsh|tool-bash|tool-subagent|tool-workflow)/.test(cordis), '不挂载任何本地执行/文件工具行');
  ok(fs.existsSync(path.join(presetDir, 'preset.yml')), 'preset.yml 存在');
  const meta = fs.readFileSync(path.join(presetDir, 'preset.yml'), 'utf8');
  ok(meta.includes('name:') && meta.includes('order: 12'), 'preset 元数据完整');

  const patchFile = path.join(ROOT, 'plugins', 'surfcore', 'presets', 'vrchat.patch.yml');
  ok(fs.existsSync(patchFile), '生成的 patch 存在');
  const patch = fs.readFileSync(patchFile, 'utf8');
  ok(patch.includes('surfcore/vrchat-tool-guard.mjs'), 'patch 里的守卫是裸说明符（0.1.7 可解析）');
  ok(!patch.includes('./vrchat-tool-guard.mjs'), 'patch 里不残留相对守卫名');
  ok(patch.includes('id: vrchat') && patch.includes("@deepseek-ai/dsh-agent-preset"), 'patch 形状正确');

  const setup = fs.readFileSync(path.join(ROOT, 'scripts', 'setup-dsh.mjs'), 'utf8');
  ok(setup.includes("'mcp-vrchat'") && setup.includes("mcp-vrchat.js"), 'setup 会安装 mcp-vrchat');
  const bundlePkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'surfcore', 'package.json'), 'utf8'));
  ok(bundlePkg.dsh?.bundle?.patch?.includes('./presets/vrchat.patch.yml'), 'bundle 声明了 vrchat patch');
  ok(bundlePkg.files?.includes('runtime'), 'runtime（PowerShell 脚本）进发布包');

  const guardMod = await import(pathToFileURL(path.join(ROOT, 'plugins', 'surfcore', 'vrchat-tool-guard.mjs')).href);
  const restricted = [];
  let guardFn = null;
  guardMod.apply({ tools: { restrict: ({ deny }) => restricted.push(...deny), guard: (fn) => { guardFn = fn; } } });
  ok(restricted.includes('pwsh') && restricted.includes('read') && restricted.includes('dev_install_package'), '守卫隐藏本地/开发工具');
  ok(guardFn({ name: 'mcp__vrchat__vrchat_observe' }) === undefined, '放行 vrchat_observe');
  ok(guardFn({ name: 'mcp__web-search-safe__web_search' }) === undefined, '放行只读联网');
  ok(guardFn({ name: 'ask_user_question' }) === undefined, '放行无害模型侧工具');
  for (const denied of ['mcp__snowluma__qq_send_message', 'mcp__snowluma__qq_reply', 'bash', 'read', 'mcp__other__x', '']) {
    ok(typeof guardFn({ name: denied }) === 'string', `拒绝 ${denied || '(空名)'}`);
  }
}

console.log('## 8.5 设置页 VRChat 标签');
{
  const client = fs.readFileSync(path.join(ROOT, 'plugins', 'surfcore', 'lib', 'client.js'), 'utf8');
  ok(client.includes('function VrchatTab'), '设置页有独立的 VrchatTab');
  ok(client.includes('["vrchat", "VRChat"]'), '标签栏注册了 VRChat');
  ok(client.includes('h(VrchatTab, { toast: notify'), '主组件渲染 VrchatTab，并传 notify 函数（不是字符串）');
  for (const route of ['/vrchat/status', '/vrchat/observe', '/vrchat/attach', '/vrchat/restart-watcher', '/vrchat/open-shots', '/vrchat/asr-test', '/vrchat/ear-devices', '/vrchat/ear-install', '/vrchat/ear-restart', '/vrchat/voice-devices', '/vrchat/chatbox-test', '/vrchat/voice-test']) {
    ok(client.includes(route), `前端调用 ${route}`);
  }
  const index = fs.readFileSync(path.join(ROOT, 'plugins', 'surfcore', 'lib', 'index.js'), 'utf8');
  ok(index.includes('function handleVrchat'), '宿主有 handleVrchat');
  ok(index.includes('${API_PREFIX}/vrchat'), '宿主注册 /api/vrchat 路由');
  ok(index.includes("suffix === '/observe'") && index.includes("suffix === '/restart-watcher'") && index.includes("suffix === '/open-shots'"), '截图/重启监视器/打开截图目录接口存在');
  ok(index.includes("suffix === '/asr-test'"), '设置页有 ASR 连接测试接口（只读 /health）');
  ok(index.includes("suffix === '/ear-devices'") && index.includes("suffix === '/ear-install'") && index.includes("suffix === '/ear-restart'"), '耳朵设备/安装/重启接口存在');
  ok(index.includes("suffix === '/voice-devices'") && index.includes("suffix === '/chatbox-test'") && index.includes("suffix === '/voice-test'"), 'OSC/语音测试接口存在');
  ok(fs.existsSync(path.join(ROOT, 'plugins', 'surfcore', 'runtime', 'vrchat-ear.py')), '耳朵 Python 采集脚本存在');
  ok(fs.existsSync(path.join(ROOT, 'plugins', 'surfcore', 'runtime', 'vrchat-voice.py')), '虚拟麦克风 Python 播放脚本存在');
  ok(fs.existsSync(path.join(ROOT, 'plugins', 'surfcore', 'runtime', 'vrchat-edge-tts.py')), 'Edge TTS Python helper 存在');
  ok(fs.existsSync(path.join(ROOT, 'src', 'edge-tts.js')), 'Edge TTS Node 客户端存在');
  ok(client.includes('Edge TTS') && client.includes('["voiceOut", "provider"]'), '设置页有 Edge TTS 选项');
  ok(client.includes('["voiceOut", "echoHeard"]'), '设置页有「回复前显示听到的话」开关');
  ok(client.includes('["move", "url"]') && client.includes('/vrchat/move-test'), '设置页有移动执行层地址/健康检查');
  ok(client.includes('["ear", "minSpeechMs"]'), '设置页有最短语音（2 秒）字段');
  ok(client.includes('["asr", "diarization"]') && client.includes('说话人识别'), '设置页有说话人识别开关');
  const mcp = fs.readFileSync(path.join(ROOT, 'src', 'mcp-vrchat.js'), 'utf8');
  ok(mcp.includes("'vrchat_say'") && mcp.includes("'/speak'"), 'MCP 有 vrchat_say → /speak');
  const preset = fs.readFileSync(path.join(ROOT, 'dsh', 'agent-presets', 'vrchat', 'agent.cordis.yml'), 'utf8');
  ok(preset.includes('mcp__vrchat__vrchat_say'), 'VRChat prompt 要求用 vrchat_say 说话');
  const external = fs.readFileSync(path.join(ROOT, 'plugins', 'surfcore', 'lib', 'vrchat-api.js'), 'utf8');
  ok(external.includes("suffix === '/asr'") && external.includes('readBinaryBody'), '外部令牌口有 /asr 二进制音频接收');
  ok(external.includes('handleAudio'), '外部 /asr 调用服务的 handleAudio');
}

console.log('## 9. 桥接接线（静态）与 PowerShell 脚本');
{
  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  ok(bridge.includes('buildVrchatCrossPlatformNotice'), '桥接引用场景提示实现');
  ok(bridge.includes('withVrchatContext'), '桥接有 VRChat 上下文函数');
  ok((bridge.match(/const composedPrompt = withVrchatContext/g) || []).length >= 2, '两条投递路径都接上了（一代/二代）');
  ok(bridge.includes("startsWith('private:')"), '只对私聊注入');
  ok(bridge.includes('!cfg.ownerQQ'), '没配主人时不注入（避免向所有私聊泄露主人在玩游戏）');
  ok(bridge.includes('noticeInPrivateChat !== false'), '尊重统一配置开关');

  for (const name of ['vrchat-watch.ps1', 'vrchat-capture.ps1']) {
    const file = path.join(ROOT, 'plugins', 'surfcore', 'runtime', name);
    const bytes = fs.readFileSync(file);
    ok(bytes.length > 100, `${name} 存在且非空`);
    ok(bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF, `${name} 带 UTF-8 BOM（PS 5.1 需要）`);
    const text = bytes.toString('utf8');
    ok(text.includes('VrcWatchWin32') || text.includes('VrcCaptureWin32'), `${name} 含 Win32 声明`);
  }
  ok(fs.readFileSync(path.join(ROOT, 'plugins', 'surfcore', 'runtime', 'vrchat-capture.ps1'), 'utf8').includes('vrchat.not-foreground'), '截图脚本区分“不在前台”错误');
  const watchText = fs.readFileSync(path.join(ROOT, 'plugins', 'surfcore', 'runtime', 'vrchat-watch.ps1'), 'utf8');
  ok(watchText.includes('RegisterHotKey') && watchText.includes('UnregisterHotKey'), '监视脚本用 RegisterHotKey 截获 P（不再传给游戏）');
  ok(!/GetAsyncKeyState\s*\(/.test(watchText), '不再用只“偷看”的 GetAsyncKeyState（否则 P 会同时触发游戏菜单）');
}

// ── 3. 本地令牌接口行为 ─────────────────────────────────────────────────────
console.log('## 10. 本地接口：令牌 / 同源 / 路由');
{
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrchat-api-'));
  const TOKEN = 'c'.repeat(48);
  const BASE = 'http://127.0.0.1:57981';
  const PREFIX = '/dsh-surfcore/vrchat-api';
  let called = [];
  const vrchat = {
    token: () => TOKEN,
    hostFile: path.join(stateDir, 'vrchat', 'host.json'),
    status: () => ({ ok: true, active: true, pid: 42, foreground: true, sessionId: 's1' }),
    attach: async ({ pid = 0, force = false } = {}) => ({ ok: true, pid, force }),
    say: async (text) => (text ? { ok: true, text } : { ok: false, code: 'vrchat.empty-text', error: '文本为空', hint: '传一段非空文本' }),
    hotkey: async (key) => ({ ok: true, key }),
    observe: async () => ({ ok: false, code: 'vrchat.not-foreground', error: 'VRChat 不在前台', hint: '先切回游戏' }),
    moveControl: async (body) => ({ ok: true, action: body.action, status: 'idle' }),
    handleAudio: async ({ audio, mimeType, meta }) => ({ ok: true, bytes: audio.length, mimeType, meta }),
    reloadConfig: () => ({ enabled: true }),
    waitForEvents: async (since) => ({ events: since < 1 ? [{ id: 1, type: 'reply', text: 'hi' }] : [], cursor: 1 }),
  };
  const api = createVrchatApiService({ vrchat, stateDir, pluginLog: () => {} });

  function makeReq({ method = 'GET', headers = {}, body = null } = {}) {
    const handlers = {};
    const req = {
      method, headers,
      on(evt, fn) { handlers[evt] = fn; return req; },
      destroy() {},
      flush() { if (body !== null) handlers.data?.(Buffer.from(body)); handlers.end?.(); },
    };
    return req;
  }
  function makeRes() {
    return {
      statusCode: 0, headers: {}, body: '',
      writeHead(code, headers) { this.statusCode = code; this.headers = headers || {}; },
      end(chunk) { this.body = chunk === undefined || chunk === null ? '' : String(chunk); },
    };
  }
  async function call({ method = 'GET', pathname = '/health', headers = {}, body = null, query = '' } = {}) {
    const req = makeReq({ method, headers, body });
    const res = makeRes();
    const url = new URL(`${BASE}${PREFIX}${pathname}${query}`);
    const pending = api.handle(req, res, url);
    req.flush();
    await pending;
    let data = null;
    try { data = JSON.parse(res.body); } catch {}
    return { res, data, called };
  }

  const loopback = { host: '127.0.0.1:57981', 'x-vrchat-token': TOKEN };
  const jsonPost = (extra = {}) => ({ ...loopback, 'content-type': 'application/json', ...extra });

  const noToken = await call({ headers: { host: '127.0.0.1:57981' } });
  ok(noToken.res.statusCode === 401, '不带令牌 → 401');
  const wrong = await call({ headers: { host: '127.0.0.1:57981', 'x-vrchat-token': 'd'.repeat(48) } });
  ok(wrong.res.statusCode === 401 && !JSON.stringify(wrong.data).includes(TOKEN), '令牌错误 → 401 且不回显令牌');
  const okStatus = await call({ headers: loopback, pathname: '/status' });
  ok(okStatus.res.statusCode === 200 && okStatus.data?.pid === 42, '令牌正确 → /status 200');
  const queryToken = await call({ headers: { host: '127.0.0.1:57981' }, pathname: '/health', query: `?token=${TOKEN}` });
  ok(queryToken.res.statusCode === 200, '?token= 也接受');
  const notJson = await call({ method: 'POST', headers: loopback, pathname: '/attach', body: '{}' });
  ok(notJson.res.statusCode === 415 && notJson.data?.code === 'vrchat.json-required', '写操作缺 JSON Content-Type → 415');
  const crossOrigin = await call({ method: 'POST', headers: { ...jsonPost(), origin: 'http://evil.test' }, pathname: '/attach', body: '{}' });
  ok(crossOrigin.res.statusCode === 403 && crossOrigin.data?.code === 'vrchat.cross-origin', '跨站写 → 403');
  const attached = await call({ method: 'POST', headers: jsonPost(), pathname: '/attach', body: JSON.stringify({ pid: 42, force: true }) });
  ok(attached.res.statusCode === 200 && attached.data?.ok === true && attached.data?.pid === 42, '/attach 透传 pid/force');
  const emptySay = await call({ method: 'POST', headers: jsonPost(), pathname: '/say', body: JSON.stringify({ text: '' }) });
  ok(emptySay.res.statusCode === 400 && emptySay.data?.code === 'vrchat.empty-text' && emptySay.data?.hint, '空文本 → 400 + code + hint');
  const observed = await call({ method: 'POST', headers: jsonPost(), pathname: '/observe', body: '{}' });
  ok(observed.res.statusCode === 200 && observed.data?.ok === false && observed.data?.code === 'vrchat.not-foreground', '/observe 失败保留 code（给 MCP 转成可行动文案）');
  const moved = await call({ method: 'POST', headers: jsonPost(), pathname: '/move', body: JSON.stringify({ action: 'status' }) });
  ok(moved.res.statusCode === 200 && moved.data?.ok === true && moved.data?.action === 'status', '/move 透传 action 给移动适配层');
  const audioBytes = Buffer.from('RIFFxxxxWAVE');
  const audioCall = await call({
    method: 'POST',
    headers: { ...loopback, 'content-type': 'audio/wav' },
    pathname: '/asr',
    query: '?sampleRate=16000&channels=1&speaker=主人&isTarget=1&confidence=0.91',
    body: audioBytes,
  });
  ok(audioCall.res.statusCode === 200 && audioCall.data?.ok === true && audioCall.data?.bytes === audioBytes.length, '/asr 接收原始音频并透传字节');
  ok(audioCall.data?.mimeType === 'audio/wav' && audioCall.data?.meta?.isTarget === true && audioCall.data?.meta?.speaker === '主人', '/asr 解析音频类型与说话人参数');
  const badMime = await call({ method: 'POST', headers: { ...loopback, 'content-type': 'text/plain' }, pathname: '/asr', body: 'not audio' });
  ok(badMime.res.statusCode === 415 && badMime.data?.code === 'vrchat.asr-mime', '非音频类型 → 415 + code');
  const events = await call({ headers: loopback, pathname: '/events', query: '?since=0' });
  ok(events.res.statusCode === 200 && events.data?.events?.[0]?.id === 1, '/events 返回增量');
  const unknown = await call({ headers: loopback, pathname: '/nope' });
  ok(unknown.res.statusCode === 404 && unknown.data?.code === 'vrchat.unknown-route', '未知路由 → 404 + code');

  fs.rmSync(stateDir, { recursive: true, force: true });
}

// ── 结果 ────────────────────────────────────────────────────────────────────
if (failures) {
  console.error(`\n❌ ${failures} 项失败`);
  process.exit(1);
}
console.log('\n✅ VRChat 接入回归通过');
