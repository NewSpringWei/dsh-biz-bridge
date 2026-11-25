/**
 * P4 能力注册表（exec-capability-core.md §3.2）。
 *
 * - 一个 client 下若干 `slug`，每个能力绑定一条同域路由（`/bizbridge/cap/<client>/<slug>/`）
 *   与认证模式（`authorize` 浏览器确认 / `rsa` 服务端直连）。
 * - PoC 不物理删除：停用走 `enabled = 0`，保留审计与历史制品。
 * - 所有变更方法成功后写一条审计（actor 由调用方给，默认 `admin`），
 *   拒绝路径的审计由路由层补（§8「管理操作与拒绝路径各落一条」）。
 */

import type { DbConnection } from '../core/db.ts'
import { nowIso } from '../core/db.ts'
import {
  CapabilityExistsError,
  CapabilityNotFoundError,
  CapabilityRouteConflictError,
  InvalidRequestError,
} from '../shared/errors.ts'
import type { AuditLog } from './audit.ts'

/** 认证模式：浏览器侧走业务系统确认，或服务端 RSA 直连。 */
export type AuthMode = 'authorize' | 'rsa'

/** 能力行（`biz_capability`）。 */
export interface CapabilityRow {
  id: number
  client_id: string
  slug: string
  route: string
  auth_mode: AuthMode
  enabled: boolean
  /** 当前发布版本（制品版本号）；未发布为 null。 */
  current_version: string | null
  created_at: string
  updated_at: string
}

export interface CreateCapabilityInput {
  clientId: string
  slug: string
  /** 默认 `/bizbridge/cap/<clientId>/<slug>/`。 */
  route?: string
  authMode?: AuthMode
}

export interface UpdateCapabilityPatch {
  route?: string
  authMode?: AuthMode
  enabled?: boolean
}

export interface CapabilityFilter {
  clientId?: string
  enabled?: boolean
  page?: number
  pageSize?: number
}

/** 分页结果。 */
export interface Page<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
}

/** 变更上下文：审计操作者。 */
export interface MutationContext {
  actor?: string
}

export interface CapabilityStoreOptions {
  audit?: AuditLog
  log?: (message: string) => void
  now?: () => string
}

/** 能力路由白名单格式（§3.2）：只允许小写字母、数字、连字符。 */
export const CAPABILITY_ROUTE_RE = /^\/bizbridge\/cap\/[a-z0-9-]+\/[a-z0-9-]+\/$/
/** slug 形态：小写字母、数字、连字符，1..64。 */
export const CAPABILITY_SLUG_RE = /^[a-z0-9-]{1,64}$/

const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 100

function defaultRoute(clientId: string, slug: string): string {
  return `/bizbridge/cap/${clientId}/${slug}/`
}

function assertSlug(slug: string): void {
  if (!CAPABILITY_SLUG_RE.test(slug)) {
    throw new InvalidRequestError(`slug "${slug}" must match ${CAPABILITY_SLUG_RE.source}`)
  }
}

function assertRoute(route: string): void {
  if (!CAPABILITY_ROUTE_RE.test(route)) {
    throw new CapabilityRouteConflictError(`route "${route}" must match ${CAPABILITY_ROUTE_RE.source}`, { route })
  }
}

function assertAuthMode(mode: string): asserts mode is AuthMode {
  if (mode !== 'authorize' && mode !== 'rsa') {
    throw new InvalidRequestError(`authMode "${mode}" must be "authorize" or "rsa"`)
  }
}

function mapRow(row: Record<string, unknown>): CapabilityRow {
  const mode = String(row.auth_mode)
  return {
    id: Number(row.id),
    client_id: String(row.client_id),
    slug: String(row.slug),
    route: String(row.route),
    auth_mode: mode === 'rsa' ? 'rsa' : 'authorize',
    enabled: Number(row.enabled) !== 0,
    current_version: row.current_version === null || row.current_version === undefined
      ? null
      : String(row.current_version),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  }
}

/** 能力注册表。 */
export class CapabilityStore {
  private readonly db: DbConnection
  private readonly audit: AuditLog | undefined
  private readonly log: (message: string) => void
  private readonly now: () => string

  constructor(db: DbConnection, options: CapabilityStoreOptions = {}) {
    this.db = db
    this.audit = options.audit
    this.log = options.log ?? (() => {})
    this.now = options.now ?? nowIso
  }

  /** 新建能力；client+slug 或 route 冲突 → 409。 */
  create(input: CreateCapabilityInput, context: MutationContext = {}): CapabilityRow {
    const route = input.route ?? defaultRoute(input.clientId, input.slug)
    assertSlug(input.slug)
    const mode = input.authMode ?? 'authorize'
    assertAuthMode(mode)
    assertRoute(route)

    if (this.bySlug(input.clientId, input.slug) !== null) {
      throw new CapabilityExistsError(input.clientId, input.slug)
    }
    if (this.byRoute(route) !== null) {
      throw new CapabilityRouteConflictError(`route "${route}" is already taken`, { route })
    }

    const now = this.now()
    const result = this.db
      .prepare(
        `INSERT INTO biz_capability (client_id, slug, route, auth_mode, enabled, current_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, NULL, ?, ?)`,
      )
      .run(input.clientId, input.slug, route, mode, now, now)
    const saved = this.byId(Number(result.lastInsertRowid))
    if (saved === null) throw new Error('capability vanished after insert')
    this.log(`capability created: ${saved.client_id}/${saved.slug} -> ${saved.route}`)
    this.audit?.write({
      actor: context.actor ?? 'admin',
      action: 'capability.create',
      target: `${saved.client_id}/${saved.slug}`,
      detail: { id: saved.id, route: saved.route, authMode: saved.auth_mode },
      result: 'ok',
    })
    return saved
  }

