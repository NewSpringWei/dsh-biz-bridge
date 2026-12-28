/**
 * 提示词模板（通用 Skill 协议）。
 *
 * - 一个模板版本 = 一份 `SKILL.md`（YAML frontmatter + Markdown 正文，与 SkillRepository 的
 *   通用 Skill 协议一致）+ 一份 bridge 私有运行期模板 `user_template`。
 * - `SKILL.md` 原文按字节保存；运行时系统指令取 frontmatter 之后的正文（trim），正文不参与
 *   `{{var}}` 替换，示例/说明中的占位符保持字面量。
 * - 版本号由使用者填写三段式（0..999），系统只校验格式与唯一性，不比较大小、不自动递增。
 * - 三态：草稿（published=0，可编辑）、已发布（published=1，内容冻结）、生效
 *   （biz_capability.active_prompt_version 指针，只能指向已发布版本）。
 *   允许同一能力多个已发布版本共存，便于历史能力版本回切。
 * - `user_template` 渲染器只做 `{{name}}` / `{{a.b}}` 单次替换，缺失变量为空串；
 *   替换结果里再次出现的占位符不会二次展开。
 */

import type { DbConnection } from '../core/db.ts'
import { nowIso } from '../core/db.ts'
import { createHash } from 'node:crypto'
import { CapabilityNotFoundError, InvalidRequestError } from '../shared/errors.ts'
import type { AuditLog } from './audit.ts'
import {
  SKILL_NAME_MAX_LENGTH,
  SKILL_NAME_PATTERN,
  parseSkillDocument,
  summarizeSkillDocument,
} from '../shared/skill-doc.ts'
import { assertThreePartVersion } from './version.ts'

/** 提示词版本行（`biz_prompt`）。旧版自定义列（system_policy 等）已停用，不再读取/写入。 */
export interface PromptRow {
  id: number
  capability_id: number
  version: string
  /** SKILL.md 原文（frontmatter + Markdown 正文）。 */
  skill_md: string
  /** 从 SKILL.md 解析出的 name/description（仅展示；内容无效时为 ''）。 */
  skill_name: string
  skill_description: string
  /** bridge 私有运行期用户模板（支持 {{var}}）。 */
  user_template: string
  published: boolean
  created_by: string | null
  created_at: string
  updated_at: string
  /** 来源类型；本地创建为空串，来自技能仓库为 'skill-repository'。 */
  source_kind: string
  source_name: string
  /** 远程发布版本号（整数）；本地创建为 0。 */
  source_version: number
  /** 远程归档摘要（sha512）。 */
  source_sha512: string
  /** 远程发布时间（ISO）。 */
  source_updated_at: string
  /** 导入到 bridge 的时间（ISO）。 */
  source_synced_at: string
  /** 导入时 SKILL.md 的 sha256；本地编辑不更新，用于识别导入后是否改过。 */
  source_content_hash: string
  /** 导入后 SKILL.md 是否已被本地修改。 */
  source_modified: boolean
}

export interface PromptSourceInput {
  kind: 'skill-repository'
  name: string
  version: number
  sha512: string
  updatedAt: string
}

export interface SavePromptInput {
  version: string
  skillMd: string
  userTemplate?: string
  createdBy?: string | null
  /** 从技能仓库导入时传入来源；本地保存不传。 */
  source?: PromptSourceInput
}

export interface UpdatePromptInput {
  skillMd: string
  userTemplate?: string
}

export interface PromptTemplateOptions {
  audit?: AuditLog
  log?: (message: string) => void
  now?: () => string
}

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function normalizePromptSource(source: PromptSourceInput | undefined): PromptSourceInput | null {
  if (source === undefined) return null
  if (source.kind !== 'skill-repository') {
    throw new InvalidRequestError(`unsupported prompt source kind "${String(source.kind)}"`)
  }
  if (typeof source.name !== 'string' || source.name.length > SKILL_NAME_MAX_LENGTH || !SKILL_NAME_PATTERN.test(source.name)) {
    throw new InvalidRequestError('prompt source name is invalid')
  }
  if (!Number.isSafeInteger(source.version) || source.version < 1) {
    throw new InvalidRequestError('prompt source version must be a positive integer')
  }
  if (typeof source.sha512 !== 'string' || !/^[0-9a-f]{128}$/.test(source.sha512)) {
    throw new InvalidRequestError('prompt source sha512 is invalid')
  }
  if (typeof source.updatedAt !== 'string' || source.updatedAt.trim() === '') {
    throw new InvalidRequestError('prompt source updatedAt is required')
  }
  return source
}

