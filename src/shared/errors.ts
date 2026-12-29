/**
 * 桥接插件统一错误类型。HTTP 状态映射见 §6.3.1；所有非 2xx 响应使用
 * `{"error": {code, message, details}}` 结构。
 */

/** 错误码全集（§6.3.1 表 + 实现期补充的 TASK_RUNNING）。 */
export type BizErrorCode =
  | 'INVALID_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'DUPLICATE_BIZ_ID'
  | 'SESSION_BUSY'
  | 'SESSION_ACTIVATING'
  | 'TASK_RUNNING'
  | 'PAYLOAD_TOO_LARGE'
  | 'NOT_IMPLEMENTED'
  | 'INTERNAL'
  // P4 能力平台专用错误码（exec-capability-core.md §4）：迁移失败即服务不启动。
  | 'E_SCHEMA_MIGRATION'
  // P4 存储层错误码（S3）：能力注册表与 SDK 制品。
  | 'E_CAPABILITY_NOT_FOUND'
  | 'E_CAPABILITY_EXISTS'
  | 'E_CAPABILITY_ROUTE_CONFLICT'
  | 'E_ARTIFACT_NOT_FOUND'
  | 'E_ARTIFACT_TOO_LARGE'
  // P4 管理面错误码（S4）：登录/会话/节流。
  | 'E_ADMIN_NOT_CONFIGURED'
  | 'E_ADMIN_UNAUTHORIZED'
  | 'E_ADMIN_LOCKED'
  // P4 浏览器能力路由错误码（S5）：指纹 / 认证模式 / 业务后端阻断。
  | 'E_SDK_FINGERPRINT_INVALID'
  | 'E_SDK_FINGERPRINT_MISMATCH'
  | 'E_AUTH_MODE_MISMATCH'
  | 'E_AUTHORIZE_DENIED'
  | 'E_BFF_BODY_INVALID'
  // 上下文拓展接口（v0.3）：供给失败且 block 策略拦截 → 502 / 超时 504（见 ContextUnavailableError）。
  | 'E_CONTEXT_UNAVAILABLE'
  // 技能仓库（SkillRepository）远程获取失败 → 502（未配置/入参问题仍用 INVALID_REQUEST）。
  | 'E_SKILL_REPOSITORY_UNAVAILABLE'
  // 语音转写（DSH 可选语音输入插件）：服务缺失/关闭/未登录 → 503；音频非法 → 400；
  // 限流或配额耗尽 → 429；超时 → 504；识别服务错误 → 502。
  | 'E_SPEECH_UNAVAILABLE'
  | 'E_SPEECH_INVALID_AUDIO'
  | 'E_SPEECH_RATE_LIMITED'
  | 'E_SPEECH_TIMEOUT'
  | 'E_SPEECH_FAILED'

/** 错误码 → HTTP 状态（§6.3.1）。 */
export const ERROR_HTTP_STATUS: Record<BizErrorCode, number> = {
  INVALID_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  DUPLICATE_BIZ_ID: 409,
  SESSION_BUSY: 409,
  SESSION_ACTIVATING: 409,
  // 业务级取消已开始任务（§6.5.4 竞态语义“任务已开始，无法取消”）。
  TASK_RUNNING: 409,
  PAYLOAD_TOO_LARGE: 413,
  INTERNAL: 500,
  NOT_IMPLEMENTED: 501,
  E_SCHEMA_MIGRATION: 500,
  E_CAPABILITY_NOT_FOUND: 404,
  E_CAPABILITY_EXISTS: 409,
  E_CAPABILITY_ROUTE_CONFLICT: 409,
  E_ARTIFACT_NOT_FOUND: 404,
  E_ARTIFACT_TOO_LARGE: 413,
  E_ADMIN_NOT_CONFIGURED: 500,
  E_ADMIN_UNAUTHORIZED: 401,
  E_ADMIN_LOCKED: 429,
  E_SDK_FINGERPRINT_INVALID: 403,
  E_SDK_FINGERPRINT_MISMATCH: 403,
  E_AUTH_MODE_MISMATCH: 403,
  E_AUTHORIZE_DENIED: 403,
  E_BFF_BODY_INVALID: 400,
  // 默认 502；超时场景由 ContextUnavailableError.httpStatus 覆盖为 504。
  E_CONTEXT_UNAVAILABLE: 502,
  E_SKILL_REPOSITORY_UNAVAILABLE: 502,
  E_SPEECH_UNAVAILABLE: 503,
  E_SPEECH_INVALID_AUDIO: 400,
  E_SPEECH_RATE_LIMITED: 429,
  E_SPEECH_TIMEOUT: 504,
  E_SPEECH_FAILED: 502,
}

