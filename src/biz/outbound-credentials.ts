/**
 * 出站凭证头提取（authorize、能力域 speech、MCP 上下文供给共用同一规则）。
 *
 * 放在 biz 层以遵守模块边界（tests/biz-module-boundary.test.ts）：不依赖 HTTP/第三方模块。
 * 所有发给业务后端的凭证都只保留 cookie（剥离桥接管理台会话）、authorization 与自定义 x-*；
 * 内部协议头与客户端可能伪造的 x-bridge-request-id 一律不外发。
 */

import { ADMIN_COOKIE_NAME } from './admin-auth.ts'

/** 不透传给业务后端的桥接内部协议头。 */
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

/** 基础提取：cookie / authorization / 自定义 x-*（内部头除外）。 */
function baseCredentialHeaders(headers: CredentialSourceHeaders): Record<string, string> {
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
 * 出站凭证（authorize / speech / MCP 上下文统一使用）：
 * - 在白名单基础上剥离 cookie 中的管理台会话（bizbridge_admin），其余业务 cookie 保留；
 *   剥离后 cookie 为空则删除该键；
 * - 剥离客户端可能自带的 `x-bridge-request-id`（requestId 只由桥接生成）。
 */
export function outboundCredentialHeaders(headers: CredentialSourceHeaders): Record<string, string> {
  const credentials = baseCredentialHeaders(headers)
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

/** @deprecated 使用 `outboundCredentialHeaders`；保留别名兼容既有导入。 */
export const contextCredentialHeaders = outboundCredentialHeaders
