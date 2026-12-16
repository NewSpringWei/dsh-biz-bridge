/**
 * 上下文注入（MCP 客户端适配）—— 基于官方 @modelcontextprotocol/sdk 的真实 Streamable HTTP 客户端。
 *
 * 设计依据：docs/design/dsh-biz-bridge-context-injection-design-v0.3.md §4、§5.6、§7 T-07/T-09/T-10。
 * 共享契约：src/biz/context-contract.ts（ContextMcpClient / ContextClientCallRequest / ContextClientCallResult）。
 *
 * 行为要点：
 * - 每次 call 独立创建 SDK Client 与 StreamableHTTPClientTransport；不缓存会话、不复用、不重试、
 *   不把 MCP 工具注册给模型、不发送 authProvider 或任何隐式凭证/代理头（凭证只来自 req.input.credentials）。
 * - 一个总预算覆盖 初始化/协商 → tools/list → tools/call → 结果读取；到点即返回 timeout 并中止传输。
 * - 默认出站由 src/http/mcp-outbound.ts 提供：同源/受信 origins、公网地址校验 + DNS pinning、直连不走代理、
 *   不跟随 3xx、流式响应体 + 硬上限。
 * - 结果只消费 text 块（isError → tool_error；非 text 块 → invalid_response），按 UTF-8 字节精确判限（too_large 不截断）。
 * - 本模块属于 HTTP 层（src/http），可以依赖 SDK 与 node 传输；不进入 src/biz（模块边界约束）。
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  CallToolResultSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js'
import type { LoggerLike } from '../shared/runtime.ts'
import {
  CONTEXT_BYTES,
  CONTEXT_TIMEOUT_MS,
  CONTEXT_TOOL_NAME,
  type ContextClientCallRequest,
  type ContextClientCallResult,
  type ContextErrorKind,
  type ContextMcpClient,
  type ContextToolInput,
} from '../biz/context-contract.ts'
import {
  createSafeContextFetch,
  OutboundAbortError,
  OutboundDestinationBlockedError,
  OutboundNetworkError,
  OutboundPayloadTooLargeError,
  OutboundRedirectError,
  validateContextServerUrl,
  isSameOriginOrTrusted,
  type ContextDnsLookup,
  type ContextFetchLike,
  type OutboundGuard,
} from './mcp-outbound.ts'

/** MCP JSON-RPC 错误码（SDK ErrorCode 枚举的数值；客户端不依赖枚举对象运行时形态）。 */
const MCP_REQUEST_TIMEOUT_CODE = -32001
const MCP_CONNECTION_CLOSED_CODE = -32000

/** 发现阶段响应体防资源耗尽硬上限默认值（不是上下文文本的语义限额）。 */
const DEFAULT_DISCOVERY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024
/** 调用阶段响应体硬上限的保底与冗余：JSON 转义/SSE 包装可能让 UTF-8 原文显著膨胀。 */
const MIN_CALL_MAX_RESPONSE_BYTES = 256 * 1024
const CALL_MAX_RESPONSE_OVERHEAD_BYTES = 128 * 1024
const CALL_MAX_RESPONSE_EXPANSION = 8

/**
 * tools/call 结果 schema 适配层。
 *
 * 不使用 SDK 默认 `CallToolResultSchema` 直接校验，原因：
 * 1) 默认 schema 给 content 加了 `.default([])`，服务端缺失 content 会被误当成空内容（empty）而非 invalid_response；
 * 2) 默认 ContentBlockSchema 会在业务判定之前拒绝未知块/非 text 块；本客户端规范要求先判 `isError === true`
 *    → tool_error（即便 content 畸形或含非 text 块），只有非错误结果才要求 content 为 text 块数组。
 * 因此这里只要求 JSON-RPC result 是对象（MCP 信封要求 result 为对象已由 SDK 的 JSONRPCMessageSchema 校验），
 * 其余形状全部由 classifyToolResult 按规范逐项判定；structuredContent 与其他字段不校验、不消费。
 */
const ContextCallToolResultSchema = {
  safeParse(input: unknown) {
    if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
      return { success: true as const, data: input }
    }
    return { success: false as const, error: new Error('tool result must be an object') }
  },
} as unknown as typeof CallToolResultSchema

interface CallToolResultRecord {
  content?: unknown
  isError?: unknown
}

/**
 * SDK 通过 zod v4-mini 的 safeParse 校验结果 schema，失败对象是 `$ZodError`（name 为 "$ZodError"），
 * 不是经典的 "ZodError"；按 name 与 issues 形状识别，避免依赖具体 zod 版本类名。
 */
