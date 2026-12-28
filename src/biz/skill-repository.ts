/**
 * SkillRepository 对外只读 API 客户端（biz 层，只用 Node 内置 fetch）。
 *
 * 契约（V0.3，2026-12-28 实测）：
 *   GET {baseUrl}/skills
 *     → { schemaVersion: 1, name, description, generatedAt, total, data: PublicSkillItem[] }
 *   GET {baseUrl}/skills/{name}
 *     → { schemaVersion: 1, generatedAt, data: PublicSkillItem & { content: string } }
 *
 * - 只服务已启用且有当前发布的 Skill；对外不提供历史版本读取，历史留在 bridge 本地快照。
 * - 远程列表没有搜索/分页；搜索筛选由管理台在已拉取的列表上做。
 * - 响应体上限 2 MiB；请求超时可配置（默认 5s）。失败统一抛 SkillRepositoryUnavailableError（502），
 *   不把上游响应体原文透传给调用方。
 * - baseUrl 由管理员在配置里指定（biz.skillRepository.baseUrl），不接受前端传入任意地址。
 */

import type { SkillRepositoryConfig } from '../config/config.ts'
import {
  InvalidRequestError,
  SkillRepositoryUnavailableError,
} from '../shared/errors.ts'
import {
  SKILL_MD_MAX_BYTES,
  SKILL_NAME_MAX_LENGTH,
  SKILL_NAME_PATTERN,
} from '../shared/skill-doc.ts'

export interface RemoteSkillSummary {
  name: string
  description: string
  /** 远程当前发布快照时间（Unix 毫秒，SkillRepository 原样字段）。 */
  updatedAt: number
  /** 远程发布版本号（从 1 递增的整数；不是 bridge 的三段式本地版本）。 */
  version: number
  /** 远程归档摘要（128 位十六进制，sha512）；用于比较远程是否变化。 */
  sha512: string
  /** 远程下载地址（当前发布版 tar.gz）；bridge 只读展示，不代理下载。 */
  downloadUrl: string
}

export interface RemoteSkillDetail extends RemoteSkillSummary {
  /** 当前发布快照中的完整 SKILL.md 原文。 */
  content: string
}

export interface SkillRepositoryClientOptions {
  baseUrl: string
  timeoutMs?: number
  /** 测试注入用；默认全局 fetch。 */
  fetchImpl?: typeof fetch
  /** 诊断日志（只记元数据，不记响应体/凭证）。 */
  log?: (message: string) => void
}

export const SKILL_REPOSITORY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024

const SHA512_HEX_RE = /^[0-9a-f]{128}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalidResponse(): SkillRepositoryUnavailableError {
  return new SkillRepositoryUnavailableError('skill repository returned an invalid response', { reason: 'invalid_payload' })
}

function parseSummary(value: unknown): RemoteSkillSummary {
  if (!isRecord(value)) throw invalidResponse()
  const { name, description, updatedAt, version, sha512, downloadUrl } = value
  if (typeof name !== 'string' || name.length > SKILL_NAME_MAX_LENGTH || !SKILL_NAME_PATTERN.test(name)) {
    throw invalidResponse()
  }
  if (typeof description !== 'string') throw invalidResponse()
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || Number.isNaN(new Date(updatedAt).getTime())) {
    throw invalidResponse()
  }
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) throw invalidResponse()
  if (typeof sha512 !== 'string' || !SHA512_HEX_RE.test(sha512)) throw invalidResponse()
  if (typeof downloadUrl !== 'string') throw invalidResponse()
  return { name, description, updatedAt, version, sha512, downloadUrl }
}

/** 技能仓库只读客户端。baseUrl 为空时 `configured=false`，调用会报未配置。 */
export class SkillRepositoryClient {
  readonly baseUrl: string
  readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly log: (message: string) => void

