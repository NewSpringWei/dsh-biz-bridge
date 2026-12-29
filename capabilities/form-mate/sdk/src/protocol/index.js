/**
 * protocol 层入口：实现 capability 的 transport 端口（BFF 请求 + SSE + 上传）。
 *
 * 能力层只看到 `{ chatUrl, sendChat(request, {signal, onEvent}), uploadFile(file) }`，
 * 不接触 wire 格式、SSE 报文、上传端点、错误码映射——这些都在本目录内。
 */

import { buildBody } from './body.js'
import { requestChat } from './sse.js'
import { requestSpeech } from './speech.js'
import { createUploader } from './upload.js'
import { currentScriptSrc, FINGERPRINT_PATTERN, parseScriptSrc } from './script-src.js'

export { currentScriptSrc, FINGERPRINT_PATTERN, parseScriptSrc }

/**
 * @param {{ origin: string, client: string, slug: string, fingerprint: string, uploadUrl?: string, uploadMode?: string }} options
 * @returns {import('../capability/ports.js').Transport}
 */
export function createTransport(options) {
  const { origin, client, slug, fingerprint, uploadUrl, uploadMode } = options
  const chatUrl = `${origin}/bizbridge/cap/${encodeURIComponent(client)}/${encodeURIComponent(slug)}/chat`
  const speechUrl = `${origin}/bizbridge/cap/${encodeURIComponent(client)}/${encodeURIComponent(slug)}/speech`
  const uploader = createUploader({ origin, client, slug, fingerprint, uploadUrl, uploadMode })

  return {
    chatUrl,
    /** 把能力语义请求发成 BFF 请求；事件以 (name, data) 原样回调。 */
    async sendChat(request, { signal, onEvent }) {
      const body = buildBody({ ...request, sdkFingerprint: fingerprint })
      await requestChat({ url: chatUrl, body, signal, onEvent })
    },
    uploadFile(file) {
      return uploader.uploadFile(file)
    },
    /**
     * 语音转文字（平台基础服务）：base64 规范 WAV → 文本；不进入对话状态。
     * @param {{ sessionId: string, bizId: string, audioBase64: string }} request
     * @param {{ signal?: AbortSignal }} [context]
     */
    transcribe(request, context = {}) {
      const body = buildBody({
        sessionId: request.sessionId,
        bizId: request.bizId,
        sdkFingerprint: fingerprint,
      })
      body.audio = request.audioBase64
      return requestSpeech({ url: speechUrl, body, signal: context.signal })
    },
  }
}
