import { execFile } from 'node:child_process';

const MAX_NPZ_BYTES = 8 * 1024 * 1024;
const GENERATION_TIMEOUT_MS = 80000;
const PLAYER_TIMEOUT_MS = 20000;
const SERVICE_HINT = '在推理机启动 motion_server.py，检查「设置 → VRChat」中的动作推理地址';
const PLAYER_HINT = '确认 SurfCore 使用的 Python 能导入 NumPy，然后重试';

function failure(kind, error, hint) {
  return { ok: false, code: `vrchat.motion-${kind}`, error, hint };
}

function motionBaseUrl(raw) {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return '';
    const basePath = url.pathname.replace(/\/+$/, '').replace(/\/generate$/, '');
    return url.origin + basePath;
  } catch {
    return '';
  }
}

async function readLimited(response, maxBytes) {
  if (!response.body || Number(response.headers.get('content-length')) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

async function requestMotion(url, { body, signal }) {
  const token = process.env.ARDY_MOTION_TOKEN;
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const timeout = AbortSignal.timeout(body ? GENERATION_TIMEOUT_MS : 8000);
  try {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: body ? { ...headers, 'content-type': 'application/json', accept: 'application/octet-stream' } : headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any([signal, timeout]),
      redirect: 'manual',
    });
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!response.ok || (body && mime !== 'application/octet-stream')) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 409) return failure('busy', 'ARDY 正在生成上一段动作', '稍等片刻，再请求一次');
      if ([401, 403].includes(response.status)) return failure('auth', 'ARDY 拒绝访问', '确认 DSH 进程的 ARDY_MOTION_TOKEN 与推理服务一致');
      if (!response.ok) return failure('http', `ARDY 返回 HTTP ${response.status}`, SERVICE_HINT);
      return failure('bad-response', '推理服务没有返回 NPZ 文件', '使用 ARDY motion_server.py 的地址，例如 http://127.0.0.1:7880');
    }
    const bytes = await readLimited(response, body ? MAX_NPZ_BYTES : 4096);
    if (!bytes?.length) return failure('bad-response', 'ARDY 返回空响应或数据超出限制', SERVICE_HINT);
    return { ok: true, bytes };
  } catch {
    if (signal.aborted) return failure('cancelled', '动作请求已取消', '确认 VRChat 与插件在运行后再试');
    if (timeout.aborted) return failure('timeout', '等待 ARDY 推理服务超时', '检查推理机是否正在加载模型或显存不足，再试一次');
    return failure('unreachable', '无法连接 ARDY 推理服务', SERVICE_HINT);
  }
}

function runPlayer({ playerPath, python, signal, args, bytes }) {
  // The inference token is needed only by the HTTP client.
  const env = { ...process.env };
  delete env.ARDY_MOTION_TOKEN;
  return new Promise((resolve) => {
    const child = execFile(python, ['-B', '-E', '-u', playerPath, ...args], {
      env,
      signal,
      timeout: PLAYER_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    }, (error, stdout) => {
      if (signal.aborted) {
        resolve(failure('cancelled', '动作已取消', '确认 VRChat 与插件在运行后再试'));
        return;
      }
      let result;
      try { result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1)); } catch {}
      if (!error && result?.ok === true) {
        resolve(result);
      } else if (error?.code === 'ENOENT' || result?.code === 'dependencies') {
        resolve(failure('python', '本机播放器缺少 Python 或 NumPy', PLAYER_HINT));
      } else if (result?.code === 'bad-motion') {
        resolve(failure('bad-clip', 'ARDY 返回了无效的 SOMA77 动作文件', '检查推理服务日志，重新生成一段动作'));
      } else if (result?.code === 'udp') {
        resolve(failure('udp', '播放器未能发出 GlassVR 或 OSC 姿态', '检查 GlassVR 端口与 SurfCore 的 OSC 地址后重试'));
      } else {
        resolve(failure('player', '本机播放器执行失败或超时', '检查插件播放器文件、Python 环境与 VRChat 的 OSC 设置，再重试'));
      }
    });
    child.stdin?.on('error', () => {}); // The player may exit before consuming stdin.
    child.stdin?.end(bytes);
  });
}

export function createVrchatMotion({ getConfig, getPid, pythonExe, playerPath, play = runPlayer }) {
  const lifetime = new AbortController();
  let busy = false;

  function resolveService(config) {
    if (!config.enabled) return failure('disabled', 'VRChat 接入已关闭', '在「设置 → VRChat」启用接入并重启 DSH');
    if (!config.motion.url) return failure('no-url', '还没配置动作推理地址', SERVICE_HINT);
    const base = motionBaseUrl(config.motion.url);
    if (!base) return failure('bad-url', '动作推理地址格式无效', '填写 HTTP(S) 服务地址，例如 http://127.0.0.1:7880');
    return { ok: true, base };
  }

  async function test() {
    const config = getConfig();
    const service = resolveService(config);
    if (!service.ok) return service;
    const started = Date.now();
    const signal = lifetime.signal;
    const health = await requestMotion(`${service.base}/health`, { signal });
    if (!health.ok) return health;
    let status;
    try { status = JSON.parse(health.bytes.toString('utf8')); } catch {}
    if (status?.protocol !== 'ardy-motion/1' || status?.ready !== true) {
      return failure('not-ready', '地址没有返回就绪的 ARDY 动作协议', SERVICE_HINT);
    }
    const latencyMs = Date.now() - started;
    const result = await play({ playerPath, python: pythonExe(), signal, args: ['--check'] });
    return result.ok ? { ok: true, latencyMs } : result;
  }

  async function perform(input) {
    const config = getConfig();
    const service = resolveService(config);
    if (!service.ok) return service;
    const text = typeof input?.prompt === 'string' ? input.prompt.trim() : '';
    const duration = input?.duration === undefined ? 4 : input.duration;
    if (!text || text.length > 500 || !Number.isFinite(duration) || duration < 1 || duration > 10) {
      return failure('bad-input', '动作描述或时长无效', '输入 1–500 个字符的动作描述，时长填写 1–10 秒');
    }
    const pid = getPid();
    if (!pid) return failure('no-game', '没有检测到 VRChat 进程', '启动 VRChat 的 VR 模式并等待 SurfCore 接入');
    if (busy) return failure('busy', '上一段动作正在生成或播放', '等上一段动作完成后再试');

    busy = true;
    const signal = lifetime.signal;
    try {
      const clip = await requestMotion(`${service.base}/generate`, {
        body: { text, duration, steps: 10, seed: 0 },
        signal,
      });
      if (!clip.ok) return clip;
      const current = getConfig();
      if (getPid() !== pid || !current.enabled || current.motion.url !== config.motion.url) {
        return failure('cancelled', '生成期间 VRChat 进程或动作设置已改变', '确认游戏与设置后重新请求动作');
      }
      return await play({
        playerPath, python: pythonExe(), signal, bytes: clip.bytes,
        args: [`--height=${current.motion.height}`, `--osc-host=${current.osc.host}`, `--osc-port=${current.osc.port}`],
      });
    } finally {
      busy = false;
    }
  }

  return { test, perform, dispose: () => lifetime.abort() };
}