function isZodLikeError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; issues?: unknown; message?: unknown }
  if (candidate.name === 'ZodError' || candidate.name === '$ZodError') return true
  return Array.isArray(candidate.issues) && typeof candidate.message === 'string'
}

/** 客户端构造选项（生产默认即可；测试可注入时钟 / fetch / DNS）。 */
export interface McpContextClientOptions {
  /** 诊断日志（只输出归一化状态、耗时、字节数；不输出 URL/凭证/业务原文/工具描述/上游错误原文）。 */
  log?: LoggerLike
  /** 计时时钟（毫秒）；仅用于 durationMs，默认 performance.now。超时由真实墙钟驱动。 */
  now?: () => number
  /**
   * 测试钩子：替换底层 fetch。注入后跳过内置 DNS/私网/传输实现，但仍做 URL 与同源/受信 origins 预检；
   * 不跟随 3xx（SDK 默认 redirectPolicy 非 follow，本客户端也始终拒绝 3xx）。
   */
  fetch?: ContextFetchLike
  /** 测试钩子：替换内置安全出站的 DNS 解析（生产默认真实 dns.lookup all/verbatim）。 */
  dnsLookup?: ContextDnsLookup
  /** tools/list 响应体硬上限（字节）；默认 2 MiB。 */
  discoveryMaxResponseBytes?: number
  /** initialize 的 clientInfo；默认 { name: 'dsh-biz-bridge', version: '0.2.2' }。 */
  clientInfo?: { name: string; version: string }
}

const DEFAULT_CLIENT_INFO = { name: 'dsh-biz-bridge', version: '0.2.2' } as const

function normalizeTimeoutMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.min(Math.max(0, Math.floor(value)), 2_147_483_647)
  }
  return CONTEXT_TIMEOUT_MS.default
}

function normalizeMaxBytes(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER)
  }
  return CONTEXT_BYTES.defaultMax
}

/** 显式构造五字段工具入参（不透传 payload 全量 / 不附加额外字段；credentials 浅拷贝）。 */
function buildToolArguments(input: ContextToolInput): ContextToolInput {
  const credentials: Record<string, string> = {}
  const sourceCredentials = input.credentials
  if (sourceCredentials !== null && typeof sourceCredentials === 'object') {
    for (const [key, value] of Object.entries(sourceCredentials)) {
      if (typeof value === 'string') credentials[key] = value
    }
  }
  return {
    clientId: input.clientId,
    capability: { slug: input.capability.slug, name: input.capability.name },
    sessionId: input.sessionId,
    bizId: input.bizId,
    credentials,
  }
}

/**
 * 工具结果分类与文本组装（§4.3 / §5.6）：
 * - isError === true（即使带文本）→ tool_error；
 * - content 必须是数组，且每块为 { type: 'text', text: string }；否则 invalid_response；
 * - 所有 text 块按顺序原样拼接（不 trim、不改写）；
 * - 拼接后的 UTF-8 字节数超过 maxBytes → too_large（不截断、不返回任何原文）；
 * - 空串或仅空白 → empty；否则 ok。
 */
function classifyToolResult(
  result: unknown,
  maxBytes: number,
  duration: () => number,
): ContextClientCallResult {
  const failed = (errorKind: ContextErrorKind): ContextClientCallResult => ({
    status: 'failed',
    errorKind,
    durationMs: duration(),
  })
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return failed('invalid_response')
  }
  const record = result as CallToolResultRecord
  // isError 优先：即便 content 畸形或含非 text 块，也归为 tool_error。
  if (record.isError === true) return failed('tool_error')
  if (record.isError !== undefined && typeof record.isError !== 'boolean') return failed('invalid_response')
  const content = record.content
  if (!Array.isArray(content)) return failed('invalid_response')
  const parts: string[] = []
  let totalBytes = 0
  // 跨 text 块拆开的 UTF-16 代理对：单独编码时两块各计 3 字节（共 6），拼接后是一个 4 字节码点。
  let previousEndsWithHighSurrogate = false
  for (const block of content) {
    if (block === null || typeof block !== 'object' || Array.isArray(block)) {
      return failed('invalid_response')
    }
    const candidate = block as { type?: unknown; text?: unknown }
    if (candidate.type !== 'text' || typeof candidate.text !== 'string') {
      return failed('invalid_response')
    }
    const text = candidate.text
    let blockBytes = Buffer.byteLength(text, 'utf8')
    if (text.length > 0) {
      const first = text.charCodeAt(0)
      const last = text.charCodeAt(text.length - 1)
      const startsWithLowSurrogate = first >= 0xdc00 && first <= 0xdfff
      if (previousEndsWithHighSurrogate && startsWithLowSurrogate) blockBytes -= 2
      previousEndsWithHighSurrogate = last >= 0xd800 && last <= 0xdbff
    }
    totalBytes += blockBytes
    // 先判限额再拼接/注入：一旦超过立即返回，不保留可注入文本。
    if (totalBytes > maxBytes) return failed('too_large')
    parts.push(text)
  }
  const text = parts.join('')
  // 防御性校验：以最终拼接字符串的 UTF-8 字节为准（应与增量累计一致）。
  const finalBytes = Buffer.byteLength(text, 'utf8')
  if (finalBytes > maxBytes) return failed('too_large')
  if (text.trim().length === 0) {
    return { status: 'empty', durationMs: duration() }
  }
  return { status: 'ok', text, bytes: finalBytes, durationMs: duration() }
}

