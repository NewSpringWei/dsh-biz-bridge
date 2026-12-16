/**
 * 出站凭证头提取（authorize 与 MCP 上下文供给共用规则）。
 *
 * 放在 biz 层以遵守模块边界（tests/biz-module-boundary.test.ts）：不依赖 HTTP/第三方模块。
 * - `credentialHeaders`：历史行为，cookie / authorization / 自定义 x-*（内部协议头除外）。
 * - `contextCredentialHeaders`：在历史集合上额外剥离桥接管理台会话 cookie（bizbridge_admin）
 *   与客户端可能伪造的 x-bridge-request-id；业务系统拿到的仍是与 authorize 同构的凭证。
 */

import { ADMIN_COOKIE_NAME } from './admin-auth.ts'

/** 透传给业务后端的凭证头：cookie / authorization / 自定义 x-*（内部头除外）。 */
export const INTERNAL_HEADERS: ReadonlySet<string> = new Set([
  'x-client-id',
  'x-timestamp',
  'x-nonce',
  'x-signature',
  'x-file-name',
  // 指纹与 SDK 版本都是桥接内部协议头，不是业务凭证：透传会让业务侧误以为
  // 它们是登录信息，也会把桥接 SDK 版本泄露给业务后端（复盘 P1-4）。
  'x-sdk-fingerprint',
  'x-sdk-version',
])

/** 请求头形状（与 node:http IncomingHttpHeaders 结构兼容，但不 import node:http）。 */
export type CredentialSourceHeaders = Record<string, string | string[] | undefined>

/** 历史透传规则（authorize 继续使用，行为不变）。 */
export function credentialHeaders(headers: CredentialSourceHeaders): Record<string, string> {
  const credentials: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (lower === 'cookie' || lower === 'authorization') {
      credentials[lower] = Array.isArray(value) ? value.join('; ') : value
      continue
    }
    if (lower.startsWith('x-') && !INTERNAL_HEADERS.has(lower)) {
      credentials[lower] = Array.isArray(value) ? value.join(', ') : value
    }
  }
  return credentials
}

/**
 * 上下文供给出站凭证：`credentialHeaders` 的结果再剥离
 * 1. cookie 中的管理台会话（bizbridge_admin），其余业务 cookie 原样保留；剥离后 cookie 为空则删除该键。
 * 2. 客户端可能自带的 `x-bridge-request-id`（requestId 只由桥接生成，不接受外部注入）。
 */
export function contextCredentialHeaders(headers: CredentialSourceHeaders): Record<string, string> {
  const credentials = credentialHeaders(headers)
  for (const key of Object.keys(credentials)) {
    if (key.toLowerCase() === 'x-bridge-request-id') delete credentials[key]
  }
  const cookie = credentials.cookie
  if (cookie !== undefined) {
    const kept = cookie
      .split(';')
      .map(part => part.trim())
      .filter(part => part !== '')
      .filter((part) => {
        const eq = part.indexOf('=')
        const name = (eq === -1 ? part : part.slice(0, eq)).trim()
        return name !== ADMIN_COOKIE_NAME
      })
    if (kept.length === 0) {
      delete credentials.cookie
    } else {
      credentials.cookie = kept.join('; ')
    }
  }
  return credentials
}
