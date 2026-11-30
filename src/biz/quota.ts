/**
 * P4 用量计量（exec-capability-core.md §3.7）。
 *
 * - **只记不拦**：P4 不设阈值，超限判断与告警留给后续阶段；这里只保证
 *   「每次能力调用都落一条日聚合」。
 * - 聚合键 `(client_id, capability_id, day)`，`day` 用 **UTC** 自然日
 *   （`YYYY-MM-DD`），与 DSH 会话日志的 UTC 时间戳口径一致，避免跨时区漂移。
 * - 并发安全：单条 UPSERT（`ON CONFLICT ... DO UPDATE`），不需要事务。
 * - token 消耗取 DSH assistant/message 的 usage（camelCase：inputTokens /
 *   outputTokens / cacheReadTokens / cacheWriteTokens / totalTokens）。`tokens`
 *   存总量（与 DSH totalTokens 对齐），其余四列是细分；管理台按本地时区展示，
 *   聚合日仍是 UTC。
 */

import type { DbConnection } from '../core/db.ts'
import { InvalidRequestError } from '../shared/errors.ts'

/** 一次计量增量。 */
export interface UsageDelta {
  calls?: number
  /** 总 token 数；未提供时按 input+output+cacheRead+cacheWrite 推导。 */
  tokens?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

/** 日聚合行。 */
export interface UsageRow {
  client_id: string
  capability_id: number
  day: string
  calls: number
  tokens: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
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
    input_tokens: Number(row.input_tokens),
    output_tokens: Number(row.output_tokens),
    cache_read_tokens: Number(row.cache_read_tokens),
    cache_write_tokens: Number(row.cache_write_tokens),
  }
}

/** 按客户端 + UTC 日聚合的行（管理台用量页：合并能力维度，不再按能力分组）。 */
export interface UsageSummaryRow {
  client_id: string
  day: string
  calls: number
  tokens: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
}

function mapSummaryRow(row: Record<string, unknown>): UsageSummaryRow {
  return {
    client_id: String(row.client_id),
    day: String(row.day),
    calls: Number(row.calls),
    tokens: Number(row.tokens),
    input_tokens: Number(row.input_tokens),
    output_tokens: Number(row.output_tokens),
    cache_read_tokens: Number(row.cache_read_tokens),
    cache_write_tokens: Number(row.cache_write_tokens),
  }
}

/** 某日的一次请求（来自 tasks 表；只暴露计量字段，不带 prompt/结果全文）。 */
export interface UsageRequestRow {
  id: string
  client_id: string
  type: string
  status: string
  usage: Record<string, unknown> | null
  created_at: string
  completed_at: string | null
}

/** 解析 tasks.usage JSON 列；NULL / 非法 JSON 按 null。 */
function parseUsageJson(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

/** 校验 UTC 日（`YYYY-MM-DD`），返回原值。 */
function assertDay(value: string, name: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new InvalidRequestError(`${name} must be a UTC day (YYYY-MM-DD)`)
  }
  return value
}

/**
 * 从 DSH usage 提取计量增量；没有 token 信息时返回 null（只记 calls 的调用方自己处理）。
 * 兼容 camelCase 与 snake_case 两种键名，非法值按缺失处理。
 */
