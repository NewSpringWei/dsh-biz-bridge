/**
 * JSON 输出协议的流式分段解析（artifact 2.18.1）。
 *
 * 桥接的最终输出是一个 JSON 对象（thinking/reply/data），SSE chunk 会把它切碎。
 * 本模块在流式期间扫描 thinking / reply 字符串值并按增量回调，收尾时 JSON.parse 兜底；
 * 解析失败返回 null，由调用方回退 legacy 三段式解析。
 *
 * 只处理顶层字符串字段，不构建完整对象；data 只在 finish 时交出。
 */

/** 段 key → 兼容的具名回调（与 sections.js 保持一致）。 */
const HANDLER_NAMES = { thinking: 'onThinking', reply: 'onReply' }

const SIMPLE_ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }

/** 解码 JSON 字符串内容；遇到半个转义序列时只解码到完整前缀。 */
export function decodeJsonString(content) {
  let out = ''
  let index = 0
  while (index < content.length) {
    const ch = content[index]
    if (ch !== '\\') {
      out += ch
      index += 1
      continue
    }
    if (index + 1 >= content.length) break
    const next = content[index + 1]
    if (next === 'u') {
      if (index + 6 > content.length) break
      const hex = content.slice(index + 2, index + 6)
      if (/^[0-9a-fA-F]{4}$/.test(hex)) out += String.fromCharCode(parseInt(hex, 16))
      index += 6
      continue
    }
    out += Object.prototype.hasOwnProperty.call(SIMPLE_ESCAPES, next) ? SIMPLE_ESCAPES[next] : next
    index += 2
  }
  return out
}

/**
 * 从（可能尚未闭合的）JSON 文本里提取某个顶层字符串字段。
 * @returns {{ text: string, closed: boolean }}
 */
export function extractStringField(raw, key) {
  const pattern = new RegExp('"' + key + '"\\s*:\\s*"')
  const match = pattern.exec(raw)
  if (!match) return { text: '', closed: false }
  let index = match.index + match[0].length
  let content = ''
  let closed = false
  while (index < raw.length) {
    const ch = raw[index]
    if (ch === '\\') {
      if (index + 1 >= raw.length) break
      if (raw[index + 1] === 'u') {
        if (index + 6 > raw.length) break
        content += raw.slice(index, index + 6)
        index += 6
        continue
      }
      content += raw.slice(index, index + 2)
      index += 2
      continue
    }
    if (ch === '"') {
      closed = true
      break
    }
    content += ch
    index += 1
  }
  return { text: decodeJsonString(content), closed }
}

function handlerFor(handlers, key) {
  const named = HANDLER_NAMES[key]
  if (named && typeof handlers[named] === 'function') return handlers[named]
  return handlers[key]
}

/**
 * 增量 JSON 解析器（与 sections.js 的 createSectionParser 同形）。
 * push 流式片段；finish 返回 { raw, thinking, reply, payload, data } 或 null（非法 JSON）。
 */
export function createJsonSectionParser(sections, handlers = {}) {
  const keys = sections.map((item) => item.key)
  const thinkingKey = keys.includes('thinking') ? 'thinking' : null
  const replyKey = keys.includes('reply') ? 'reply' : (keys[0] ?? 'reply')
  let raw = ''
  const emitted = {}

  function dispatch(key, text) {
    if (key === null) return
    const previous = emitted[key] ?? ''
    if (text === previous) return
    const piece = text.startsWith(previous) ? text.slice(previous.length) : text
    emitted[key] = text
    if (!piece) return
    const handler = handlerFor(handlers, key)
    if (typeof handler === 'function') handler(piece)
  }

  return {
    push(piece) {
      if (typeof piece !== 'string' || piece === '') return
      raw += piece
      if (thinkingKey !== null) dispatch(thinkingKey, extractStringField(raw, 'thinking').text)
      dispatch(replyKey, extractStringField(raw, 'reply').text)
    },
    finish() {
      let value
      try {
        value = JSON.parse(raw)
      } catch {
        return null
      }
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
      const thinking = typeof value.thinking === 'string' ? value.thinking : ''
      const reply = typeof value.reply === 'string' ? value.reply : ''
      if (thinkingKey !== null) dispatch(thinkingKey, thinking)
      dispatch(replyKey, reply)
      const data = value.data === undefined ? null : value.data
      const payload = data === null ? '' : JSON.stringify(data)
      return { raw, thinking, reply, payload, data }
    },
    get raw() {
      return raw
    },
  }
}
