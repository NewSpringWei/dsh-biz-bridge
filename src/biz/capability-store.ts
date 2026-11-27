/**
 * 能力注册表（P4 §3.2，v3 重构）。
 *
 * - 能力是「能力池」里的公共条目，不再绑定 client：路由统一为
 *   `/bizbridge/cap/<slug>/`；某个 client 能否使用由 `biz_capability_grant`（分配）决定。
 * - 发布新版本时由使用者填写三段式版本号（0..999），系统只校验格式与唯一性，
 *   不比较大小、不强制递增；发布记录指向当时的制品/提示词版本。
 * - PoC 不物理删除：停用走 `enabled = 0`，保留审计与历史制品。
 * - 所有变更方法成功后写一条审计（actor 由调用方给，默认 `admin`）。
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
import { assertThreePartVersion } from './version.ts'

/** 认证模式：浏览器侧走业务系统确认，或服务端 RSA 直连。 */
export type AuthMode = 'authorize' | 'rsa'

/** 能力行（`biz_capability`）。`client_id` 为 v3 前的历史列，新数据恒为空串。 */
export interface CapabilityRow {
  id: number
  client_id: string
  slug: string
  name: string
  route: string
  auth_mode: AuthMode
  description: string
  enabled: boolean
  /** 当前发布的能力版本；未发布为 null。 */
  current_version: string | null
  /** 最近一次发布版本的时间；未发布为 null。 */
  version_updated_at: string | null
  /** 操作者手动选择的生效制品版本；未选择为 null。 */
  active_artifact_version: string | null
  /** 操作者手动选择的生效提示词版本；未选择为 null。 */
  active_prompt_version: string | null
  created_at: string
  updated_at: string
}

/** 能力版本历史行（`biz_capability_version`）。 */
export interface CapabilityVersionRow {
  id: number
  capability_id: number
  version: string
  artifact_version: string | null
  prompt_version: string | null
  note: string | null
  created_by: string | null
  created_at: string
  /** 最近一次设为生效或编辑的时间；旧数据回退 created_at。 */
  updated_at: string
}

export interface CreateCapabilityInput {
  slug: string
  /** 展示名；缺省用 slug。 */
  name?: string
  /** 默认 `/bizbridge/cap/<slug>/`。 */
  route?: string
  description?: string
  authMode?: AuthMode
}

export interface UpdateCapabilityPatch {
  name?: string
  description?: string
  route?: string
  authMode?: AuthMode
  enabled?: boolean
}

export interface CapabilityFilter {
  enabled?: boolean
  /** 名称 / slug / 路由的模糊匹配。 */
  keyword?: string
  page?: number
  pageSize?: number
}

export interface PublishCapabilityVersionInput {
  capabilityId: number
  version: string
  artifactVersion?: string | null
  promptVersion?: string | null
  note?: string | null
  createdBy?: string | null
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

/** 新能力路由格式：/bizbridge/cap/<slug>/。 */
export const CAPABILITY_ROUTE_RE = /^\/bizbridge\/cap\/[a-z0-9-]+\/$/
/** slug 形态：小写字母、数字、连字符，1..64。 */
export const CAPABILITY_SLUG_RE = /^[a-z0-9-]{1,64}$/

const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 100

function defaultRoute(slug: string): string {
  return `/bizbridge/cap/${slug}/`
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
    client_id: String(row.client_id ?? ''),
    slug: String(row.slug),
    name: String(row.name ?? ''),
    route: String(row.route),
    auth_mode: mode === 'rsa' ? 'rsa' : 'authorize',
    description: String(row.description ?? ''),
    enabled: Number(row.enabled) !== 0,
    current_version: row.current_version === null || row.current_version === undefined
      ? null
      : String(row.current_version),
    version_updated_at: row.version_updated_at === null || row.version_updated_at === undefined
      ? null
      : String(row.version_updated_at),
    active_artifact_version: row.active_artifact_version === null || row.active_artifact_version === undefined
      ? null
      : String(row.active_artifact_version),
    active_prompt_version: row.active_prompt_version === null || row.active_prompt_version === undefined
      ? null
      : String(row.active_prompt_version),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  }
}