/**
 * MCP 上下文客户端：实现共享契约的 ContextMcpClient。
 * 通过构造选项注入依赖；生产环境直接 `new McpContextClient({ log })`。
 */
export class McpContextClient implements ContextMcpClient {
  private readonly log: LoggerLike | undefined
  private readonly now: () => number
  private readonly injectedFetch: ContextFetchLike | undefined
  private readonly dnsLookup: ContextDnsLookup | undefined
  private readonly discoveryMaxResponseBytes: number
  private readonly clientInfo: { name: string; version: string }

  constructor(options: McpContextClientOptions = {}) {
    this.log = options.log
    this.now = typeof options.now === 'function' ? options.now : () => performance.now()
    this.injectedFetch = options.fetch
    this.dnsLookup = options.dnsLookup
    const discoveryLimit = options.discoveryMaxResponseBytes
    this.discoveryMaxResponseBytes =
      typeof discoveryLimit === 'number' && Number.isFinite(discoveryLimit) && discoveryLimit >= 1
        ? Math.floor(discoveryLimit)
        : DEFAULT_DISCOVERY_MAX_RESPONSE_BYTES
    this.clientInfo = options.clientInfo ?? { ...DEFAULT_CLIENT_INFO }
  }

  async call(request: ContextClientCallRequest): Promise<ContextClientCallResult> {
    const startedAt = this.now()
    const duration = (): number => {
      const raw = this.now() - startedAt
      return Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0
    }
    const finish = (result: ContextClientCallResult): ContextClientCallResult => {
      try {
        if (typeof this.log?.info === 'function') {
          const detail = result.status === 'ok'
            ? `bytes=${result.bytes}`
            : result.status === 'failed'
              ? `errorKind=${result.errorKind}`
              : ''
          this.log.info(
            `[biz] context MCP client: status=${result.status}${detail ? ` ${detail}` : ''} durationMs=${result.durationMs}`,
          )
        }
      } catch {
        // 日志失败不影响调用结果
      }
      return result
    }
    const failNow = (errorKind: ContextErrorKind): ContextClientCallResult =>
      finish({ status: 'failed', errorKind, durationMs: duration() })

    // ---- 0. 外部中止预检 ----
    const externalSignal = request?.signal
    if (externalSignal?.aborted) return failNow('canceled')

    // ---- 1. 零网络预检：serverUrl 形状 + 同源/受信 origins ----
    const urlCheck = validateContextServerUrl(request.serverUrl)
    if (!urlCheck.ok) return failNow('network_error')
    const serverUrl = urlCheck.url
    if (!isSameOriginOrTrusted(serverUrl, request.authorizeUrl, request.trustedOrigins)) {
      return failNow('network_error')
    }

    const timeoutMs = normalizeTimeoutMs(request.timeoutMs)
    const maxBytes = normalizeMaxBytes(request.maxBytes)
    const toolName = typeof request.toolName === 'string' && request.toolName.length > 0
      ? request.toolName
      : CONTEXT_TOOL_NAME
    if (timeoutMs <= 0) return failNow('timeout')

    // ---- 2. 总预算与停止信号（超时 / 外部取消 / SDK 上报的致命错误统一走一个出口）----
    const wallStart = performance.now()
    const controller = new AbortController()
    let phase: 'connect' | 'list' | 'call' = 'connect'
    let stopReason: 'timeout' | 'canceled' | 'fatal' | null = null
    let stopResult: ContextClientCallResult | undefined
    let resolveStop: ((result: ContextClientCallResult) => void) | undefined
    const stopPromise = new Promise<ContextClientCallResult>((resolve) => {
      resolveStop = resolve
    })
    const guard: OutboundGuard = {}
    const triggerStop = (reason: 'timeout' | 'canceled' | 'fatal', errorKind: ContextErrorKind): void => {
      if (stopReason !== null) return
      stopReason = reason
      const result: ContextClientCallResult = {
        status: 'failed',
        errorKind,
        durationMs: duration(),
      }
      stopResult = result
      try {
        controller.abort(reason === 'timeout' ? 'context timeout' : reason === 'canceled' ? 'context canceled' : 'context aborted')
      } catch {
        // AbortController.abort 不应抛错；防御
      }
      resolveStop?.(result)
    }
    const stoppedResult = (): ContextClientCallResult => {
      if (stopResult !== undefined) return stopResult
      const errorKind: ContextErrorKind = stopReason === 'timeout'
        ? 'timeout'
        : stopReason === 'canceled'
          ? 'canceled'
          : 'protocol_error'
      stopResult = { status: 'failed', errorKind, durationMs: duration() }
      return stopResult
    }
    const remainingMs = (): number => Math.max(1, Math.ceil(timeoutMs - (performance.now() - wallStart)))

    const timer = setTimeout(() => {
      triggerStop('timeout', 'timeout')
    }, timeoutMs)
    const onExternalAbort = (): void => {
      triggerStop('canceled', 'canceled')
    }
    if (externalSignal !== undefined) externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    if (externalSignal?.aborted) onExternalAbort()

    // ---- 3. 出站 fetch：默认内置安全出站（直连/DNS pinning/不跟随 3xx/流式+硬上限）----
    const injectedFetch = this.injectedFetch
    const fetchImpl: ContextFetchLike = injectedFetch ?? createSafeContextFetch({
      allowedOrigin: serverUrl.origin,
      allowPrivateAddresses: request.allowPrivateAddresses === true,
      maxResponseBytes: () => phase === 'call'
        ? Math.max(MIN_CALL_MAX_RESPONSE_BYTES, maxBytes * CALL_MAX_RESPONSE_EXPANSION + CALL_MAX_RESPONSE_OVERHEAD_BYTES)
        : this.discoveryMaxResponseBytes,
      dnsLookup: this.dnsLookup,
      guard,
    })

    let client: Client | undefined
    let transport: StreamableHTTPClientTransport | undefined
    let result: ContextClientCallResult

    const errorKindFromEmittedError = (error: unknown): ContextErrorKind | null => {
      if (guard.redirectStatus !== undefined || error instanceof OutboundRedirectError) return 'redirect'
      if (guard.blocked === true || error instanceof OutboundDestinationBlockedError) return 'network_error'
      if (guard.payloadTooLarge === true || error instanceof OutboundPayloadTooLargeError) {
        return phase === 'call' ? 'too_large' : 'discovery_failed'
      }
      if (error instanceof McpError) {
        if (error.code === MCP_REQUEST_TIMEOUT_CODE) return 'timeout'
        if (error.code === MCP_CONNECTION_CLOSED_CODE) return phase === 'call' ? 'network_error' : 'discovery_failed'
        return phase === 'call' ? 'protocol_error' : 'discovery_failed'
      }
      // StreamableHTTPError（非重定向）不在这里判致命：例如可选 GET SSE 的 404/405/500 不应打断发现或调用；
      // POST 的非 2xx 会同时让 request 的 Promise reject，由下方 fromError 统一分类。
      if (error instanceof StreamableHTTPError) {
        return typeof error.code === 'number' && error.code >= 300 && error.code <= 399 ? 'redirect' : null
      }
      if (error instanceof SyntaxError) return phase === 'call' ? 'protocol_error' : 'discovery_failed'
      if (isZodLikeError(error)) {
        return phase === 'call' ? 'protocol_error' : 'discovery_failed'
      }
      const message = error instanceof Error ? error.message : ''
      if (message.includes('SSE stream disconnected') || message.includes('Maximum reconnection attempts')) {
        return phase === 'call' ? 'network_error' : 'discovery_failed'
      }
      return null
    }

    const fromError = (error: unknown): ContextClientCallResult => {
      if (stopReason !== null) return stoppedResult()
      const failed = (errorKind: ContextErrorKind): ContextClientCallResult => ({
        status: 'failed',
        errorKind,
        durationMs: duration(),
      })
      if (guard.redirectStatus !== undefined || error instanceof OutboundRedirectError) return failed('redirect')
      if (guard.blocked === true || error instanceof OutboundDestinationBlockedError) return failed('network_error')
      if (guard.payloadTooLarge === true || error instanceof OutboundPayloadTooLargeError) {
        return failed(phase === 'call' ? 'too_large' : 'discovery_failed')
      }
      if (error instanceof OutboundAbortError) return failed('canceled')
      if (error instanceof OutboundNetworkError) return failed('network_error')
      if (error instanceof McpError) {
        if (error.code === MCP_REQUEST_TIMEOUT_CODE) return failed('timeout')
        if (error.code === MCP_CONNECTION_CLOSED_CODE) return failed(phase === 'call' ? 'network_error' : 'discovery_failed')
        return failed(phase === 'call' ? 'protocol_error' : 'discovery_failed')
      }
      if (error instanceof StreamableHTTPError) {
        const status = error.code
        if (typeof status === 'number' && status >= 300 && status <= 399) return failed('redirect')
        return failed(phase === 'call' ? 'protocol_error' : 'discovery_failed')
      }
      if (error instanceof SyntaxError) return failed(phase === 'call' ? 'protocol_error' : 'discovery_failed')
      if (isZodLikeError(error)) {
        return failed(phase === 'call' ? 'invalid_response' : 'discovery_failed')
      }
      const message = error instanceof Error ? error.message : ''
      if (message.includes('SSE stream disconnected') || message.includes('Maximum reconnection attempts')) {
        return failed(phase === 'call' ? 'network_error' : 'discovery_failed')
      }
      if (error instanceof TypeError) return failed('network_error')
      return failed(phase === 'call' ? 'protocol_error' : 'discovery_failed')
    }

    const run = async (): Promise<ContextClientCallResult> => {
      try {
        // ---- 初始化与协商（phase = 'connect'）----
        transport = new StreamableHTTPClientTransport(serverUrl, {
          fetch: fetchImpl,
          requestInit: { redirect: 'manual' },
          // 不重试：断流不重连（maxRetries: 0 时 SDK 立即判定重连次数耗尽并 onerror）。
          reconnectionOptions: {
            maxRetries: 0,
            initialReconnectionDelay: 1000,
            maxReconnectionDelay: 30000,
            reconnectionDelayGrowFactor: 1.5,
          },
        })
        client = new Client({ ...this.clientInfo }, { capabilities: {} })
        client.onerror = (error: unknown) => {
          if (stopReason !== null) return
          const errorKind = errorKindFromEmittedError(error)
          if (errorKind !== null) triggerStop('fatal', errorKind)
        }
        await client.connect(transport, { signal: controller.signal, timeout: remainingMs() })
        if (stopReason !== null) return stoppedResult()

        // ---- 发现：tools/list，必须包含目标工具（phase = 'list'）----
        phase = 'list'
        const listed = await client.listTools(undefined, { signal: controller.signal, timeout: remainingMs() })
        if (stopReason !== null) return stoppedResult()
        const tools = listed !== null && typeof listed === 'object' && Array.isArray(listed.tools) ? listed.tools : []
        let found = false
        for (const tool of tools) {
          if (tool !== null && typeof tool === 'object' && tool.name === toolName) {
            found = true
            break
          }
        }
        // 不读取、不缓存、不输出工具 description / annotations。
        if (!found) {
          return { status: 'failed', errorKind: 'tool_not_found', durationMs: duration() }
        }

        // ---- 调用：固定五字段入参，仅调用一次（phase = 'call'）----
        phase = 'call'
        const args = buildToolArguments(request.input)
        const rawResult = await client.callTool(
          { name: toolName, arguments: args },
          ContextCallToolResultSchema,
          { signal: controller.signal, timeout: remainingMs() },
        )
        if (stopReason !== null) return stoppedResult()
        return classifyToolResult(rawResult, maxBytes, duration)
      } catch (error) {
        return fromError(error)
      }
    }

    try {
      result = await Promise.race([run(), stopPromise])
    } catch (error) {
      // run() 自身不会 reject；防御性兜底。
      result = fromError(error)
    } finally {
      clearTimeout(timer)
      if (externalSignal !== undefined) externalSignal.removeEventListener('abort', onExternalAbort)
      // 主动关闭 SDK 客户端/传输：中止所有底层 fetch/SSE 并清理内部定时器，不在进程内留下悬挂句柄。
      try {
        if (client !== undefined) await client.close()
      } catch {
        // 关闭失败不影响已归一化的结果
      }
    }
    return finish(result)
  }
}
