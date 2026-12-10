import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createVrchatApiService } from '../plugins/surfcore/lib/vrchat-api.js';
import { createVrchatMotion } from '../src/vrchat-motion.js';
import { normalizeVrchatConfig } from '../src/vrchat-scene.js';

const payload = { prompt: '挥挥右手', duration: 2.5 };
const bytes = Buffer.from('test clip');
const token = 'test-ardy-token';
const localToken = 'test-local-plugin-token';
const originalToken = process.env.ARDY_MOTION_TOKEN;
process.env.ARDY_MOTION_TOKEN = token;
let requests = [];
let mode = 'ok';
let pid = 123;
let duringGeneration = () => {};
const inference = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  requests.push([req.method, req.url, req.headers.authorization, body.length ? JSON.parse(body) : null]);
  if (req.url === '/ardy/health') {
    res.end(JSON.stringify({ protocol: 'ardy-motion/1', ready: mode === 'ok' }));
    return;
  }
  if (mode === 'redirect') {
    res.writeHead(302, { location: '/other' }).end();
    return;
  }
  if (mode === 'busy') {
    res.writeHead(409).end();
    return;
  }
  if (mode === 'json') {
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    return;
  }
  duringGeneration();
  res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(bytes);
});
inference.listen(0, '127.0.0.1');
await once(inference, 'listening');
const url = `http://127.0.0.1:${inference.address().port}/ardy/generate/`;
let saved = {};
const playback = [];
let finishPlayback;
let notifyPlayback;
let desktopReady = true;
const playbackStarted = new Promise((resolve) => { notifyPlayback = resolve; });
const desktop = http.createServer(async (req, res) => {
  assert.equal(req.headers.authorization, undefined, '桌面服务不会收到推理鉴权');
  if (req.url === '/health') {
    res.end(JSON.stringify({ ok: desktopReady, protocol: 'vdvr-desktop-motion/1' }));
    return;
  }
  assert.equal(req.url, '/play');
  assert.equal(req.headers['content-type'], 'application/octet-stream');
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const input = Buffer.concat(chunks);
  playback.push(input);
  assert.deepEqual(input, bytes);
  await new Promise((resolve) => {
    finishPlayback = (result) => { res.end(JSON.stringify(result)); resolve(); };
    notifyPlayback();
  });
});
desktop.listen(0, '127.0.0.1');
await once(desktop, 'listening');
const motion = createVrchatMotion({
  getConfig: () => normalizeVrchatConfig(saved),
  getPid: () => pid,
  desktopUrl: `http://127.0.0.1:${desktop.address().port}`,
});
const api = createVrchatApiService({
  vrchat: { token: () => localToken, performMotion: motion.perform },
  stateDir: 'unused',
});
const plugin = http.createServer((req, res) => api.handle(req, res, new URL(req.url, 'http://127.0.0.1')));
plugin.listen(0, '127.0.0.1');
await once(plugin, 'listening');
const call = (body, tokenHeader = localToken) => fetch(`http://127.0.0.1:${plugin.address().port}/dsh-surfcore/vrchat-api/motion`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-vrchat-token': tokenHeader },
  body: JSON.stringify(body),
});

function expectFailure(data, code) {
  assert.equal(data.ok, false);
  assert.equal(data.code, `vrchat.motion-${code}`);
  assert.ok(data.error);
  assert.ok(data.hint);
}

try {
  assert.equal((await call(payload, 'wrong-token')).status, 401);
  expectFailure(await (await call(payload)).json(), 'no-url');
  saved = { motion: { url: 'file:///tmp/motion', height: 1.85 } };
  expectFailure(await motion.test(), 'bad-url');
  saved.motion.url = url;
  assert.equal((await motion.test()).ok, true);
  assert.deepEqual(requests, [['GET', '/ardy/health', `Bearer ${token}`, null]]);
  expectFailure(await (await call({ prompt: '', duration: 11 })).json(), 'bad-input');
  pid = 0;
  expectFailure(await (await call(payload)).json(), 'no-game');
  assert.equal(requests.length, 1);
  pid = 123;
  desktopReady = false;
  expectFailure(await (await call(payload)).json(), 'desktop-unavailable');
  assert.equal(requests.length, 1, '桌面模拟器未就绪时不会触发推理');
  desktopReady = true;

  const pending = call({ ...payload, url: 'http://unused.test', seed: 999 });
  await Promise.race([playbackStarted, pending.then(() => {
    throw new Error('Motion request returned before reaching playback');
  })]);
  try {
    expectFailure(await (await call(payload)).json(), 'busy');
    assert.deepEqual(requests.at(-1), ['POST', '/ardy/generate', `Bearer ${token}`, {
      text: payload.prompt, duration: 2.5, steps: 10, seed: 0,
    }]);
    assert.deepEqual(playback[0], bytes);
  } finally {
    finishPlayback({ ok: true, frames: 75, seconds: 2.47 });
  }
  assert.deepEqual(await (await pending).json(), { ok: true, frames: 75, seconds: 2.47 });

  mode = 'redirect';
  expectFailure(await (await call(payload)).json(), 'http');
  assert.ok(requests.every((entry) => entry[1] !== '/other'));
  mode = 'busy';
  expectFailure(await (await call(payload)).json(), 'busy');
  mode = 'json';
  expectFailure(await (await call(payload)).json(), 'bad-response');
  expectFailure(await motion.test(), 'not-ready');
  mode = 'ok';
  duringGeneration = () => { pid = 124; };
  expectFailure(await (await call(payload)).json(), 'cancelled');
  assert.equal(playback.length, 1);
  console.log('VRChat motion: auth, health, prompt forwarding, playback lock, error hints and game changes passed');
} finally {
  motion.dispose();
  for (const server of [plugin, inference, desktop]) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  if (originalToken === undefined) delete process.env.ARDY_MOTION_TOKEN;
  else process.env.ARDY_MOTION_TOKEN = originalToken;
}
