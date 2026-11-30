/**
 * P4 用量计量（exec-capability-core.md §3.7）。
 *
 * - **只记不拦**：P4 不设阈值，超限判断与告警留给后续阶段；这里只保证
 *   「每次能力调用都落一条日聚合」。
 * - 聚合键 `(client_id, capability_id, day)`，`day` 用自然日（`YYYY-MM-DD`）。
 *   写入按 UTC 分桶；管理台查询可传 `tzOffsetMinutes`，从 `tasks` 按浏览器时区
 *   重算本地日（`biz_usage_daily` 的 UTC 日无法重分桶），展示层不再出现 UTC 字样。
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

/** 校验日（`YYYY-MM-DD`），返回原值。 */
function assertDay(value: string, name: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new InvalidRequestError(`${name} must be a day (YYYY-MM-DD)`)
  }
  return value
}

/** 校验浏览器时区偏移（分钟，东八区为 +480）。 */
function assertTzOffsetMinutes(value: number): number {
  if (!Number.isSafeInteger(value) || value < -720 || value > 840) {
    throw new InvalidRequestError('tzOffsetMinutes must be an integer in -720..840')
  }
  return value
}

/** SQLite 时间修饰符：把 UTC 时间戳换算到指定时区。 */
function tzModifier(tzOffsetMinutes: number): string {
  return `${tzOffsetMinutes >= 0 ? '+' : ''}${tzOffsetMinutes} minutes`
}

/** tasks 行 → 请求明细（管理台用量页）。 */
function mapRequestRow(row: Record<string, unknown>): UsageRequestRow {
  return {
    id: String(row.id),
    client_id: String(row.client_id),
    type: String(row.type),
    status: String(row.status),
    usage: parseUsageJson(row.usage),
    created_at: String(row.created_at),
    completed_at: row.completed_at === null || row.completed_at === undefined ? null : String(row.completed_at),
  }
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
   * 按客户端 + 自然日聚合（忽略能力维度）；`from` / `to` 为日（含端点）。
   *
   * 传 `tzOffsetMinutes` 时从 `tasks` 按该时区的自然日重算（管理台展示用）；
   * 否则沿用 `biz_usage_daily` 的 UTC 日分桶（历史兼容 / 直接调用方）。
   */
  summary(filter: { clientId?: string; from?: string; to?: string; tzOffsetMinutes?: number } = {}): UsageSummaryRow[] {
    if (filter.tzOffsetMinutes !== undefined) {
      return this.summaryByTasks(filter.tzOffsetMinutes, filter)
    }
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

  /** 从 `tasks` 按指定时区聚合自然日（本地日展示；calls 含失败任务）。 */
  private summaryByTasks(
    tzOffsetMinutes: number,
    filter: { clientId?: string; from?: string; to?: string },
  ): UsageSummaryRow[] {
    const modifier = tzModifier(assertTzOffsetMinutes(tzOffsetMinutes))
    const conditions: string[] = []
    const params: string[] = [modifier]
    if (filter.clientId !== undefined) {
      conditions.push('client_id = ?')
      params.push(filter.clientId)
    }
    if (filter.from !== undefined) {
      conditions.push('date(created_at, ?) >= ?')
      params.push(modifier, assertDay(filter.from, 'from'))
    }
    if (filter.to !== undefined) {
      conditions.push('date(created_at, ?) <= ?')
      params.push(modifier, assertDay(filter.to, 'to'))
    }
    const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`
    const rows = this.db
      .prepare(
        `SELECT client_id, date(created_at, ?) AS day,
                COUNT(*) AS calls,
                COALESCE(SUM(COALESCE(json_extract(usage, '$.totalTokens'), 0)), 0) AS tokens,
                COALESCE(SUM(COALESCE(json_extract(usage, '$.inputTokens'), 0)), 0) AS input_tokens,
                COALESCE(SUM(COALESCE(json_extract(usage, '$.outputTokens'), 0)), 0) AS output_tokens,
                COALESCE(SUM(COALESCE(json_extract(usage, '$.cacheReadTokens'), 0)), 0) AS cache_read_tokens,
                COALESCE(SUM(COALESCE(json_extract(usage, '$.cacheWriteTokens'), 0)), 0) AS cache_write_tokens
           FROM tasks${where}
          GROUP BY client_id, day
          ORDER BY day DESC, client_id`,
      )
      .all(...params) as unknown as Array<Record<string, unknown>>
    return rows.map(mapSummaryRow)
  }

  /** 某自然日内的请求明细（不分页；管理台抽屉用 requestsPage）。 */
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
    return rows.map(mapRequestRow)
  }

  /**
   * 某自然日内的请求明细分页版本（管理台抽屉）；传 tzOffsetMinutes 时按该时区取日。
   * 返回 `{ items, total }`，page 从 1 开始，pageSize 1..100。
   */
  requestsPage(filter: {
    clientId?: string
    day: string
    tzOffsetMinutes?: number
    page?: number
    pageSize?: number
  }): { items: UsageRequestRow[]; total: number } {
    const day = assertDay(filter.day, 'day')
    const page = filter.page ?? 1
    const pageSize = filter.pageSize ?? 20
    if (!Number.isSafeInteger(page) || page < 1) {
      throw new InvalidRequestError('page must be a positive integer')
    }
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new InvalidRequestError('pageSize must be an integer in 1..100')
    }
    const conditions: string[] = []
    const params: Array<string | number> = []
    if (filter.tzOffsetMinutes === undefined) {
      conditions.push('substr(created_at, 1, 10) = ?')
      params.push(day)
    } else {
      conditions.push('date(created_at, ?) = ?')
      params.push(tzModifier(assertTzOffsetMinutes(filter.tzOffsetMinutes)), day)
    }
    if (filter.clientId !== undefined) {
      conditions.push('client_id = ?')
      params.push(filter.clientId)
    }
    const where = ` WHERE ${conditions.join(' AND ')}`
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM tasks${where}`)
      .get(...params) as { total: number } | undefined
    const rows = this.db
      .prepare(
        `SELECT id, client_id, type, status, usage, created_at, completed_at
           FROM tasks${where}
          ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, (page - 1) * pageSize) as unknown as Array<Record<string, unknown>>
    return { items: rows.map(mapRequestRow), total: Number(totalRow?.total ?? 0) }
  }
}