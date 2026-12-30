/**
 * 上下文拓展接口持久层（设计 v0.3 §4.5 / §5.7）：
 * - `biz_capability_context_source`：挂在（能力, client）开放关系上的单来源声明；
 * - `biz_context_snapshot`：每次实际供给尝试（含跳过/拦截）一条快照，仅 ok 存一份原文；
 * - 配置变更写审计（`context.source.saved` / `context.source.cleared`），不记 URL 全串或凭证。
 *
 * 遵守 biz 模块边界：只用全局能力与本仓模块，不引入 HTTP/第三方依赖。
 */

import { AuditLog } from './audit.ts'
import {
  CONTEXT_TOOL_NAME,
  isContextErrorKind,
  isContextOnFailure,
  isContextOutcome,
  isValidContextToolName,
  safeContextOrigin,
  type ContextErrorKind,
  type ContextOnFailure,
  type ContextOutcome,
} from './context-contract.ts'
import { InvalidRequestError } from '../shared/errors.ts'

/** 读取 store 所需的最小连接面（`BridgeDb` 满足）。 */
export interface ContextStoreDb {
  exec(sql: string): void
  prepare(sql: string): {
    run(...params: Array<string | number | null>): { changes: number; lastInsertRowid: number | bigint }
    get(...params: Array<string | number | null>): Record<string, unknown> | undefined
    all(...params: Array<string | number | null>): Array<Record<string, unknown>>
  }
}

export interface ContextSourceRow {
  id: number
  capability_id: number
  client_id: string
  server_url: string
  tool_name: string
  enabled: boolean
  on_failure: ContextOnFailure
  created_by: string | null
  created_at: string
  updated_by: string | null
  updated_at: string
}

export interface ContextSourceSaveInput {
  capabilityId: number
  clientId: string
  serverUrl: string
  /** 省略（新建/更新）时：新建用默认 `get_context`，更新沿用旧值。 */
  toolName?: string
  enabled?: boolean
  onFailure?: ContextOnFailure
  /** 操作者（管理员身份，写审计与 updated_by）。 */
  actor: string
  now?: string
}

export interface ContextSnapshotInput {
  requestId: string
  clientId: string
  capabilityId: number
  capabilitySlug: string
  sessionId: string
  bizId: string
  outcome: ContextOutcome
  errorKind?: ContextErrorKind | null
  httpStatus?: number | null
  durationMs: number
  contextBytes: number
  /** 仅 outcome='ok' 时允许非空；其余 outcome 一律存 NULL（store 防御性强制）。 */
  contextText?: string | null
  now?: string
}

export interface ContextSnapshotRow {
  id: number
  request_id: string
  client_id: string
  capability_id: number
  capability_slug: string
  session_id: string
  biz_id: string
  outcome: ContextOutcome
  error_kind: ContextErrorKind | null
  http_status: number | null
  duration_ms: number
  context_bytes: number
  context_text: string | null
  created_at: string
}

export interface ContextSnapshotFilter {
  clientId?: string
  bizId?: string
  sessionId?: string
  capabilityId?: number
  outcome?: ContextOutcome
  requestId?: string
  limit?: number
}

export interface ContextCleanupLimits {
  retentionDays?: number
  maxRows?: number
  maxBytes?: number
  /** 当前时刻（毫秒时间戳）；默认 Date.now()。 */
  nowMs?: number
}

export interface ContextCleanupResult {
  expiredDeleted: number
  overflowDeleted: number
  oversizeDeleted: number
  remaining: number
}

function plainNow(): string {
  return new Date().toISOString()
}

function mapSource(row: Record<string, unknown>): ContextSourceRow {
  return {
    id: Number(row.id),
    capability_id: Number(row.capability_id),
    client_id: String(row.client_id),
    server_url: String(row.server_url),
    tool_name: String(row.tool_name),
    enabled: Number(row.enabled) === 1,
    on_failure: String(row.on_failure) === 'block' ? 'block' : 'skip',
    created_by: row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
    created_at: String(row.created_at),
    updated_by: row.updated_by === null || row.updated_by === undefined ? null : String(row.updated_by),
    updated_at: String(row.updated_at),
  }
}