function mapRow(row: Record<string, unknown>): PromptRow {
  const optional = (value: unknown): string => (value === null || value === undefined ? '' : String(value))
  const skillMd = optional(row.skill_md)
  const summary = summarizeSkillDocument(skillMd)
  const sourceContentHash = optional(row.source_content_hash)
  return {
    id: Number(row.id),
    capability_id: Number(row.capability_id),
    version: String(row.version),
    skill_md: skillMd,
    skill_name: summary.name,
    skill_description: summary.description,
    user_template: optional(row.user_template),
    published: Number(row.published) !== 0,
    created_by: row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
    created_at: String(row.created_at),
    updated_at: optional(row.updated_at) || String(row.created_at),
    source_kind: optional(row.source_kind),
    source_name: optional(row.source_name),
    source_version: Number(row.source_version ?? 0),
    source_sha512: optional(row.source_sha512),
    source_updated_at: optional(row.source_updated_at),
    source_synced_at: optional(row.source_synced_at),
    source_content_hash: sourceContentHash,
    source_modified: sourceContentHash !== '' && sha256Hex(skillMd) !== sourceContentHash,
  }
}

function lookupPath(variables: Record<string, unknown>, path: string): unknown {
  let current: unknown = variables
  for (const part of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function stringifyVariable(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

/** 提示词模板存储。 */
export class PromptTemplate {
  private readonly db: DbConnection
  private readonly audit: AuditLog | undefined
  private readonly log: (message: string) => void
  private readonly now: () => string

  constructor(db: DbConnection, options: PromptTemplateOptions = {}) {
    this.db = db
    this.audit = options.audit
    this.log = options.log ?? (() => {})
    this.now = options.now ?? nowIso
  }

  /** 存一版新模板；版本号由使用者填写，同能力重复 → 400；SKILL.md 不合法 → 400。 */
  save(capabilityId: number, input: SavePromptInput, actor = 'admin'): PromptRow {
    if (this.findCapability(capabilityId) === null) {
      throw new CapabilityNotFoundError(`capability ${capabilityId} does not exist`)
    }
    const version = assertThreePartVersion(input.version)
    if (this.findVersion(capabilityId, version) !== null) {
      throw new InvalidRequestError(`prompt version "${version}" already exists for capability ${capabilityId}`)
    }
    parseSkillDocument(input.skillMd)
    const now = this.now()
    const source = normalizePromptSource(input.source)
    const sourceContentHash = source === null ? '' : sha256Hex(input.skillMd)
    const row = this.db
      .prepare(
        `INSERT INTO biz_prompt
           (capability_id, version, skill_md, user_template, published, created_by, created_at, updated_at,
            source_kind, source_name, source_version, source_sha512, source_updated_at, source_synced_at, source_content_hash)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        capabilityId,
        version,
        input.skillMd,
        input.userTemplate ?? '',
        input.createdBy ?? null,
        now,
        now,
        source?.kind ?? '',
        source?.name ?? '',
        source?.version ?? 0,
        source?.sha512 ?? '',
        source?.updatedAt ?? '',
        source === null ? '' : now,
        sourceContentHash,
      )
    const saved = this.findVersion(capabilityId, version)
    if (saved === null) throw new Error('prompt version vanished after insert')
    this.log(`prompt saved: capability ${capabilityId} v${version}`)
    this.audit?.write({
      actor,
      action: source === null ? 'prompt.save' : 'prompt.import',
      target: `capability:${capabilityId}`,
      detail: source === null
        ? { id: Number(row.lastInsertRowid), version }
        : {
            id: Number(row.lastInsertRowid),
            version,
            source_kind: source.kind,
            source_name: source.name,
            source_version: source.version,
            source_sha512_prefix: source.sha512.slice(0, 16),
          },
      result: 'ok',
    })
    return saved
  }

  /** 覆盖草稿内容（不新增版本、不改发布态）；已发布版本冻结 → 400。 */
  update(capabilityId: number, version: string, input: UpdatePromptInput, actor = 'admin'): PromptRow {
    if (this.findCapability(capabilityId) === null) {
      throw new CapabilityNotFoundError(`capability ${capabilityId} does not exist`)
    }
    const target = this.findVersion(capabilityId, version)
    if (target === null) {
      throw new InvalidRequestError(`prompt version "${version}" does not exist for capability ${capabilityId}`)
    }
    if (target.published) {
      throw new InvalidRequestError(`prompt version "${version}" is published; save a new draft instead`)
    }
    parseSkillDocument(input.skillMd)
    this.db
      .prepare(
        `UPDATE biz_prompt
            SET skill_md = ?, user_template = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        input.skillMd,
        input.userTemplate ?? '',
        this.now(),
        target.id,
      )
    const saved = this.findVersion(capabilityId, version)
    if (saved === null) throw new Error('prompt version vanished after update')
    this.log(`prompt updated: capability ${capabilityId} v${version}`)
    this.audit?.write({
      actor,
      action: 'prompt.update',
      target: `capability:${capabilityId}`,
      detail: { version },
      result: 'ok',
    })
    return saved
  }

  /** 发布某版本：草稿转为已发布（内容冻结）。多个版本可同时处于发布态。 */
  publish(capabilityId: number, version: string, actor = 'admin'): PromptRow {
    const target = this.findVersion(capabilityId, version)
    if (target === null) {
      throw new InvalidRequestError(`prompt version "${version}" does not exist for capability ${capabilityId}`)
    }
    this.db.prepare('UPDATE biz_prompt SET published = 1 WHERE id = ?').run(target.id)
    this.log(`prompt published: capability ${capabilityId} v${version}`)
    this.audit?.write({
      actor,
      action: 'prompt.publish',
      target: `capability:${capabilityId}`,
      detail: { version },
      result: 'ok',
    })
    const saved = this.findVersion(capabilityId, version)
    if (saved === null) throw new InvalidRequestError(`prompt "${version}" vanished after publish`)
    return saved
  }

  /** 由操作者手动选择生效版本（写 biz_capability.active_prompt_version）；只能激活已发布版本。 */
  activate(capabilityId: number, version: string, actor = 'admin'): PromptRow {
    if (this.findCapability(capabilityId) === null) {
      throw new CapabilityNotFoundError(`capability ${capabilityId} does not exist`)
    }
    const target = this.findVersion(capabilityId, version)
    if (target === null) {
      throw new InvalidRequestError(`prompt version "${version}" does not exist for capability ${capabilityId}`)
    }
    if (!target.published) {
      throw new InvalidRequestError(`prompt version "${version}" is not published; publish it first`)
    }
    this.db
      .prepare('UPDATE biz_capability SET active_prompt_version = ?, updated_at = ? WHERE id = ?')
      .run(version, this.now(), capabilityId)
    this.log(`prompt activated: capability ${capabilityId} v${version}`)
    this.audit?.write({
      actor,
      action: 'prompt.activate',
      target: `capability:${capabilityId}`,
      detail: { version },
      result: 'ok',
    })
    return target
  }

  /** 按能力当前生效指针取模板（active_prompt_version）。 */
  resolveActive(capabilityId: number): PromptRow | null {
    const row = this.db
      .prepare(
        `SELECT p.* FROM biz_prompt p
           JOIN biz_capability c ON c.id = p.capability_id
          WHERE p.capability_id = ? AND p.version = c.active_prompt_version`,
      )
      .get(capabilityId)
    return row === undefined ? null : mapRow(row)
  }

  /**
   * 运行时取模板：生效指针 → 能力当前版本引用 → 最新已发布版本。
   * 指针或引用指向草稿（未发布）时视为未命中并继续回落，全部未命中返回 null。
   */
  resolveEffective(
    capabilityId: number,
    activeVersion: string | null,
    currentVersion: string | null,
  ): PromptRow | null {
    for (const version of [activeVersion, currentVersion]) {
      if (version === null || version === '') continue
      const row = this.findVersion(capabilityId, version)
      if (row !== null && row.published) return row
    }
    return this.resolvePublished(capabilityId)
  }

  /** 当前发布版本（多个已发布时取最新）；没有返回 null。 */
  resolvePublished(capabilityId: number): PromptRow | null {
    const row = this.db
      .prepare('SELECT * FROM biz_prompt WHERE capability_id = ? AND published = 1 ORDER BY id DESC LIMIT 1')
      .get(capabilityId)
    return row === undefined ? null : mapRow(row)
  }

  /** 某能力的版本列表（从新到旧）。 */
  list(capabilityId: number): PromptRow[] {
    const rows = this.db
      .prepare('SELECT * FROM biz_prompt WHERE capability_id = ? ORDER BY id DESC')
      .all(capabilityId) as unknown as Array<Record<string, unknown>>
    return rows.map(mapRow)
  }

  /** 按能力 + 版本取。 */
  findVersion(capabilityId: number, version: string): PromptRow | null {
    const row = this.db
      .prepare('SELECT * FROM biz_prompt WHERE capability_id = ? AND version = ?')
      .get(capabilityId, version)
    return row === undefined ? null : mapRow(row)
  }

  /**
   * 渲染 `user_template`：`{{var}}` 就地替换；缺失变量为空串。
   * 只做单次替换，替换结果里再次出现的 `{{...}}` 不会被二次展开（防注入递归）。
   * `SKILL.md` 正文不经过这里。
   */
  render(row: PromptRow, variables: Record<string, unknown>): string {
    return row.user_template.replace(PLACEHOLDER_RE, (_match, name: string) =>
      stringifyVariable(lookupPath(variables, name)))
  }

  /** 运行时系统指令：SKILL.md 正文（frontmatter 之后），逐字保留、不做变量替换。 */
  systemText(row: PromptRow): string {
    return parseSkillDocument(row.skill_md).body.trim()
  }

  private findCapability(capabilityId: number): { id: number } | null {
    const row = this.db.prepare('SELECT id FROM biz_capability WHERE id = ?').get(capabilityId)
    return row === undefined ? null : { id: Number(row.id) }
  }
}
