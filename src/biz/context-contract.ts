/**
 * 上下文拓展接口（MCP）共享契约 —— 桥接内置 MCP Client 与业务系统测试服务共用。
 *
 * 设计依据：docs/design/dsh-biz-bridge-context-injection-design-v0.3.md §4。
 * 本文件不依赖 HTTP、DSH 或第三方库，可被 tools/context-test-server 直接引用。
 */

/** 上下文工具约定名（桥接与测试服务共用的唯一来源）。 */
export const CONTEXT_TOOL_NAME = 'get_context'

/** 工具名字符集与长度：`^[A-Za-z0-9_.-]{1,64}$`。 */
export const CONTEXT_TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/

/** server_url 长度上限（字符）。 */
export const CONTEXT_MAX_SERVER_URL_LENGTH = 2048

/** 单次调用超时（默认值与可配范围，毫秒）。 */
export const CONTEXT_TIMEOUT_MS = { default: 3000, min: 100, max: 30000 } as const

/** 上下文文本字节限额（按 UTF-8 字节；硬上限是配置天花板）。 */
export const CONTEXT_BYTES = { defaultMax: 32 * 1024, hardMax: 64 * 1024 } as const

/** 失败策略取值。 */
export const CONTEXT_ON_FAILURE_VALUES = ['block', 'skip'] as const
export type ContextOnFailure = (typeof CONTEXT_ON_FAILURE_VALUES)[number]

/** 失败原因白名单（日志 / 快照 / 管理面只允许这些值）。 */
export const CONTEXT_ERROR_KINDS = [
  'timeout',
  'network_error',
  'redirect',
  'protocol_error',
  'invalid_response',
  'tool_error',
  'tool_not_found',
  'discovery_failed',
  'too_large',
  'canceled',
] as const
export type ContextErrorKind = (typeof CONTEXT_ERROR_KINDS)[number]

/** 快照 outcome 枚举（blocked = failed + block 策略；skipped = failed + skip 策略）。 */
export const CONTEXT_OUTCOMES = ['ok', 'empty', 'failed', 'blocked', 'skipped'] as const
export type ContextOutcome = (typeof CONTEXT_OUTCOMES)[number]

/** 对外错误码与固定文案（不暴露 errorKind、上游 URL、工具描述或上游错误原文）。 */
export const CONTEXT_UNAVAILABLE_CODE = 'E_CONTEXT_UNAVAILABLE'
export const CONTEXT_UNAVAILABLE_MESSAGE = 'business context is unavailable'

/** 错误原因 → 对外 HTTP 状态：超时 504，其余 failed → 502。 */
export function contextHttpStatusFor(errorKind: ContextErrorKind): 502 | 504 {
  return errorKind === 'timeout' ? 504 : 502
}

/** MCP 工具入参：与 authorize 回调同组的五字段（业务原始 sessionId / bizId）。 */
export interface ContextCapabilityRef {
  slug: string
  name: string
}

export interface ContextToolInput {
  clientId: string
  capability: ContextCapabilityRef
  sessionId: string
  bizId: string
  credentials: Record<string, string>
}

/** 工具 inputSchema（JSON Schema；桥接发现校验与测试服务注册共用的形状）。 */
export const CONTEXT_TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    clientId: { type: 'string', minLength: 1 },
    capability: {
      type: 'object',
      properties: {
        slug: { type: 'string', minLength: 1 },
        name: { type: 'string' },
      },
      required: ['slug', 'name'],
      additionalProperties: false,
    },
    sessionId: { type: 'string', minLength: 1 },
    bizId: { type: 'string', minLength: 1 },
    credentials: {
      type: 'object',
      additionalProperties: { type: 'string' },
    },
  },
  required: ['clientId', 'capability', 'sessionId', 'bizId', 'credentials'],
  additionalProperties: false,
} as const

export function isValidContextToolName(value: unknown): value is string {
  return typeof value === 'string' && CONTEXT_TOOL_NAME_RE.test(value)
}