function mapSnapshot(row: Record<string, unknown>): ContextSnapshotRow {
  const errorKind = row.error_kind === null || row.error_kind === undefined
    ? null
    : (isContextErrorKind(String(row.error_kind)) ? String(row.error_kind) as ContextErrorKind : null)
  return {
    id: Number(row.id),
    request_id: String(row.request_id),
    client_id: String(row.client_id),
    capability_id: Number(row.capability_id),
    capability_slug: String(row.capability_slug),
    session_id: String(row.session_id),
    biz_id: String(row.biz_id),
    outcome: String(row.outcome) as ContextOutcome,
    error_kind: errorKind,
    http_status: row.http_status === null || row.http_status === undefined ? null : Number(row.http_status),
    duration_ms: Number(row.duration_ms ?? 0),
    context_bytes: Number(row.context_bytes ?? 0),
    context_text: row.context_text === null || row.context_text === undefined ? null : String(row.context_text),
    created_at: String(row.created_at),
  }
}

export class ContextStore {
  private readonly db: ContextStoreDb
  private readonly auditLog: AuditLog | undefined
  private readonly now: () => string

  constructor(db: ContextStoreDb, auditLog?: AuditLog, options: { now?: () => string } = {}) {
    this.db = db
    this.auditLog = auditLog
    this.now = options.now ?? plainNow
  }

  /** 读某（能力, client）的来源声明；未声明返回 null（与 ContextProviderStore 接口一致）。 */
  getSource(capabilityId: number, clientId: string): ContextSourceRow | null {
    const row = this.db.prepare(
      'SELECT * FROM biz_capability_context_source WHERE capability_id = ? AND client_id = ?',
    ).get(capabilityId, clientId)
    return row === undefined ? null : mapSource(row)
  }

  /** 某能力下的全部来源声明（管理面展示/测试用）。 */
  listSourcesByCapability(capabilityId: number): ContextSourceRow[] {
    return this.db.prepare(
      'SELECT * FROM biz_capability_context_source WHERE capability_id = ? ORDER BY client_id ASC',
    ).all(capabilityId).map(mapSource)
  }