/** 桥接统一错误（业务侧抛出的全部错误都收敛为此类或其子类）。 */
export class BizError extends Error {
  readonly code: BizErrorCode
  readonly details: Record<string, unknown>
  /** 可选：按原因覆盖 ERROR_HTTP_STATUS 的对外状态（如上下文超时 504）；不参与 toBody()。 */
  readonly httpStatus?: number

  constructor(code: BizErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'BizError'
    this.code = code
    this.details = details ?? {}
  }

  /** 序列化为统一错误响应体。 */
  toBody(): { error: { code: BizErrorCode; message: string; details: Record<string, unknown> } } {
    return { error: { code: this.code, message: this.message, details: this.details } }
  }
}

/** 参数校验失败 → 400。 */
export class InvalidRequestError extends BizError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('INVALID_REQUEST', message, details)
    this.name = 'InvalidRequestError'
  }
}

/** 验签失败（未知 client / 时间戳超窗 / nonce 重放 / 签名不匹配）→ 401。 */
export class UnauthorizedError extends BizError {
  constructor(message: string) {
    super('UNAUTHORIZED', message)
    this.name = 'UnauthorizedError'
  }
}

/** scope 越权 / 操作他人任务 → 403。 */
export class ForbiddenError extends BizError {
  constructor(message: string) {
    super('FORBIDDEN', message)
    this.name = 'ForbiddenError'
  }
}

/** 任务不存在 → 404。 */
export class NotFoundError extends BizError {
  constructor(message: string) {
    super('NOT_FOUND', message)
    this.name = 'NotFoundError'
  }
}

/** 幂等键冲突（UNIQUE(client_id, biz_id, replay_seq)）→ 409（§6.3.1 幂等闭环）。 */
export class DuplicateBizIdError extends BizError {
  constructor(
    message: string,
    details: { existing_task_id: string; existing_replay_seq: number; existing_status: string },
  ) {
    super('DUPLICATE_BIZ_ID', message, details)
    this.name = 'DuplicateBizIdError'
  }
}

/**
 * 会话忙：同一 session 已有进行中任务（§5.8 流式 409），或会话活跃但非本桥接持有
 * （§5.2.1 路径 a 不接管）。→ 409。
 */
export class SessionBusyError extends BizError {
  constructor(message: string) {
    super('SESSION_BUSY', message)
    this.name = 'SessionBusyError'
  }
}

/** 同一 session 正在激活（activating 去重，瞬态可重试）→ 409。 */
export class SessionActivatingError extends BizError {
  constructor(message: string) {
    super('SESSION_ACTIVATING', message)
    this.name = 'SessionActivatingError'
  }
}

/** 任务已开始/进行中，无法执行取消类操作（§6.5.4 竞态）→ 409。 */
export class TaskRunningError extends BizError {
  constructor(message: string) {
    super('TASK_RUNNING', message)
    this.name = 'TaskRunningError'
  }
}

/**
 * 会话 cwd 与当前工作目录不一致（§5.2.1 路径 b 校验）。调用方决定映射为
 * failed（入库后失败兜底语义，§3.1/§9），而非 4xx —— 这是执行性错误。
 */
export class CwdMismatchError extends Error {
  constructor(sessionId: string, persisted: string, current: string) {
    super(`session "${sessionId}" cwd mismatch: persisted "${persisted}" vs current "${current}"`)
    this.name = 'CwdMismatchError'
  }
}

/** 请求体超限 → 413。 */
export class PayloadTooLargeError extends BizError {
  constructor(message: string) {
    super('PAYLOAD_TOO_LARGE', message)
    this.name = 'PayloadTooLargeError'
  }
}

/**
 * 宿主未提供所需服务 → 501。当前用于：`sessionQuery` 缺失时的会话消息查询、
 * `attachments` 缺失时的入站附件准入。
 */
