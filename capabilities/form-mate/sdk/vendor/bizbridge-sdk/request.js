/**
 * 请求与流式响应（主干 v0）。
 *
 * 只做两件事：把 `bff/req/1` 发出去；把 SSE 的五类事件读出来交给上层。
 * 不重试、不超时（B3 分支再加）。
 */

import { SdkError, errorFromResponse } from './errors.js'

export const BFF_VERSION = 'bff/req/1'
export const FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{64}$/

/**
 * 组装请求体。payload 原样透传（业务不透明数据），这里不解析。
 * @param {{ sessionId: string, bizId: string, sdkFingerprint: string, payload?: unknown, options?: object, text?: string, attachments?: object[] }} input
 */
export function buildBody(input) {
  const { sessionId, bizId, sdkFingerprint, payload, options, text, attachments } = input
  const body = { version: BFF_VERSION, sessionId, bizId, sdkFingerprint }
  if (payload !== undefined) {
    if (payload === null || typeof payload !== 'object') {
      throw new SdkError('E_BAD_PAYLOAD', { detail: typeof payload })
    }
    body.payload = payload
  }
  if (options && typeof options === 'object') body.options = options
  // 对话输入与附件（BFF 校验：text ≤ 20000 字符，attachments ≤ 20 条）
  if (typeof text === 'string' && text !== '') body.text = text
  if (Array.isArray(attachments) && attachments.length > 0) body.attachments = attachments
  return body
}

/**
 * 发起 BFF 请求并按事件回调。返回 Promise，流结束（done/error）后 resolve。
 * @param {{ url: string, body: object, signal?: AbortSignal, onEvent: (name: string, data: any) => void }} args
 */
export async function requestChat({ url, body, signal, onEvent }) {
  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
      signal,
    })
  } catch (error) {
    if (error?.name === 'AbortError') throw new SdkError('E_STREAM_ABORTED')
    throw new SdkError('E_NETWORK', { detail: String(error?.message ?? error) })
  }

  if (!response.ok) throw await errorFromResponse(response)
  if (!response.body) throw new SdkError('E_STREAM_INCOMPLETE', { detail: 'response.body is null' })

  await readEvents(response.body, onEvent, signal)
}

/** 逐块读 SSE；事件以空行分隔，`event:` 给名字，`data:` 给 JSON。 */
export async function readEvents(stream, onEvent, signal) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let sawDone = false

  try {
    for (;;) {
      if (signal?.aborted) throw new SdkError('E_STREAM_ABORTED')
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const parsed = parseBlock(block)
        if (parsed) {
          onEvent(parsed.event, parsed.data)
          if (parsed.event === 'done' || parsed.event === 'error') sawDone = true
        }
        boundary = buffer.indexOf('\n\n')
      }
    }
    // 收尾：最后一块没有以空行结束
    const tail = parseBlock(buffer)
    if (tail) {
      onEvent(tail.event, tail.data)
      if (tail.event === 'done' || tail.event === 'error') sawDone = true
    }
    if (!sawDone) throw new SdkError('E_STREAM_INCOMPLETE', { detail: 'no done/error event' })
  } catch (error) {
    if (error?.name === 'AbortError') throw new SdkError('E_STREAM_ABORTED')
    throw error
  } finally {
    try {
      await reader.cancel()
    } catch {
      // 已关闭时 cancel 会抛，忽略
    }
  }
}

/**
 * 解析一个 SSE 块。
 *
 * 注意：桥接系统的 sseData 把事件名写在 JSON 里（`data: {"event":"chunk",...}`），
 * 不用标准的 `event:` 行；两种都要认。注释行（`: connected`）跳过。
 */
function parseBlock(block) {
  if (!block || !block.trim()) return null
  let event = ''
  const dataLines = []
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
  }
  if (dataLines.length === 0) return null
  const raw = dataLines.join('\n')
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    return { event: event || 'message', data: { raw } }
  }
  if (!event && typeof data?.event === 'string') event = data.event
  return { event: event || 'message', data }
}
