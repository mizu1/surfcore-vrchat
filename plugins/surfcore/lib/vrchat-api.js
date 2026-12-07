/**
 * SurfCore · VRChat 本地接口（给仓库外的 VRChat 注入器 / 排障用）
 *
 * 和桌宠 pet-api 同一套信任模型：
 *   · 只接受 127.0.0.1 / localhost / ::1；
 *   · 写操作必须 application/json + 同源（或没有 Origin）；
 *   · 必须带 x-vrchat-token（或 ?token=）；令牌在 ~/.dsh/surfcore/vrchat/host-token，0600；
 *   · 发现文件 ~/.dsh/surfcore/vrchat/host.json 由插件每 2 分钟重写（DSH 端口漂移也能重连）。
 *
 * 为什么不让注入器直接调 DSH：注入器没有 DSH 会话 Cookie，也没有“哪条会话属于 VRChat”的映射；
 * 这些只有插件知道。接口保持很小：status / attach / observe / say / hotkey / events。
 */
import fs from 'node:fs';
import path from 'node:path';
import { isLoopbackReq, json, readBody, sameOrigin, safeEqual } from './http-guard.js';

const API_PREFIX = '/dsh-surfcore/vrchat-api';
const BODY_LIMIT = 64 * 1024;
const AUDIO_BODY_LIMIT = 32 * 1024 * 1024;

/** 音频请求体是二进制，不能走 readBody（它会按 UTF-8 解码）。 */
function readBinaryBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const error = new Error(`请求体超过 ${Math.round(limit / 1024 / 1024)}MB`);
        error.code = 'vrchat.asr-too-large';
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * @param {object} opts
 * @param {ReturnType<import('./vrchat.js').createVrchatService>} opts.vrchat
 * @param {string} opts.stateDir
 * @param {(msg:string,...args:any[])=>void} [opts.pluginLog]
 */
