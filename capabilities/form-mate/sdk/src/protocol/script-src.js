/**
 * 脚本自寻址：从 sdk.js 的完整地址推导 origin / client / slug / 指纹。
 *
 * 期望形如 https://host/bizbridge/cap/<client>/<slug>/sdk.js
 * 页面不需要配置请求地址，也不需要知道指纹：桥接下发 sdk.js 时把当前制品指纹
 * 注入本文件的占位符，SDK 在内部携带到 chat / upload 请求里。
 * 旧页面仍在脚本地址上传 `?fp=` 时优先使用（向后兼容），新页面不传。
 */

import { SdkError } from '../shared/errors.js'

export const FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{64}$/

/**
 * 指纹占位符：构建产物里保留这个字面量，桥接下发 sdk.js 时替换成当前制品
 * 的 sha256。业务系统看不到真实值，发新制品也不需要改业务页面。
 */
export const FINGERPRINT_PLACEHOLDER = '__BFF_SDK_FINGERPRINT__'

/**
 * 解析指纹：旧页面传 ?fp= 时优先；未传时用桥接注入值。
 *
 * 注入后 FINGERPRINT_PLACEHOLDER 常量本身就等于注入值，不能拿「注入后的常量」
 * 与「页面传入的 fp」比较——旧页面带 fp 时两者相同，会被误判为未注入。
 * 只有「页面没传 fp」且「常量仍是占位符」才说明 sdk.js 未经桥接下发。
 */
export function resolveFingerprint(requested, placeholder) {
  if (requested !== null) return requested
  // 注入后占位符字面量会被替换成写入日志的 sha256，不能再拿字面量比较；
  // 用格式判定：仍是不合法的占位符原文 = 未经桥接下发。
  if (!FINGERPRINT_PATTERN.test(placeholder)) {
    throw new SdkError('E_NO_FP', { detail: 'sdk.js 未经桥接下发（未注入制品指纹）' })
  }
  return placeholder
}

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
  const fingerprint = resolveFingerprint(url.searchParams.get('fp'), FINGERPRINT_PLACEHOLDER)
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