export function usageDeltaFromUsage(usage: Record<string, unknown> | null | undefined): UsageDelta | null {
  if (usage === null || usage === undefined) return null
  const read = (...names: string[]): number => {
    for (const name of names) {
      const raw = usage[name]
      if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw
    }
    return 0
  }
  const inputTokens = read('inputTokens', 'input_tokens')
  const outputTokens = read('outputTokens', 'output_tokens')
  const cacheReadTokens = read('cacheReadTokens', 'cache_read_tokens')
  const cacheWriteTokens = read('cacheWriteTokens', 'cache_write_tokens')
  const totalFromUsage = read('totalTokens', 'total_tokens')
  const detailTotal = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
  const tokens = totalFromUsage > 0 ? totalFromUsage : detailTotal
  if (tokens === 0) return null
  return { tokens, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
}

/** 把一条 usage 记进用量表；没有 token 信息时返回 null（不写空行）。 */
export function recordUsageTokens(
  meter: QuotaMeter,
  clientId: string,
  capabilityId: number,
  usage: Record<string, unknown> | null | undefined,
): UsageRow | null {
  const delta = usageDeltaFromUsage(usage)
  if (delta === null) return null
  return meter.record(clientId, capabilityId, delta)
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
    // 0 = 平台 API（一代 RSA 流式/回调，不归属任何能力）；能力调用用真实能力 ID。
    if (!Number.isSafeInteger(capabilityId) || capabilityId < 0) {
      throw new InvalidRequestError('capabilityId must be a non-negative safe integer')
    }
    const calls = assertCounter(delta.calls, 'calls')
    const inputTokens = assertCounter(delta.inputTokens, 'inputTokens')
    const outputTokens = assertCounter(delta.outputTokens, 'outputTokens')
    const cacheReadTokens = assertCounter(delta.cacheReadTokens, 'cacheReadTokens')
    const cacheWriteTokens = assertCounter(delta.cacheWriteTokens, 'cacheWriteTokens')
    const detailTotal = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
    const tokens = delta.tokens === undefined ? detailTotal : assertCounter(delta.tokens, 'tokens')
    if (calls === 0 && tokens === 0) {
      throw new InvalidRequestError('usage delta must carry calls or tokens')
    }
    const day = usageDay(at ?? this.now())
    this.db
      .prepare(
        `INSERT INTO biz_usage_daily
           (client_id, capability_id, day, calls, tokens, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (client_id, capability_id, day)
         DO UPDATE SET
           calls = calls + excluded.calls,
           tokens = tokens + excluded.tokens,
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
           cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens`,
      )
      .run(clientId, capabilityId, day, calls, tokens, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens)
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

  /**
   * 按客户端 + UTC 日聚合（忽略能力维度）；`from` / `to` 为 UTC 日（含端点）。
   * 管理台用量页默认只取近 10 天，也可不传区间做全量查询。
   */
  summary(filter: { clientId?: string; from?: string; to?: string } = {}): UsageSummaryRow[] {
    const conditions: string[] = []
    const params: string[] = []
    if (filter.clientId !== undefined) {
      conditions.push('client_id = ?')
      params.push(filter.clientId)
    }
    if (filter.from !== undefined) {
      conditions.push('day >= ?')
      params.push(assertDay(filter.from, 'from'))
    }
    if (filter.to !== undefined) {
      conditions.push('day <= ?')
      params.push(assertDay(filter.to, 'to'))
    }
    const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`
    const rows = this.db
      .prepare(
        `SELECT client_id, day,
                SUM(calls) AS calls, SUM(tokens) AS tokens,
                SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
                SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens
           FROM biz_usage_daily${where}
          GROUP BY client_id, day
          ORDER BY day DESC, client_id`,
      )
      .all(...params) as unknown as Array<Record<string, unknown>>
    return rows.map(mapSummaryRow)
  }

  /** 某 UTC 日内的请求明细（tasks 表，client 可选过滤）；用于用量页每日展开。 */
  requests(filter: { clientId?: string; day: string; limit?: number }): UsageRequestRow[] {
    const day = assertDay(filter.day, 'day')
    const limit = filter.limit ?? 200
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new InvalidRequestError('limit must be an integer in 1..1000')
    }
    const conditions = ['substr(created_at, 1, 10) = ?']
    const params: Array<string | number> = [day]
    if (filter.clientId !== undefined) {
      conditions.push('client_id = ?')
      params.push(filter.clientId)
    }
    const rows = this.db
      .prepare(
        `SELECT id, client_id, type, status, usage, created_at, completed_at
           FROM tasks WHERE ${conditions.join(' AND ')}
          ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...params, limit) as unknown as Array<Record<string, unknown>>
    return rows.map((row) => ({
      id: String(row.id),
      client_id: String(row.client_id),
      type: String(row.type),
      status: String(row.status),
      usage: parseUsageJson(row.usage),
      created_at: String(row.created_at),
      completed_at: row.completed_at === null || row.completed_at === undefined ? null : String(row.completed_at),
    }))
  }
}