  /** 局部更新（route / authMode / enabled）；不存在 → 404。 */
  update(id: number, patch: UpdateCapabilityPatch, context: MutationContext = {}): CapabilityRow {
    const existing = this.byId(id)
    if (existing === null) throw new CapabilityNotFoundError(`capability ${id} does not exist`, { id })
    if (patch.route !== undefined) {
      assertRoute(patch.route)
      const owner = this.byRoute(patch.route)
      if (owner !== null && owner.id !== id) {
        throw new CapabilityRouteConflictError(`route "${patch.route}" is already taken`, { route: patch.route })
      }
    }
    if (patch.authMode !== undefined) assertAuthMode(patch.authMode)

    const nextRoute = patch.route ?? existing.route
    const nextMode = patch.authMode ?? existing.auth_mode
    const nextEnabled = patch.enabled === undefined ? existing.enabled : patch.enabled
    this.db
      .prepare('UPDATE biz_capability SET route = ?, auth_mode = ?, enabled = ?, updated_at = ? WHERE id = ?')
      .run(nextRoute, nextMode, nextEnabled ? 1 : 0, this.now(), id)
    const saved = this.byId(id)
    if (saved === null) throw new CapabilityNotFoundError(`capability ${id} vanished after update`, { id })
    this.log(`capability updated: ${saved.client_id}/${saved.slug}`)
    this.audit?.write({
      actor: context.actor ?? 'admin',
      action: 'capability.update',
      target: `${saved.client_id}/${saved.slug}`,
      detail: { id, patch },
      result: 'ok',
    })
    return saved
  }

  /** 按 client + slug 取。 */
  get(clientId: string, slug: string): CapabilityRow | null {
    return this.bySlug(clientId, slug)
  }

  /** 按 id 取。 */
  byId(id: number): CapabilityRow | null {
    const row = this.db.prepare('SELECT * FROM biz_capability WHERE id = ?').get(id)
    return row === undefined ? null : mapRow(row)
  }

  /** 分页列出（client / enabled 过滤）。 */
  list(filter: CapabilityFilter = {}): Page<CapabilityRow> {
    const page = filter.page ?? 1
    const pageSize = filter.pageSize ?? DEFAULT_PAGE_SIZE
    if (!Number.isSafeInteger(page) || page < 1) throw new InvalidRequestError('page must be a positive integer')
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      throw new InvalidRequestError(`pageSize must be an integer in 1..${MAX_PAGE_SIZE}`)
    }
    const conditions: string[] = []
    const params: Array<string | number> = []
    if (filter.clientId !== undefined) {
      conditions.push('client_id = ?')
      params.push(filter.clientId)
    }
    if (filter.enabled !== undefined) {
      conditions.push('enabled = ?')
      params.push(filter.enabled ? 1 : 0)
    }
    const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS n FROM biz_capability${where}`).get(...params) as
      | { n?: unknown }
      | undefined
    const total = Number(totalRow?.n ?? 0)
    const rows = this.db
      .prepare(`SELECT * FROM biz_capability${where} ORDER BY client_id, slug LIMIT ? OFFSET ?`)
      .all(...params, pageSize, (page - 1) * pageSize) as unknown as Array<Record<string, unknown>>
    return { items: rows.map(mapRow), total, page, pageSize }
  }

  /** 发布指定制品版本（`version` 由 ArtifactStore 校验存在）；同时启用能力。 */
  publish(id: number, version: string, context: MutationContext = {}): CapabilityRow {
    const existing = this.byId(id)
    if (existing === null) throw new CapabilityNotFoundError(`capability ${id} does not exist`, { id })
    this.db
      .prepare('UPDATE biz_capability SET current_version = ?, enabled = 1, updated_at = ? WHERE id = ?')
      .run(version, this.now(), id)
    const saved = this.byId(id)
    if (saved === null) throw new CapabilityNotFoundError(`capability ${id} vanished after publish`, { id })
    this.log(`capability published: ${saved.client_id}/${saved.slug} @ ${version}`)
    this.audit?.write({
      actor: context.actor ?? 'admin',
      action: 'capability.publish',
      target: `${saved.client_id}/${saved.slug}`,
      detail: { id, version },
      result: 'ok',
    })
    return saved
  }

  /** 停用（不物理删除）。 */
  disable(id: number, context: MutationContext = {}): void {
    const existing = this.byId(id)
    if (existing === null) throw new CapabilityNotFoundError(`capability ${id} does not exist`, { id })
    this.db.prepare('UPDATE biz_capability SET enabled = 0, updated_at = ? WHERE id = ?').run(this.now(), id)
    this.log(`capability disabled: ${existing.client_id}/${existing.slug}`)
    this.audit?.write({
      actor: context.actor ?? 'admin',
      action: 'capability.disable',
      target: `${existing.client_id}/${existing.slug}`,
      detail: { id },
      result: 'ok',
    })
  }

  private bySlug(clientId: string, slug: string): CapabilityRow | null {
    const row = this.db
      .prepare('SELECT * FROM biz_capability WHERE client_id = ? AND slug = ?')
      .get(clientId, slug)
    return row === undefined ? null : mapRow(row)
  }

  private byRoute(route: string): CapabilityRow | null {
    const row = this.db.prepare('SELECT * FROM biz_capability WHERE route = ?').get(route)
    return row === undefined ? null : mapRow(row)
  }
}
