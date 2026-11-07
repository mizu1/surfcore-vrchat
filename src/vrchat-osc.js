/**
 * VRChat OSC 的最小编码器（纯逻辑，可离线单测）。
 *
 * 只做两个地址：
 *   /chatbox/input  (string text, int sendImmediately, int playNotificationSound)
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
      tags.push('i');
      parts.push(encodeOscInt(arg ? 1 : 0));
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

export function buildChatboxMessage(text, { maxChars = 144, notificationSound = true } = {}) {
  const clipped = clampChatboxText(text, maxChars);
  return {
    address: '/chatbox/input',
    args: [clipped.text, 1, notificationSound ? 1 : 0],
    ...clipped,
  };
}

export function buildTypingMessage(on) {
  return { address: '/chatbox/typing', args: [on ? 1 : 0] };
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
    } else {
      throw new Error(`不支持的 OSC tag: ${tag}`);
    }
  }
  return { address, tags, args };
}
