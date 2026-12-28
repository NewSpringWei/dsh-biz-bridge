/**
 * 技能仓库连接配置的管理台覆盖值（key-value 落 `biz_setting`，schema v11）。
 *
 * - profile 的 `biz.skillRepository` 是部署默认值；本表存在覆盖时优先（source = database）。
 * - `base_url` 允许为空串：表示显式停用远程导入（区别于“无覆盖 → 回退 profile”）。
 * - 只有管理员通过管理 API 写入；写入前按共享规则校验/归一化，不接受前端传入任意地址绕过校验。
 * - `reset` 清空覆盖，回退 profile 默认配置；所有写入/清除记审计。
 */

import type { DbConnection } from '../core/db.ts'
import { nowIso } from '../core/db.ts'
import { InvalidRequestError } from '../shared/errors.ts'
import {
  SKILL_REPOSITORY_TIMEOUT_MS,
  isValidSkillRepositoryTimeoutMs,
  normalizeSkillRepositoryBaseUrl,
} from '../shared/skill-repository-config.ts'
import type { AuditLog } from './audit.ts'

export interface SkillRepositoryStoredConfig {
  baseUrl: string
  timeoutMs: number
}

export interface SkillRepositorySettingsOptions {
  audit?: AuditLog
  now?: () => string
}

const KEY_BASE_URL = 'skill_repository.base_url'
const KEY_TIMEOUT_MS = 'skill_repository.timeout_ms'

export class SkillRepositorySettingsStore {
  private readonly db: DbConnection
  private readonly audit: AuditLog | undefined
  private readonly now: () => string

  constructor(db: DbConnection, options: SkillRepositorySettingsOptions = {}) {
    this.db = db
    this.audit = options.audit
    this.now = options.now ?? nowIso
  }

  /** 无覆盖返回 null（使用 profile 默认）；覆盖里的 baseUrl 可以为空串（显式停用）。 */
  get(): SkillRepositoryStoredConfig | null {
    const rows = this.db
      .prepare('SELECT key, value FROM biz_setting WHERE key IN (?, ?)')
      .all(KEY_BASE_URL, KEY_TIMEOUT_MS) as unknown as Array<{ key: unknown; value: unknown }>
    const values = new Map(rows.map((row) => [String(row.key), String(row.value ?? '')]))
    if (!values.has(KEY_BASE_URL)) return null
    let baseUrl: string
    try {
      baseUrl = normalizeSkillRepositoryBaseUrl(values.get(KEY_BASE_URL) ?? '')
    } catch (error) {
      throw new InvalidRequestError(
        `stored skill repository base url is invalid: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const timeoutRaw = Number(values.get(KEY_TIMEOUT_MS) ?? '')
    const timeoutMs = isValidSkillRepositoryTimeoutMs(timeoutRaw)
      ? timeoutRaw
      : SKILL_REPOSITORY_TIMEOUT_MS.default
    return { baseUrl, timeoutMs }
  }

  /** 写入覆盖（baseUrl 归一化后保存；空串 = 显式停用）。 */
  set(input: { baseUrl: string; timeoutMs?: number }, actor = 'admin'): SkillRepositoryStoredConfig {
    let baseUrl: string
    try {
      baseUrl = normalizeSkillRepositoryBaseUrl(input.baseUrl)
    } catch (error) {
      throw new InvalidRequestError(
        `skill repository baseUrl ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const timeoutMs = input.timeoutMs ?? SKILL_REPOSITORY_TIMEOUT_MS.default
    if (!isValidSkillRepositoryTimeoutMs(timeoutMs)) {
      throw new InvalidRequestError(
        `skill repository timeoutMs must be an integer between ${SKILL_REPOSITORY_TIMEOUT_MS.min} and ${SKILL_REPOSITORY_TIMEOUT_MS.max}`,
      )
    }
    const now = this.now()
    const upsert = this.db.prepare(
      `INSERT INTO biz_setting (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    upsert.run(KEY_BASE_URL, baseUrl, now)
    upsert.run(KEY_TIMEOUT_MS, String(timeoutMs), now)
    this.audit?.write({
      actor,
      action: 'skillRepository.config.saved',
      target: 'skill-repository',
      detail: { baseUrl: baseUrl === '' ? '(disabled)' : baseUrl, timeoutMs },
      result: 'ok',
    })
    return { baseUrl, timeoutMs }
  }

  /** 清除管理台覆盖，回退 profile 配置。 */
  clear(actor = 'admin'): void {
    this.db.prepare('DELETE FROM biz_setting WHERE key IN (?, ?)').run(KEY_BASE_URL, KEY_TIMEOUT_MS)
    this.audit?.write({
      actor,
      action: 'skillRepository.config.cleared',
      target: 'skill-repository',
      detail: {},
      result: 'ok',
    })
  }
}
