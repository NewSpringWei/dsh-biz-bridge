/**
 * 提示词模板（P4 §3.4，v3 重构为 skill 式提示词工程）。
 *
 * - 版本号由使用者填写三段式（0..999），系统只校验格式与唯一性，不比较大小、不自动递增。
 * - 提示词分块：description / when_to_use / examples / output_contract 是 skill 式说明，
 *   system_policy 是硬约束，user_template 用 `{{var}}` 变量渲染业务数据。
 * - 三态：草稿（published=0，可编辑）、已发布（published=1，内容冻结）、生效
 *   （biz_capability.active_prompt_version 指针，只能指向已发布版本）。
 *   允许同一能力多个已发布版本共存，便于历史能力版本回切。
 * - 渲染器自实现：只做 `{{name}}` / `{{a.b}}` 替换，缺失变量为空串；
 *   单次替换，替换结果里再次出现的占位符不会二次展开（防注入递归）。
 */

import type { DbConnection } from '../core/db.ts'
import { nowIso } from '../core/db.ts'
import { CapabilityNotFoundError, InvalidRequestError } from '../shared/errors.ts'
import type { AuditLog } from './audit.ts'
import { assertThreePartVersion } from './version.ts'

/** 提示词版本行（`biz_prompt`）。 */
export interface PromptRow {
  id: number
  capability_id: number
  version: string
  system_policy: string
  user_template: string
  description: string
  when_to_use: string
  examples: string
  output_contract: string
  published: boolean
  created_by: string | null
  created_at: string
  /** 最近一次编辑时间；旧数据回退 created_at。 */
  updated_at: string
}

export interface SavePromptInput {
  /** 三段式版本号（必填，由使用者决定）。 */
  version: string
  systemPolicy: string
  userTemplate: string
  description?: string
  whenToUse?: string
  examples?: string
  outputContract?: string
  createdBy?: string | null
}

export interface PromptTemplateOptions {
  audit?: AuditLog
  log?: (message: string) => void
  now?: () => string
}

/** `{{ name }}` / `{{ a.b }}`；name 允许字母数字、下划线、点、连字符。 */
const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g

function mapRow(row: Record<string, unknown>): PromptRow {
  const optional = (value: unknown): string => (value === null || value === undefined ? '' : String(value))
  return {
    id: Number(row.id),
    capability_id: Number(row.capability_id),
    version: String(row.version),
    system_policy: String(row.system_policy ?? ''),
    user_template: String(row.user_template ?? ''),
    description: optional(row.description),
    when_to_use: optional(row.when_to_use),
    examples: optional(row.examples),
    output_contract: optional(row.output_contract),
    published: Number(row.published) !== 0,
    created_by: row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
    created_at: String(row.created_at),
    updated_at: optional(row.updated_at) || String(row.created_at),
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

  /** 存一版新模板；版本号由使用者填写，同能力重复 → 400。 */
  save(capabilityId: number, input: SavePromptInput, actor = 'admin'): PromptRow {
    if (this.findCapability(capabilityId) === null) {
      throw new CapabilityNotFoundError(`capability ${capabilityId} does not exist`)
    }
    const version = assertThreePartVersion(input.version)
    if (this.findVersion(capabilityId, version) !== null) {
      throw new InvalidRequestError(`prompt version "${version}" already exists for capability ${capabilityId}`)
    }
    const row = this.db
      .prepare(
        `INSERT INTO biz_prompt
           (capability_id, version, system_policy, user_template, description, when_to_use, examples, output_contract, published, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        capabilityId,
        version,
        input.systemPolicy,
        input.userTemplate,
        input.description ?? '',
        input.whenToUse ?? '',
        input.examples ?? '',
        input.outputContract ?? '',
        input.createdBy ?? null,
        this.now(),
        this.now(),
      )
    const saved = this.findVersion(capabilityId, version)
    if (saved === null) throw new Error('prompt version vanished after insert')
    this.log(`prompt saved: capability ${capabilityId} v${version}`)
    this.audit?.write({
      actor,
      action: 'prompt.save',
      target: `capability:${capabilityId}`,
      detail: { id: Number(row.lastInsertRowid), version },
      result: 'ok',
    })
    return saved
  }

  /** 覆盖草稿内容（不新增版本、不改发布态）；已发布版本冻结 → 400。 */
  update(capabilityId: number, version: string, input: Omit<SavePromptInput, 'version'>, actor = 'admin'): PromptRow {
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
    this.db
      .prepare(
        `UPDATE biz_prompt
            SET system_policy = ?, user_template = ?, description = ?, when_to_use = ?, examples = ?, output_contract = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        input.systemPolicy,
        input.userTemplate,
        input.description ?? '',
        input.whenToUse ?? '',
        input.examples ?? '',
        input.outputContract ?? '',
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
   * 渲染 `userTemplate`：`{{var}}` 就地替换；缺失变量为空串。
   * 只做单次替换，替换结果里再次出现的 `{{...}}` 不会被二次展开（防注入递归）。
   */
  render(row: PromptRow, variables: Record<string, unknown>): string {
    return row.user_template.replace(PLACEHOLDER_RE, (_match, name: string) =>
      stringifyVariable(lookupPath(variables, name)))
  }

  /**
   * skill 式系统提示词：description / when_to_use / output_contract / examples + 硬约束。
   * 空块跳过，避免把标题塞进空内容。
   */
  systemText(row: PromptRow): string {
    const blocks: string[] = []
    if (row.description.trim() !== '') blocks.push(`## 能力说明\n${row.description.trim()}`)
    if (row.when_to_use.trim() !== '') blocks.push(`## 适用场景\n${row.when_to_use.trim()}`)
    if (row.output_contract.trim() !== '') blocks.push(`## 输出契约\n${row.output_contract.trim()}`)
    if (row.examples.trim() !== '') blocks.push(`## 示例\n${row.examples.trim()}`)
    if (row.system_policy.trim() !== '') blocks.push(`## 硬约束\n${row.system_policy.trim()}`)
    return blocks.join('\n\n')
  }

  private findCapability(capabilityId: number): { id: number } | null {
    const row = this.db.prepare('SELECT id FROM biz_capability WHERE id = ?').get(capabilityId)
    return row === undefined ? null : { id: Number(row.id) }
  }
}
