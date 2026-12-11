/**
 * 结构化输出校验（JSON 输出协议）—— 零依赖纯函数，校验工具与执行门禁共用。
 *
 * 为什么单独成模块：agent 的最终结果必须能被确定性工具解释；工具 handler 与
 * gate 若各写一套解析，模型校验通过的文本和 gate 看到的文本就可能不是同一个
 * 判定。这里只保留一份实现：输入原文，输出结构化结论与错误位置。
 */

/** 单个输出文本的字节上限（UTF-8）：1 MiB。 */
export const MAX_OUTPUT_BYTES = 1024 * 1024

/** 错误消息的截断长度：足够模型定位，又不把长文本带进日志。 */
const MAX_MESSAGE_CHARS = 200

export type OutputValidationErrorCode =
  | 'JSON_PARSE_ERROR'
  | 'NOT_OBJECT'
  | 'MISSING_REPLY'
  | 'WRONG_TYPE'
  | 'OUTPUT_TOO_LARGE'

/** 协议要求的最终结果外形。 */
export interface JsonOutput {
  thinking: string
  reply: string
  data: unknown
}

export interface OutputValidationError {
  code: OutputValidationErrorCode
  message: string
  line?: number
  column?: number
  path?: string
}

export interface OutputValidationResult {
  ok: boolean
  value?: JsonOutput
  errors: OutputValidationError[]
  warnings: string[]
}

/** 把 UTF-16 偏移换算成 1-based 行列（CRLF、CR、LF 都算换行）。 */
function locationFromOffset(raw: string, offset: number): { line: number; column: number } {
  const end = Math.max(0, Math.min(offset, raw.length))
  let line = 1
  let column = 1
  for (let index = 0; index < end; index += 1) {
    const code = raw.charCodeAt(index)
    if (code === 0x0d) {
      line += 1
      column = 1
      if (raw.charCodeAt(index + 1) === 0x0a) index += 1
    } else if (code === 0x0a) {
      line += 1
      column = 1
    } else {
      column += 1
    }
  }
  return { line, column }
}

/** 从 V8 的 JSON.parse 错误消息里提取位置；提取不到就不给。 */
function parseErrorLocation(message: string, raw: string): { line?: number; column?: number } {
  const explicit = /line (\d+) column (\d+)/i.exec(message)
  if (explicit) return { line: Number(explicit[1]), column: Number(explicit[2]) }
  const position = /position (\d+)/i.exec(message)
  if (position) return locationFromOffset(raw, Number(position[1]))
  return {}
}

/** 清洗 V8 消息：去掉可能夹带的原文片段（只保留错误类别与位置）。 */
function sanitizeParseMessage(message: string): string {
  let text = message.replace(/\s+/g, ' ').trim()
  const snippetStart = text.indexOf(', "')
  if (snippetStart >= 0) {
    text = text.slice(0, snippetStart) + ' is not valid JSON'
  }
  text = text.replace(/"[^"]{0,80}"/g, '"…"')
  return text.slice(0, MAX_MESSAGE_CHARS)
}

/**
 * 校验一段文本是否符合 JSON 输出协议。
 * @param raw - agent 打算返回的完整文本（不剥 Markdown 围栏、不 trim 后重排）。
 * @param options.maxBytes - 字节上限；默认 {@link MAX_OUTPUT_BYTES}。
 */
export function validateStructuredOutput(
  raw: string,
  options?: { maxBytes?: number },
): OutputValidationResult {
  const errors: OutputValidationError[] = []
  const warnings: string[] = []
  if (typeof raw !== 'string') {
    return { ok: false, errors: [{ code: 'NOT_OBJECT', message: 'output text must be a string' }], warnings }
  }
  const maxBytes = options?.maxBytes ?? MAX_OUTPUT_BYTES
  const bytes = Buffer.byteLength(raw, 'utf8')
  if (bytes > maxBytes) {
    return {
      ok: false,
      errors: [{
        code: 'OUTPUT_TOO_LARGE',
        message: 'output is ' + bytes + ' bytes, exceeding the ' + maxBytes + '-byte limit',
      }],
      warnings,
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      errors: [{ code: 'JSON_PARSE_ERROR', message: sanitizeParseMessage(message), ...parseErrorLocation(message, raw) }],
      warnings,
    }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, errors: [{ code: 'NOT_OBJECT', message: 'top-level value must be a JSON object' }], warnings }
  }

  const record = parsed as Record<string, unknown>
  let thinking: string | undefined
  if (record.thinking === undefined) {
    thinking = ''
  } else if (typeof record.thinking === 'string') {
    thinking = record.thinking
  } else {
    errors.push({ code: 'WRONG_TYPE', message: 'thinking must be a string', path: 'thinking' })
  }

  let reply: string | undefined
  if (record.reply === undefined) {
    errors.push({ code: 'MISSING_REPLY', message: 'reply is required', path: 'reply' })
  } else if (typeof record.reply !== 'string') {
    errors.push({ code: 'WRONG_TYPE', message: 'reply must be a string', path: 'reply' })
  } else {
    reply = record.reply
  }

  const data = record.data === undefined ? null : record.data
  for (const key of Object.keys(record)) {
    if (key !== 'thinking' && key !== 'reply' && key !== 'data') {
      warnings.push('unknown top-level key ' + key)
    }
  }

  if (errors.length > 0) return { ok: false, errors, warnings }
  return { ok: true, value: { thinking: thinking ?? '', reply: reply as string, data }, errors, warnings }
}
