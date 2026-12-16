/**
 * MCP 上下文客户端的安全出站（Streamable HTTP 传输层的基础 fetch）。
 *
 * 设计依据：docs/design/dsh-biz-bridge-context-injection-design-v0.3.md §4.1 / §4.4 / §5.6。
 * 该模块位于 HTTP 层（可依赖 node:http/https/net/dns），不依赖 MCP SDK，便于单独测试。
 *
 * 安全边界（全部在真正建立 TCP 连接之前完成）：
 * - 仅 http/https、无空白/控制字符/反斜杠、长度受限、无 userinfo、无 fragment；
 * - 同源（authorizeUrl 的 scheme+host+port）或命中受信 origins；每次 fetch 还核对 origin；
 * - 域名解析（字面量 IP 直接判定）的全部结果必须是允许的地址；默认只允许公网单播；
 * - 建连时用固定 lookup 返回已校验的解析结果（DNS pinning，连接时不再让系统解析一次）；
 * - 不走环境代理（node:http/https 直连，不使用 EnvHttpProxyAgent/全局 fetch）、不跟随任何 3xx；
 * - 每个 HTTP 请求使用一次性连接（agent:false + Connection: close），不跨调用复用 socket/会话；
 * - 响应体流式交给 SDK，同时按响应字节上限（防资源耗尽硬上限）保护；超限以 OutboundPayloadTooLargeError 终止。
 */

import { promises as dnsPromises } from 'node:dns'
import * as http from 'node:http'
import * as https from 'node:https'
import * as net from 'node:net'
import { Readable } from 'node:stream'
import {
  CONTEXT_MAX_SERVER_URL_LENGTH,
  normalizeContextOrigin,
} from '../biz/context-contract.ts'

/** 与 SDK `FetchLike` 结构兼容的最小 fetch 签名（SDK 传入 URL + RequestInit）。 */
export type ContextFetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>

/** DNS 解析结果条目（仅需要 address/family）。 */
export interface ContextDnsAddress {
  address: string
  family: number
}

/** 可注入的 DNS 解析钩子（测试用）；生产默认使用 node:dns 的 dns.lookup(all, verbatim)。 */
export type ContextDnsLookup = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<readonly ContextDnsAddress[]>

/** 每次 fetch 共享的出站观测标记（SDK 会把部分流错误包装成通用 Error，需凭这些标记还原分类）。 */
export interface OutboundGuard {
  /** 观察到 3xx 时的 HTTP 状态码（不跟随）。 */
  redirectStatus?: number
  /** 响应体超过硬上限。 */
  payloadTooLarge?: boolean
  /** 目标地址/目标 origin 被出站策略拒绝。 */
  blocked?: boolean
}

/** 3xx：不跟随重定向。 */
export class OutboundRedirectError extends Error {
  readonly status: number
  constructor(status: number) {
    super(`redirect not allowed (HTTP ${status})`)
    this.name = 'OutboundRedirectError'
    this.status = status
  }
}

/** 响应体超过资源硬上限（非语义上的上下文文本上限，后者由客户端按 UTF-8 字节精确判定）。 */
export class OutboundPayloadTooLargeError extends Error {
  readonly limitBytes: number
  constructor(limitBytes: number) {
    super(`response body exceeds hard limit (${limitBytes} bytes)`)
    this.name = 'OutboundPayloadTooLargeError'
    this.limitBytes = limitBytes
  }
}

/** 出站请求被 AbortSignal 中止。 */
export class OutboundAbortError extends Error {
  constructor() {
    super('outbound request aborted')
    this.name = 'OutboundAbortError'
  }
}

/** 目标 URL / origin / 解析地址未通过出站策略（不回显地址或 URL 细节）。 */
export class OutboundDestinationBlockedError extends Error {
  constructor(reason = 'destination is not allowed') {
    super(reason)
    this.name = 'OutboundDestinationBlockedError'
  }
}

