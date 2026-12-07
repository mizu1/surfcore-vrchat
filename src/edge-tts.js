// Edge TTS 客户端：text → 24k 单声道 wav。
//
// Microsoft Edge 在线语音（免费、无需密钥），但只返回 MP3；这里调
// `plugins/surfcore/runtime/vrchat-edge-tts.py`，由它用 edge-tts 拉音频、ffmpeg 转 WAV。
// 不依赖本地/云端语音包，适合作为云端 503 时的兜底。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pruneCache, wavDurationMs } from './voice-tts.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELPER = path.join(REPO_ROOT, 'plugins', 'surfcore', 'runtime', 'vrchat-edge-tts.py');

export const DEFAULT_EDGE_VOICE = 'zh-CN-XiaoxiaoNeural';

function pythonExe() {
  return process.env.SURFCORE_PYTHON || (process.platform === 'win32' ? 'python.exe' : 'python3');
}

function edgeKey({ text, voice, rate, pitch, cacheVersion }) {
  return crypto
    .createHash('sha1')
    .update(JSON.stringify(['edge', text, voice, rate, pitch, cacheVersion ?? null]))
    .digest('hex');
}

/**
 * Cache hits return a WAV for playback. With playback options, a cache miss
 * also plays the decoded audio as it arrives and returns the playback result.
 */
export async function synthesizeEdgeToFile({
  text,
  voice = DEFAULT_EDGE_VOICE,
  rate = '+0%',
  pitch = '+0Hz',
  proxy = '',
  outDir,
  timeoutMs = 60000,
  cacheVersion = 0,
  playback = null,
} = {}) {
  const say = String(text ?? '').trim();
  if (!say) throw new Error('要合成的内容是空的');
  if (!outDir) throw new Error('缺少 outDir（Edge TTS 缓存目录）');
  if (!fs.existsSync(HELPER)) throw new Error(`缺少 Edge TTS helper：${HELPER}`);

  fs.mkdirSync(outDir, { recursive: true });
  const spokenVoice = String(voice || DEFAULT_EDGE_VOICE);
  const key = edgeKey({ text: say, voice: spokenVoice, rate, pitch, cacheVersion });
  const file = path.join(outDir, `${key}.wav`);
  try {
    const st = fs.statSync(file);
    if (st.size > 44) return { path: file, durationMs: wavDurationMs(fs.readFileSync(file)), cached: true, voice: spokenVoice };
  } catch {}

  const args = [
    '-u', HELPER,
    '--voice', spokenVoice,
    `--rate=${rate || '+0%'}`,
    `--pitch=${pitch || '+0Hz'}`,
    '--out', file,
  ];
  if (proxy) args.push('--proxy', String(proxy));
  if (playback) args.push('--play', '--vendor', playback.vendor, '--device', playback.device, '--volume', String(playback.volume));

  const result = await new Promise((resolve, reject) => {
    const child = spawn(pythonExe(), args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(reject, new Error(`Edge TTS 超时（>${Math.round(timeoutMs / 1000)}s）`));
    }, Math.max(5000, Number(timeoutMs) || 60000));
    timer.unref?.();
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', (error) => finish(reject, new Error(`启动 Edge TTS 失败：${error?.message ?? error}`)));
    child.on('close', (code) => {
      const lines = stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      let data = null;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (!lines[i].startsWith('{')) continue;
        try { data = JSON.parse(lines[i]); break; } catch {}
      }
      if (code === 0 && data?.ok === true && fs.existsSync(file)) {
        finish(resolve, data);
        return;
      }
      const message = data?.error || stderr.trim() || `Edge TTS 退出码 ${code}`;
      const hint = data?.hint || '检查网络/声音名；Edge TTS 是微软在线服务，偶发 401/503 可重试';
      const error = new Error(String(message).slice(0, 300));
      error.code = String(data?.code || 'edge.synth-failed');
      error.hint = String(hint);
      finish(reject, error);
    });
    child.stdin.end(say, 'utf8');
  });

  pruneCache(outDir);
  return {
    path: file,
    durationMs: Number(result.durationMs) || wavDurationMs(fs.readFileSync(file)),
    cached: false,
    voice: spokenVoice,
    ...(playback ? { played: { device: result.device, ms: result.ms, firstAudioMs: result.firstAudioMs } } : {}),
  };
}