export class NotImplementedError extends BizError {
  constructor(message: string) {
    super('NOT_IMPLEMENTED', message)
    this.name = 'NotImplementedError'
  }
}

/**
 * 会话占用判定异常：活跃会话的 agent 无法通过 `agents.get` 取回
 * （§5.2.2 注册表一致性守卫的兜底），转 409 SESSION_BUSY。
 */
export class UnknownSessionOwnerError extends SessionBusyError {
  constructor(sessionId: string) {
    super(`session is active but not owned by this bridge: ${sessionId}`)
    this.name = 'UnknownSessionOwnerError'
  }
}

/** 是否为 create() 幂等冲突错误（口径：message 含 already exists / already registered，§5.2.1）。 */
export function isAlreadyExistsError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('already exists') || message.includes('already registered')
}

// ── P4 存储层错误（S3）──────────────────────────────────────────────────────

/** 能力不存在 → 404。 */
export class CapabilityNotFoundError extends BizError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('E_CAPABILITY_NOT_FOUND', message, details)
    this.name = 'CapabilityNotFoundError'
  }
}

/** 同一 client 下 slug 已存在 → 409。 */
export class CapabilityExistsError extends BizError {
  constructor(clientId: string, slug: string) {
    const where = clientId === '' ? '' : ` for client "${clientId}"`
    super('E_CAPABILITY_EXISTS', `capability "${slug}" already exists${where}`, { clientId, slug })
    this.name = 'CapabilityExistsError'
  }
}

/** route 冲突或格式非法 → 409（文档 §4.6 把两者归同一码）。 */
export class CapabilityRouteConflictError extends BizError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('E_CAPABILITY_ROUTE_CONFLICT', message, details)
    this.name = 'CapabilityRouteConflictError'
  }
}

/** 制品版本不存在 → 404。 */
export class ArtifactNotFoundError extends BizError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('E_ARTIFACT_NOT_FOUND', message, details)
    this.name = 'ArtifactNotFoundError'
  }
}

/** 制品超过大小上限 → 413。 */
export class ArtifactTooLargeError extends BizError {
  constructor(size: number, maxBytes: number) {
    super('E_ARTIFACT_TOO_LARGE', `artifact is ${size} bytes, limit is ${maxBytes} bytes`, { size, maxBytes })
    this.name = 'ArtifactTooLargeError'
  }
}

// ── P4 管理面错误（S4）──────────────────────────────────────────────────────

/** 未配置 `biz.adminPasswordHash`：密码登录不开放 → 500（部署配置问题，非调用方错误）。 */
export class AdminNotConfiguredError extends BizError {
  constructor() {
    super('E_ADMIN_NOT_CONFIGURED', 'administrator password login is not configured (biz.adminPasswordHash is empty)')
    this.name = 'AdminNotConfiguredError'
  }
}

/** 未登录 / 会话过期 / 密码错误 → 401。 */
export class AdminUnauthorizedError extends BizError {
  constructor(message: string) {
    super('E_ADMIN_UNAUTHORIZED', message)
    this.name = 'AdminUnauthorizedError'
  }
}

/** 登录失败节流中 → 429（带 retryAfterMs 提示）。 */
export class AdminLockedError extends BizError {
  constructor(retryAfterMs: number) {
    super('E_ADMIN_LOCKED', 'too many failed administrator logins; try again later', { retryAfterMs })
    this.name = 'AdminLockedError'
  }
}

// ── P4 浏览器能力路由错误（S5）─────────────────────────────────────────────

/** SDK 指纹缺失或格式不合法 → 403（先于 authorize，不触碰业务后端）。 */
export class SdkFingerprintInvalidError extends BizError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('E_SDK_FINGERPRINT_INVALID', message, details)
    this.name = 'SdkFingerprintInvalidError'
  }
}

/** 指纹与当前发布制品不符 → 403（页面缓存的旧 SDK / 冒用）。 */
export class SdkFingerprintMismatchError extends BizError {
  constructor(expected: string, actual: string) {
    super('E_SDK_FINGERPRINT_MISMATCH', 'sdk fingerprint does not match the published artifact', {
      expected, actual,
    })
    this.name = 'SdkFingerprintMismatchError'
  }
}