/** 连接层错误：DNS、TCP、TLS、reset 等（保留错误码用于内部分类，不含敏感细节）。 */
export class OutboundNetworkError extends Error {
  readonly code: string | undefined
  constructor(code?: string) {
    super(code ? `outbound network error (${code})` : 'outbound network error')
    this.name = 'OutboundNetworkError'
    this.code = code
  }
}

export type ServerUrlCheck =
  | { ok: true; url: URL }
  | { ok: false; reason: 'not_string' | 'empty' | 'too_long' | 'bad_char' | 'syntax' | 'not_http' | 'userinfo' | 'fragment' | 'host' }

const URL_FORBIDDEN_CHAR_RE = /[\s\u0000-\u001f\u007f-\u009f]/u
const URL_AUTHORITY_RE = /^https?:\/\/([^/?#]*)/i

/**
 * 校验 serverUrl 的语法与安全形状（同步、零网络）。
 * 仅当返回 ok 时才允许继续同源判定 / 解析 / 建连。
 */
export function validateContextServerUrl(raw: unknown): ServerUrlCheck {
  if (typeof raw !== 'string') return { ok: false, reason: 'not_string' }
  if (raw.length === 0) return { ok: false, reason: 'empty' }
  if (raw.length > CONTEXT_MAX_SERVER_URL_LENGTH) return { ok: false, reason: 'too_long' }
  if (URL_FORBIDDEN_CHAR_RE.test(raw) || raw.includes('\\')) return { ok: false, reason: 'bad_char' }
  if (raw.includes('#')) return { ok: false, reason: 'fragment' }
  const prefix = /^https?:\/\//i.exec(raw)
  if (prefix === null) {
    // 先尝试解析以区分“非 http(s) 协议”与“语法错误”，但两种情况都拒绝。
    try {
      const probe = new URL(raw)
      return probe.protocol === 'http:' || probe.protocol === 'https:'
        ? { ok: false, reason: 'syntax' }
        : { ok: false, reason: 'not_http' }
    } catch {
      return { ok: false, reason: 'syntax' }
    }
  }
  const authorityMatch = URL_AUTHORITY_RE.exec(raw)
  const authority = authorityMatch?.[1] ?? ''
  if (authority.length === 0) return { ok: false, reason: 'host' }
  if (authority.includes('@')) return { ok: false, reason: 'userinfo' }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: 'syntax' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: 'not_http' }
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'userinfo' }
  if (url.hash !== '') return { ok: false, reason: 'fragment' }
  if (url.hostname === '') return { ok: false, reason: 'host' }
  return { ok: true, url }
}

/**
 * 同源规则：serverUrl.origin 必须与 authorizeUrl 的 origin 完全一致（authorizeUrl 必须是合法 http(s) URL），
 * 或命中 trustedOrigins（逐项 normalizeContextOrigin 后比较；非法项忽略）。
 */
export function isSameOriginOrTrusted(
  serverUrl: URL,
  authorizeUrl: string | null | undefined,
  trustedOrigins: readonly string[] | undefined,
): boolean {
  const origin = serverUrl.origin
  if (typeof authorizeUrl === 'string' && authorizeUrl.length > 0) {
    const authorizeOrigin = normalizeContextOrigin(authorizeUrl)
    if (authorizeOrigin !== null && authorizeOrigin === origin) return true
  }
  if (Array.isArray(trustedOrigins)) {
    for (const candidate of trustedOrigins) {
      if (typeof candidate !== 'string') continue
      const trusted = normalizeContextOrigin(candidate)
      if (trusted !== null && trusted === origin) return true
    }
  }
  return false
}

// ---------------------------------------------------------------------------
// IP 地址分类（公网单播判定 / 私网放行时的底线）
// ---------------------------------------------------------------------------