  constructor(options: SkillRepositoryClientOptions | SkillRepositoryConfig) {
    this.baseUrl = String(options.baseUrl ?? '').trim().replace(/\/+$/, '')
    this.timeoutMs = Number.isSafeInteger(options.timeoutMs) && Number(options.timeoutMs) >= 100
      ? Number(options.timeoutMs)
      : 5000
    this.fetchImpl = ('fetchImpl' in options && options.fetchImpl !== undefined) ? options.fetchImpl : fetch
    this.log = ('log' in options && options.log !== undefined) ? options.log : (() => {})
  }

  get configured(): boolean {
    return this.baseUrl !== ''
  }

  private assertConfigured(): void {
    if (!this.configured) {
      throw new InvalidRequestError('skill repository is not configured (biz.skillRepository.baseUrl)')
    }
  }

  private async getJson(path: string): Promise<Record<string, unknown>> {
    this.assertConfigured()
    const url = this.baseUrl + path
    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      if (name === 'TimeoutError' || name === 'AbortError') {
        this.log(`request timed out after ${this.timeoutMs}ms: ${path}`)
        throw new SkillRepositoryUnavailableError('skill repository request timed out', { reason: 'timeout' })
      }
      this.log(`request failed: ${path}: ${error instanceof Error ? error.message : String(error)}`)
      throw new SkillRepositoryUnavailableError('skill repository request failed', { reason: 'network' })
    }
    if (!response.ok) {
      try {
        await response.body?.cancel()
      } catch {
        // 忽略取消响应体时的错误
      }
      this.log(`request returned HTTP ${response.status}: ${path}`)
      throw new SkillRepositoryUnavailableError(`skill repository returned HTTP ${response.status}`, { status: response.status })
    }
    const contentLength = Number(response.headers.get('content-length') ?? '')
    if (Number.isFinite(contentLength) && contentLength > SKILL_REPOSITORY_MAX_RESPONSE_BYTES) {
      try {
        await response.body?.cancel()
      } catch {
        // 忽略
      }
      throw new SkillRepositoryUnavailableError('skill repository response is too large', { reason: 'too_large' })
    }
    let text: string
    try {
      text = await response.text()
    } catch (error) {
      if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        throw new SkillRepositoryUnavailableError('skill repository request timed out', { reason: 'timeout' })
      }
      throw new SkillRepositoryUnavailableError('skill repository request failed', { reason: 'network' })
    }
    if (Buffer.byteLength(text, 'utf8') > SKILL_REPOSITORY_MAX_RESPONSE_BYTES) {
      throw new SkillRepositoryUnavailableError('skill repository response is too large', { reason: 'too_large' })
    }
    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      throw new SkillRepositoryUnavailableError('skill repository returned invalid JSON', { reason: 'invalid_json' })
    }
    if (!isRecord(payload) || payload.schemaVersion !== 1) throw invalidResponse()
    return payload
  }

  /** 拉取当前对外可见（已启用且有发布）的 Skill 列表。 */
  async list(): Promise<RemoteSkillSummary[]> {
    const payload = await this.getJson('/skills')
    if (!Array.isArray(payload.data)) throw invalidResponse()
    return payload.data.map(parseSummary)
  }

  /** 拉取某个 Skill 的当前发布详情（含完整 SKILL.md 原文）。 */
  async detail(name: string): Promise<RemoteSkillDetail> {
    if (typeof name !== 'string' || name.length > SKILL_NAME_MAX_LENGTH || !SKILL_NAME_PATTERN.test(name)) {
      throw new InvalidRequestError('invalid skill name')
    }
    const payload = await this.getJson(`/skills/${encodeURIComponent(name)}`)
    if (!isRecord(payload.data)) throw invalidResponse()
    const summary = parseSummary(payload.data)
    const content = payload.data.content
    if (typeof content !== 'string') throw invalidResponse()
    if (Buffer.byteLength(content, 'utf8') > SKILL_MD_MAX_BYTES) {
      throw new InvalidRequestError('remote SKILL.md exceeds 512 KiB')
    }
    return { ...summary, content }
  }
}