/** 能力的 authMode 不是 authorize（RSA 能力不走浏览器 BFF）→ 403。 */
export class AuthModeMismatchError extends BizError {
  constructor(authMode: string) {
    super('E_AUTH_MODE_MISMATCH', `capability auth mode "${authMode}" does not allow browser access`, { authMode })
    this.name = 'AuthModeMismatchError'
  }
}

/** 业务后端拒绝或确认链路不可用（fail closed）→ 403。 */
export class AuthorizeDeniedError extends BizError {
  constructor(reason: string, details?: Record<string, unknown>) {
    super('E_AUTHORIZE_DENIED', reason, details)
    this.name = 'AuthorizeDeniedError'
  }
}

/** `bff/req/1` 外层字段缺失或非法 → 400。 */
export class BffBodyInvalidError extends BizError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('E_BFF_BODY_INVALID', message, details)
    this.name = 'BffBodyInvalidError'
  }
}

// ── v0.3 上下文拓展接口（MCP 上下文供给）────────────────────────────────────

/**
 * 上下文供给失败且来源声明 on_failure=block：不调模型、不建任务。
 * 对外只给固定错误码与固定文案（不含 errorKind、上游 URL、工具错误原文或凭证）；
 * 超时 → 504，其余 → 502。errorKind 仅供内部记录/测试，不序列化进 details。
 */
export class ContextUnavailableError extends BizError {
  readonly httpStatus: number
  readonly errorKind: string

  constructor(errorKind: string = 'network_error') {
    super('E_CONTEXT_UNAVAILABLE', 'business context is unavailable')
    this.name = 'ContextUnavailableError'
    this.errorKind = errorKind
    this.httpStatus = errorKind === 'timeout' ? 504 : 502
  }
}

/**
 * 技能仓库（SkillRepository）远程获取失败：网络错误、超时、非 2xx、响应体超限或响应结构非法。
 * 对外只给固定码与简短原因；不把上游响应体/地址透传给调用方。未配置或参数错误仍用
 * InvalidRequestError（400），远程内容不是合法 SKILL.md 也由 parseSkillDocument 报 400。
 */
export class SkillRepositoryUnavailableError extends BizError {
  constructor(message = 'skill repository is unavailable', details?: Record<string, unknown>) {
    super('E_SKILL_REPOSITORY_UNAVAILABLE', message, details)
    this.name = 'SkillRepositoryUnavailableError'
  }
}

// ── 语音转写（DSH 语音输入插件）────────────────────────────────────────────

/**
 * 语音识别不可用：`biz.speech.enabled=false`、宿主未启用 DSH 语音输入插件、
 * 配置的 Provider 未注册，或云端凭据缺失/被拒 → 503。
 */
export class SpeechUnavailableError extends BizError {
  constructor(message = 'speech transcription is unavailable', details?: Record<string, unknown>) {
    super('E_SPEECH_UNAVAILABLE', message, details)
    this.name = 'SpeechUnavailableError'
  }
}

/** 语音音频非法：不是标准 base64 或规范 WAV、超出时长限制，或被识别器拒绝 → 400。 */
export class SpeechInvalidAudioError extends BizError {
  constructor(message = 'speech audio is invalid', details?: Record<string, unknown>) {
    super('E_SPEECH_INVALID_AUDIO', message, details)
    this.name = 'SpeechInvalidAudioError'
  }
}

/** 语音识别被限流或配额耗尽 → 429。 */
export class SpeechRateLimitedError extends BizError {
  constructor(message = 'speech recognition is rate limited or out of quota', details?: Record<string, unknown>) {
    super('E_SPEECH_RATE_LIMITED', message, details)
    this.name = 'SpeechRateLimitedError'
  }
}

/** 语音识别超时 → 504。 */
export class SpeechTimeoutError extends BizError {
  constructor(message = 'speech recognition timed out', details?: Record<string, unknown>) {
    super('E_SPEECH_TIMEOUT', message, details)
    this.name = 'SpeechTimeoutError'
  }
}

/** 语音识别失败（Provider 服务错误等）→ 502。 */
export class SpeechFailedError extends BizError {
  constructor(message = 'speech recognition failed', details?: Record<string, unknown>) {
    super('E_SPEECH_FAILED', message, details)
    this.name = 'SpeechFailedError'
  }
}