function isPublicIPv4(a: number, b: number, c: number, d: number): boolean {
  // 0.0.0.0/8 "this network"
  if (a === 0) return false
  // 10.0.0.0/8
  if (a === 10) return false
  // 100.64.0.0/10 CGNAT
  if (a === 100 && b >= 64 && b <= 127) return false
  // 127.0.0.0/8 loopback
  if (a === 127) return false
  // 169.254.0.0/16 link-local（含 169.254.169.254）
  if (a === 169 && b === 254) return false
  // 172.16.0.0/12
  if (a === 172 && b >= 16 && b <= 31) return false
  // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 0) return false
  // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 0 && c === 2) return false
  // 192.88.99.0/24 6to4 relay anycast (deprecated)
  if (a === 192 && b === 88 && c === 99) return false
  // 192.168.0.0/16
  if (a === 192 && b === 168) return false
  // 198.18.0.0/15 benchmarking
  if (a === 198 && (b === 18 || b === 19)) return false
  // 198.51.100.0/24 TEST-NET-2
  if (a === 198 && b === 51 && c === 100) return false
  // 203.0.113.0/24 TEST-NET-3
  if (a === 203 && b === 0 && c === 113) return false
  // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved (含 255.255.255.255 broadcast)
  if (a >= 224) return false
  // 单一地址：仅用于防御性显式列出
  if (d < 0 || d > 255) return false
  return true
}

function parseIPv6Words(raw: string): number[] | null {
  const address = raw.split('%')[0] ?? ''
  if (address.length === 0) return null
  const halves = address.split('::')
  if (halves.length > 2) return null
  const parseSide = (side: string): number[] | null => {
    if (side === '') return []
    const tokens = side.split(':')
    const words: number[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? ''
      if (token.includes('.')) {
        // 仅允许出现在最后一组：内嵌 IPv4（如 ::ffff:127.0.0.1）
        if (i !== tokens.length - 1 || net.isIPv4(token) === false) return null
        const octets = token.split('.').map((part) => Number.parseInt(part, 10))
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
        words.push(((octets[0] ?? 0) << 8) | (octets[1] ?? 0))
        words.push(((octets[2] ?? 0) << 8) | (octets[3] ?? 0))
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null
        words.push(Number.parseInt(token, 16))
      }
    }
    return words
  }
  const head = parseSide(halves[0] ?? '')
  if (head === null) return null
  if (halves.length === 1) {
    return head.length === 8 ? head : null
  }
  const tail = parseSide(halves[1] ?? '')
  if (tail === null) return null
  const missing = 8 - head.length - tail.length
  if (missing < 1) return null
  return [...head, ...new Array<number>(missing).fill(0), ...tail]
}

function isPublicIPv6(words: number[]): boolean {
  const w0 = words[0] ?? 0
  const w1 = words[1] ?? 0
  // 仅 2000::/3 全局单播；其余（::/128、::1、IPv4-mapped、NAT64、ULA fc00::/7、link-local fe80::/10、
  // site-local fec0::/10、组播 ff00::/8 等）一律不是公网单播。
  if (w0 < 0x2000 || w0 > 0x3fff) return false
  // 2001:0000::/23 IETF protocol assignments（含 Teredo 2001::/32、ORCHID、 benchmarking 等）
  if (w0 === 0x2001 && w1 <= 0x01ff) return false
  // 2001:db8::/32 documentation
  if (w0 === 0x2001 && w1 === 0x0db8) return false
  // 2002::/16 6to4（内嵌 IPv4，保守视为非公网单播）
  if (w0 === 0x2002) return false
  // 3fff::/20 documentation
  if (w0 === 0x3fff && w1 <= 0x0fff) return false
  return true
}

function ipv4Octets(address: string): [number, number, number, number] | null {
  if (!net.isIPv4(address)) return null
  const parts = address.split('.').map((part) => Number.parseInt(part, 10))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 0]
}

/** 是否公网单播地址（IPv4 逐段判定；IPv6 仅 2000::/3 且排除文档/6to4/IETF 协议段）。 */
export function isPublicIpAddress(address: string): boolean {
  const clean = address.trim()
  if (net.isIPv4(clean)) {
    const octets = ipv4Octets(clean)
    if (octets === null) return false
    return isPublicIPv4(octets[0], octets[1], octets[2], octets[3])
  }
  if (net.isIPv6(clean)) {
    const words = parseIPv6Words(clean)
    if (words === null) return false
    return isPublicIPv6(words)
  }
  return false
}

