/**
 * 上下文取数内核（设计 v0.3 §5.2–§5.4、§4.4）。
 *
 * 读取上下文来源声明、判定是否启用、委托可注入的 MCP 客户端调用一次，
 * 并把结果规范化为 `none/ok/empty/failed`。本模块不写快照、审计或日志，
 * 也不决定 `block/skip` 策略；这些由路由编排层负责。
 */

import { randomUUID } from 'node:crypto'
import {
  CONTEXT_TOOL_NAME,
  isContextErrorKind,
  resolveContextConfig,
  type ContextClientCallRequest,
  type ContextClientCallResult,
  type ContextConfig,
  type ContextErrorKind,
  type ContextMcpClient,
  type ContextResult,
} from './context-contract.ts'

/**
 * Provider 对来源声明行所需的最小结构视图。
 * `enabled` 兼容 SQLite 的 0/1 与布尔值；`tool_name` 缺失或为空时使用契约默认工具名。
 */
export interface ContextProviderSource {
  enabled: boolean | number
  server_url: string
  tool_name?: string | null
}

/** 来源声明读取接口（通常由 `ContextStore` 实现；返回 null 表示未配置）。 */
export interface ContextProviderStore {
  getSource(capabilityId: number, clientId: string): ContextProviderSource | null
}

/** `ContextProvider` 构造选项；store/client 缺失均保持可构造，供禁用路径与单测使用。 */
export interface ContextProviderOptions {
  store?: ContextProviderStore
  client?: ContextMcpClient
  config?: Partial<ContextConfig>
  /** 时钟（毫秒）；仅在客户端未返回合法耗时时回退计时，默认 `Date.now`。 */
  now?: () => number
  /** 未显式传入 requestId 时的生成器，默认 `node:crypto.randomUUID`。 */
  generateRequestId?: () => string
}

/** 单次能力调用的上下文取数请求；标识均为业务原始值，不接收内部改写后的会话 id。 */
export interface ContextProviderRequest {
  capability: { id: number; slug: string; name: string }
  clientId: string
  sessionId: string
  bizId: string
  credentials: Record<string, string>
  authorizeUrl?: string | null
  requestId?: string
  signal?: AbortSignal
}

/**
 * 上下文取数核心组件：一个实例可并发处理多次 `resolve`，不缓存调用结果。
 */
export class ContextProvider {
  private readonly store: ContextProviderStore | undefined
  private readonly client: ContextMcpClient | undefined
  private readonly config: ContextConfig
  private readonly now: () => number
  private readonly generateRequestId: () => string

  constructor(options: ContextProviderOptions = {}) {
    this.store = options.store
    this.client = options.client
    this.config = resolveContextConfig(options.config)
    this.now = options.now ?? Date.now
    this.generateRequestId = options.generateRequestId ?? randomUUID
  }

  /**
   * 解析并执行一次上下文取数。
   *
   * 无 store、无声明或声明未启用时返回 `{status:'none'}`，不调用客户端、不生成 requestId。
   * 启用时最多调用客户端一次；客户端抛错归为 `network_error`，不携带原始异常信息。
   * 回退计时优先使用客户端返回的有限非负 `durationMs`，否则使用注入时钟的回退耗时。
   */
  async resolve(request: ContextProviderRequest): Promise<ContextResult> {
    if (this.store === undefined) return { status: 'none' }
    let source: ContextProviderSource | null
    try {
      source = this.store.getSource(request.capability.id, request.clientId)
    } catch {
      return this.failed('network_error', 0, this.nextRequestId(request))
    }
    if (source === null || source === undefined) return { status: 'none' }
    if (source.enabled !== true && source.enabled !== 1) return { status: 'none' }

    const requestId = this.nextRequestId(request)
    const client = this.client
    if (client === undefined) return this.failed('network_error', 0, requestId)

    const startedAt = this.now()
    let raw: ContextClientCallResult
    try {
      raw = await client.call(this.buildClientRequest(source, request))
    } catch {
      return this.failed('network_error', this.elapsedSince(startedAt), requestId)
    }
    return this.mapClientResult(raw, requestId, startedAt)
  }

  private nextRequestId(request: ContextProviderRequest): string {
    return request.requestId ?? this.generateRequestId()
  }

  private buildClientRequest(source: ContextProviderSource, request: ContextProviderRequest): ContextClientCallRequest {
    return {
      serverUrl: source.server_url,
      toolName: source.tool_name || CONTEXT_TOOL_NAME,
      input: {
        clientId: request.clientId,
        capability: { slug: request.capability.slug, name: request.capability.name },
        sessionId: request.sessionId,
        bizId: request.bizId,
        credentials: request.credentials,
      },
      timeoutMs: this.config.timeoutMs,
      maxBytes: this.config.maxBytes,
      authorizeUrl: request.authorizeUrl,
      trustedOrigins: this.config.trustedOrigins,
      allowPrivateAddresses: this.config.allowPrivateAddresses,
      signal: request.signal,
    }
  }

  private mapClientResult(raw: ContextClientCallResult, requestId: string, startedAt: number): ContextResult {
    if (raw === null || typeof raw !== 'object') {
      return this.failed('invalid_response', this.elapsedSince(startedAt), requestId)
    }
    const durationMs = this.durationOf(raw.durationMs, startedAt)
    switch (raw.status) {
      case 'ok': {
        if (typeof raw.text !== 'string') return this.failed('invalid_response', durationMs, requestId)
        const bytes = Buffer.byteLength(raw.text, 'utf8')
        if (bytes > this.config.maxBytes) return this.failed('too_large', durationMs, requestId)
        if (raw.text.trim().length === 0) return { status: 'empty', durationMs, requestId }
        return { status: 'ok', text: raw.text, bytes, durationMs, requestId }
      }
      case 'empty':
        return { status: 'empty', durationMs, requestId }
      case 'failed': {
        const errorKind: ContextErrorKind = isContextErrorKind(raw.errorKind) ? raw.errorKind : 'invalid_response'
        return this.failed(errorKind, durationMs, requestId)
      }
      default:
        return this.failed('invalid_response', durationMs, requestId)
    }
  }

  private durationOf(value: unknown, startedAt: number): number {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
    return this.elapsedSince(startedAt)
  }

  private elapsedSince(startedAt: number): number {
    const elapsed = this.now() - startedAt
    return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : 0
  }

  private failed(errorKind: ContextErrorKind, durationMs: number, requestId: string): ContextResult {
    return { status: 'failed', errorKind, durationMs, requestId }
  }
}
