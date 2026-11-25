/**
 * P4 提示词模板（exec-capability-core.md §3.4）。
 *
 * - 版本只增不删：`save` 自动生成下一个版本号（`1`、`2`、…），发布态由
 *   `biz_prompt.published` 表达，同一能力至多一行 published=1。
 * - 渲染器自实现（不引模板引擎）：只做 `{{name}}` / `{{a.b}}` 变量替换，
 *   未提供的变量替换为空串——模板里不允许出现可执行表达式。
 * - `systemPolicy` 后续由 systemPrompt.section 注入，`userTemplate` 渲染后
 *   作为 user content（§5 接法）。
 */

import type { DbConnection } from '../core/db.ts'
import { nowIso } from '../core/db.ts'
import { CapabilityNotFoundError, InvalidRequestError } from '../shared/errors.ts'
import type { AuditLog } from './audit.ts'

/** 提示词版本行（`biz_prompt`）。 */
export interface PromptRow {
  id: number
  capability_id: number
  version: string
  system_policy: string
  user_template: string
  published: boolean
  created_by: string | null
  created_at: string
}

export interface SavePromptInput {
  systemPolicy: string
  userTemplate: string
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
  return {
    id: Number(row.id),
    capability_id: Number(row.capability_id),
    version: String(row.version),
    system_policy: String(row.system_policy ?? ''),
    user_template: String(row.user_template ?? ''),
    published: Number(row.published) !== 0,
    created_by: row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
    created_at: String(row.created_at),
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

  /** 存一版新模板（版本号自动 +1），返回该行。 */
  save(capabilityId: number, input: SavePromptInput, actor = 'admin'): PromptRow {
    if (this.findCapability(capabilityId) === null) {
      throw new CapabilityNotFoundError(`capability ${capabilityId} does not exist`)
    }
    const version = String(this.nextVersionNumber(capabilityId))
    const row = this.db
      .prepare(
        `INSERT INTO biz_prompt (capability_id, version, system_policy, user_template, published, created_by, created_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(capabilityId, version, input.systemPolicy, input.userTemplate, input.createdBy ?? null, this.now())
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

  /** 发布某版本（同一能力其它版本 published 归零）。 */
  publish(capabilityId: number, version: string, actor = 'admin'): PromptRow {
    const target = this.findVersion(capabilityId, version)
    if (target === null) {
      throw new InvalidRequestError(`prompt version "${version}" does not exist for capability ${capabilityId}`)
    }
    this.db.exec('BEGIN')
    try {
      this.db.prepare('UPDATE biz_prompt SET published = 0 WHERE capability_id = ?').run(capabilityId)
      this.db.prepare('UPDATE biz_prompt SET published = 1 WHERE id = ?').run(target.id)
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 回滚失败不掩盖原始错误。
      }
      throw error
    }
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

  /** 当前发布版本；没有返回 null。 */
  resolvePublished(capabilityId: number): PromptRow | null {
    const row = this.db
      .prepare('SELECT * FROM biz_prompt WHERE capability_id = ? AND published = 1')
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

  private nextVersionNumber(capabilityId: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM biz_prompt WHERE capability_id = ?')
      .get(capabilityId) as { n?: unknown } | undefined
    // 只增不删的语义下 count+1 等价于 max+1；仍以 max 兜底，避免手工插行造成重号。
    const maxRow = this.db
      .prepare('SELECT MAX(CAST(version AS INTEGER)) AS m FROM biz_prompt WHERE capability_id = ?')
      .get(capabilityId) as { m?: unknown } | undefined
    const max = Number(maxRow?.m ?? 0)
    const count = Number(row?.n ?? 0)
    return Math.max(max, count) + 1
  }

  private findCapability(capabilityId: number): { id: number } | null {
    const row = this.db.prepare('SELECT id FROM biz_capability WHERE id = ?').get(capabilityId)
    return row === undefined ? null : { id: Number(row.id) }
  }
}