/**
 * 出站地址判定：
 * - allowPrivateAddresses !== true：只允许公网单播地址；
 * - allowPrivateAddresses === true：放行回环/私网/链路本地/ULA/CGNAT 等，但仍拒绝未指定地址、
 *   组播与保留广播段（0.0.0.0/8、224.0.0.0/4 及以上、::、ff00::/8）。
 */
export function isAddressAllowedForContext(address: string, allowPrivateAddresses: boolean): boolean {
  const clean = address.trim()
  if (net.isIPv4(clean)) {
    const octets = ipv4Octets(clean)
    if (octets === null) return false
    const [a] = octets
    if (allowPrivateAddresses) {
      // 未指定 / 组播 / 保留与广播始终拒绝
      if (a === 0 || a >= 224) return false
      return true
    }
    return isPublicIPv4(octets[0], octets[1], octets[2], octets[3])
  }
  if (net.isIPv6(clean)) {
    const words = parseIPv6Words(clean)
    if (words === null) return false
    // IPv4-mapped ::ffff:0:0/96：按内嵌 IPv4 判定（(a.b.c.d) 位于 words[6], words[7]）
    const isMapped = (words[0] ?? 0) === 0 && (words[1] ?? 0) === 0 && (words[2] ?? 0) === 0
      && (words[3] ?? 0) === 0 && (words[4] ?? 0) === 0 && (words[5] ?? 0) === 0xffff
    if (isMapped) {
      const w6 = words[6] ?? 0
      const w7 = words[7] ?? 0
      return isAddressAllowedForContext(
        `${(w6 >> 8) & 0xff}.${w6 & 0xff}.${(w7 >> 8) & 0xff}.${w7 & 0xff}`,
        allowPrivateAddresses,
      )
    }
    if (allowPrivateAddresses) {
      const w0 = words[0] ?? 0
      if (w0 === 0 && words.every((w) => w === 0)) return false // :: 未指定
      if (w0 >= 0xff00) return false // ff00::/8 组播
      return true
    }
    return isPublicIPv6(words)
  }
  return false
}

function normalizeHostname(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) return hostname.slice(1, -1)
  return hostname
}

const defaultDnsLookup: ContextDnsLookup = async (hostname, options) => {
  const answers = await dnsPromises.lookup(hostname, options)
  return answers.map((answer) => ({ address: answer.address, family: answer.family }))
}

/**
 * 解析目标主机并校验“全部”解析结果；返回已校验的地址列表（用于 DNS pinning）。
 * 任一地址不合策略或解析为空 → OutboundDestinationBlockedError（guard.blocked = true）。
 * DNS 失败 → OutboundNetworkError；被 signal 中止 → OutboundAbortError。
 */
export async function resolveValidatedAddresses(
  url: URL,
  allowPrivateAddresses: boolean,
  dnsLookup: ContextDnsLookup | undefined,
  signal: AbortSignal | undefined,
  guard?: OutboundGuard,
): Promise<ContextDnsAddress[]> {
  const hostname = normalizeHostname(url.hostname)
  let raw: readonly ContextDnsAddress[]
  const literalFamily = net.isIP(hostname)
  if (literalFamily !== 0) {
    raw = [{ address: hostname, family: literalFamily }]
  } else {
    if (signal?.aborted) throw new OutboundAbortError()
    const lookup = dnsLookup ?? defaultDnsLookup
    let lookupPromise: Promise<readonly ContextDnsAddress[]>
    try {
      lookupPromise = lookup(hostname, { all: true, verbatim: true })
    } catch (error) {
      throw new OutboundNetworkError(errorCode(error))
    }
    try {
      raw = await waitWithSignal(lookupPromise, signal)
    } catch (error) {
      if (error instanceof OutboundAbortError) throw error
      throw new OutboundNetworkError(errorCode(error))
    }
  }
  if (signal?.aborted) throw new OutboundAbortError()
  const validated: ContextDnsAddress[] = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || typeof entry.address !== 'string') {
      if (guard !== undefined) guard.blocked = true
      throw new OutboundDestinationBlockedError()
    }
    const family = net.isIP(entry.address)
    if (family === 0 || !isAddressAllowedForContext(entry.address, allowPrivateAddresses)) {
      if (guard !== undefined) guard.blocked = true
      throw new OutboundDestinationBlockedError()
    }
    const normalized = normalizeHostname(entry.address)
    validated.push({ address: normalized, family })
  }
  if (validated.length === 0) {
    if (guard !== undefined) guard.blocked = true
    throw new OutboundDestinationBlockedError()
  }
  return validated
}

function errorCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    // 仍然挂上处理器，避免底层 promise 之后 reject 成为 unhandledRejection。
    void promise.then(() => undefined, () => undefined)
    return Promise.reject(new OutboundAbortError())
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      reject(new OutboundAbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error('dns lookup failed'))
      },
    )
  })
}

// ---------------------------------------------------------------------------
// 安全 fetch（给 SDK StreamableHTTPClientTransport 用）
// ---------------------------------------------------------------------------

export interface SafeContextFetchOptions {
  /** 本次调用已校验的 serverUrl.origin；fetch 实际请求的 origin 必须与之完全一致。 */
  allowedOrigin: string
  /** 是否允许私网/回环/链路本地地址（默认 false，由上层按部署显式放行）。 */
  allowPrivateAddresses: boolean
  /**
   * 单个 HTTP 响应体的字节硬上限（防资源耗尽；不是语义上的上下文文本上限）。
   * 以函数传入时在建立响应流时求值一次，可按当前阶段（发现/调用）取不同值。
   */
  maxResponseBytes: number | (() => number)
  /** 测试钩子：替换 DNS 解析。 */
  dnsLookup?: ContextDnsLookup
  /** 可选观测标记（重定向 / 超硬上限 / 被策略拒绝）。 */
  guard?: OutboundGuard
}

function pinnedLookupFor(addresses: readonly ContextDnsAddress[]) {
  const answers = addresses.map((entry) => ({ address: entry.address, family: entry.family }))
  const first = answers[0]
  return (
    _hostname: string,
    options: unknown,
    callback: (error: NodeJS.ErrnoException | null, address?: unknown, family?: number) => void,
  ): void => {
    // net.connect 在 autoSelectFamily 开启时会以 { all: true } 请求全部地址；两种情况都只返回已校验的条目。
    const wantsAll = options !== null && typeof options === 'object' && (options as { all?: unknown }).all === true
    if (wantsAll) {
      callback(null, answers)
      return
    }
    if (first === undefined) {
      const err: NodeJS.ErrnoException = new Error('no validated address available')
      err.code = 'ENOTFOUND'
      callback(err)
      return
    }
    callback(null, first.address, first.family)
  }
}

function headersToRecord(headersInit: RequestInit['headers']): Record<string, string> {
  const record: Record<string, string> = {}
  if (headersInit === undefined || headersInit === null) return record
  const headers = new Headers(headersInit as HeadersInit)
  headers.forEach((value, key) => {
    record[key] = value
  })
  return record
}

function normalizeRequestBody(body: unknown): Buffer | undefined {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (Buffer.isBuffer(body)) return body
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  throw new OutboundNetworkError('UNSUPPORTED_REQUEST_BODY')
}

function responseHeadersFromIncoming(incoming: http.IncomingHttpHeaders): Headers {
  const headers = new Headers()
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue
    // 连接级头部不应出现在 Web Response 里，也不透传。
    if (key === 'connection' || key === 'keep-alive' || key === 'transfer-encoding' || key === 'proxy-connection') continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, String(item))
    } else {
      headers.set(key, String(value))
    }
  }
  return headers
}

