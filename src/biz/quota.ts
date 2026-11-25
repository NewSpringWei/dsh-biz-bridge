/**
 * P4 用量计量（exec-capability-core.md §3.7）。
 *
 * - **只记不拦**：P4 不设阈值，超限判断与告警留给后续阶段；这里只保证
 *   「每次能力调用都落一条日聚合」。
 * - 聚合键 `(client_id, capability_id, day)`，`day` 用 **UTC** 自然日
 *   （`YYYY-MM-DD`），与 DSH 会话日志的 UTC 时间戳口径一致，避免跨时区漂移。
 * - 并发安全：单条 UPSERT（`ON CONFLICT ... DO UPDATE`），不需要事务。
 */

import type { DbConnection } from '../core/db.ts'
import { InvalidRequestError } from '../shared/errors.ts'

/** 一次计量增量。 */
export interface UsageDelta {
  calls?: number
  tokens?: number
}

/** 日聚合行。 */
export interface UsageRow {
  client_id: string
  capability_id: number
  day: string
  calls: number
  tokens: number
}

export interface QuotaMeterOptions {
  /** 注入时钟（测试用）。 */
  now?: () => Date
}

/** UTC 自然日 `YYYY-MM-DD`。 */
export function usageDay(at: Date = new Date()): string {
  return at.toISOString().slice(0, 10)
}

function assertCounter(value: number | undefined, name: string): number {
  if (value === undefined) return 0
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new InvalidRequestError(`${name} must be a non-negative safe integer`)
  }
  return value
}

function mapRow(row: Record<string, unknown>): UsageRow {
  return {
    client_id: String(row.client_id),
    capability_id: Number(row.capability_id),
    day: String(row.day),
    calls: Number(row.calls),
    tokens: Number(row.tokens),
  }
}

/** 用量计量器（`biz_usage_daily` 的 UPSERT 累加）。 */
export class QuotaMeter {
  private readonly db: DbConnection
  private readonly now: () => Date

  constructor(db: DbConnection, options: QuotaMeterOptions = {}) {
    this.db = db
    this.now = options.now ?? (() => new Date())
  }

  /** 累加一次用量，返回累加后的当日行。 */
  record(clientId: string, capabilityId: number, delta: UsageDelta, at?: Date): UsageRow {
    if (clientId.trim() === '') throw new InvalidRequestError('clientId must be non-empty')
    if (!Number.isSafeInteger(capabilityId) || capabilityId < 1) {
      throw new InvalidRequestError('capabilityId must be a positive safe integer')
    }
    const calls = assertCounter(delta.calls, 'calls')
    const tokens = assertCounter(delta.tokens, 'tokens')
    if (calls === 0 && tokens === 0) {
      throw new InvalidRequestError('usage delta must carry calls or tokens')
    }
    const day = usageDay(at ?? this.now())
    this.db
      .prepare(
        `INSERT INTO biz_usage_daily (client_id, capability_id, day, calls, tokens)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (client_id, capability_id, day)
         DO UPDATE SET calls = calls + excluded.calls, tokens = tokens + excluded.tokens`,
      )
      .run(clientId, capabilityId, day, calls, tokens)
    const row = this.db
      .prepare('SELECT * FROM biz_usage_daily WHERE client_id = ? AND capability_id = ? AND day = ?')
      .get(clientId, capabilityId, day)
    if (row === undefined) throw new Error('usage row vanished after upsert')
    return mapRow(row)
  }

  /** 读某 client + 能力的当日（默认今天 UTC）聚合；没有记录返回 null。 */
  snapshot(clientId: string, capabilityId: number, day?: string): UsageRow | null {
    const key = day ?? usageDay(this.now())
    const row = this.db
      .prepare('SELECT * FROM biz_usage_daily WHERE client_id = ? AND capability_id = ? AND day = ?')
      .get(clientId, capabilityId, key)
    return row === undefined ? null : mapRow(row)
  }

  /** 列用量（可按 client / day 过滤，按 day 倒序）。 */
  list(filter: { clientId?: string; day?: string; limit?: number } = {}): UsageRow[] {
    const limit = filter.limit ?? 200
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new InvalidRequestError('limit must be an integer in 1..1000')
    }
    const conditions: string[] = []
    const params: Array<string | number> = []
    if (filter.clientId !== undefined) {
      conditions.push('client_id = ?')
      params.push(filter.clientId)
    }
    if (filter.day !== undefined) {
      conditions.push('day = ?')
      params.push(filter.day)
    }
    const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`
    const rows = this.db
      .prepare(`SELECT * FROM biz_usage_daily${where} ORDER BY day DESC, client_id, capability_id LIMIT ?`)
      .all(...params, limit) as unknown as Array<Record<string, unknown>>
    return rows.map(mapRow)
  }
}
