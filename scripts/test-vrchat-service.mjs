// VRChat 服务端（plugins/surfcore/lib/vrchat.js）的离线行为回归。
//
// 为什么需要它：
//   test-vrchat.mjs 钉住纯逻辑与接口，但证明不了「新进程真的会建一条带 vrchat preset 的会话、
//   第一条提示词真的带人格/现场、回复真的会进 outbox」。这些接错时不会自己报错，
//   只表现为“VRChat 里叫了没反应”，必须在注册期用假 ctx 跑一遍。
//
// 不碰真实 ~/.dsh：在 import 之前把 DSH_HOME/USERPROFILE 指到临时目录。
// 不启 PowerShell：config.autoDetect=false，只测 attach/say/会话事件。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { decodeOscMessage } from '../src/vrchat-osc.js';

let failures = 0;
const ok = (cond, label) => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vrchat-service-'));
const runGit = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
runGit(tmp, ['init', '--quiet', '--template=']);
process.env.DSH_HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.HOME = tmp;
const qqRoot = path.join(tmp, 'qq');
const qqConfigPath = path.join(qqRoot, 'config.json');
fs.mkdirSync(path.join(qqRoot, 'src'), { recursive: true });
fs.writeFileSync(path.join(qqRoot, 'src', 'bridge.js'), '', 'utf8');
fs.writeFileSync(qqConfigPath, '{}', 'utf8');
process.env.SURFCORE_ROOT = qqRoot;
fs.mkdirSync(path.join(tmp, 'surfcore'), { recursive: true });
const oscSocket = dgram.createSocket('udp4');
await new Promise((resolve) => oscSocket.bind(0, '127.0.0.1', resolve));
const oscPort = oscSocket.address().port;
const oscPackets = [];
oscSocket.on('message', (buf) => oscPackets.push(buf));
fs.writeFileSync(path.join(tmp, 'surfcore', 'config.json'), JSON.stringify({
  vrchat: {
    enabled: true,
    autoDetect: false,
    osc: { enabled: true, host: '127.0.0.1', port: oscPort },
  },
}), 'utf8');

const { createVrchatService } = await import('../plugins/surfcore/lib/vrchat.js');
const { createVrchatApiService } = await import('../plugins/surfcore/lib/vrchat-api.js');

const prompts = [];
const promptSignals = [];
const created = [];
const cancelled = [];
const listeners = [];
const ctx = {
  sessionController: {
    create: async (params) => { created.push(params); },
    prompt: async (args, signal) => {
      // 模拟 DSH 0.2.1-rc.5 的真实签名：prompt(request, signal) 内部第一行 signal.throwIfAborted()。
      if (!signal || typeof signal.throwIfAborted !== 'function') {
        throw new TypeError("Cannot read properties of undefined (reading 'throwIfAborted')");
      }
      prompts.push(args);
      promptSignals.push(signal);
      return { ok: true };
    },
    cancel: async (args) => { cancelled.push(args); },
  },
  agentPresets: { list: async () => [{ id: 'vrchat' }, { id: 'qq-chat' }] },
  workspaceController: {
    create: async () => ({ created: true, workspace: { workspaceId: 'ws-vrchat' } }),
    rename: async () => {},
  },
  on: (name, fn) => { listeners.push(fn); return () => {}; },
};

