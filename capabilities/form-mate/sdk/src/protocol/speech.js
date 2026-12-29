/**
 * 语音转文字请求（能力域 BFF）：把 base64 规范 WAV 发给桥接的基础语音服务。
 *
 * 只负责发请求、按桥接错误码映射为 SdkError；不碰麦克风与 UI。
 */

import { SdkError } from '../shared/errors.js'
import { SDK_VERSION } from '../shared/version.js'

/** 桥接语音错误码 → SDK 错误码（固定中文文案，不透传 Host 诊断）。 */
const SPEECH_CODES = Object.freeze({
  E_SPEECH_UNAVAILABLE: 'E_SPEECH_UNAVAILABLE',
  E_SPEECH_INVALID_AUDIO: 'E_SPEECH_INVALID_AUDIO',
  E_SPEECH_RATE_LIMITED: 'E_SPEECH_RATE_LIMITED',
  E_SPEECH_TIMEOUT: 'E_SPEECH_FAILED',
  E_SPEECH_FAILED: 'E_SPEECH_FAILED',
  PAYLOAD_TOO_LARGE: 'E_SPEECH_TOO_LARGE',
})

/** 能力域鉴权错误码 → SDK 错误码（与 errorFromResponse 同口径）。 */
const BFF_CODES = Object.freeze({
  E_SDK_FINGERPRINT_INVALID: 'E_FINGERPRINT_INVALID',
  E_SDK_FINGERPRINT_MISMATCH: 'E_FINGERPRINT_MISMATCH',
  E_AUTHORIZE_DENIED: 'E_AUTHORIZE_DENIED',
  E_AUTH_MODE_MISMATCH: 'E_AUTH_MODE_MISMATCH',
})

/**
 * @param {{ url: string, body: object, signal?: AbortSignal }} args
 * @returns {Promise<{ text: string, audioSeconds?: number, inferenceSeconds?: number, provider?: string }>}
 */
export async function requestSpeech({ url, body, signal }) {
  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sdk-version': SDK_VERSION },
      body: JSON.stringify(body),
      credentials: 'same-origin',
      signal,
    })
  } catch (error) {
    if (error?.name === 'AbortError') throw new SdkError('E_SPEECH_ABORTED')
    throw new SdkError('E_NETWORK', { detail: String(error?.message ?? error) })
  }
  const text = await response.text()
  let parsed = null
  if (text !== '') {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }
  if (!response.ok) {
    const backendCode = typeof parsed?.error?.code === 'string' ? parsed.error.code : ''
    const mapped = SPEECH_CODES[backendCode] ?? BFF_CODES[backendCode]
    if (mapped !== undefined) throw new SdkError(mapped, { detail: backendCode })
    throw new SdkError('E_HTTP', {
      message: `服务返回 ${response.status}`,
      retryable: response.status >= 500,
      detail: backendCode || response.status,
    })
  }
  if (parsed === null || typeof parsed?.text !== 'string') {
    throw new SdkError('E_SPEECH_FAILED', { detail: 'invalid speech response' })
  }
  return parsed
}
