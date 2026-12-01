/**
 * 回复分段解析：按能力 profile 声明的 markers，把流式文本切成多段。
 *
 * 标记由能力的提示词模板规定；兼容没有任何标记的旧格式（整段当作 reply）。
 * 流式期间末尾可能是「半个标记」，先不输出，等后续字符到达再判断。
 */

/** 段 key → 兼容的具名回调（旧内核用 onThinking/onReply/onPayload）。 */
const HANDLER_NAMES = { thinking: 'onThinking', reply: 'onReply', payload: 'onPayload' }

function pickHandler(handlers, key) {
  const named = HANDLER_NAMES[key]
  if (named && typeof handlers[named] === 'function') return handlers[named]
  return handlers[key]
}

function emptySections(sections) {
  const out = {}
  for (const item of sections) out[item.key] = ''
  return out
}

/** 末尾可能是半个标记时先不输出。例如流式恰好停在「【思」。 */
export function trimPartialMarker(text, markers) {
  const maxTokenLength = markers.reduce((max, item) => Math.max(max, item.token.length), 0)
  for (let size = Math.min(maxTokenLength - 1, text.length); size > 0; size -= 1) {
    const tail = text.slice(-size)
    if (markers.some((item) => item.token.length > size && item.token.startsWith(tail))) {
      return text.slice(0, -size)
    }
  }
  return text
}

/** 把整段原文切成多段；final=false 时末尾未完成的标记不输出。 */
export function splitSections(raw, final, sections) {
  const markers = sections.map((item) => ({ key: item.key, token: item.token }))
  const found = []
  for (const marker of markers) {
    const index = raw.indexOf(marker.token)
    if (index >= 0) found.push({ ...marker, index })
  }
  found.sort((left, right) => left.index - right.index)
  const parsed = emptySections(sections)
  if (found.length === 0) {
    // 还没出现任何标记：流式期间先缓冲，收尾时整段当回复（旧格式兼容）
    if (final) {
      const fallback = sections.some((item) => item.key === 'reply') ? 'reply' : sections[0]?.key
      if (fallback) parsed[fallback] = raw
    }
    return parsed
  }
  for (let i = 0; i < found.length; i += 1) {
    const start = found[i].index + found[i].token.length
    const end = i + 1 < found.length ? found[i + 1].index : raw.length
    let body = raw.slice(start, end)
    if (!final && i === found.length - 1) body = trimPartialMarker(body, markers)
    parsed[found[i].key] = body
  }
  return parsed
}

/**
 * 增量解析器：push 流式片段，各段只增长时把新增部分回调出去；finish 返回各段完整内容。
 * 数据段默认不回调（界面不显示），需要时可通过 handlers.payload 收集。
 */
export function createSectionParser(sections, handlers = {}) {
  let raw = ''
  const emitted = emptySections(sections)

  function dispatch(key, piece) {
    if (!piece) return
    const handler = pickHandler(handlers, key)
    if (typeof handler === 'function') handler(piece)
  }

  function pushDiff(parsed) {
    for (const item of sections) {
      const key = item.key
      const next = parsed[key] ?? ''
      const previous = emitted[key] ?? ''
      if (next === previous) continue
      // 正常只会增长；若被后到的标记截断（回退），以最新内容为准，不重复发已展示的部分
      const piece = next.startsWith(previous) ? next.slice(previous.length) : ''
      emitted[key] = next
      dispatch(key, piece)
    }
  }

  return {
    /** 喂一个流式片段。 */
    push(piece) {
      if (typeof piece !== 'string' || piece === '') return
      raw += piece
      pushDiff(splitSections(raw, false, sections))
    },
    /** 收尾：补发尾段并返回各段完整内容与原文。 */
    finish() {
      pushDiff(splitSections(raw, true, sections))
      const out = { raw }
      for (const item of sections) out[item.key] = emitted[item.key]
      return out
    },
    get raw() {
      return raw
    },
  }
}
