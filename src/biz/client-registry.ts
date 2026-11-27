/**
 * P4 client 权威源（exec-capability-core.md D1/§3.1）。
 *
 * - 自 P4 起 `biz_client` 表是 client 的**权威源**；`auth.clients` 配置与
 *   `<runtime>/clients/` 目录只作为首启种子（老部署与测试夹具兼容）。
 * - 验签走 `get()`：缓存未命中再查 DB（`node:sqlite` 同步 API，无需 async）。
 * - `upsert` / `setStatus` 同步失效缓存，管理面改完立即生效、不需要重启。
 * - 审计写入在 S3 的 `AuditLog` 接入后补齐；本步只留 `log` 出口。
 */

import type { DbConnection } from '../core/db.ts'
import { nowIso } from '../core/db.ts'
import { ALL_SCOPES } from '../config/config.ts'
import { CLIENT_ID_RE } from '../core/clients-store.ts'
import type { ClientLookup } from '../core/auth.ts'
import { InvalidRequestError } from '../shared/errors.ts'
import type { AuthScope } from '../shared/types.ts'

/** 一个 client（DB 行 + 已解析的 scope 数组）。 */
export interface ClientRow {
  client_id: string
  public_key: string
  scope: AuthScope[]
  display_name: string
  /** 管理台锁定的模型 provider；空串表示未锁定（沿用请求 options 或池默认）。 */
  model_provider: string
  /** 管理台锁定的模型 id；与 model_provider 成对出现。 */
  model_name: string
  /** 管理台锁定的推理等级；空串表示跟随模型默认。 */
  reasoning_effort: string
  /** 业务系统的阻断式确认地址；空表示该 client 的能力不走 browser 模式。 */
  authorize_url: string | null
  status: 'active' | 'disabled'
  note: string | null
  created_at: string
  updated_at: string
}

/** 新建/更新 client 的输入。 */
export interface UpsertClientInput {
  clientId: string
  publicKey: string
  scope: AuthScope[]
  displayName?: string
  authorizeUrl?: string | null
  note?: string | null
  /** 模型锁定：modelProvider 与 modelName 必须成对；缺省表示保留旧值（新建则为空）。 */
  modelProvider?: string
  modelName?: string
  reasoningEffort?: string
}

/** 种子导入结果。 */
export interface ImportClientsResult {
  /** 新插入的条数。 */
  inserted: number
  /** 已存在（含状态为 disabled）而跳过的条数。 */
  skipped: number
}

export interface ClientRegistryOptions {
  /** 诊断日志出口。 */
  log?: (message: string) => void
}

const SCOPES = new Set<string>(ALL_SCOPES)

/** 把 `biz_client` 行映射为 `ClientRow`；scope 解析失败降级为空数组（fail-closed）。 */
function mapRow(row: Record<string, unknown>): ClientRow {
  const parsed = parseScope(row.scope)
  return {
    client_id: String(row.client_id),
    public_key: String(row.public_key),
    scope: parsed,
    display_name: String(row.display_name ?? ''),
    model_provider: String(row.model_provider ?? ''),
    model_name: String(row.model_name ?? ''),
    reasoning_effort: String(row.reasoning_effort ?? ''),
    authorize_url: row.authorize_url === null || row.authorize_url === undefined ? null : String(row.authorize_url),
    status: String(row.status) === 'disabled' ? 'disabled' : 'active',
    note: row.note === null || row.note === undefined ? null : String(row.note),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  }
}

/** `scope` 列存 JSON 数组；非法项丢弃，不抛错（一个坏行不该拦住整张表）。 */
export function parseScope(value: unknown): AuthScope[] {
  if (typeof value !== 'string' || value === '') return []
  try {
    const list: unknown = JSON.parse(value)
    if (!Array.isArray(list)) return []
    return list.filter((item): item is AuthScope => typeof item === 'string' && SCOPES.has(item))
  } catch {
    return []
  }
}

/** client 校验：clientId 会被拼进 session id 与 workspace 目录名，必须收敛。 */
function assertClientId(clientId: string): void {
  if (!CLIENT_ID_RE.test(clientId)) {
    throw new InvalidRequestError(`clientId "${clientId}" must match ${CLIENT_ID_RE.source}`)
  }
}

/** client 权威源（`biz_client` 表 + 进程内缓存）。 */
export class ClientRegistry {
  private readonly cache = new Map<string, ClientRow | null>()
  private readonly db: DbConnection
  private readonly options: ClientRegistryOptions

  constructor(db: DbConnection, options: ClientRegistryOptions = {}) {
    // 不用 TS 参数属性：本包测试直接跑 `node --test`（strip-only 模式不支持）。
    this.db = db
    this.options = options
  }

  /** 按 clientId 取（`SignatureVerifier` 的唯一入口）；不存在返回 null。 */
  get(clientId: string): ClientRow | null {
    const cached = this.cache.get(clientId)
    if (cached !== undefined) return cached
    const row = this.db.prepare('SELECT * FROM biz_client WHERE client_id = ?').get(clientId)
    const client = row === undefined ? null : mapRow(row)
    this.cache.set(clientId, client)
    return client
  }

  /** 列出 client（按 client_id 排序），可选按状态过滤。 */
  list(filter: { status?: 'active' | 'disabled' } = {}): ClientRow[] {
    const rows = this.db
      .prepare('SELECT * FROM biz_client ORDER BY client_id')
      .all() as unknown as Array<Record<string, unknown>>
    const clients = rows.map(mapRow)
    return filter.status === undefined ? clients : clients.filter(client => client.status === filter.status)
  }