  /**
   * 保存/更新来源声明（按 (capabilityId, clientId) upsert；单事务）。
   * 新建缺省：tool_name='get_context'、enabled=false、on_failure='skip'
   * （最初设计 D7：默认可选降级 + 缺失标记；block 只用于显式声明的必需来源）；更新时省略字段沿用旧值。
   * 校验失败抛 InvalidRequestError；写审计 `context.source.saved`（只含摘要，不含 URL 全串/凭证）。
   */
  saveSource(input: ContextSourceSaveInput): ContextSourceRow {
    if (!Number.isSafeInteger(input.capabilityId) || input.capabilityId < 1) {
      throw new InvalidRequestError('capabilityId must be a positive integer')
    }
    const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : ''
    if (clientId === '') throw new InvalidRequestError('clientId must be a non-empty string')
    const actor = typeof input.actor === 'string' ? input.actor.trim() : ''
    if (actor === '') throw new InvalidRequestError('actor must be a non-empty string')
    const serverUrl = typeof input.serverUrl === 'string' ? input.serverUrl.trim() : ''
    if (serverUrl === '') throw new InvalidRequestError('server_url must be a non-empty string')

    const existing = this.getSource(input.capabilityId, clientId)
    const toolName = input.toolName ?? existing?.tool_name ?? CONTEXT_TOOL_NAME
    if (!isValidContextToolName(toolName)) {
      throw new InvalidRequestError('tool_name must match ^[A-Za-z0-9_.-]{1,64}$')
    }
    const enabled = input.enabled ?? existing?.enabled ?? false
    if (typeof enabled !== 'boolean') throw new InvalidRequestError('enabled must be a boolean')
    const onFailure = input.onFailure ?? existing?.on_failure ?? 'skip'
    if (!isContextOnFailure(onFailure)) {
      throw new InvalidRequestError("on_failure must be 'block' or 'skip'")
    }
    const stamp = input.now ?? this.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (existing === null) {
        this.db.prepare(
          `INSERT INTO biz_capability_context_source
             (capability_id, client_id, server_url, tool_name, enabled, on_failure, created_by, created_at, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(input.capabilityId, clientId, serverUrl, toolName, enabled ? 1 : 0, onFailure, actor, stamp, actor, stamp)
      } else {
        this.db.prepare(
          `UPDATE biz_capability_context_source
              SET server_url = ?, tool_name = ?, enabled = ?, on_failure = ?, updated_by = ?, updated_at = ?
            WHERE capability_id = ? AND client_id = ?`,
        ).run(serverUrl, toolName, enabled ? 1 : 0, onFailure, actor, stamp, input.capabilityId, clientId)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 回滚失败不掩盖原始错误。
      }
      throw error
    }
    const saved = this.getSource(input.capabilityId, clientId)
    if (saved === null) throw new InvalidRequestError('context source save failed: read-back returned nothing')
    this.auditLog?.write({
      actor,
      action: 'context.source.saved',
      target: `${input.capabilityId}:${clientId}`,
      result: 'ok',
      detail: {
        capabilityId: input.capabilityId,
        clientId,
        created: existing === null,
        sourceOrigin: safeContextOrigin(serverUrl),
        toolName,
        enabled,
        onFailure,
        changed: existing === null
          ? ['server_url', 'tool_name', 'enabled', 'on_failure']
          : [
              ...(existing.server_url === serverUrl ? [] : ['server_url']),
              ...(existing.tool_name === toolName ? [] : ['tool_name']),
              ...(existing.enabled === enabled ? [] : ['enabled']),
              ...(existing.on_failure === onFailure ? [] : ['on_failure']),
            ],
      },
    })
    return saved
  }

  /** 清除来源声明；返回是否确有删除。写审计 `context.source.cleared`（摘要）。 */
  clearSource(capabilityId: number, clientId: string, actor: string, now?: string): boolean {
    const existing = this.getSource(capabilityId, clientId)
    if (existing === null) return false
    this.db.exec('BEGIN IMMEDIATE')
    let changes = 0
    try {
      changes = this.db.prepare(
        'DELETE FROM biz_capability_context_source WHERE capability_id = ? AND client_id = ?',
      ).run(capabilityId, clientId).changes
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 回滚失败不掩盖原始错误。
      }
      throw error
    }
    if (changes > 0) {
      this.auditLog?.write({
        actor: actor.trim() === '' ? 'unknown' : actor.trim(),
        action: 'context.source.cleared',
        target: `${capabilityId}:${clientId}`,
        result: 'ok',
        detail: {
          capabilityId,
          clientId,
          sourceOrigin: safeContextOrigin(existing.server_url),
          toolName: existing.tool_name,
          enabled: existing.enabled,
          onFailure: existing.on_failure,
        },
      })
    }
    return changes > 0
  }

  /** 写一条上下文供给快照（单语句原子）。非 ok 的 outcome 不允许存原文（强制 NULL / 零字节）。 */
  writeSnapshot(input: ContextSnapshotInput): ContextSnapshotRow {
    if (typeof input.requestId !== 'string' || input.requestId.trim() === '') {
      throw new InvalidRequestError('requestId must be a non-empty string')
    }
    if (!isContextOutcome(input.outcome)) {
      throw new InvalidRequestError('outcome must be one of ok/empty/failed/blocked/skipped')
    }
    const errorKind = input.errorKind ?? null
    if (errorKind !== null && !isContextErrorKind(errorKind)) {
      throw new InvalidRequestError('errorKind must be a whitelisted context error kind')
    }
    const contextText = input.outcome === 'ok' ? (input.contextText ?? '') : null
    const contextBytes = input.outcome === 'ok' ? Buffer.byteLength(contextText ?? '', 'utf8') : 0
    const durationMs = Number.isFinite(input.durationMs) && input.durationMs >= 0 ? Math.trunc(input.durationMs) : 0
    const httpStatus = input.httpStatus === undefined || input.httpStatus === null ? null : Math.trunc(input.httpStatus)
    const stamp = input.now ?? this.now()
    this.db.prepare(
      `INSERT INTO biz_context_snapshot
         (request_id, client_id, capability_id, capability_slug, session_id, biz_id, outcome, error_kind,
          http_status, duration_ms, context_bytes, context_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.requestId,
      input.clientId,
      input.capabilityId,
      input.capabilitySlug,
      input.sessionId,
      input.bizId,
      input.outcome,
      errorKind,
      httpStatus,
      durationMs,
      contextBytes,
      contextText,
      stamp,
    )
    const row = this.db.prepare('SELECT * FROM biz_context_snapshot WHERE request_id = ?').get(input.requestId)
    if (row === undefined) throw new InvalidRequestError('context snapshot insert succeeded but read-back failed')
    return mapSnapshot(row)
  }

  /** 按 requestId 回查快照。 */
  getSnapshot(requestId: string): ContextSnapshotRow | null {
    const row = this.db.prepare('SELECT * FROM biz_context_snapshot WHERE request_id = ?').get(requestId)
    return row === undefined ? null : mapSnapshot(row)
  }

  /** 按业务键列快照（新→旧；仅授权运维/测试使用）。 */
  listSnapshots(filter: ContextSnapshotFilter = {}): ContextSnapshotRow[] {
    const where: string[] = []
    const params: Array<string | number> = []
    if (filter.clientId !== undefined) {
      where.push('client_id = ?')
      params.push(filter.clientId)
    }
    if (filter.bizId !== undefined) {
      where.push('biz_id = ?')
      params.push(filter.bizId)
    }
    if (filter.sessionId !== undefined) {
      where.push('session_id = ?')
      params.push(filter.sessionId)
    }
    if (filter.capabilityId !== undefined) {
      where.push('capability_id = ?')
      params.push(filter.capabilityId)
    }
    if (filter.outcome !== undefined) {
      where.push('outcome = ?')
      params.push(filter.outcome)
    }
    if (filter.requestId !== undefined) {
      where.push('request_id = ?')
      params.push(filter.requestId)
    }
    const limit = filter.limit !== undefined && Number.isSafeInteger(filter.limit) && filter.limit > 0
      ? Math.min(filter.limit, 1000)
      : 50
    const sql = `SELECT * FROM biz_context_snapshot${where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`} ORDER BY created_at DESC, id DESC LIMIT ?`
    return this.db.prepare(sql).all(...params, limit).map(mapSnapshot)
  }

  /** 快照总数。 */
  countSnapshots(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM biz_context_snapshot').get()
    return Number(row?.c ?? 0)
  }

  /**
   * 清理快照（只动 `biz_context_snapshot`）：先删过期（created_at < now - retentionDays），
   * 再在事务内删超出 maxRows / maxBytes 的最旧行。单事务；失败回滚。
   */
  cleanupSnapshots(limits: ContextCleanupLimits = {}): ContextCleanupResult {
    const nowMs = limits.nowMs ?? Date.now()
    const retentionDays = limits.retentionDays ?? 30
    const maxRows = limits.maxRows ?? 50000
    const maxBytes = limits.maxBytes ?? 200 * 1024 * 1024
    const cutoff = new Date(nowMs - retentionDays * 86_400_000).toISOString()
    let expiredDeleted = 0
    let overflowDeleted = 0
    let oversizeDeleted = 0
    let remaining = 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      expiredDeleted = this.db.prepare('DELETE FROM biz_context_snapshot WHERE created_at < ?').run(cutoff).changes
      const countRow = this.db.prepare('SELECT COUNT(*) AS c FROM biz_context_snapshot').get()
      remaining = Number(countRow?.c ?? 0)
      if (remaining > maxRows) {
        overflowDeleted = this.db.prepare(
          `DELETE FROM biz_context_snapshot WHERE id IN (
             SELECT id FROM biz_context_snapshot ORDER BY created_at ASC, id ASC LIMIT ?
           )`,
        ).run(remaining - maxRows).changes
        remaining -= overflowDeleted
      }
      const totalRow = this.db.prepare(
        "SELECT COALESCE(SUM(LENGTH(CAST(context_text AS BLOB))), 0) AS total FROM biz_context_snapshot WHERE context_text IS NOT NULL",
      ).get()
      let totalBytes = Number(totalRow?.total ?? 0)
      if (totalBytes > maxBytes) {
        const rows = this.db.prepare(
          `SELECT id, COALESCE(LENGTH(CAST(context_text AS BLOB)), 0) AS size
             FROM biz_context_snapshot ORDER BY created_at ASC, id ASC`,
        ).all()
        const toDelete: number[] = []
        for (const row of rows) {
          if (totalBytes <= maxBytes) break
          const id = Number(row.id)
          const size = Number(row.size ?? 0)
          toDelete.push(id)
          totalBytes -= size
        }
        if (toDelete.length > 0) {
          const marks = toDelete.map(() => '?').join(',')
          oversizeDeleted = this.db.prepare(`DELETE FROM biz_context_snapshot WHERE id IN (${marks})`).run(...toDelete).changes
          remaining -= oversizeDeleted
        }
      }
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 回滚失败不掩盖原始错误。
      }
      throw error
    }
    return { expiredDeleted, overflowDeleted, oversizeDeleted, remaining }
  }
}
