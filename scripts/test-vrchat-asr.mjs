// VRChat 语音识别（ASR）链路的离线回归。
//
// 真 ASR 服务不在测试里跑；这里起一个本机假 ASR：
//   POST /v1/audio/transcriptions -> 固定 segments（S01/S02）
//   GET  /health                 -> 固定状态
// 然后走真实 service.handleAudio：音频 → WAV 识别 → 上下文块 → DSH prompt。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

let failures = 0;
const ok = (cond, label) => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vrchat-asr-'));
process.env.DSH_HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.HOME = tmp;

let mode = 'ok';
const requests = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    requests.push({ method: req.method, url: req.url, contentType: req.headers['content-type'], bytes: body.length, body });
    res.setHeader('content-type', 'application/json; charset=utf-8');
    if (req.url === '/health') {
      if (mode === 'no-health') {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'no health endpoint' }));
        return;
      }
      res.end(JSON.stringify({ status: 'ok', model: 'test-asr-model', backend: 'CUDA', load_seconds: 0.55 }));
      return;
    }
    if (mode === 'error') {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: 'model not loaded' }));
      return;
    }
    if (mode === 'empty') {
      res.end(JSON.stringify({ text: '', segments: [], speakers: [], duration: 2 }));
      return;
    }
    if (mode === 'multipart') {
      if (!req.headers['content-type']?.startsWith('multipart/form-data; boundary=')) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'expected multipart audio' }));
        return;
      }
      res.end(JSON.stringify({ type: 'transcript.text.done', text: 'language Chinese<asr_text>各位好。' }));
      return;
    }
    res.end(JSON.stringify({
      text: '各位好，今天的会议主要讨论路线图。技术团队这边有个风险。',
      segments: [
        { start: 0.16, end: 4.64, speaker: 'S01', text: '各位好，今天的会议主要讨论路线图。' },
        { start: 5.78, end: 9.88, speaker: 'S02', text: '技术团队这边有个风险。' },
      ],
      speakers: ['S01', 'S02'],
      duration: 12,
      elapsed: 1.5,
      rtf: 0.13,
    }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const asrUrl = `http://127.0.0.1:${port}/v1/audio/transcriptions`;
fs.mkdirSync(path.join(tmp, 'surfcore'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'surfcore', 'config.json'), JSON.stringify({
  vrchat: {
    enabled: true,
    autoDetect: false,
    asr: { enabled: true, url: asrUrl, timeoutMs: 30000, autoScreenshot: false },
  },
}), 'utf8');

const { createVrchatService } = await import('../plugins/surfcore/lib/vrchat.js');
const { pcm16ToWav } = await import('../src/vrchat-asr.js');

const prompts = [];
const created = [];
const ctx = {
  sessionController: {
    create: async (params) => { created.push(params); },
    prompt: async (args, signal) => {
      if (!signal || typeof signal.throwIfAborted !== 'function') throw new TypeError('signal missing');
      prompts.push(args);
      return { ok: true };
    },
    cancel: async () => {},
  },
  agentPresets: { list: async () => [{ id: 'vrchat' }] },
  workspaceController: { create: async () => ({ created: true, workspace: { workspaceId: 'ws-vrchat' } }), rename: async () => {} },
  on: () => () => {},
};

const wav = pcm16ToWav(Buffer.alloc(320), { sampleRate: 16000, channels: 1 });

const svc = createVrchatService({
  ctx,
  stateDir: path.join(tmp, 'surfcore'),
  currentDshUrl: () => 'http://127.0.0.1:1234',
  pluginLog: () => {},
  version: 'test',
});

try {
  console.log('## 1. ASR 连接测试');
  svc.start();
  await svc.attach({ pid: 4321 });
  prompts.length = 0;
  const health = await svc.testAsr();
  ok(health.ok === true && health.model === 'test-asr-model' && health.backend === 'CUDA', 'testAsr 读 /health 并回传 model/backend');
  mode = 'no-health';
  const noHealth = await svc.testAsr();
  ok(noHealth.ok === true && noHealth.health === 'unavailable' && String(noHealth.warning || '').includes('/health'), '没有 /health 的 ASR 不阻塞，提示直接转写');
  mode = 'ok';

  console.log('## 2. WAV 音频：转写 → 上下文 → prompt');
  const result = await svc.handleAudio({
    audio: wav,
    mimeType: 'audio/wav',
    meta: { speaker: '主人', isTarget: true, confidence: 0.91 },
  });
  ok(result.ok === true && result.transcription.segments.length === 2, 'handleAudio 返回两条 segment');
  const asrRequest = requests.find((item) => item.url === '/v1/audio/transcriptions');
  ok(asrRequest?.contentType === 'audio/wav', '原始 WAV 按 audio/wav 发出');
  ok(asrRequest?.bytes === wav.length, '音频字节原样转发');
  ok(prompts.length === 1, '只投递一轮 prompt');
  const text = prompts[0].content[0].text;
  for (const needle of ['【VRChat 语音', 'S01', 'S02', '0.2–4.6s', '各位好', '风险', '主人', '0.91', '识别', '临时']) {
    ok(text.includes(needle), `上下文包含「${needle}」`);
  }
  ok(!text.includes('【画面】'), 'autoScreenshot=false 时不提画面');
  ok(prompts[0].content.length === 1, 'autoScreenshot=false 时不带图片块');

  console.log('## 2.1 llama.cpp 表单上传');
  const configFile = path.join(tmp, 'surfcore', 'config.json');
  const rawConfig = fs.readFileSync(configFile, 'utf8');
  const multipartConfig = JSON.parse(rawConfig);
  multipartConfig.vrchat.asr.requestFormat = 'multipart';
  multipartConfig.vrchat.asr.diarization = false;
  fs.writeFileSync(configFile, JSON.stringify(multipartConfig), 'utf8');
  svc.reloadConfig();
  mode = 'multipart';
  const multipart = await svc.transcribeAudio({ audio: wav });
  const formRequest = requests.at(-1);
  const form = await new Response(formRequest.body, { headers: { 'content-type': formRequest.contentType } }).formData();
  const file = form.get('file');
  ok(file?.name === 'audio.wav' && file.type === 'audio/wav' && Buffer.from(await file.arrayBuffer()).equals(wav), 'file 字段包含原样 WAV 和正确的文件类型');
  ok(multipart.result.text === '各位好。' && multipart.result.segments.length === 0, '移除 Qwen 语言前缀，保留整段转写');
  fs.writeFileSync(configFile, rawConfig, 'utf8');
  svc.reloadConfig();

  console.log('## 2.5 ASR 返回空：不触发模型回合');
  mode = 'empty';
  prompts.length = 0;
  const empty = await svc.handleAudio({ audio: wav, mimeType: 'audio/wav', meta: {} });
  ok(empty.ok === true && empty.skipped === 'empty-asr', '空 ASR 返回 ok + skipped=empty-asr');
  ok(prompts.length === 0, '空 ASR 不投递 prompt（不叫醒模型）');
  mode = 'ok';

  console.log('## 3. PCM 输入：自动包 WAV');
  const pcmRequest = await svc.handleAudio({
    audio: Buffer.alloc(640),
    mimeType: 'application/octet-stream',
    meta: { sampleRate: 16000, channels: 1 },
  });
  ok(pcmRequest.ok === true, 'PCM 也能转写');
  const pcmSent = requests.filter((item) => item.url === '/v1/audio/transcriptions').at(-1);
  ok(pcmSent?.contentType === 'audio/wav' && pcmSent.body.toString('ascii', 0, 4) === 'RIFF', 'PCM 被包成 WAV 再发');
  ok(pcmSent?.body.length === 44 + 640, 'WAV 头 + 原始 PCM 长度正确');

  console.log('## 4. ASR 失败：返回 code/hint，完全静默');
  mode = 'error';
  prompts.length = 0;
  const failed = await svc.handleAudio({ audio: wav, mimeType: 'audio/wav', meta: {} });
  ok(failed.ok === false && failed.code === 'vrchat.asr-http', 'ASR 500 → code=vrchat.asr-http');
  ok(String(failed.hint || '').length > 0, '失败带下一步 hint');
  ok(prompts.length === 0, '失败不投递 prompt（不叫醒模型）');

  console.log('## 5. 关闭 ASR：不请求服务');
  fs.writeFileSync(path.join(tmp, 'surfcore', 'config.json'), JSON.stringify({
    vrchat: { enabled: true, autoDetect: false, asr: { enabled: false, url: asrUrl } },
  }), 'utf8');
  svc.reloadConfig();
  const before = requests.length;
  const off = await svc.handleAudio({ audio: wav, mimeType: 'audio/wav', meta: {} });
  ok(off.ok === false && off.code === 'vrchat.asr-disabled', '关闭后 handleAudio 返回 vrchat.asr-disabled');
  ok(requests.length === before, '关闭后不再请求 ASR');
} finally {
  svc.dispose();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('## 6. Python 耳朵脚本 selftest（无 Python 时跳过）');
{
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const py = spawnSync('python', [path.join(root, 'plugins', 'surfcore', 'runtime', 'vrchat-ear.py'), '--selftest'], {
    encoding: 'utf8', timeout: 15000, windowsHide: true,
  });
  if (py.error || py.status !== 0) {
    console.log(`  ⏭  跳过：${py.error?.message || `python 退出码 ${py.status}`}`);
  } else {
    const line = String(py.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).find((s) => s.startsWith('{'));
    let data = null;
    try { data = JSON.parse(line); } catch {}
    ok(data?.type === 'selftest' && Array.isArray(data.segments) && data.segments.length >= 1, '耳朵 VAD 能从合成音频切出句子');
  }
}

if (failures) {
  console.error(`\n❌ ${failures} 项失败`);
  process.exit(1);
}
console.log('\n✅ VRChat ASR 链路回归通过');
