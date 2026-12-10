// VRChat 角色移动适配层：用本机假执行层断言请求映射，不碰真实角色。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vrchat-move-'));
process.env.DSH_HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.HOME = tmp;

let failures = 0;
const ok = (cond, label) => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}`); }
};

const requests = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const parsed = body ? JSON.parse(body) : {};
    requests.push({ method: req.method, url: req.url, body: parsed });
    res.setHeader('content-type', 'application/json; charset=utf-8');
    if (req.url === '/health') {
      res.end(JSON.stringify({ ok: true, status: 'ok', control: 'osc:9000', device: 'cuda', window_foreground: true, busy: false }));
      return;
    }
    if (req.url === '/follow' && parsed.name === 'Busy') {
      res.statusCode = 409;
      res.end(JSON.stringify({ ok: false, message: '执行层正忙' }));
      return;
    }
    if (req.url === '/follow') {
      res.statusCode = 202;
      const taskId = parsed.name === 'Bad Receipt' ? undefined : 't-follow';
      res.end(JSON.stringify({ ok: null, task_id: taskId, status: 'running' }));
      return;
    }
    if (req.url === '/scout') {
      res.statusCode = 202;
      res.end(JSON.stringify({ ok: true, task_id: 't-scout', status: 'running' }));
      return;
    }
    if (req.url === '/locate') {
      res.end(JSON.stringify({ ok: true, plates: [{ name: 'Alice' }] }));
      return;
    }
    if (req.url === '/move') {
      res.end(JSON.stringify({ ok: true, status: 'ok', message: '走了一步' }));
      return;
    }
    if (req.url === '/look') {
      res.end(JSON.stringify({ ok: true, status: 'ok', message: '转了一点' }));
      return;
    }
    if (req.url === '/stop') {
      res.end(JSON.stringify({ ok: true, status: 'ok', message: '已停止' }));
      return;
    }
    if (req.url === '/status') {
      res.end(JSON.stringify({ ok: true, status: 'idle' }));
      return;
    }
    if (req.url === '/status?task_id=t-follow') {
      res.end(JSON.stringify({ ok: true, task_id: 't-follow', status: 'running', phase: 'searching' }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, message: 'unknown' }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

fs.mkdirSync(path.join(tmp, 'surfcore'), { recursive: true });
const cfgFile = path.join(tmp, 'surfcore', 'config.json');
const writeConfig = (move) => fs.writeFileSync(cfgFile, JSON.stringify({ vrchat: { enabled: true, autoDetect: false, move } }), 'utf8');
writeConfig({ enabled: true, url: `http://127.0.0.1:${port}`, timeoutMs: 5000 });

const { createVrchatService } = await import('../plugins/surfcore/lib/vrchat.js');
const svc = createVrchatService({
  ctx: { sessionController: { create: async () => {}, prompt: async () => {}, cancel: async () => {} }, workspaceController: { create: async () => ({ created: true, workspace: { workspaceId: 'ws' } }), rename: async () => {} }, agentPresets: { list: async () => [] }, on: () => () => {} },
  stateDir: path.join(tmp, 'surfcore'),
  currentDshUrl: () => 'http://127.0.0.1:1',
  pluginLog: () => {},
  version: 'test',
});
try {
  svc.start();

  const health = await svc.testMove();
  ok(health.ok === true && health.control === 'osc:9000' && health.windowForeground === true, 'testMove 读执行层 /health');

  const walked = await svc.moveControl({ action: 'walk', key: 'a', seconds: 0.8 });
  const walkReq = requests.find((r) => r.url === '/move');
  ok(walked.ok === true && walkReq?.body.key === 'A' && walkReq?.body.seconds === 0.8, 'walk 映射到 /move，key 大写');

  const followed = await svc.moveControl({ action: 'follow', name: 'Alice', followSeconds: 30 });
  const followReq = requests.find((r) => r.url === '/follow');
  ok(followed.ok === true && followed.task_id === 't-follow', '旧执行层 HTTP 202 / ok:null 正确提交 follow');
  ok(followReq?.body.wait === false && followReq?.body.name === 'Alice' && followReq?.body.follow_seconds === 30
    && followReq?.body.search_route === false, 'follow 异步 wait=false，默认原地搜索');

  await svc.moveControl({ action: 'follow', name: 'Alice', searchRoute: true });
  ok(requests.at(-1)?.body.search_route === true, '可显式允许路线搜索');

  ok(requests.at(-1)?.body.follow_seconds === 600, 'follow defaults to 600 seconds');

  await svc.moveControl({ action: 'follow', name: 'Alice', forever: true });
  ok(requests.at(-1)?.body.follow_seconds === 0 && requests.at(-1)?.body.forever === true, 'forever keeps follow unlimited');

  const scouted = await svc.moveControl({ action: 'scout' });
  ok(scouted.ok === true && scouted.task_id === 't-scout', '新执行层 HTTP 202 / ok:true 正确提交 scout');

  const badReceipt = await svc.moveControl({ action: 'follow', name: 'Bad Receipt' });
  ok(badReceipt.ok === false && badReceipt.code === 'vrchat.move-invalid-response' && badReceipt.hint.includes(String(port)), '缺任务 ID 的回执返回明确错误和实际服务地址');

  const located = await svc.moveControl({ action: 'locate', maxCrops: 4 });
  ok(located.ok === true && located.plates?.[0]?.name === 'Alice', 'locate 透传名字');

  const status = await svc.moveControl({ action: 'status' });
  ok(status.ok === true && status.status === 'idle', 'status 透传任务状态');
  const task = await svc.moveControl({ action: 'status', taskId: 't-follow' });
  ok(task.ok === true && task.task_id === 't-follow' && task.phase === 'searching', '按 taskId 查进度');

  const busy = await svc.moveControl({ action: 'follow', name: 'Busy' });
  ok(busy.ok === false && busy.code === 'vrchat.move-busy' && String(busy.hint || '').includes('status'), '409 → move-busy + hint');

  const badKey = await svc.moveControl({ action: 'walk', key: 'X' });
  ok(badKey.ok === false && badKey.code === 'vrchat.move-bad-key', '非法方向在插件层拒绝');

  writeConfig({ enabled: false, url: `http://127.0.0.1:${port}` });
  svc.reloadConfig();
  const off = await svc.moveControl({ action: 'stop' });
  ok(off.ok === false && off.code === 'vrchat.move-disabled', '关闭后不发请求');
} finally {
  svc.dispose();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ ${failures} 项失败`);
  process.exit(1);
}
console.log('\n✅ VRChat 移动适配层回归通过');