  /** 当前条数（首启是否需要种子的判断依据）。 */
  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM biz_client').get() as { n?: unknown } | undefined
    return Number(row?.n ?? 0)
  }

  /**
   * 新建或更新 client。已存在的行只更新公钥 / scope / 展示名 / 备注，
   * **不改 status**（禁用态只能由 `setStatus` 显式恢复）。
   */
  upsert(input: UpsertClientInput): ClientRow {
    assertClientId(input.clientId)
    if (input.publicKey.trim() === '') {
      throw new InvalidRequestError('publicKey must be a non-empty PEM string')
    }
    for (const scope of input.scope) {
      if (!SCOPES.has(scope)) throw new InvalidRequestError(`unknown scope "${scope}"`)
    }
    const now = nowIso()
    const existing = this.get(input.clientId)
    const modelProvider = input.modelProvider ?? existing?.model_provider ?? ''
    const modelName = input.modelName ?? existing?.model_name ?? ''
    const reasoningEffort = input.reasoningEffort ?? existing?.reasoning_effort ?? ''
    if ((modelProvider === '') !== (modelName === '')) {
      throw new InvalidRequestError('modelProvider and modelName must be provided together')
    }
    if (reasoningEffort !== '' && modelProvider === '') {
      throw new InvalidRequestError('reasoningEffort requires modelProvider and modelName')
    }
    if (existing === null) {
      this.db
        .prepare(
          `INSERT INTO biz_client (client_id, public_key, scope, display_name, authorize_url, status, note, model_provider, model_name, reasoning_effort, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.clientId,
          input.publicKey,
          JSON.stringify(input.scope),
          input.displayName ?? '',
          input.authorizeUrl ?? null,
          input.note ?? null,
          modelProvider,
          modelName,
          reasoningEffort,
          now,
          now,
        )
      this.options.log?.(`client registered: ${input.clientId} (${input.scope.join(',') || 'no scope'})`)
    } else {
      this.db
        .prepare(
          `UPDATE biz_client
              SET public_key = ?, scope = ?, display_name = ?, authorize_url = ?, note = ?,
                  model_provider = ?, model_name = ?, reasoning_effort = ?, updated_at = ?
            WHERE client_id = ?`,
        )
        .run(
          input.publicKey,
          JSON.stringify(input.scope),
          input.displayName ?? existing.display_name,
          input.authorizeUrl === undefined ? existing.authorize_url : input.authorizeUrl,
          input.note === undefined ? existing.note : input.note,
          modelProvider,
          modelName,
          reasoningEffort,
          now,
          input.clientId,
        )
      this.options.log?.(`client updated: ${input.clientId}`)
    }
    this.invalidate(input.clientId)
    const saved = this.get(input.clientId)
    if (saved === null) throw new InvalidRequestError(`client "${input.clientId}" vanished after upsert`)
    return saved
  }

  /** 启用 / 禁用 client。禁用后验签直接拒绝（`SignatureVerifier` 检查 status）。 */
  setStatus(clientId: string, status: 'active' | 'disabled'): void {
    assertClientId(clientId)
    const result = this.db
      .prepare('UPDATE biz_client SET status = ?, updated_at = ? WHERE client_id = ?')
      .run(status, nowIso(), clientId)
    if (result.changes === 0) throw new InvalidRequestError(`client "${clientId}" does not exist`)
    this.invalidate(clientId)
    this.options.log?.(`client ${status}: ${clientId}`)
  }

  /**
   * 种子导入：只 INSERT 不存在的 client_id，已有的一律跳过（不覆盖公钥，
   * 避免配置回退把运维改过的公钥冲掉）。
   */
  importClients(clients: ReadonlyArray<{ clientId: string; publicKey: string; scope: AuthScope[] }>): ImportClientsResult {
    let inserted = 0
    let skipped = 0
    this.db.exec('BEGIN')
    try {
      for (const client of clients) {
        if (this.get(client.clientId) !== null) {
          skipped += 1
          continue
        }
        const now = nowIso()
        this.db
          .prepare(
            `INSERT INTO biz_client (client_id, public_key, scope, display_name, authorize_url, status, note, created_at, updated_at)
             VALUES (?, ?, ?, '', NULL, 'active', 'imported from legacy source', ?, ?)`,
          )
          .run(client.clientId, client.publicKey, JSON.stringify(client.scope), now, now)
        this.invalidate(client.clientId)
        inserted += 1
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
    return { inserted, skipped }
  }

  /** 丢弃缓存（供管理面修改后即时生效）。 */
  invalidate(clientId: string): void {
    this.cache.delete(clientId)
  }

  /**
   * 给 `SignatureVerifier` 用的最小查询面（camelCase、不含 PEM 以外的行内字段）。
   * 验签只看公钥 / scope / status；DB 行命名是 snake_case，不直接外泄。
   */
  asLookup(): ClientLookup {
    return {
      get: (clientId: string) => {
        const row = this.get(clientId)
        if (row === null) return null
        return { publicKey: row.public_key, scope: row.scope, status: row.status }
      },
      list: () => this.list().map(row => ({ clientId: row.client_id, scope: row.scope })),
    }
  }
}
