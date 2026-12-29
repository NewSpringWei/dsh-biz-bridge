/**
 * 公共错误码与文案（protocol 与 capability 共用；capability 定义语义，protocol 映射 HTTP）。
 *
 * 设计口径：
 * - 只有「浏览器能判断的」才在这里定义；业务语义错误（授权拒绝等）由后端给码，这里只做映射。
 * - code 稳定可编程，message 面向人（中文），retryable 表示换一次时机是否可能成功。
 */

/** @typedef {{ code: string, message: string, retryable: boolean, detail?: unknown }} SdkError */

const MESSAGES = Object.freeze({
  E_NO_BIZ_ID: '缺少业务单据标识（bizId）',
  E_NO_SESSION_ID: '缺少页面会话标识（sessionId）',
  E_NO_FP: 'SDK 未由桥接下发（缺少注入的制品指纹），请检查页面引入地址',
  E_FP_INVALID: 'SDK 指纹格式不正确（应为 sha256: 加 64 位十六进制）',
  E_BAD_PAYLOAD: 'payload 不是可序列化的对象',
  E_BAD_INPUT: 'send() 的参数不是对象',
  E_NETWORK: '网络请求失败，请检查网络或稍后重试',
  E_HTTP: '服务返回异常状态',
  E_FINGERPRINT_INVALID: 'SDK 指纹不合法，请刷新页面后重试',
  E_FINGERPRINT_MISMATCH: '当前页面引用的 SDK 已被更新，请刷新页面后重试',
  E_AUTHORIZE_DENIED: '业务系统未通过本次请求的授权确认',
  E_AUTH_MODE_MISMATCH: '该能力的认证方式不是浏览器确认，无法从页面调用',
  E_STREAM_ABORTED: '请求已取消',
  E_STREAM_INCOMPLETE: '流式响应未正常结束',
  E_HOOK_FAILED: '业务页面的 getContext 抛错，本次未发送',
  E_DESTROYED: '实例已销毁',
  E_SPEECH_UNAVAILABLE: '语音识别服务不可用，请稍后重试或联系管理员',
  E_SPEECH_INVALID_AUDIO: '录音无效，请重新录音',
  E_SPEECH_TOO_LARGE: '录音过长，请缩短后重试',
  E_SPEECH_RATE_LIMITED: '语音识别太频繁或额度不足，请稍后再试',
  E_SPEECH_FAILED: '语音识别失败，请稍后重试',
  E_SPEECH_ABORTED: '语音识别已取消',
})

/** 后端 4xx 业务码 → 前端错误码；未列出的回退到 E_HTTP。 */
const BACKEND_CODES = Object.freeze({
  E_SDK_FINGERPRINT_INVALID: 'E_FINGERPRINT_INVALID',
  E_SDK_FINGERPRINT_MISMATCH: 'E_FINGERPRINT_MISMATCH',
  E_AUTHORIZE_DENIED: 'E_AUTHORIZE_DENIED',
  E_AUTH_MODE_MISMATCH: 'E_AUTH_MODE_MISMATCH',
})

export class SdkError extends Error {
  /**
   * @param {string} code
   * @param {{ message?: string, retryable?: boolean, detail?: unknown }} [options]
   */
  constructor(code, options = {}) {
    super(options.message ?? MESSAGES[code] ?? code)
    this.name = 'SdkError'
    this.code = code
    this.retryable = options.retryable ?? false
    if (options.detail !== undefined) this.detail = options.detail
  }

  toJSON() {
    return { code: this.code, message: this.message, retryable: this.retryable }
  }
}

/** 把 fetch 的非 2xx 响应映射成 SdkError（读一次错误体，取 code）。 */
export async function errorFromResponse(response) {
  let code = ''
  let message = ''
  try {
    const text = await response.text()
    if (text) {
      try {
        const parsed = JSON.parse(text)
        const error = parsed?.error ?? parsed
        if (typeof error?.code === 'string') code = error.code
        if (typeof error?.message === 'string') message = error.message
      } catch {
        message = text.slice(0, 200)
      }
    }
  } catch {
    // 读不到错误体不影响分类
  }
  const mapped = BACKEND_CODES[code]
  if (mapped) return new SdkError(mapped, { message: message || undefined, detail: code })
  return new SdkError('E_HTTP', {
    message: `服务返回 ${response.status}${message ? `：${message}` : ''}`,
    retryable: response.status >= 500,
    detail: code || response.status,
  })
}

export function isSdkError(value) {
  return value instanceof SdkError
}
