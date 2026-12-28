/**
 * 通用 Skill 文档（`SKILL.md`）的解析与校验。
 *
 * 对齐 SkillRepository 的 Skill 协议：YAML frontmatter（至少 `name` / `description`）
 * 加 Markdown 正文。bridge 将整个 `SKILL.md` 原样保存为提示词模板的静态系统指令；
 * 运行时只取 frontmatter 之后的正文，正文中的 `{{...}}` 保持字面量、不参与运行期变量替换
 * （运行期模板由 `user_template` 单独保存与渲染）。
 */

import { JSON_SCHEMA, load } from 'js-yaml'
import { InvalidRequestError } from './errors.ts'

export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const SKILL_NAME_MAX_LENGTH = 64
export const SKILL_DESCRIPTION_MAX_CODE_POINTS = 1024
export const SKILL_COMPATIBILITY_MAX_LENGTH = 500
export const SKILL_MD_MAX_BYTES = 512 * 1024

/** 解析后的 SKILL.md（与 SkillRepository 的字段约束一致）。 */
export interface ParsedSkillDocument {
  readonly name: string
  readonly description: string
  /** frontmatter 之后的 Markdown 原文。 */
  readonly body: string
  /** frontmatter 的完整映射（保留未知字段）。 */
  readonly metadata: Record<string, unknown>
}

function invalid(message: string): InvalidRequestError {
  return new InvalidRequestError(`invalid SKILL.md: ${message}`)
}

function isPlainMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function codePointLength(value: string): number {
  return [...value].length
}

/** 拆分 YAML frontmatter 与正文；只认文件开头的 `---` 行与后续独立 `---` 行。 */
function splitFrontmatter(raw: string): { frontmatterRaw: string; body: string } | null {
  const opening = /^---(?:\r?\n)/.exec(raw)
  if (opening === null) return null
  const lines = /^---[ \t]*(?:\r?\n|$)/gm
  lines.lastIndex = opening[0].length
  const closing = lines.exec(raw)
  if (closing === null) return null
  return {
    frontmatterRaw: raw.slice(opening[0].length, closing.index),
    body: raw.slice(closing.index + closing[0].length),
  }
}

/**
 * 解析并校验一份 SKILL.md。
 *
 * 规则与 SkillRepository 的 `parseSkillMd` 对齐：必须以 frontmatter 开头、YAML 为映射、
 * `name` 合法、`description` 非空且不超过 1024 码点、总字节数不超过 512 KiB；可选字段
 * `license` / `compatibility` / `allowed-tools` 必须是字符串，`metadata` 必须是字符串映射。
 * 失败抛 `InvalidRequestError`（不截断、不静默丢内容）。
 */
export function parseSkillDocument(raw: unknown): ParsedSkillDocument {
  if (typeof raw !== 'string') throw invalid('content must be a string')
  if (Buffer.byteLength(raw, 'utf8') > SKILL_MD_MAX_BYTES) {
    throw invalid(`content must not exceed ${SKILL_MD_MAX_BYTES} bytes (512 KiB)`)
  }
  const parts = splitFrontmatter(raw)
  if (parts === null) {
    throw invalid('content must start with a YAML frontmatter block delimited by --- lines')
  }
  let parsed: unknown
  try {
    parsed = load(parts.frontmatterRaw, { schema: JSON_SCHEMA })
  } catch (error: unknown) {
    throw invalid(`frontmatter is not valid YAML: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isPlainMapping(parsed)) throw invalid('frontmatter must be a YAML mapping')

  const name = parsed.name
  if (typeof name !== 'string' || name.length === 0) {
    throw invalid('frontmatter.name must be a non-empty string')
  }
  if (name.length > SKILL_NAME_MAX_LENGTH || !SKILL_NAME_PATTERN.test(name)) {
    throw invalid(`frontmatter.name must match ${SKILL_NAME_PATTERN.source} and be at most ${SKILL_NAME_MAX_LENGTH} characters`)
  }

  const description = parsed.description
  if (typeof description !== 'string' || description.trim().length === 0) {
    throw invalid('frontmatter.description must be a non-empty string')
  }
  if (codePointLength(description) > SKILL_DESCRIPTION_MAX_CODE_POINTS) {
    throw invalid(`frontmatter.description must be at most ${SKILL_DESCRIPTION_MAX_CODE_POINTS} Unicode code points`)
  }

  for (const field of ['license', 'compatibility', 'allowed-tools'] as const) {
    if (!(field in parsed)) continue
    const value = parsed[field]
    if (typeof value !== 'string') throw invalid(`frontmatter.${field} must be a string`)
    if (field === 'compatibility' && codePointLength(value) > SKILL_COMPATIBILITY_MAX_LENGTH) {
      throw invalid(`frontmatter.compatibility must be at most ${SKILL_COMPATIBILITY_MAX_LENGTH} characters`)
    }
  }
  if ('metadata' in parsed) {
    const metadata = parsed.metadata
    const valid = isPlainMapping(metadata) && Object.entries(metadata).every(([, value]) => typeof value === 'string')
    if (!valid) throw invalid('frontmatter.metadata must be a mapping of strings to strings')
  }

  return { name, description, body: parts.body, metadata: parsed }
}

/** 列表/日志展示用摘要：内容无效时返回空串，不抛出。 */
export function summarizeSkillDocument(raw: string): { name: string; description: string } {
  try {
    const doc = parseSkillDocument(raw)
    return { name: doc.name, description: doc.description }
  } catch {
    return { name: '', description: '' }
  }
}

/** 新建能力时的默认 SKILL.md：slug 可能不符合 Skill 名规则，先规范化；内容用 JSON 字符串标量避免 YAML 歧义。 */
export function buildDefaultSkillDocument(input: { slug: string; name?: string; description?: string }): string {
  const normalized = input.slug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, SKILL_NAME_MAX_LENGTH)
    .replace(/^-+|-+$/g, '')
  const name = normalized === '' ? 'capability' : normalized
  const rawDescription = input.description?.trim() || input.name?.trim() || input.slug
  const description = codePointLength(rawDescription) > SKILL_DESCRIPTION_MAX_CODE_POINTS
    ? [...rawDescription].slice(0, SKILL_DESCRIPTION_MAX_CODE_POINTS).join('')
    : rawDescription
  const heading = input.name?.trim() || input.slug
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description || 'capability')}\n---\n\n# ${heading}\n`
}