function createBoundedWebStream(
  res: http.IncomingMessage,
  limitBytes: number,
  onExceed: () => void,
): ReadableStream<Uint8Array> {
  let sourceReader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let seenBytes = 0
  const ensureReader = (): ReadableStreamDefaultReader<Uint8Array> => {
    if (sourceReader === undefined) {
      const web = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>
      sourceReader = web.getReader()
    }
    return sourceReader
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const reader = ensureReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            controller.close()
            return
          }
          if (!(value instanceof Uint8Array)) continue
          seenBytes += value.byteLength
          if (seenBytes > limitBytes) {
            onExceed()
            const error = new OutboundPayloadTooLargeError(limitBytes)
            try {
              await reader.cancel(error)
            } catch {
              // ignore
            }
            try {
              res.destroy(error)
            } catch {
              // ignore
            }
            controller.error(error)
            return
          }
          if (value.byteLength > 0) {
            controller.enqueue(value)
            return
          }
        }
      } catch (error) {
        const wrapped = error instanceof OutboundAbortError
          || error instanceof OutboundNetworkError
          || error instanceof OutboundPayloadTooLargeError
          ? error
          : new OutboundNetworkError(errorCode(error))
        try {
          controller.error(wrapped)
        } catch {
          // ignore
        }
      }
    },
    cancel(reason) {
      try {
        if (sourceReader !== undefined) void sourceReader.cancel(reason).catch(() => undefined)
      } catch {
        // ignore
      }
      try {
        res.destroy()
      } catch {
        // ignore
      }
    },
  }, { highWaterMark: 1 })
}

/**
 * 创建安全出站 fetch。每次调用（SDK 的每个 HTTP 请求）都重新解析并校验目标地址，
 * 并将连接固定到已校验的解析结果（pinned lookup）；所有 3xx 直接以 OutboundRedirectError 拒绝。
 */
