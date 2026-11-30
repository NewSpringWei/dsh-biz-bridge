/**
 * P4 审计日志（exec-capability-core.md §3.8）。
 *
 * - `biz_audit` 只 INSERT，不提供修改/删除 API（管理面也只读）。
 * - `detail` 写入前先做两层脱敏：键名命中敏感词（password/token/signature/…）
 *   整值替换为 `[redacted]`；其余字符串按内部会话 ID 规则替换（`shared/redact.ts`）。
 * - 审计写入失败不抛出到调用方？——**抛出**。审计是安全边界的一部分，写不进去
 *   宁可让管理操作失败（fail closed），与 authorize 一致。
 */

import type { DbConnection } from '../core/db.ts'
import { nowIso } from '../core/db.ts'
import { redactSessionIds } from '../shared/redact.ts'

/** 审计结果三态。 */
export type AuditResult = 'ok' | 'deny' | 'error'

export interface AuditInput {
  /** 操作者：`admin` / `system` / clientId / `scheduler`。 */
  actor: string
  /** 动作标识，形如 `capability.create` / `admin.login` / `authorize.deny`。 */
  action: string
  /** 被操作对象（能力 id、client id、路由等）。 */
  target?: string | null
  /** 附加载荷（已脱敏，任意 JSON 友好值）。 */
  detail?: unknown
  result: AuditResult
}

export interface AuditRow {
  id: number
  at: string
  actor: string
  action: string
  target: string | null
  detail: unknown
  result: AuditResult
}

export interface AuditLogOptions {
  /** 注入时钟（测试用）；默认 `nowIso()`。 */
  now?: () => string
}

/** 审计分页查询条件（管理台审计页）。 */
export interface AuditQuery {
  page?: number
  pageSize?: number
  /** 动作包含匹配（LIKE %value%）。 */
  action?: string
  /** 结果精确匹配。 */
  result?: string
}

/** 审计分页结果。 */
export interface AuditPage {
  items: AuditRow[]
  total: number
}

/** 键名命中即整值遮蔽：审计表不该出现凭证或密钥。 */
const SECRET_KEY_RE = /^(password|passwd|secret|token|token_hash|authorization|cookie|signature|private[_-]?key|public[_-]?key)$/i

function mapRow(row: Record<string, unknown>): AuditRow {
  const raw = row.detail
  let detail: unknown = null
  if (typeof raw === 'string' && raw !== '') {
    try {
      detail = JSON.parse(raw)
    } catch {
      detail = raw
    }
  }
  return {
    id: Number(row.id),
    at: String(row.at),
    actor: String(row.actor),
    action: String(row.action),
    target: row.target === null || row.target === undefined ? null : String(row.target),
    detail,
    result: (String(row.result) === 'deny' ? 'deny' : String(row.result) === 'error' ? 'error' : 'ok'),
  }
}

/** 递归脱敏：敏感键整值遮蔽，字符串按会话 ID 规则替换。 */
export function redactDetail(value: unknown, key?: string): unknown {
  if (key !== undefined && SECRET_KEY_RE.test(key)) return '[redacted]'
  if (typeof value === 'string') return redactSessionIds(value)
  if (Array.isArray(value)) return value.map(item => redactDetail(item))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [entryKey, entry] of Object.entries(value)) out[entryKey] = redactDetail(entry, entryKey)
    return out
  }
  return value
}

/** 审计存储。 */
export class AuditLog {
  private readonly db: DbConnection
  private readonly now: () => string

  constructor(db: DbConnection, options: AuditLogOptions = {}) {
    this.db = db
    this.now = options.now ?? nowIso
  }

  /** 追加一条审计，返回落库后的行。 */
  write(input: AuditInput): AuditRow {
    if (input.actor.trim() === '') throw new Error('audit actor must be non-empty')
    if (input.action.trim() === '') throw new Error('audit action must be non-empty')
    const detail = input.detail === undefined ? null : JSON.stringify(redactDetail(input.detail))
    const result = this.db
      .prepare('INSERT INTO biz_audit (at, actor, action, target, detail, result) VALUES (?, ?, ?, ?, ?, ?)')
      .run(this.now(), input.actor, input.action, input.target ?? null, detail, input.result)
    const id = Number(result.lastInsertRowid)
    const row = this.db.prepare('SELECT * FROM biz_audit WHERE id = ?').get(id)
    if (row === undefined) throw new Error(`audit row ${id} vanished after insert`)
    return mapRow(row)
  }

  /** 最近 N 条（按时间倒序，同一毫秒内按 id 倒序）。 */
  tail(limit = 50): AuditRow[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error(`audit tail limit must be an integer in 1..1000, got ${limit}`)
    }
    const rows = this.db
      .prepare('SELECT * FROM biz_audit ORDER BY at DESC, id DESC LIMIT ?')
      .all(limit) as unknown as Array<Record<string, unknown>>
    return rows.map(mapRow)
  }

  /** 分页查询（管理台审计页）：动作包含、结果精确过滤，时间倒序。 */
  query(filter: AuditQuery = {}): AuditPage {
    const page = filter.page ?? 1
    const pageSize = filter.pageSize ?? 20
    if (!Number.isSafeInteger(page) || page < 1) {
      throw new Error('audit page must be a positive integer')
    }
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new Error('audit pageSize must be an integer in 1..100')
    }
    const conditions: string[] = []
    const params: string[] = []
    if (filter.action !== undefined && filter.action.trim() !== '') {
      conditions.push('action LIKE ?')
      params.push('%' + filter.action + '%')
    }
    if (filter.result !== undefined && filter.result.trim() !== '') {
      conditions.push('result = ?')
      params.push(filter.result)
    }
    const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM biz_audit${where}`)
      .get(...params) as { total: number } | undefined
    const rows = this.db
      .prepare(`SELECT * FROM biz_audit${where} ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, pageSize, (page - 1) * pageSize) as unknown as Array<Record<string, unknown>>
    return { items: rows.map(mapRow), total: Number(totalRow?.total ?? 0) }
  }
}
