/**
 * 浏览器侧阻断性确认（`exec-capability-core.md` §3.6 / D2-e）。
 *
 * BFF 收到请求后、组装 agent 请求前，把「凭证 + 能力 + 会话 + 业务数据」原样交给
 * 业务系统的 `authorize_url` 确认；只有业务后端明确回 `{ ok: true }` 才继续。
 * 网络错误、超时、非 2xx、`ok !== true` 一律 fail closed（403 + 审计）。
 *
 * 凭证只用于发给业务后端，不落日志、不落审计、不落库。
 */

import type { AuditLog } from './audit.ts'
import type { CapabilityRow } from './capability-store.ts'
import { AuthModeMismatchError, AuthorizeDeniedError } from '../shared/errors.ts'

/** 默认确认超时（文档 §7：biz.authorizeTimeoutMs 默认 2000ms）。 */
export const DEFAULT_AUTHORIZE_TIMEOUT_MS = 2000

export interface AuthorizeInput {
  clientId: string
  capability: CapabilityRow
  sessionId: string
  bizId: string
  sdkFingerprint: string
  /** 透传的凭证头（cookie / authorization / x-*），只发给业务后端。 */
  credentials: Record<string, string>
  /** 业务数据（BFF 外层 `payload`，结构随业务变化）。 */
  payload: unknown
}

export interface AuthorizeResult {
  ok: boolean
  /** 业务后端给出的原因（仅用于日志/审计，不回显给浏览器）。 */
  reason?: string
}

/** 只读依赖：拿到 client 的确认地址。 */
export interface AuthorizeClientLookup {
  get(clientId: string): { authorize_url?: string | null } | null
}

export interface AuthorizerOptions {
  clients: AuthorizeClientLookup
  timeoutMs?: number
  fetchImpl?: typeof fetch
  audit?: AuditLog
  log?: (message: string) => void
}

/** 审计里只记定位信息，绝不记凭证与业务 payload。 */
function auditDetail(input: AuthorizeInput, reason?: string): Record<string, unknown> {
  return {
    clientId: input.clientId,
    capability: `${input.capability.client_id}/${input.capability.slug}`,
    sessionId: input.sessionId,
    bizId: input.bizId,
    sdkFingerprint: input.sdkFingerprint,
    ...(reason === undefined ? {} : { reason }),
  }
}

export class Authorizer {
  private readonly clients: AuthorizeClientLookup
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly audit: AuditLog | undefined
  private readonly log: (message: string) => void

  constructor(options: AuthorizerOptions) {
    this.clients = options.clients
    this.timeoutMs = options.timeoutMs ?? DEFAULT_AUTHORIZE_TIMEOUT_MS
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new TypeError('timeoutMs must be a positive safe integer')
    }
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.audit = options.audit
    this.log = options.log ?? (() => {})
  }

  /**
   * 调业务后端确认；不通过即抛 `AuthorizeDeniedError`（403）。
   * 调用方不需要再判断返回值——返回即代表放行。
   */
  async authorize(input: AuthorizeInput): Promise<AuthorizeResult> {
    if (input.capability.auth_mode !== 'authorize') {
      throw new AuthModeMismatchError(input.capability.auth_mode)
    }
    const client = this.clients.get(input.clientId)
    const url = client?.authorize_url ?? ''
    if (client === null || url === '') {
      return this.deny(input, 'capability client has no authorize_url configured')
    }

    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: input.clientId,
          capability: { clientId: input.capability.client_id, slug: input.capability.slug },
          sessionId: input.sessionId,
          bizId: input.bizId,
          sdkFingerprint: input.sdkFingerprint,
          credentials: input.credentials,
          payload: input.payload,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error: unknown) {
      return this.deny(input, `authorize request failed: ${(error as Error).message}`)
    }

    if (!response.ok) {
      return this.deny(input, `authorize backend responded ${response.status}`)
    }
    let body: unknown
    try {
      body = await response.json()
    } catch {
      return this.deny(input, 'authorize backend returned invalid JSON')
    }
    const record = body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {}
    if (record.ok !== true) {
      const reason = typeof record.reason === 'string' && record.reason.length > 0 ? record.reason : 'authorize denied'
      return this.deny(input, reason)
    }
    this.log(`authorize ok: ${input.clientId}/${input.capability.slug} biz=${input.bizId}`)
    this.audit?.write({
      actor: input.clientId,
      action: 'authorize.ok',
      target: `${input.capability.client_id}/${input.capability.slug}`,
      detail: auditDetail(input),
      result: 'ok',
    })
    return { ok: true }
  }

  private deny(input: AuthorizeInput, reason: string): never {
    this.log(`authorize denied: ${input.clientId}/${input.capability.slug} biz=${input.bizId} (${reason})`)
    this.audit?.write({
      actor: input.clientId,
      action: 'authorize.deny',
      target: `${input.capability.client_id}/${input.capability.slug}`,
      detail: auditDetail(input, reason),
      result: 'deny',
    })
    throw new AuthorizeDeniedError(reason, { capability: input.capability.slug, bizId: input.bizId })
  }
}
