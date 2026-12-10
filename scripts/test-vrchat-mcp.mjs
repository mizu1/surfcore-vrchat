// VRChat MCP server（src/mcp-vrchat.js）的离线行为回归。
//
// 为什么需要：test-mcp-servers-stdio 只证明"能握手、能列工具"，不能证明
// vrchat_observe 真的把插件返回的图片变成 MCP image content，也不能证明失败时
// code/hint 真的进入模型可读的文本。这里用本机 HTTP 假插件 + 官方 MCP 客户端跑一遍。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'e'.repeat(48);
const IMAGE = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');

let mode = 'ok';
const requests = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    requests.push({ method: req.method, url: req.url, token: req.headers['x-vrchat-token'], body });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    if (req.url.endsWith('/observe') && mode === 'ok') {
      res.end(JSON.stringify({ ok: true, image: { mimeType: 'image/png', data: IMAGE }, meta: { width: 640, height: 360, bytes: 8, foreground: true } }));
      return;
    }
    if (req.url.endsWith('/observe')) {
      res.end(JSON.stringify({ ok: false, code: 'vrchat.not-foreground', error: 'VRChat 不在前台', hint: '先切回游戏窗口' }));
      return;
    }
    if (req.url.endsWith('/speak') && mode === 'ok') {
      res.end(JSON.stringify({
        ok: true,
        text: '你好',
        chatbox: { ok: true, text: '你好', truncated: false, chars: 2 },
        voice: { queued: true },
      }));
      return;
    }
    if (req.url.endsWith('/speak')) {
      res.end(JSON.stringify({ ok: false, code: 'vrchat.osc-disabled', error: 'OSC 已关闭', hint: '设置页打开 OSC' }));
      return;
    }
    if (req.url.endsWith('/move')) {
      if (mode === 'ok') {
        const input = JSON.parse(body || '{}');
        if (input.action === 'locate') {
          res.end(JSON.stringify({ ok: true, action: 'locate', plates: [{ name: 'Alice' }, { name: 'Bob' }] }));
          return;
        }
        if (input.action === 'status') {
          res.end(JSON.stringify({ ok: true, task_id: input.taskId, status: 'error', result: {
            ok: false, message: '目标窗口不在前台', hint: '切回 VRChat 游戏窗口后再试',
          } }));
          return;
        }
        res.end(JSON.stringify({ ok: true, action: input.action, task_id: 'task-1', status: 'running', message: '已提交' }));
        return;
      }
      res.end(JSON.stringify({ ok: false, code: 'vrchat.move-busy', error: '执行层正忙', hint: '先 action=status，必要时 stop' }));
      return;
    }
    if (req.url.endsWith('/motion')) {
      res.end(JSON.stringify(mode === 'ok'
        ? { ok: true, frames: 90, seconds: 2.97 }
        : { ok: false, code: 'vrchat.motion-no-url', error: '缺少推理地址', hint: '到设置页填地址' }));
      return;
    }
    if (req.url.endsWith('/status')) {
      res.end(JSON.stringify({ ok: true, active: true, pid: 42, foreground: true, sessionId: 's1', preset: 'vrchat', hotkey: { enabled: true, key: 'P' }, watcher: { running: true }, lastError: '' }));
      return;
    }
    res.end(JSON.stringify({ ok: false, code: 'vrchat.unknown-route', error: 'unknown' }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vrchat-mcp-'));
fs.mkdirSync(path.join(tmp, 'surfcore', 'vrchat'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'surfcore', 'vrchat', 'host.json'), JSON.stringify({
  version: 1,
  baseUrl: `http://127.0.0.1:${port}`,
  token: TOKEN,
  api: '/dsh-surfcore/vrchat-api',
}), 'utf8');

let failures = 0;
const ok = (cond, label) => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
};

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(ROOT, 'src', 'mcp-vrchat.js')],
  cwd: ROOT,
  stderr: 'pipe',
  env: { ...process.env, DSH_HOME: tmp },
});
const client = new Client({ name: 'vrchat-mcp-test', version: '0.0.0' });
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name).sort();
  ok(names.join(',') === 'vrchat_move,vrchat_observe,vrchat_perform,vrchat_say,vrchat_status', `工具面有五个：${names.join(', ')}`);

  const observed = await client.callTool({ name: 'vrchat_observe', arguments: { target: 'vrchat' } });
  ok(observed.isError !== true, 'observe 成功不是错误');
  const text = observed.content?.find((block) => block.type === 'text')?.text || '';
  const image = observed.content?.find((block) => block.type === 'image');
  ok(text.includes('VRChat 画面') && text.includes('640×360'), '文本说明包含画面尺寸');
  ok(image?.mimeType === 'image/png' && image?.data === IMAGE, '图片块按插件返回的 mime/base64 透传');
  ok(requests[0]?.method === 'POST' && requests[0]?.token === TOKEN, '调用带 POST 与 x-vrchat-token');
  ok(String(requests[0]?.body || '').includes('"target":"vrchat"'), '参数透传到插件接口');

  const said = await client.callTool({ name: 'vrchat_say', arguments: { text: '你好' } });
  const saidText = said.content?.find((block) => block.type === 'text')?.text || '';
  ok(said.isError !== true && saidText.includes('已发到 VRChat chatbox'), 'say 成功返回 chatbox 结果');
  ok(saidText.includes('语音已提交后台处理') && !saidText.includes('已播放'), '后台语音状态不提前宣称已播放');
  const sayRequest = requests.find((item) => item.url.endsWith('/speak'));
  assert.equal(sayRequest?.method, 'POST');
  assert.deepEqual(JSON.parse(sayRequest.body), { text: '你好', waitForVoice: false }, 'say 请求异步语音');

  const followed = await client.callTool({ name: 'vrchat_move', arguments: { action: 'follow', name: 'Alice' } });
  const followedText = followed.content?.find((block) => block.type === 'text')?.text || '';
  ok(followed.isError !== true && followedText.includes('task-1'), 'move follow 返回 task_id');
  const moveRequest = requests.find((item) => item.url.endsWith('/move'));
  ok(moveRequest?.method === 'POST' && JSON.parse(moveRequest.body || '{}').name === 'Alice', 'move 把昵称/动作透传到插件');
  ok(JSON.parse(moveRequest?.body || '{}').followSeconds === 600, 'move forwards the 600-second default');
  const moveStatus = await client.callTool({ name: 'vrchat_move', arguments: { action: 'status', taskId: 'task-1' } });
  const moveStatusText = moveStatus.content[0]?.text || '';
  ok(moveStatus.isError !== true && moveStatusText.includes('task-1') && moveStatusText.includes('目标窗口不在前台')
    && moveStatusText.includes('切回 VRChat 游戏窗口'), '按任务查询，显示实际运行失败原因和提示');
  const located = await client.callTool({ name: 'vrchat_move', arguments: { action: 'locate' } });
  const locatedText = located.content?.find((block) => block.type === 'text')?.text || '';
  ok(located.isError !== true && locatedText.includes('Alice') && locatedText.includes('Bob'), 'move locate 列出名字');

  const motionArgs = { prompt: 'A person waves with their right hand', duration: 3 };
  const performed = await client.callTool({ name: 'vrchat_perform', arguments: motionArgs });
  ok(performed.isError !== true && performed.content[0]?.text.includes('90 帧'), 'perform 返回播放帧数');
  const motionRequest = requests.find((item) => item.url.endsWith('/motion'));
  assert.equal(motionRequest.token, TOKEN);
  assert.deepEqual(JSON.parse(motionRequest.body), motionArgs);

  mode = 'fail';
  const failed = await client.callTool({ name: 'vrchat_observe', arguments: {} });
  const failText = failed.content?.find((block) => block.type === 'text')?.text || '';
  ok(failed.isError === true, 'observe 失败标记 isError');
  ok(failText.includes('vrchat.not-foreground') && failText.includes('先切回游戏窗口'), '失败把 code/hint 交给模型（可行动）');

  const sayFailed = await client.callTool({ name: 'vrchat_say', arguments: { text: '你好' } });
  const sayFailText = sayFailed.content?.find((block) => block.type === 'text')?.text || '';
  ok(sayFailed.isError === true && sayFailText.includes('vrchat.osc-disabled') && sayFailText.includes('设置页打开 OSC'), 'say 失败把 code/hint 交给模型');

  const moveFailed = await client.callTool({ name: 'vrchat_move', arguments: { action: 'stop' } });
  const moveFailText = moveFailed.content?.find((block) => block.type === 'text')?.text || '';
  ok(moveFailed.isError === true && moveFailText.includes('vrchat.move-busy') && moveFailText.includes('先 action=status'), 'move 失败把 code/hint 交给模型');

  const motionFailed = await client.callTool({ name: 'vrchat_perform', arguments: motionArgs });
  const motionFailText = motionFailed.content[0]?.text || '';
  ok(motionFailed.isError === true && motionFailText.includes('vrchat.motion-no-url') && motionFailText.includes('到设置页填地址'), 'perform 失败把 code/hint 交给模型');

  const status = await client.callTool({ name: 'vrchat_status', arguments: {} });
  const statusText = status.content?.find((block) => block.type === 'text')?.text || '';
  ok(statusText.includes('"pid": 42') && statusText.includes('"preset": "vrchat"'), 'status 返回结构化状态');
} finally {
  try { await client.close(); } catch {}
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ ${failures} 项失败`);
  process.exit(1);
}
console.log('\n✅ VRChat MCP 行为回归通过');
