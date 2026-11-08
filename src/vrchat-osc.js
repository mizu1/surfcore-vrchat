/**
 * VRChat OSC 的最小编码器（纯逻辑，可离线单测）。
 *
 * 只做两个地址：
 *   /chatbox/input  (string text, bool sendImmediately)
 *   /chatbox/typing (int typing)
 *
 * VRChat 的 chatbox 上限 144 个字符（按 Unicode 码点算），超出自己截断并加省略号；
 * 不依赖 osc 包：OSC 1.0 的字符串/整数编码就这几行。
 */

/** OSC string: UTF-8 + NUL，补到 4 字节。 */
export function encodeOscString(value) {
  const body = Buffer.from(String(value ?? ''), 'utf8');
  const size = Math.ceil((body.length + 1) / 4) * 4;
  const out = Buffer.alloc(size);
  body.copy(out, 0);
  return out;
}

export function encodeOscInt(value) {
  const out = Buffer.alloc(4);
  out.writeInt32BE(Math.trunc(Number(value) || 0), 0);
  return out;
}

/**
 * @param {string} address
 * @param {Array<string|number|boolean>} args
 */
export function encodeOscMessage(address, args = []) {
  const tags = [','];
  const parts = [];
  for (const arg of args) {
    if (typeof arg === 'string') {
      tags.push('s');
      parts.push(encodeOscString(arg));
    } else if (typeof arg === 'boolean') {
      // OSC 1.0 bool 是 T/F，**不带参数体**；VRChat 的 chatbox bool 按这个解析。
      // 之前写成 i + 4 字节 1，VRChat 会打开输入框但读不到文本。
      tags.push(arg ? 'T' : 'F');
    } else {
      tags.push('i');
      parts.push(encodeOscInt(arg));
    }
  }
  return Buffer.concat([encodeOscString(address), encodeOscString(tags.join('')), ...parts]);
}

/** 按 Unicode 码点截断；VRChat 的 144 是字符数，不是 UTF-8 字节数。 */
export function clampChatboxText(text, maxChars = 144) {
  const limit = Math.min(144, Math.max(20, Math.trunc(Number(maxChars) || 144)));
  const normalized = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
  const chars = Array.from(normalized);
  if (chars.length <= limit) return { text: normalized, truncated: false, chars: chars.length };
  return { text: `${chars.slice(0, Math.max(1, limit - 1)).join('')}…`, truncated: true, chars: chars.length };
}

function clipCodePoints(text, max) {
  const chars = Array.from(String(text ?? ''));
  if (chars.length <= max) return chars.join('');
  return `${chars.slice(0, Math.max(1, max - 1)).join('')}…`;
}

/**
 * AI 思考慢时，把“刚听到的话”放在回复前面，避免别人不知道它在接哪句。
 * 总量按 VRChat chatbox / TTS 的字符上限控制；reply 优先保留。
 * @returns {{text:string, quoted:boolean, chars:number}}
 */
export function composeHeardReply(reply, heard, maxChars = 144) {
  const limit = Math.max(20, Math.min(144, Math.trunc(Number(maxChars) || 144)));
  const body = String(reply ?? '').replace(/\s+/g, ' ').trim();
  const quote = String(heard ?? '').replace(/\s+/g, ' ').trim();
  if (!quote) return { text: clipCodePoints(body, limit), quoted: false, chars: Array.from(body).length };
  const quoteBudget = Math.min(60, Math.max(8, limit - 24));
  const clippedQuote = clipCodePoints(quote, quoteBudget);
  const prefix = `听到：${clippedQuote}\n`;
  const room = limit - Array.from(prefix).length;
  if (room < 8) return { text: clipCodePoints(body, limit), quoted: false, chars: Array.from(body).length };
  const text = `${prefix}${clipCodePoints(body, room)}`;
  return { text, quoted: true, chars: Array.from(text).length };
}

// VRChat 当前 wiki 只写 (string, bool) 两个参数；第三个提示音参数不是所有版本都吃，
// 而且 2 参数是刚在真游戏里验证过能显示的组合。
export function buildChatboxMessage(text, { maxChars = 144 } = {}) {
  const clipped = clampChatboxText(text, maxChars);
  return {
    address: '/chatbox/input',
    args: [clipped.text, true],
    ...clipped,
  };
}

export function buildTypingMessage(on) {
  return { address: '/chatbox/typing', args: [on === true] };
}

/** 测试/诊断用：解出 address、tags、字符串与整数。 */
export function decodeOscMessage(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  let offset = 0;
  const readString = () => {
    const end = buf.indexOf(0, offset);
    if (end < 0) throw new Error('OSC 字符串没有 NUL 结尾');
    const text = buf.toString('utf8', offset, end);
    offset = Math.ceil((end + 1) / 4) * 4;
    return text;
  };
  const address = readString();
  const tagText = readString();
  const tags = tagText.startsWith(',') ? tagText.slice(1) : tagText;
  const args = [];
  for (const tag of tags) {
    if (tag === 's') args.push(readString());
    else if (tag === 'i') {
      if (offset + 4 > buf.length) throw new Error('OSC int 越界');
      args.push(buf.readInt32BE(offset));
      offset += 4;
    } else if (tag === 'f') {
      if (offset + 4 > buf.length) throw new Error('OSC float 越界');
      args.push(buf.readFloatBE(offset));
      offset += 4;
    } else if (tag === 'T') {
      args.push(true);
    } else if (tag === 'F') {
      args.push(false);
    } else {
      throw new Error(`不支持的 OSC tag: ${tag}`);
    }
  }
  return { address, tags, args };
}