export function createVrchatApiService({ vrchat, stateDir, pluginLog = () => {} }) {
  const root = path.join(stateDir, 'vrchat');

  function token() {
    return vrchat.token();
  }

  function authOk(req, url) {
    const header = String(req.headers['x-vrchat-token'] ?? '');
    const query = String(url?.searchParams?.get('token') ?? '');
    const expected = token();
    if (!expected) return false;
    if (header && safeEqual(header, expected)) return true;
    if (query && safeEqual(query, expected)) return true;
    return false;
  }

  function fail(res, status, code, error, hint) {
    json(res, status, { ok: false, code, error, hint });
  }

  async function handle(req, res, url) {
    const pathname = url.pathname;
    const suffix = pathname.slice(API_PREFIX.length) || '/';
    const isAudioRoute = suffix === '/asr';
    if (!isLoopbackReq(req)) { fail(res, 403, 'vrchat.loopback-only', '只接受本机回环访问', '从运行 DSH 的同一台机器访问'); return; }
    if (req.method !== 'GET' && !sameOrigin(req)) { fail(res, 403, 'vrchat.cross-origin', '跨站请求被拒绝', '不要从浏览器页面直接调用'); return; }
    if (req.method !== 'GET' && !isAudioRoute && !String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
      fail(res, 415, 'vrchat.json-required', '写操作必须是 application/json', '请求头加 Content-Type: application/json');
      return;
    }
    if (!authOk(req, url)) {
      fail(res, 401, 'vrchat.token-invalid', 'VRChat 接口令牌无效或还没生成', '读 ~/.dsh/surfcore/vrchat/host.json 里的 token；重启 DSH 会重新生成');
      return;
    }

    if (req.method === 'GET' && suffix === '/health') {
      json(res, 200, { ok: true, name: 'surfcore-vrchat', api: API_PREFIX, serverTime: Date.now() });
      return;
    }

    if (req.method === 'GET' && suffix === '/status') {
      json(res, 200, { ok: true, ...vrchat.status(), serverTime: Date.now() });
      return;
    }

    if (req.method === 'GET' && suffix === '/events') {
      const since = Number(url.searchParams.get('since')) || 0;
      const wait = Number(url.searchParams.get('wait')) || 0;
      const result = await vrchat.waitForEvents(since, wait);
      json(res, 200, { ok: true, events: result.events, cursor: result.cursor, serverTime: Date.now() });
      return;
    }

    // VRChat 侧 VAD 判定一句话结束后，把整段音频 POST 到这里。
    // body 是原始音频字节；?sampleRate/&channels 只在 PCM 时需要。
    if (req.method === 'POST' && suffix === '/asr') {
      const mime = String(req.headers['content-type'] || 'audio/wav').split(';')[0].trim().toLowerCase() || 'audio/wav';
      if (!/^(audio\/|application\/octet-stream)/.test(mime)) {
        fail(res, 415, 'vrchat.asr-mime', `不支持的音频类型：${mime}`, '用 audio/wav（或 audio/mpeg / audio/flac / application/octet-stream + sampleRate）');
        return;
      }
      let audio;
      try {
        audio = await readBinaryBody(req, AUDIO_BODY_LIMIT);
      } catch (error) {
        const tooLarge = String(error?.code || '') === 'vrchat.asr-too-large';
        fail(res, tooLarge ? 413 : 400, tooLarge ? 'vrchat.asr-too-large' : 'vrchat.asr-body', String(error?.message ?? error), tooLarge ? '把音频截短（单段最长 90 分钟，实际按一句话切）' : '重新发送音频字节');
        return;
      }
      if (!audio.length) {
        fail(res, 400, 'vrchat.asr-empty', '收到空音频', '检查 VRChat 侧是否真的传了音频字节');
        return;
      }
      // 诊断用：日志里有“收到语音”才说明 VRChat 侧真的把音频发到了；没有就是发送端没接。
      pluginLog(`[vrchat] 收到语音 ${audio.length} bytes（${mime}）`);
      const numberParam = (name, fallback) => {
        const n = Number(url.searchParams.get(name));
        return Number.isFinite(n) && n > 0 ? n : fallback;
      };
      const confidenceRaw = Number(url.searchParams.get('confidence'));
      const meta = {
        sampleRate: numberParam('sampleRate', 16000),
        channels: numberParam('channels', 1),
        speaker: String(url.searchParams.get('speaker') || '').slice(0, 40),
        isTarget: ['1', 'true', 'yes'].includes(String(url.searchParams.get('isTarget') || '').toLowerCase()),
        confidence: Number.isFinite(confidenceRaw) ? confidenceRaw : null,
      };
      try {
        const result = await vrchat.handleAudio({ audio, mimeType: mime, meta });
        json(res, 200, result);
      } catch (error) {
        fail(res, 500, String(error?.code || 'vrchat.asr-failed'), String(error?.message ?? error).slice(0, 300), String(error?.hint || '看 plugin.log 的 [vrchat] 日志'));
      }
      return;
    }

    let body = {};
    if (req.method === 'POST') {
      try {
        body = JSON.parse((await readBody(req, BODY_LIMIT)) || '{}');
      } catch {
        fail(res, 400, 'vrchat.bad-json', '请求体不是合法 JSON', '检查请求体格式');
        return;
      }
    }

    if (req.method === 'POST' && suffix === '/attach') {
      try {
        const result = await vrchat.attach({ pid: body.pid, force: body.force === true });
        json(res, result.ok === false ? 409 : 200, result);
      } catch (error) {
        fail(res, 500, String(error?.code || 'vrchat.attach-failed'), String(error?.message ?? error).slice(0, 300), String(error?.hint || '查看 plugin.log 的 [vrchat] 日志'));
      }
      return;
    }

    if (req.method === 'POST' && suffix === '/say') {
      try {
        const result = await vrchat.say(body.text);
        json(res, result.ok === false ? 400 : 200, result);
      } catch (error) {
        fail(res, 500, String(error?.code || 'vrchat.say-failed'), String(error?.message ?? error).slice(0, 300), String(error?.hint || '等 VRChat 会话就绪后重试'));
      }
      return;
    }

    // 在 VRChat 里“说话”：chatbox + TTS 到虚拟麦克风；语音失败只忽略，不拖垮 chatbox。
    if (req.method === 'POST' && suffix === '/speak') {
      const startedAt = Date.now();
      const mcpStart = Number(req.headers['x-vrchat-mcp-start-ms']);
      if (Number.isSafeInteger(mcpStart) && mcpStart > 0 && mcpStart <= startedAt) {
        pluginLog(`[vrchat] speak 入口：MCP 开始到 HTTP 接入 ${startedAt - mcpStart}ms`);
      }
      try {
        const result = await vrchat.speak({ text: body.text, waitForVoice: body.waitForVoice !== false });
        json(res, 200, result);
      } catch (error) {
        fail(res, 500, String(error?.code || 'vrchat.speak-failed'), String(error?.message ?? error).slice(0, 300), String(error?.hint || '看 plugin.log 的 [vrchat] 日志'));
      }
      return;
    }

    // 角色移动/跟随：插件只转发给外部执行层，不假设内存注入/视觉方案。
    if (req.method === 'POST' && suffix === '/move') {
      try {
        json(res, 200, await vrchat.moveControl(body || {}));
      } catch (error) {
        fail(res, 500, String(error?.code || 'vrchat.move-failed'), String(error?.message ?? error).slice(0, 300), String(error?.hint || '看 plugin.log 的 [vrchat] 日志'));
      }
      return;
    }

    if (req.method === 'POST' && suffix === '/motion') {
      try {
        json(res, 200, await vrchat.performMotion(body));
      } catch {
        fail(res, 500, 'vrchat.motion-failed', '插件无法执行动作请求', '重新加载插件，确认 VRChat 动作设置后再试');
      }
      return;
    }

    if (req.method === 'POST' && suffix === '/hotkey') {
      try {
        const result = await vrchat.hotkey(String(body.key || '').trim() || undefined);
        json(res, result.ok === false ? 409 : 200, result);
      } catch (error) {
        fail(res, 500, String(error?.code || 'vrchat.hotkey-failed'), String(error?.message ?? error).slice(0, 300), String(error?.hint || '切到 VRChat 窗口后重试'));
      }
      return;
    }

    if (req.method === 'POST' && suffix === '/observe') {
      try {
        const result = await vrchat.observe({
          target: body.target,
          requireForeground: body.requireForeground === undefined ? undefined : body.requireForeground === true,
        });
        json(res, 200, result);
      } catch (error) {
        json(res, 200, {
          ok: false,
          code: String(error?.code || 'vrchat.capture-failed'),
          error: String(error?.message ?? error).slice(0, 300),
          hint: String(error?.hint || '再试一次；持续失败见 plugin.log 的 [vrchat] 日志'),
        });
      }
      return;
    }

    if (req.method === 'POST' && suffix === '/reload') {
      try {
        const config = vrchat.reloadConfig();
        json(res, 200, { ok: true, config, ...vrchat.status(), serverTime: Date.now() });
      } catch (error) {
        fail(res, 500, 'vrchat.reload-failed', String(error?.message ?? error).slice(0, 300), '检查 ~/.dsh/surfcore/config.json 的 vrchat 段');
      }
      return;
    }

    fail(res, 404, 'vrchat.unknown-route', `未知 VRChat 接口：${suffix}`, '支持 /health /status /events /attach /say /speak /asr /move /motion /hotkey /observe /reload');
  }

  function hostFilePath() {
    return vrchat.hostFile;
  }

  function readHost() {
    try {
      return JSON.parse(fs.readFileSync(vrchat.hostFile, 'utf8'));
    } catch {
      return null;
    }
  }

  return { prefix: API_PREFIX, handle, token, root, hostFilePath, readHost };
}