function mapVersionRow(row: Record<string, unknown>): CapabilityVersionRow {
  const optional = (value: unknown): string | null =>
    value === null || value === undefined ? null : String(value)
  return {
    id: Number(row.id),
    capability_id: Number(row.capability_id),
    version: String(row.version),
    artifact_version: optional(row.artifact_version),
    prompt_version: optional(row.prompt_version),
    note: optional(row.note),
    created_by: optional(row.created_by),
    created_at: String(row.created_at),
    updated_at: optional(row.updated_at) || String(row.created_at),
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

  /** 新建能力；slug 或 route 冲突 → 409。 */
  create(input: CreateCapabilityInput, context: MutationContext = {}): CapabilityRow {
    assertSlug(input.slug)
    const route = input.route ?? defaultRoute(input.slug)
    const mode = input.authMode ?? 'authorize'
    const name = input.name?.trim() || input.slug
    assertAuthMode(mode)
    assertRoute(route)

    if (this.bySlug(input.slug) !== null) {
      throw new CapabilityExistsError('', input.slug)
    }
    if (this.byRoute(route) !== null) {
      throw new CapabilityRouteConflictError(`route "${route}" is already taken`, { route })
    }

    const now = this.now()
    const result = this.db
      .prepare(
        `INSERT INTO biz_capability
           (client_id, slug, name, route, auth_mode, description, enabled, current_version, created_at, updated_at)
         VALUES ('', ?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
      )
      .run(input.slug, name, route, mode, input.description ?? '', now, now)
    const saved = this.byId(Number(result.lastInsertRowid))
    if (saved === null) throw new Error('capability vanished after insert')
    this.log(`capability created: ${saved.slug} -> ${saved.route}`)
    this.audit?.write({
      actor: context.actor ?? 'admin',
      action: 'capability.create',
      target: saved.slug,
      detail: { id: saved.id, route: saved.route, name: saved.name, authMode: saved.auth_mode },
      result: 'ok',
    })
    return saved
  }

  /** 局部更新（名称 / 说明 / 路由 / 认证模式 / 启停）；不存在 → 404。 */
  update(id: number, patch: UpdateCapabilityPatch, context: MutationContext = {}): CapabilityRow {
    const existing = this.byId(id)
    if (existing === null) throw new CapabilityNotFoundError(`capability ${id} does not exist`, { id })
    if (patch.route !== undefined && patch.route !== existing.route) {
      assertRoute(patch.route)
      const owner = this.byRoute(patch.route)
      if (owner !== null && owner.id !== id) {
        throw new CapabilityRouteConflictError(`route "${patch.route}" is already taken`, { route: patch.route })
      }
    }
    if (patch.authMode !== undefined) assertAuthMode(patch.authMode)
    if (patch.name !== undefined && patch.name.trim() === '') {
      throw new InvalidRequestError('name must be non-empty')
    }

    const nextName = patch.name === undefined ? existing.name : patch.name.trim()
    const nextDescription = patch.description === undefined ? existing.description : patch.description
    const nextRoute = patch.route ?? existing.route
    const nextMode = patch.authMode ?? existing.auth_mode
    const nextEnabled = patch.enabled === undefined ? existing.enabled : patch.enabled
    this.db
      .prepare(
        'UPDATE biz_capability SET name = ?, description = ?, route = ?, auth_mode = ?, enabled = ?, updated_at = ? WHERE id = ?',
      )
      .run(nextName, nextDescription, nextRoute, nextMode, nextEnabled ? 1 : 0, this.now(), id)
    const saved = this.byId(id)
    if (saved === null) throw new CapabilityNotFoundError(`capability ${id} vanished after update`, { id })
    this.log(`capability updated: ${saved.slug}`)
    this.audit?.write({
      actor: context.actor ?? 'admin',
      action: 'capability.update',
      target: saved.slug,
      detail: { id, patch },
      result: 'ok',
    })
    return saved
  }

  /** 按 slug 取（v3 路由与运行时使用）。 */
  bySlug(slug: string): CapabilityRow | null {
    const row = this.db.prepare('SELECT * FROM biz_capability WHERE slug = ?').get(slug)
    return row === undefined ? null : mapRow(row)
  }

  /** 按 id 取。 */
  byId(id: number): CapabilityRow | null {
    const row = this.db.prepare('SELECT * FROM biz_capability WHERE id = ?').get(id)
    return row === undefined ? null : mapRow(row)
  }

  /** 分页列出（enabled / 关键字过滤）。 */
  list(filter: CapabilityFilter = {}): Page<CapabilityRow> {
    const page = filter.page ?? 1
    const pageSize = filter.pageSize ?? DEFAULT_PAGE_SIZE
    if (!Number.isSafeInteger(page) || page < 1) throw new InvalidRequestError('page must be a positive integer')
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      throw new InvalidRequestError(`pageSize must be an integer in 1..${MAX_PAGE_SIZE}`)
    }
    const conditions: string[] = []
    const params: Array<string | number> = []
    if (filter.enabled !== undefined) {
      conditions.push('enabled = ?')
      params.push(filter.enabled ? 1 : 0)
    }
    if (filter.keyword !== undefined && filter.keyword.trim() !== '') {
      conditions.push('(name LIKE ? OR slug LIKE ? OR route LIKE ?)')
      const like = `%${filter.keyword.trim()}%`
      params.push(like, like, like)
    }
    const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS n FROM biz_capability${where}`).get(...params) as
      | { n?: unknown }
      | undefined
    const total = Number(totalRow?.n ?? 0)
    const rows = this.db
      .prepare(`SELECT * FROM biz_capability${where} ORDER BY slug LIMIT ? OFFSET ?`)
      .all(...params, pageSize, (page - 1) * pageSize) as unknown as Array<Record<string, unknown>>
    return { items: rows.map(mapRow), total, page, pageSize }
  }

  /**
   * 发布一个能力版本：写版本历史并更新 current_version。
   * 版本号由使用者填写；同一能力内重复 → 400。
   */
  publishVersion(input: PublishCapabilityVersionInput, context: MutationContext = {}): CapabilityVersionRow {
    const capability = this.byId(input.capabilityId)
    if (capability === null) {
      throw new CapabilityNotFoundError(`capability ${input.capabilityId} does not exist`, { id: input.capabilityId })
    }
    const version = assertThreePartVersion(input.version, 'version')
    const artifactVersion = input.artifactVersion === undefined || input.artifactVersion === null
      ? null
      : assertThreePartVersion(input.artifactVersion, 'artifactVersion')
    const promptVersion = input.promptVersion === undefined || input.promptVersion === null
      ? null
      : assertThreePartVersion(input.promptVersion, 'promptVersion')
    if (this.findVersion(input.capabilityId, version) !== null) {
      throw new InvalidRequestError(`version "${version}" already exists for capability "${capability.slug}"`)
    }
    const now = this.now()
    const actor = context.actor ?? input.createdBy ?? 'admin'
    this.db.exec('BEGIN')
    try {
      this.db
        .prepare(
          `INSERT INTO biz_capability_version
             (capability_id, version, artifact_version, prompt_version, note, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(input.capabilityId, version, artifactVersion, promptVersion, input.note ?? null, input.createdBy ?? null, now, now)
      this.db
        .prepare(
          'UPDATE biz_capability SET current_version = ?, version_updated_at = ?, enabled = 1, updated_at = ? WHERE id = ?',
        )
        .run(version, now, now, input.capabilityId)
      if (artifactVersion !== null) {
        this.db
          .prepare('UPDATE biz_capability SET active_artifact_version = ? WHERE id = ?')
          .run(artifactVersion, input.capabilityId)
      }
      if (promptVersion !== null) {
        this.db
          .prepare('UPDATE biz_capability SET active_prompt_version = ? WHERE id = ?')
          .run(promptVersion, input.capabilityId)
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
    const saved = this.findVersion(input.capabilityId, version)
    if (saved === null) throw new Error('capability version vanished after insert')
    this.log(`capability published: ${capability.slug} @ ${version}`)
    this.audit?.write({
      actor,
      action: 'capability.publish',
      target: capability.slug,
      detail: { id: input.capabilityId, version, artifactVersion, promptVersion },
      result: 'ok',
    })
    return saved
  }

  /**
   * 把某个历史版本重新设为生效版本：更新 current_version，并把该版本引用的
   * 制品/提示词版本写为生效指针（该版本未引用制品/模板时保留原指针）。
   */
  activateVersion(capabilityId: number, version: string, context: MutationContext = {}): CapabilityVersionRow {
    const capability = this.byId(capabilityId)
    if (capability === null) {
      throw new CapabilityNotFoundError(`capability ${capabilityId} does not exist`, { id: capabilityId })
    }
    const target = this.findVersion(capabilityId, version)
    if (target === null) {
      throw new InvalidRequestError(`version "${version}" does not exist for capability "${capability.slug}"`)
    }
    const now = this.now()
    this.db.exec('BEGIN')
    try {
      this.db
        .prepare('UPDATE biz_capability SET current_version = ?, version_updated_at = ?, enabled = 1, updated_at = ? WHERE id = ?')
        .run(version, now, now, capabilityId)
      if (target.artifact_version !== null) {
        this.db
          .prepare('UPDATE biz_capability SET active_artifact_version = ? WHERE id = ?')
          .run(target.artifact_version, capabilityId)
      }
      if (target.prompt_version !== null) {
        this.db
          .prepare('UPDATE biz_capability SET active_prompt_version = ? WHERE id = ?')
          .run(target.prompt_version, capabilityId)
      }
      this.db.prepare('UPDATE biz_capability_version SET updated_at = ? WHERE id = ?').run(now, target.id)
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 回滚失败不掩盖原始错误。
      }
      throw error
    }
    const saved = this.findVersion(capabilityId, version)
    if (saved === null) throw new Error('capability version vanished after activate')
    this.log(`capability activated: ${capability.slug} @ ${version}`)
    this.audit?.write({
      actor: context.actor ?? 'admin',
      action: 'capability.activate',
      target: capability.slug,
      detail: { id: capabilityId, version, artifactVersion: target.artifact_version, promptVersion: target.prompt_version },
      result: 'ok',
    })
    return saved
  }

  /** 版本历史（从新到旧）。 */
  versions(capabilityId: number): CapabilityVersionRow[] {
    const rows = this.db
      .prepare('SELECT * FROM biz_capability_version WHERE capability_id = ? ORDER BY id DESC')
      .all(capabilityId) as unknown as Array<Record<string, unknown>>
    return rows.map(mapVersionRow)
  }

  /** 按能力 + 版本取版本历史。 */
  findVersion(capabilityId: number, version: string): CapabilityVersionRow | null {
    const row = this.db
      .prepare('SELECT * FROM biz_capability_version WHERE capability_id = ? AND version = ?')
      .get(capabilityId, version)
    return row === undefined ? null : mapVersionRow(row)
  }

  /** 物理删除能力及其制品、模板、版本与分配记录（不可恢复）。 */
  delete(id: number, context: MutationContext = {}): void {
    const existing = this.byId(id)
    if (existing === null) throw new CapabilityNotFoundError(`capability ${id} does not exist`, { id })
    this.db.exec('BEGIN')
    try {
      this.db.prepare('DELETE FROM biz_artifact WHERE capability_id = ?').run(id)
      this.db.prepare('DELETE FROM biz_prompt WHERE capability_id = ?').run(id)
      this.db.prepare('DELETE FROM biz_capability_version WHERE capability_id = ?').run(id)
      this.db.prepare('DELETE FROM biz_capability_grant WHERE capability_id = ?').run(id)
      this.db.prepare('DELETE FROM biz_capability WHERE id = ?').run(id)
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 回滚失败不掩盖原始错误。
      }
      throw error
    }
    this.log(`capability deleted: ${existing.slug}`)
    this.audit?.write({
      actor: context.actor ?? 'admin',
      action: 'capability.delete',
      target: existing.slug,
      detail: { id, slug: existing.slug },
      result: 'ok',
    })
  }

  /** 停用（不物理删除）。 */
  disable(id: number, context: MutationContext = {}): void {
    const existing = this.byId(id)
    if (existing === null) throw new CapabilityNotFoundError(`capability ${id} does not exist`, { id })
    this.db.prepare('UPDATE biz_capability SET enabled = 0, updated_at = ? WHERE id = ?').run(this.now(), id)
    this.log(`capability disabled: ${existing.slug}`)
    this.audit?.write({
      actor: context.actor ?? 'admin',
      action: 'capability.disable',
      target: existing.slug,
      detail: { id },
      result: 'ok',
    })
  }

  private byRoute(route: string): CapabilityRow | null {
    const row = this.db.prepare('SELECT * FROM biz_capability WHERE route = ?').get(route)
    return row === undefined ? null : mapRow(row)
  }
}
