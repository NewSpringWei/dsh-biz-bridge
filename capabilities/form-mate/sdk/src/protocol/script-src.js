/**
 * 脚本自寻址：从 sdk.js 的完整地址推导 origin / client / slug / 指纹。
 *
 * 期望形如 https://host/bizbridge/cap/<client>/<slug>/sdk.js?fp=sha256:...
 * 页面不需要配置请求地址：这些值全部由引入的脚本地址决定。
 */

import { SdkError } from '../shared/errors.js'

export const FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{64}$/

export function parseScriptSrc(src) {
  let url
  try {
    const base = typeof document === 'undefined' ? 'http://localhost/' : document.baseURI
    url = new URL(src, base)
  } catch {
    throw new SdkError('E_NO_FP', { detail: `无法解析脚本地址：${src}` })
  }
  const match = /\/bizbridge\/cap\/([^/]+)\/([^/]+)\/sdk\.js$/.exec(url.pathname)
  if (!match) {
    throw new SdkError('E_NO_FP', {
      detail: `脚本地址不符合 /bizbridge/cap/<client>/<slug>/sdk.js：${url.pathname}`,
    })
  }
  const fingerprint = url.searchParams.get('fp') ?? ''
  if (!fingerprint) throw new SdkError('E_NO_FP')
  if (!FINGERPRINT_PATTERN.test(fingerprint)) {
    throw new SdkError('E_FP_INVALID', { detail: fingerprint.slice(0, 72) })
  }
  return {
    origin: url.origin,
    client: decodeURIComponent(match[1]),
    slug: decodeURIComponent(match[2]),
    fingerprint,
  }
}

/** 取当前脚本地址：优先 document.currentScript，回退到「唯一一个 cap 脚本」。 */
export function currentScriptSrc() {
  const current = document.currentScript
  if (current && current.src) return current.src
  const candidates = Array.from(document.querySelectorAll('script[src*="/bizbridge/cap/"]'))
  if (candidates.length === 1) return candidates[0].src
  throw new SdkError('E_NO_FP', { detail: '未能确定 SDK 脚本地址（请在 script 标签内直接引入）' })
}
