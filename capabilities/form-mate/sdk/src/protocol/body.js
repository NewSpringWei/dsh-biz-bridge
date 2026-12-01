/**
 * BFF 请求体组装（wire 格式的唯一出口）。
 *
 * payload 原样透传（业务不透明数据），这里不解析；text 与 attachments 按桥接约定带上。
 */

import { SdkError } from '../shared/errors.js'

export const BFF_VERSION = 'bff/req/1'

/**
 * 组装请求体。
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