export function isContextErrorKind(value: unknown): value is ContextErrorKind {
  return typeof value === 'string' && (CONTEXT_ERROR_KINDS as readonly string[]).includes(value)
}

export function isContextOnFailure(value: unknown): value is ContextOnFailure {
  return value === 'block' || value === 'skip'
}

export function isContextOutcome(value: unknown): value is ContextOutcome {
  return typeof value === 'string' && (CONTEXT_OUTCOMES as readonly string[]).includes(value)
}

export type ContextToolInputValidation =
  | { ok: true; value: ContextToolInput }
  | { ok: false; error: string }

/** 运行时校验工具入参（严格对象、拒绝多余字段；供桥接自检与测试服务复用）。 */
export function validateContextToolInput(value: unknown): ContextToolInputValidation {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'arguments must be an object' }
  }
  const record = value as Record<string, unknown>
  const allowed = new Set(['clientId', 'capability', 'sessionId', 'bizId', 'credentials'])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return { ok: false, error: `unexpected field: ${key}` }
  }
  const nonEmptyString = (candidate: unknown): candidate is string =>
    typeof candidate === 'string' && candidate.length > 0
  if (!nonEmptyString(record.clientId)) return { ok: false, error: 'clientId must be a non-empty string' }
  if (!nonEmptyString(record.sessionId)) return { ok: false, error: 'sessionId must be a non-empty string' }
  if (!nonEmptyString(record.bizId)) return { ok: false, error: 'bizId must be a non-empty string' }
  const capability = record.capability
  if (capability === null || typeof capability !== 'object' || Array.isArray(capability)) {
    return { ok: false, error: 'capability must be an object' }
  }
  const capRecord = capability as Record<string, unknown>
  for (const key of Object.keys(capRecord)) {
    if (key !== 'slug' && key !== 'name') return { ok: false, error: `unexpected capability field: ${key}` }
  }
  if (!nonEmptyString(capRecord.slug)) return { ok: false, error: 'capability.slug must be a non-empty string' }
  if (typeof capRecord.name !== 'string') return { ok: false, error: 'capability.name must be a string' }
  const credentials = record.credentials
  if (credentials === null || typeof credentials !== 'object' || Array.isArray(credentials)) {
    return { ok: false, error: 'credentials must be an object' }
  }
  const creds: Record<string, string> = {}
  for (const [key, entry] of Object.entries(credentials as Record<string, unknown>)) {
    if (typeof entry !== 'string') return { ok: false, error: `credentials.${key} must be a string` }
    creds[key] = entry
  }
  return {
    ok: true,
    value: {
      clientId: record.clientId,
      capability: { slug: capRecord.slug, name: capRecord.name },
      sessionId: record.sessionId,
      bizId: record.bizId,
      credentials: creds,
    },
  }
}

/** 上下文取数结果模型（§5.4）：Provider 只产出 none/ok/empty/failed。 */
export type ContextResult =
  | { status: 'none' }
  | { status: 'ok'; text: string; bytes: number; durationMs: number; requestId: string }
  | { status: 'empty'; durationMs: number; requestId: string }
  | { status: 'failed'; errorKind: ContextErrorKind; durationMs: number; requestId: string }

/** MCP 客户端单次调用入参（Provider → MCP Client）。 */
export interface ContextClientCallRequest {
  serverUrl: string
  toolName: string
  input: ContextToolInput
  timeoutMs: number
  maxBytes: number
  /** 调用方 client 的 authorize_url（同源校验基准；可为空 → 必须命中受信 origins）。 */
  authorizeUrl?: string | null
  /** 配置的受信 origins（scheme://host[:port]）。 */
  trustedOrigins?: readonly string[]
  /** 是否允许解析到私网/回环/链路本地地址（内网/测试部署显式放行）。 */
  allowPrivateAddresses?: boolean
  /** 外部中止信号（请求关闭时取消）。 */
  signal?: AbortSignal
}

