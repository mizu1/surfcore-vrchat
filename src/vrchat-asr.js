/**
 * VRChat 语音识别（ASR）结果处理（纯逻辑，可离线单测）。
 *
 * 上游是任意兼容的 HTTP 转写接口（MOSS / Whisper / 其它都行），只要：
 *   POST /v1/audio/transcriptions   body=音频二进制（audio/wav 或 multipart file）
 *   -> { text, segments:[{start,end,speaker,text}], speakers, duration, elapsed, rtf }
 *
 * 这里只做三件事：
 *   1. 把上游返回收敛成固定形状（坏字段不影响整段，超长有上限）；
 *   2. 转成模型能读的【VRChat 语音】上下文块（带“识别可能有错”的提醒）；
 *   3. 把 VRChat 侧常见的 16k 单声道 PCM16 包成 WAV（多数 raw ASR 接口吃 WAV）。
 */

export const ASR_LIMITS = Object.freeze({
  maxSegments: 200,
  maxChars: 6000,
  maxSegmentChars: 1200,
});

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clip(text, max) {
  const value = String(text ?? '').trim();
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(1, max - 1))}…`;
}

/**
 * 收敛任意 ASR 返回。任何字段坏了都只丢该字段，不抛错——
 * ASR 是外挂服务，返回形状可能随部署脚本变化。
 */
export function normalizeAsrResult(payload, limits = {}) {
  const maxSegments = clampNumber(limits.maxSegments, ASR_LIMITS.maxSegments, 1, 1000);
  const maxChars = clampNumber(limits.maxChars, ASR_LIMITS.maxChars, 200, 20000);
  const maxSegmentChars = clampNumber(limits.maxSegmentChars, ASR_LIMITS.maxSegmentChars, 80, 4000);
  const source = typeof payload === 'string' ? { text: payload } : (isObject(payload) ? payload : {});

  const rawSegments = Array.isArray(source.segments) ? source.segments : [];
  const segments = [];
  for (const item of rawSegments) {
    if (!isObject(item)) continue;
    const text = clip(item.text, maxSegmentChars);
    if (!text) continue;
    const start = clampNumber(item.start, 0, 0, 86400);
    const end = Math.max(start, clampNumber(item.end, start, 0, 86400));
    const speaker = clip(item.speaker, 24);
    segments.push({ start, end, speaker, text });
    if (segments.length >= maxSegments) break;
  }
  const truncatedSegments = rawSegments.length > segments.length;

  const declaredSpeakers = Array.isArray(source.speakers)
    ? source.speakers.map((s) => clip(s, 24)).filter(Boolean)
    : [];
  const speakers = [...new Set(declaredSpeakers.length ? declaredSpeakers : segments.map((s) => s.speaker).filter(Boolean))];

  let rawText = String(source.text ?? '').trim();
  if (source.type === 'transcript.text.done') {
    rawText = rawText.replace(/^language\s+[^<>\r\n]+<asr_text>/i, '').trimStart();
  }
  let text = clip(rawText, maxChars);
  let truncatedText = rawText.length > maxChars;
  if (!text) text = clip(segments.map((s) => s.text).join(' '), maxChars);
  if (text.length >= maxChars && !truncatedText) {
    // 上游 text 正好卡在上限：无法判断是否还有，标成截断更安全。
    truncatedText = segments.map((s) => s.text).join(' ').length > maxChars;
  }

  return {
    text,
    segments,
    speakers,
    duration: clampNumber(source.duration, 0, 0, 86400),
    elapsed: clampNumber(source.elapsed, 0, 0, 86400),
    rtf: clampNumber(source.rtf, 0, 0, 100),
    truncated: truncatedSegments || truncatedText,
  };
}

function fmtSeconds(value) {
  return (Math.round((Number(value) || 0) * 10) / 10).toFixed(1);
}

/**
 * 把识别结果排成模型可读的上下文。关键是防幻觉：
 *   · 这是 ASR，可能有错；
 *   · 只有接口真的返回说话人标签时，才说明 S01/S02 是临时编号；
 *   · 没有说话人分离时，不要假设是谁说的。
 */
export function buildAsrContextBlock(result, { speaker = '', isTarget = false, confidence = null, source = 'VRChat', now = Date.now(), diarization = true } = {}) {
  const data = result && typeof result === 'object' ? result : normalizeAsrResult(result);
  const hasSpeakerLabels = Boolean(
    (Array.isArray(data.speakers) && data.speakers.length)
    || (Array.isArray(data.segments) && data.segments.some((seg) => seg?.speaker)),
  );
  const useDiarization = diarization !== false && hasSpeakerLabels;
  const lines = [];
  lines.push(`【${source} 语音｜刚刚听到的一段对话】`);
  lines.push('- 这是语音识别（ASR）结果，可能有错字/漏字/断句错误；不要把它当成绝对准确的原话，也不要逐字复述。');
  if (useDiarization) {
    lines.push('- S01 / S02 只是本次音频里的临时说话人编号，不代表真实身份；不要凭编号推断是谁。');
  } else {
    lines.push('- 这次识别没有说话人分离；不要假设是谁说的。');
  }
  if (speaker) {
    if (isTarget === true) {
      const score = Number.isFinite(Number(confidence)) ? `，声纹相似度 ${Number(confidence).toFixed(2)}` : '';
      lines.push(`- 这次识别到的是主人（声纹匹配${score}）。`);
    } else {
      lines.push(`- 这次识别到的是 ${clip(speaker, 40) || '一位访客'}（未匹配主人声纹）。`);
    }
  }
  if (useDiarization && data.speakers?.length) {
    lines.push(`- 本次识别到 ${data.speakers.length} 位说话人：${data.speakers.join('、')}。`);
  }
  if (useDiarization && data.segments?.length) {
    for (const seg of data.segments) {
      const who = seg.speaker ? `说话人 ${seg.speaker}` : '说话人';
      lines.push(`- ${who}（${fmtSeconds(seg.start)}–${fmtSeconds(seg.end)}s）：${seg.text}`);
    }
  } else if (data.text) {
    lines.push(`- 整段：${data.text}`);
  } else if (data.segments?.length) {
    for (const seg of data.segments) {
      lines.push(`- （${fmtSeconds(seg.start)}–${fmtSeconds(seg.end)}s）：${seg.text}`);
    }
  } else {
    lines.push('- （这段音频没有识别出可用的文字）');
  }
  if (data.truncated) lines.push('- （识别结果太长，已截断；只按上面这些回应）');
  return clip(lines.join('\n'), 8000);
}

/**
 * 16-bit little-endian PCM -> WAV。VRChat/语音侧常见 16k 单声道 PCM；
 * 多数 ASR 的 raw 模式要 WAV（multipart 才自动转格式，这里走 raw）。
 * 已经是 WAV（RIFF....WAVE）就原样返回，避免二次包头。
 */
export function pcm16ToWav(pcm, { sampleRate = 16000, channels = 1 } = {}) {
  const body = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm ?? []);
  if (body.length >= 12 && body.toString('ascii', 0, 4) === 'RIFF' && body.toString('ascii', 8, 12) === 'WAVE') return body;
  const rate = Math.round(clampNumber(sampleRate, 16000, 8000, 48000));
  const ch = Math.round(clampNumber(channels, 1, 1, 2));
  const bits = 16;
  const blockAlign = ch * (bits / 8);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + body.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(ch, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(body.length, 40);
  return Buffer.concat([header, body]);
}
