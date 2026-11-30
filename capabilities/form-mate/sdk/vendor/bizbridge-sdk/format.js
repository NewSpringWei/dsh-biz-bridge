/**
 * 三段回复解析：模型回复按【思考】【回复】【数据】分段，流式到达时逐段增量分发。
 *
 * 为什么要分段：思考过程与自然语言回复给用户看；结构化数据体不显示在对话里，
 * 由内核解析后交给业务页面回填。标记由能力的提示词模板规定（见 poc/scripts/setup.mjs）。
 *
 * 兼容：没有任何标记的旧格式整段当作「回复」，数据段为空。
 */

/** 段标记；顺序即提示词要求的输出顺序。 */
const MARKERS = [
  { key: 'thinking', token: '【思考】' },
  { key: 'reply', token: '【回复】' },
  { key: 'payload', token: '【数据】' },
]

/** 最长标记长度，用于判断末尾是不是「半个标记」。 */
const MAX_TOKEN_LENGTH = MARKERS.reduce((max, item) => Math.max(max, item.token.length), 0)

/**
 * 末尾可能是半个标记时先不输出，等后续字符到达再判断。
 * 例如流式恰好停在「【思」，此时不能把它当正文发给界面。
 */
export function trimPartialMarker(text) {
  for (let size = Math.min(MAX_TOKEN_LENGTH - 1, text.length); size > 0; size -= 1) {
    const tail = text.slice(-size)
    if (MARKERS.some((item) => item.token.length > size && item.token.startsWith(tail))) {
      return text.slice(0, -size)
    }
  }
  return text
}

/** 把整段原文切成三段；final=false 时末尾未完成的标记不输出。 */
export function splitSections(raw, final) {
  const found = []
  for (const marker of MARKERS) {
    const index = raw.indexOf(marker.token)
    if (index >= 0) found.push({ ...marker, index })
  }
  found.sort((left, right) => left.index - right.index)
  const sections = { thinking: '', reply: '', payload: '' }
  if (found.length === 0) {
    // 还没出现任何标记：流式期间先缓冲，收尾时整段当回复（旧格式兼容）
    if (final) sections.reply = raw
    return sections
  }
  for (let i = 0; i < found.length; i += 1) {
    const start = found[i].index + found[i].token.length
    const end = i + 1 < found.length ? found[i + 1].index : raw.length
    let body = raw.slice(start, end)
    if (!final && i === found.length - 1) body = trimPartialMarker(body)
    sections[found[i].key] = body
  }
  return sections
}

/**
 * 增量解析器：push 流式片段，各段只增长时把新增部分回调出去；finish 返回三段完整内容。
 * 数据段默认不回调（界面不显示），需要时可传 onPayload 收集。
 */
export function createSectionParser(handlers = {}) {
  const { onThinking, onReply, onPayload } = handlers
  let raw = ''
  const emitted = { thinking: '', reply: '', payload: '' }

  function dispatch(key, piece) {
    if (!piece) return
    if (key === 'thinking') onThinking?.(piece)
    else if (key === 'reply') onReply?.(piece)
    else if (key === 'payload') onPayload?.(piece)
  }

  function pushDiff(sections) {
    for (const key of ['thinking', 'reply', 'payload']) {
      const next = sections[key]
      const previous = emitted[key]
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
      pushDiff(splitSections(raw, false))
    },
    /** 收尾：补发尾段并返回完整三段与原文。 */
    finish() {
      pushDiff(splitSections(raw, true))
      return { thinking: emitted.thinking, reply: emitted.reply, payload: emitted.payload, raw }
    },
    get raw() {
      return raw
    },
  }
}