try {
  console.log('## 1. 附着新进程 → 新会话 + 第一条提示词');
  const svc = createVrchatService({
    ctx,
    stateDir: path.join(tmp, 'surfcore'),
    currentDshUrl: () => 'http://127.0.0.1:1234',
    pluginLog: (line) => console.log(`  [log] ${line}`),
    version: 'test',
  });
  svc.start();
  ok(svc.status().active === false, '启动时没有 VRChat → 非活跃');
  ok(fs.existsSync(path.join(tmp, 'surfcore', 'vrchat', 'host-token')), '生成 host-token');
  ok(fs.existsSync(path.join(tmp, 'surfcore', 'vrchat', 'host.json')), '写 host.json（注入器发现文件）');

  const attached = await svc.attach({ pid: 1234 });
  const agentsDir = path.join(tmp, 'surfcore', 'vrchat', 'agents');
  fs.writeFileSync(path.join(agentsDir, 'runtime-sample.txt'), 'test only', 'utf8');
  assert.equal(fs.realpathSync(runGit(agentsDir, ['rev-parse', '--show-toplevel'])), fs.realpathSync(agentsDir));
  assert.equal(runGit(agentsDir, ['check-ignore', 'runtime-sample.txt']), 'runtime-sample.txt');
  assert.equal(runGit(agentsDir, ['ls-tree', '-r', 'HEAD']), '', '空基线不包含文件');
  assert.match(runGit(tmp, ['add', '--dry-run', '--all', '--', 'surfcore/vrchat/agents']), /surfcore\/vrchat\/agents/);
  ok(runGit(agentsDir, ['ls-files']).length === 0 && runGit(tmp, ['ls-files']).length === 0, 'VRChat 的 Git 根只到专用目录，运行文件被忽略且索引为空');
  ok(attached.ok === true && attached.active === true && attached.pid === 1234, 'attach 后状态活跃');
  ok(created.length === 1, '只建一条会话');
  ok(created[0].agentPreset === 'vrchat', '会话挂 vrchat preset（不是默认/QQ preset）');
  ok(created[0].workspaceId === 'ws-vrchat', '会话归到 VRChat 工作区');
  ok(/^vrchat-default-1234-/.test(created[0].sessionId), `会话 id 带 PID：${created[0].sessionId}`);
  ok(prompts.length === 1 && prompts[0].sessionId === created[0].sessionId, '第一条 prompt 送到这条会话');
  const first = prompts[0].content[0].text;
  ok(first.includes('【你在这个世界里是谁'), '首轮带人格身份');
  ok(first.includes('【VRChat 现场'), '首轮带现场块');
  ok(first.includes('mcp__vrchat__vrchat_observe'), '首轮告诉模型用眼睛');
  ok(prompts[0].mode === 'queue' && prompts[0].requestId, 'prompt 带 mode=queue 与 requestId');
  ok(promptSignals.length === 1 && promptSignals[0] instanceof AbortSignal, 'prompt 传入了 AbortSignal（DSH 0.2.1-rc.5 必需，否则 throwIfAborted 崩溃）');

  console.log('## 1.5 OSC chatbox 走真实 UDP');
  const chatbox = await svc.sendChatbox('你好，VRChat');
  await new Promise((resolve) => setTimeout(resolve, 80));
  const decoded = oscPackets.map((buf) => {
    try { return decodeOscMessage(buf); } catch { return null; }
  }).filter(Boolean);
  const input = decoded.find((msg) => msg.address === '/chatbox/input');
  ok(chatbox.ok === true && chatbox.text === '你好，VRChat', 'sendChatbox 返回 ok 与截断后文本');
  ok(input?.args?.[0] === '你好，VRChat' && input.args[1] === true && input.args.length === 2, 'UDP 收到 /chatbox/input 与文本（2 参数，bool=T）');
  const typingPackets = decoded.filter((msg) => msg.address === '/chatbox/typing');
  ok(typingPackets.length >= 1 && typingPackets.every((msg) => msg.args[0] === false), '发送前先发 /chatbox/typing false 关闭输入框');
  ok(!typingPackets.some((msg) => msg.args[0] === true), '不再发 typing true（打开输入框会吞掉 input）');

  const spoken = await svc.speak({ text: '这句话只发 chatbox' });
  await new Promise((resolve) => setTimeout(resolve, 80));
  const spokenInput = oscPackets.map((buf) => {
    try { return decodeOscMessage(buf); } catch { return null; }
  }).filter(Boolean).filter((msg) => msg.address === '/chatbox/input').at(-1);
  ok(spoken.ok === true && spokenInput?.args?.[0] === '这句话只发 chatbox', 'speak 在 TTS 未开启时仍发 chatbox');
  ok(spoken.voice?.ok === false && spoken.voice?.ignored === true, 'TTS 未开启 → 语音失败被忽略（不拖垮 chatbox）');

  console.log('## 2. 后续说话不重复灌人格（省 token）');
  await svc.say('你好呀');
  ok(prompts.length === 2, 'say 追加一轮');
  ok(prompts[1].content[0].text.includes('主人在 VRChat 里对你说话'), '带用户文本原因');
  ok(!prompts[1].content[0].text.includes('【你在这个世界里是谁'), '后续轮不重复人格卡');

  console.log('## 3. 回复进 outbox（注入器靠它拿到 AI 要说的话）');
  for (const fn of listeners) {
    fn({ id: created[0].sessionId }, {
      type: 'assistant/message',
      data: { turn: 1, message: { content: [{ type: 'text', text: '我看到一片星空。' }] } },
    });
    fn({ id: created[0].sessionId }, { type: 'turn/end', data: { turn: 1 } });
  }
  const events = svc.eventsSince(0);
  ok(events.length === 1 && events[0].text === '我看到一片星空。', 'assistant/message → outbox');
  ok(svc.eventsSince(1).length === 0, 'since 水位生效');
  ok(fs.existsSync(path.join(tmp, 'surfcore', 'vrchat', 'outbox.jsonl')), 'outbox 落盘（插件重启也留痕）');

  console.log('## 4. 状态 / 数据文件');
  const status = svc.status();
  ok(status.sessionId === created[0].sessionId && status.pid === 1234, 'status 回显会话与 PID');
  ok(status.replies === 1, 'status 回显回复数');
  const host = JSON.parse(fs.readFileSync(path.join(tmp, 'surfcore', 'vrchat', 'host.json'), 'utf8'));
  ok(host.baseUrl === 'http://127.0.0.1:1234' && host.api === '/dsh-surfcore/vrchat-api', 'host.json 带 baseUrl 与 api 前缀');
  ok(/^[a-f0-9]{32,96}$/.test(host.token), 'host.json 带 32+ 位 hex 令牌');
  ok(svc.tokenMatches(host.token) === true && svc.tokenMatches('deadbeef') === false, '令牌定长比较可用');

  console.log('## 5. 新 PID → 新会话（旧会话被取消在途回合，不删除）');
  const swapped = await svc.attach({ pid: 5678 });
  ok(swapped.pid === 5678 && created.length === 2, '第二个进程建第二条会话');
  ok(created[1].sessionId !== created[0].sessionId, '会话 id 不同');
  ok(cancelled.some((item) => item.sessionId === created[0].sessionId), '旧会话收到 cancel（不删历史）');
  const forced = await svc.attach({ pid: 5678, force: true });
  ok(forced.attached === 'force' && created.length === 3, 'force：同一 PID 也开新会话');
  ok(cancelled.some((item) => item.sessionId === created[1].sessionId), 'force 前取消上一条会话的在途回合');

  console.log('## 6. 缺 preset 时 fail-closed，并给可执行 hint');
  const badCtx = {
    ...ctx,
    agentPresets: { list: async () => [{ id: 'qq-chat' }] },
    sessionController: { ...ctx.sessionController, create: async () => { throw new Error('不该走到 create'); } },
  };
  const bad = createVrchatService({
    ctx: badCtx,
    stateDir: path.join(tmp, 'surfcore2'),
    currentDshUrl: () => 'http://127.0.0.1:1234',
    pluginLog: () => {},
    version: 'test',
  });
  bad.start();
  let caught = null;
  try { await bad.attach({ pid: 1111 }); } catch (error) { caught = error; }
  ok(caught?.code === 'vrchat.preset-missing', '缺 preset → code=vrchat.preset-missing');
  ok(String(caught?.hint || '').includes('setup-dsh.mjs'), 'hint 指向 setup-dsh.mjs');
  ok(bad.status().lastError.includes('preset'), '失败写进 status.lastError（用户在 /status 看得到）');
  bad.dispose();

  console.log('## 6.5 MCP 文本独立于语音队列');
  const configPath = path.join(tmp, 'surfcore', 'config.json');
  const rawConfig = fs.readFileSync(configPath, 'utf8');
  const parallelConfig = JSON.parse(rawConfig);
  let releaseTts;
  const ttsGate = new Promise((resolve) => { releaseTts = resolve; });
  const ttsRequests = [];
  const ttsCharacters = [];
  const api = createVrchatApiService({ vrchat: svc, stateDir: path.join(tmp, 'surfcore') });
  const httpServer = http.createServer(async (req, res) => {
    if (req.url === '/v1/speak/file') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { text, character } = JSON.parse(body);
      ttsRequests.push(text);
      ttsCharacters.push(character);
      await ttsGate;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: `${text} 测试失败` }));
    } else if (req.url === '/v1/audio/transcriptions') {
      req.resume();
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ text: '下一句输入' }));
    } else {
      await api.handle(req, res, new URL(req.url, 'http://127.0.0.1'));
    }
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${httpServer.address().port}`;
  parallelConfig.socialV2 = { voice: { tts: { enabled: true, route: 'local', endpoints: { local: base } } } };
  parallelConfig.vrchat.asr = { enabled: true, url: `${base}/v1/audio/transcriptions`, autoScreenshot: false };
  parallelConfig.vrchat.voiceOut = { provider: 'default', echoHeard: true, heardDisplayMs: 0 };
  fs.writeFileSync(configPath, JSON.stringify(parallelConfig), 'utf8');
  svc.reloadConfig();
  const speakAsync = async (text) => {
    const res = await fetch(`${base}/dsh-surfcore/vrchat-api/speak`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-vrchat-token': svc.token() },
      body: JSON.stringify({ text, waitForVoice: false }),
      signal: AbortSignal.timeout(3000),
    });
    return res.json();
  };
  try {
    const firstAsync = await speakAsync('第一条并行回复');
    assert.equal(firstAsync.voice?.queued, true);
    assert.deepEqual(ttsRequests, ['第一条并行回复'], '语音开始合成，但文本已经返回');
    assert.equal((await svc.handleAudio({ audio: Buffer.alloc(640), mimeType: 'audio/pcm' })).ok, true);
    const secondAsync = await speakAsync('第二条并行回复');
    assert.ok(!oscPackets.some((buf) => String(decodeOscMessage(buf).args[0]).startsWith('听到：')), '旧配置开启回显也不会发送识别原文');
    assert.equal(secondAsync.chatbox?.text, '第二条并行回复');
    assert.equal(secondAsync.voice?.queued, true);
    assert.equal(ttsRequests.length, 1, '第二条语音仍在队列中');
    await new Promise((resolve) => setTimeout(resolve, 80));
    ok(oscPackets.some((buf) => decodeOscMessage(buf).args[0] === '第二条并行回复'), 'TTS 尚未完成时 UDP 已收到第二条文本');
    releaseTts();
    const expectedError = '第二条并行回复 测试失败';
    const deadline = Date.now() + 3000;
    while (!svc.status().voiceOut.lastError.includes(expectedError) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(ttsRequests, ['第一条并行回复', '第二条并行回复']);
    ok(svc.status().voiceOut.lastError.includes(expectedError), '后台任务按序执行并在状态页显示失败');

    const cloudConfig = { socialV2: { voice: { tts: {
      enabled: true, route: 'cloud', character: 'configured-cloud', endpoints: { local: 'http://127.0.0.1:1', cloud: base },
    } } } };
    fs.writeFileSync(qqConfigPath, `\uFEFF${JSON.stringify(cloudConfig)}`, 'utf8');
    const cloudReply = await svc.testVoice('桥接配置中的云端语音');
    assert.equal(ttsRequests.at(-1), '桥接配置中的云端语音', 'VRChat 请求桥接配置选定的云端地址');
    assert.equal(ttsCharacters.at(-1), 'configured-cloud', '桥接设置优先于统一配置中的旧值');
    assert.ok(cloudReply.error.includes('桥接配置中的云端语音 测试失败'));

    cloudConfig.socialV2.voice.tts.enabled = false;
    fs.writeFileSync(qqConfigPath, JSON.stringify(cloudConfig), 'utf8');
    const disabledVoice = await svc.testVoice('不应发起合成');
    assert.equal(ttsRequests.length, 3);
    assert.equal(disabledVoice.code, 'vrchat.voice-tts-disabled');
    assert.ok(disabledVoice.hint && svc.status().voiceOut.lastError.includes('语音合成未开启'));
  } finally {
    releaseTts();
    await new Promise((resolve) => httpServer.close(resolve));
    fs.writeFileSync(configPath, rawConfig, 'utf8');
  }

  console.log('## 7. enabled=false：接口一律拒绝，不给“关掉了还能悄悄开”的后门');
  fs.writeFileSync(path.join(tmp, 'surfcore', 'config.json'), JSON.stringify({ vrchat: { enabled: false } }), 'utf8');
  const off = createVrchatService({
    ctx,
    stateDir: path.join(tmp, 'surfcore3'),
    currentDshUrl: () => 'http://127.0.0.1:1234',
    pluginLog: () => {},
    version: 'test',
  });
  off.start();
  const offAttach = await off.attach({ pid: 999 });
  ok(offAttach.ok === false && offAttach.code === 'vrchat.disabled', '关闭后 attach → vrchat.disabled');
  ok(offAttach.hint.includes('vrchat.enabled'), '关闭后 hint 指向 config 键');
  const offSay = await off.say('hi');
  ok(offSay.ok === false && offSay.code === 'vrchat.disabled', '关闭后 say → vrchat.disabled');
  const offObserve = await off.observe({ target: 'screen' });
  ok(offObserve.ok === false && offObserve.code === 'vrchat.disabled', '关闭后 observe → vrchat.disabled（不偷偷截图）');
  off.dispose();

  svc.dispose();
} finally {
  try { oscSocket.close(); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ ${failures} 项失败`);
  process.exit(1);
}
console.log('\n✅ VRChat 服务端回归通过');
