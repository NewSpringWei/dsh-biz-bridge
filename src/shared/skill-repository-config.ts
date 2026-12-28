/**
 * 技能仓库（SkillRepository）地址/超时的共享校验（profile 默认配置与管理台覆盖配置共用）。
 * 只接受 http(s) URL；空串合法（表示未启用）。
 */

export const SKILL_REPOSITORY_TIMEOUT_MS = {
  min: 100,
  max: 60_000,
  default: 5000,
} as const

/** 归一化 baseUrl：trim + 去末尾 `/`；空串原样返回；不合法抛普通 Error（调用方包装）。 */
export function normalizeSkillRepositoryBaseUrl(raw: string): string {
  const normalized = String(raw ?? '').trim().replace(/\/+$/, '')
  if (normalized === '') return ''
  let url: URL
  try {
    url = new URL(normalized)
  } catch {
    throw new Error('must be an http(s) URL or empty')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('must be an http(s) URL or empty')
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error('must not contain credentials, query or hash')
  }
  return normalized
}

export function isValidSkillRepositoryTimeoutMs(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= SKILL_REPOSITORY_TIMEOUT_MS.min
    && value <= SKILL_REPOSITORY_TIMEOUT_MS.max
}