/**
 * MCP 客户端规范化结果：只含 ok/empty/failed，不含 none（none 是 Provider 对无来源/禁用的判定）。
 * durationMs 由客户端计时填入（Provider 在缺失时回退自测）。
 */
export type ContextClientCallResult =
  | { status: 'ok'; text: string; bytes: number; durationMs: number }
  | { status: 'empty'; durationMs: number }
  | { status: 'failed'; errorKind: ContextErrorKind; durationMs: number }

/** 可注入的 MCP 客户端接口（便于 Provider 单测注入假实现）。 */
export interface ContextMcpClient {
  call(request: ContextClientCallRequest): Promise<ContextClientCallResult>
}

/** 运行时配置段 `biz.context`（默认值与范围见设计 §4.4 / §5.7）。 */
export interface ContextConfig {
  /** 单次 MCP 工具调用超时（毫秒，默认 3000，范围 100–30000）。 */
  timeoutMs: number
  /** 上下文文本字节上限（默认 32 KiB，不得超过硬上限 64 KiB）。 */
  maxBytes: number
  /** 受信异源 origins（scheme://host[:port]）；允许这些地址与 authorize 异源。 */
  trustedOrigins: string[]
  /** 是否允许出站解析到私网/回环/链路本地地址（默认 false；内网部署/测试显式放行）。 */
  allowPrivateAddresses: boolean
  /** 快照保留天数（默认 30）。 */
  snapshotRetentionDays: number
  /** 快照行数上限（默认 50,000）。 */
  snapshotMaxRows: number
  /** 快照容量上限（按 context_text 字节累计，默认 200 MiB）。 */
  snapshotMaxBytes: number
}

export const CONTEXT_CONFIG_DEFAULTS: ContextConfig = {
  timeoutMs: CONTEXT_TIMEOUT_MS.default,
  maxBytes: CONTEXT_BYTES.defaultMax,
  trustedOrigins: [],
  allowPrivateAddresses: false,
  snapshotRetentionDays: 30,
  snapshotMaxRows: 50000,
  snapshotMaxBytes: 200 * 1024 * 1024,
}

/** 取生效配置（缺失字段回退默认值；越界值按硬边界夹紧，防测试夹具半截配置）。 */
export function resolveContextConfig(partial?: Partial<ContextConfig> | null): ContextConfig {
  const raw = partial ?? {}
  const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback
  }
  const timeoutMs = clampInt(raw.timeoutMs, CONTEXT_TIMEOUT_MS.default, CONTEXT_TIMEOUT_MS.min, CONTEXT_TIMEOUT_MS.max)
  const maxBytes = clampInt(raw.maxBytes, CONTEXT_BYTES.defaultMax, 1, CONTEXT_BYTES.hardMax)
  return {
    timeoutMs,
    maxBytes,
    trustedOrigins: Array.isArray(raw.trustedOrigins) ? raw.trustedOrigins.filter((x): x is string => typeof x === 'string') : [],
    allowPrivateAddresses: raw.allowPrivateAddresses === true,
    snapshotRetentionDays: clampInt(raw.snapshotRetentionDays, CONTEXT_CONFIG_DEFAULTS.snapshotRetentionDays, 1, 3650),
    snapshotMaxRows: clampInt(raw.snapshotMaxRows, CONTEXT_CONFIG_DEFAULTS.snapshotMaxRows, 1, 1_000_000),
    snapshotMaxBytes: clampInt(raw.snapshotMaxBytes, CONTEXT_CONFIG_DEFAULTS.snapshotMaxBytes, 1024, 100 * 1024 * 1024 * 1024),
  }
}

/** 规范化一个 origin（scheme://host[:port]）；不合法返回 null。 */
export function normalizeContextOrigin(input: string): string | null {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username !== '' || url.password !== '') return null
  return url.origin
}

/** 从 URL 取安全 origin（日志/审计用；不含 path/query/userinfo）。 */
export function safeContextOrigin(input: string): string {
  try {
    const url = new URL(input)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin
    return `${url.protocol}//`
  } catch {
    return ''
  }
}
