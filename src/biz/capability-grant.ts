/**
 * 能力分配（grant）：能力池里的某个能力，分配给某个 client 后才允许其调用。
 *
 * - 一个 client 只有一个业务确认地址（`client.authorize_url`）；grant 上的
 *   `confirm_url` 是可选覆盖，通常留空。
 * - 撤销是软删（status=revoked + revoked_at），再次分配会复用同一行并刷新时间。
 * - 所有变更写审计（capability.grant / capability.revoke）。
 */

import type { DbConnection } from '../core/db.ts'
import { nowIso } from '../core/db.ts'
import { CapabilityNotFoundError, InvalidRequestError } from '../shared/errors.ts'
import type { AuditLog } from './audit.ts'

export type GrantStatus = 'active' | 'revoked'

/** 分配行（`biz_capability_grant`）。 */
export interface GrantRow {
  id: number
  capability_id: number
  client_id: string
  confirm_url: string | null
  status: GrantStatus
  granted_by: string
  granted_at: string
  revoked_at: string | null
  note: string | null
}

export interface GrantCapabilityInput {
  capabilityId: number
  clientId: string
  /** 可选：覆盖 client 的 authorize_url（一般留空）。 */
  confirmUrl?: string | null
  note?: string | null
  actor?: string
}

export interface GrantFilter {
  capabilityId?: number
  clientId?: string
  status?: GrantStatus
}

export interface CapabilityGrantStoreOptions {
  audit?: AuditLog
  log?: (message: string) => void
  now?: () => string
}

function mapRow(row: Record<string, unknown>): GrantRow {
  const optional = (value: unknown): string | null =>
    value === null || value === undefined ? null : String(value)
  return {
    id: Number(row.id),
    capability_id: Number(row.capability_id),
    client_id: String(row.client_id),
    confirm_url: optional(row.confirm_url),
    status: String(row.status) === 'revoked' ? 'revoked' : 'active',
    granted_by: String(row.granted_by ?? 'admin'),
    granted_at: String(row.granted_at),
    revoked_at: optional(row.revoked_at),
    note: optional(row.note),
  }
}

/** 能力分配表。 */
export class CapabilityGrantStore {
  private readonly db: DbConnection
  private readonly audit: AuditLog | undefined
  private readonly log: (message: string) => void
  private readonly now: () => string

  constructor(db: DbConnection, options: CapabilityGrantStoreOptions = {}) {
    this.db = db
    this.audit = options.audit
    this.log = options.log ?? (() => {})
    this.now = options.now ?? nowIso
  }

  /** 分配（已存在则复活并刷新时间）。 */
  grant(input: GrantCapabilityInput): GrantRow {
    const capability = this.findCapability(input.capabilityId)
    if (capability === null) {
      throw new CapabilityNotFoundError(`capability ${input.capabilityId} does not exist`, { id: input.capabilityId })
    }
    if (input.clientId.trim() === '') throw new InvalidRequestError('clientId must be non-empty')
    const actor = input.actor ?? 'admin'
    const now = this.now()
    this.db
      .prepare(
        `INSERT INTO biz_capability_grant
           (capability_id, client_id, confirm_url, status, granted_by, granted_at, revoked_at, note)
         VALUES (?, ?, ?, 'active', ?, ?, NULL, ?)
         ON CONFLICT (capability_id, client_id) DO UPDATE SET
           confirm_url = excluded.confirm_url,
           status = 'active',
           granted_by = excluded.granted_by,
           granted_at = excluded.granted_at,
           revoked_at = NULL,
           note = excluded.note`,
      )
      .run(input.capabilityId, input.clientId, input.confirmUrl ?? null, actor, now, input.note ?? null)
    const saved = this.active(input.capabilityId, input.clientId)
    if (saved === null) throw new Error('grant vanished after upsert')
    this.log(`capability granted: ${capability.slug} -> ${input.clientId}`)
    this.audit?.write({
      actor,
      action: 'capability.grant',
      target: capability.slug,
      detail: { capabilityId: input.capabilityId, clientId: input.clientId, confirmUrl: input.confirmUrl ?? null },
      result: 'ok',
    })
    return saved
  }

  /** 撤销（软删）；不存在 → 404。 */
  revoke(capabilityId: number, clientId: string, actor = 'admin'): GrantRow {
    const capability = this.findCapability(capabilityId)
    if (capability === null) {
      throw new CapabilityNotFoundError(`capability ${capabilityId} does not exist`, { id: capabilityId })
    }
    const existing = this.findAny(capabilityId, clientId)
    if (existing === null) {
      throw new CapabilityNotFoundError(`capability "${capability.slug}" is not granted to client "${clientId}"`)
    }
    const now = this.now()
    this.db
      .prepare("UPDATE biz_capability_grant SET status = 'revoked', revoked_at = ? WHERE id = ?")
      .run(now, existing.id)
    const saved = this.findAny(capabilityId, clientId)
    if (saved === null) throw new Error('grant vanished after revoke')
    this.log(`capability revoked: ${capability.slug} -/-> ${clientId}`)
    this.audit?.write({
      actor,
      action: 'capability.revoke',
      target: capability.slug,
      detail: { capabilityId, clientId },
      result: 'ok',
    })
    return saved
  }

  /** 生效中的分配（运行时鉴权用）。 */
  active(capabilityId: number, clientId: string): GrantRow | null {
    const row = this.db
      .prepare("SELECT * FROM biz_capability_grant WHERE capability_id = ? AND client_id = ? AND status = 'active'")
      .get(capabilityId, clientId)
    return row === undefined ? null : mapRow(row)
  }

  /** 全部/过滤后的分配记录（含已撤销）。 */
  list(filter: GrantFilter = {}): GrantRow[] {
    const conditions: string[] = []
    const params: Array<string | number> = []
    if (filter.capabilityId !== undefined) {
      conditions.push('capability_id = ?')
      params.push(filter.capabilityId)
    }
    if (filter.clientId !== undefined) {
      conditions.push('client_id = ?')
      params.push(filter.clientId)
    }
    if (filter.status !== undefined) {
      conditions.push('status = ?')
      params.push(filter.status)
    }
    const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`
    const rows = this.db
      .prepare(`SELECT * FROM biz_capability_grant${where} ORDER BY granted_at DESC, id DESC`)
      .all(...params) as unknown as Array<Record<string, unknown>>
    return rows.map(mapRow)
  }

  /** 某 client 的所有生效分配。 */
  activeForClient(clientId: string): GrantRow[] {
    return this.list({ clientId, status: 'active' })
  }

  private findAny(capabilityId: number, clientId: string): GrantRow | null {
    const row = this.db
      .prepare('SELECT * FROM biz_capability_grant WHERE capability_id = ? AND client_id = ?')
      .get(capabilityId, clientId)
    return row === undefined ? null : mapRow(row)
  }

  private findCapability(id: number): { id: number; slug: string } | null {
    const row = this.db.prepare('SELECT id, slug FROM biz_capability WHERE id = ?').get(id)
    return row === undefined ? null : { id: Number(row.id), slug: String(row.slug) }
  }
}
