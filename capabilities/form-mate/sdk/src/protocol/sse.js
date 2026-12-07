/**
 * 流式请求与 SSE 读取。
 *
 * 只做两件事：把请求发出去；把 SSE 事件读出来交给上层（不重试、不超时）。
 * 事件名两处都认：标准 `event:` 行，以及 data JSON 里的 event 字段（桥接系统 sseData 用后者）。
 */

import { SdkError, errorFromResponse } from '../shared/errors.js'
import { SDK_VERSION } from '../shared/version.js'

/**
 * 发起请求并按事件回调。返回 Promise，流结束（done/error）后 resolve。
 * @param {{ url: string, body: object, signal?: AbortSignal, onEvent: (name: string, data: any) => void }} args
 */
export async function requestChat({ url, body, signal, onEvent }) {
  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'x-sdk-version': SDK_VERSION },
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
 * 桥接系统的 sseData 把事件名写在 JSON 里（`data: {"event":"chunk",...}`），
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