export function createSafeContextFetch(options: SafeContextFetchOptions): ContextFetchLike {
  const allowedOrigin = options.allowedOrigin
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    // ---- 1. 目标 URL/origin 校验（每次 fetch，防 SDK 构造出其他目标）----
    const raw = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : typeof (input as { url?: unknown } | null)?.url === 'string'
          ? String((input as { url?: string }).url)
          : ''
    const checked = validateContextServerUrl(raw)
    if (!checked.ok || checked.url.origin !== allowedOrigin) {
      if (options.guard !== undefined) options.guard.blocked = true
      throw new OutboundDestinationBlockedError()
    }
    const url = checked.url
    const signal = init?.signal ?? undefined
    if (signal?.aborted) throw new OutboundAbortError()

    // ---- 2. 解析 + 校验全部地址（字面量 IP 同样判定）----
    const addresses = await resolveValidatedAddresses(
      url,
      options.allowPrivateAddresses === true,
      options.dnsLookup,
      signal,
      options.guard,
    )
    if (signal?.aborted) throw new OutboundAbortError()

    // ---- 3. 准备请求参数 ----
    const method = typeof init?.method === 'string' && init.method.length > 0 ? init.method.toUpperCase() : 'GET'
    const headers = headersToRecord(init?.headers)
    const body = normalizeRequestBody(init?.body)
    if (body !== undefined && headers['content-length'] === undefined && headers['transfer-encoding'] === undefined) {
      headers['content-length'] = String(body.byteLength)
    }
    // 显式直连、单请求单连接、身份编码：不上代理、不复用 socket、不自动解压。
    delete headers.host
    if (headers['accept-encoding'] === undefined) headers['accept-encoding'] = 'identity'
    if (headers['connection'] === undefined) headers['connection'] = 'close'
    const limitBytes = typeof options.maxResponseBytes === 'function' ? options.maxResponseBytes() : options.maxResponseBytes
    const lookup = pinnedLookupFor(addresses)
    const hostname = normalizeHostname(url.hostname)
    const tlsOptions: { servername?: string } = {}
    if (url.protocol === 'https:' && net.isIP(hostname) === 0) tlsOptions.servername = hostname
    const requestFn = url.protocol === 'https:' ? https.request : http.request

    // ---- 4. 发起请求（直连目标 URL；lookup 固定到已校验地址；不跟随重定向）----
    return await new Promise<Response>((resolve, reject) => {
      let settled = false
      let request: http.ClientRequest | undefined
      let response: http.IncomingMessage | undefined
      let listenerActive = true
      const removeAbortListener = (): void => {
        if (!listenerActive) return
        listenerActive = false
        signal?.removeEventListener('abort', onAbort)
      }
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        removeAbortListener()
        reject(error)
      }
      const onAbort = (): void => {
        const error = new OutboundAbortError()
        try {
          request?.destroy(error)
        } catch {
          // ignore
        }
        try {
          response?.destroy(error)
        } catch {
          // ignore
        }
        fail(error)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) {
        onAbort()
        return
      }
      try {
        request = requestFn(url, {
          method,
          headers,
          agent: false,
          lookup: lookup as unknown as net.LookupFunction,
          ...tlsOptions,
        }, (incoming) => {
          response = incoming
          const status = incoming.statusCode ?? 0
          // 任何 3xx 都不跟随：立即释放响应并销毁连接，再由 guard/错误实例映射为 redirect。
          if (status >= 300 && status <= 399) {
            if (options.guard !== undefined) options.guard.redirectStatus = status
            try {
              incoming.resume()
              incoming.destroy()
            } catch {
              // ignore
            }
            try {
              request?.destroy()
            } catch {
              // ignore
            }
            fail(new OutboundRedirectError(status))
            return
          }
          if (status < 200 || status > 599) {
            try {
              incoming.destroy()
              request?.destroy()
            } catch {
              // ignore
            }
            fail(new OutboundNetworkError('UNEXPECTED_HTTP_STATUS'))
            return
          }
          let responseHeaders: Headers
          try {
            responseHeaders = responseHeadersFromIncoming(incoming.headers)
          } catch {
            try {
              incoming.destroy()
              request?.destroy()
            } catch {
              // ignore
            }
            fail(new OutboundNetworkError('INVALID_RESPONSE_HEADERS'))
            return
          }
          if (status < 200 || status >= 300 || status === 204 || status === 205 || method === 'HEAD') {
            // 非 2xx：不读取错误响应体（防止错误页过大/含上游细节）；销毁连接并交回空 body 的状态响应，
            // SDK transport 会按 HTTP 状态抛出 StreamableHTTPError，由上层按阶段分类。
            try {
              incoming.resume()
              incoming.destroy()
            } catch {
              // ignore
            }
            settled = true
            removeAbortListener()
            resolve(new Response(null, { status, headers: responseHeaders }))
            return
          }
          // 2xx 且有响应体：流式交给 SDK（SSE/JSON），同时按硬上限保护。
          let stream: ReadableStream<Uint8Array>
          let webResponse: Response
          try {
            stream = createBoundedWebStream(incoming, limitBytes, () => {
              if (options.guard !== undefined) options.guard.payloadTooLarge = true
            })
            webResponse = new Response(stream, { status, headers: responseHeaders })
          } catch {
            try {
              incoming.destroy()
              request?.destroy()
            } catch {
              // ignore
            }
            fail(new OutboundNetworkError('RESPONSE_STREAM_SETUP_FAILED'))
            return
          }
          settled = true
          // 响应体读完/销毁后移除 abort 监听（此前保持监听，确保读取响应体期间也能中止 socket）。
          incoming.once('close', removeAbortListener)
          resolve(webResponse)
        })
      } catch (error) {
        fail(new OutboundNetworkError(errorCode(error)))
        return
      }
      request.on('error', (error) => {
        // 已被上层（abort / redirect / 超限）主动终止的请求不覆盖既定分类。
        if (settled) return
        fail(new OutboundNetworkError(errorCode(error)))
      })
      // 连接在任何响应到达前被对端关闭（没有触发 error 的极端情况）也按网络错误收口，避免 Promise 悬挂。
      request.on('close', () => {
        if (settled) return
        fail(new OutboundNetworkError('CONNECTION_CLOSED'))
      })
      try {
        if (body !== undefined) request.end(body)
        else request.end()
      } catch (error) {
        try {
          request.destroy()
        } catch {
          // ignore
        }
        fail(new OutboundNetworkError(errorCode(error)))
      }
    })
  }
}
