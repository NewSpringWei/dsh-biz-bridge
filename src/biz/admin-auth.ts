/**
 * 管理面鉴权（D3/D5，exec-capability-core.md §3.5）。
 *
 * 设计要点：
 * - **密码只以哈希形式进配置**（`biz.adminPasswordHash` = `scrypt$<salt_hex>$<hash_hex>`）；
 *   DB 不存密码，比对用 `scryptSync` + `timingSafeEqual`（不可逆、定长比较）。
 * - **登录态落 `biz_admin_session`**：token 32 字节随机，DB 只存 `sha256(token)`；
 *   有效期 `biz.sessionTtlMs`；过期行在登录/校验时顺手清理。
 * - 单管理员（配置里唯一），没有 username 维度。
 * - 失败节流：同 IP 在窗口内失败到上限就锁一段时间（内存计数，进程重启即清零）——
 *   这是"防在线爆破"的下限保护，不替代部署层的内网限制。
 */

import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import type { DbConnection } from '../core/db.ts'
import { AdminLockedError, AdminNotConfiguredError, AdminUnauthorizedError, InvalidRequestError } from '../shared/errors.ts'

/** 管理面 cookie 名（Path=/bizbridge，HttpOnly + SameSite=Lax，见 http 层）。 */
export const ADMIN_COOKIE_NAME = 'bizbridge_admin'
/** 默认 session 有效期：8 小时（与 config.ts DEFAULTS.biz.sessionTtlMs 一致）。 */
export const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000

const SALT_BYTES = 16
const HASH_BYTES = 32
const PASSWORD_HASH_RE = /^scrypt\$([0-9a-f]{32})\$([0-9a-f]{64})$/

/** 一条管理会话（对外只暴露 token 哈希与时间，不暴露 token 本身）。 */
export interface AdminSession {
  tokenHash: string
  createdAt: string
  expiresAt: string
}

export interface AdminAuthOptions {
  /** `scrypt$<salt_hex>$<hash_hex>`；空串 = 密码登录不开放。 */
  passwordHash: string
  /** session 有效期（毫秒），缺省 8h。 */
  sessionTtlMs?: number
  /** 注入时钟（测试用）。 */
  now?: () => Date
  log?: (message: string) => void
  /** 失败节流参数：窗口期内失败到 maxFailures 次即锁 lockMs。 */
  throttle?: { windowMs?: number; maxFailures?: number; lockMs?: number }
}

export interface AdminLoginResult {
  token: string
  expiresAt: string
}

/** 生成配置用的密码哈希（运维工具/测试共用）。 */
export function hashAdminPassword(password: string, saltHex: string = randomBytes(SALT_BYTES).toString('hex')): string {
  const hash = scryptSync(password, Buffer.from(saltHex, 'hex'), HASH_BYTES).toString('hex')
  return `scrypt$${saltHex}$${hash}`
}

/** 定长比对密码；哈希格式非法一律视为不匹配（fail closed）。 */
export function verifyAdminPassword(password: string, encoded: string): boolean {
  const match = PASSWORD_HASH_RE.exec(encoded)
  if (match === null) return false
  const saltHex = match[1] as string
  const expected = Buffer.from(match[2] as string, 'hex')
  const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), HASH_BYTES)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/** session token 的存储形态：只存哈希。 */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export class AdminAuth {
  private readonly db: DbConnection
  private readonly passwordHash: string
  private readonly sessionTtlMs: number
  private readonly now: () => Date
  private readonly log: (message: string) => void
  private readonly throttleWindowMs: number
  private readonly maxFailures: number
  private readonly lockMs: number
  /** ip → 失败计数（窗口内）与锁定截止时间。 */
  private readonly failures = new Map<string, { count: number; windowStart: number; lockedUntil: number }>()

  constructor(db: DbConnection, options: AdminAuthOptions) {
    const throttle = options.throttle ?? {}
    this.db = db
    this.passwordHash = options.passwordHash
    this.sessionTtlMs = options.sessionTtlMs ?? ADMIN_SESSION_TTL_MS
    this.now = options.now ?? (() => new Date())
    this.log = options.log ?? (() => {})
    this.throttleWindowMs = throttle.windowMs ?? 5 * 60 * 1000
    this.maxFailures = throttle.maxFailures ?? 5
    this.lockMs = throttle.lockMs ?? 60 * 1000
  }

  /** 是否配置了密码登录。 */
  get configured(): boolean {
    return this.passwordHash !== ''
  }

  /** 登录：成功返回明文 token（只此一次），失败按节流口径抛错。 */
  login(password: string, meta: { ip: string }): AdminLoginResult {
    if (!this.configured) throw new AdminNotConfiguredError()
    if (typeof password !== 'string' || password === '') {
      throw new InvalidRequestError('password must be a non-empty string')
    }
    const nowMs = this.now().getTime()
    const lockedUntil = this.lockedUntil(meta.ip, nowMs)
    if (lockedUntil > nowMs) throw new AdminLockedError(lockedUntil - nowMs)

    if (!verifyAdminPassword(password, this.passwordHash)) {
      this.recordFailure(meta.ip, nowMs)
      throw new AdminUnauthorizedError('invalid administrator password')
    }
    this.failures.delete(meta.ip)
    this.cleanup()

    const token = randomBytes(32).toString('hex')
    const createdAt = new Date(nowMs).toISOString()
    const expiresAt = new Date(nowMs + this.sessionTtlMs).toISOString()
    this.db.prepare('INSERT INTO biz_admin_session (token_hash, created_at, expires_at) VALUES (?, ?, ?)')
      .run(hashSessionToken(token), createdAt, expiresAt)
    this.log(`admin login ok from ${meta.ip}`)
    return { token, expiresAt }
  }

  /** 校验会话 token；过期即删并返回 null（fail closed）。 */
  authenticate(token: string | null | undefined): AdminSession | null {
    if (typeof token !== 'string' || token === '') return null
    const tokenHash = hashSessionToken(token)
    const row = this.db.prepare('SELECT token_hash, created_at, expires_at FROM biz_admin_session WHERE token_hash = ?')
      .get(tokenHash) as { token_hash: string; created_at: string; expires_at: string } | undefined
    if (row === undefined) return null
    if (Date.parse(row.expires_at) <= this.now().getTime()) {
      this.logout(token)
      return null
    }
    return { tokenHash: row.token_hash, createdAt: row.created_at, expiresAt: row.expires_at }
  }

  /** 登出：删除该 token 对应的行。 */
  logout(token: string): void {
    if (typeof token !== 'string' || token === '') return
    this.db.prepare('DELETE FROM biz_admin_session WHERE token_hash = ?').run(hashSessionToken(token))
  }

  /** 清理过期会话，返回删除行数。 */
  cleanup(): number {
    const result = this.db.prepare('DELETE FROM biz_admin_session WHERE expires_at <= ?')
      .run(this.now().toISOString())
    return Number(result.changes)
  }

  /** 当前是否处于锁定期（返回截止毫秒；0 表示未锁）。 */
  private lockedUntil(ip: string, nowMs: number): number {
    const entry = this.failures.get(ip)
    if (entry === undefined) return 0
    // 锁已过期且窗口也滑过去了 → 忘记这次 IP 的失败记录
    if (entry.lockedUntil <= nowMs && nowMs - entry.windowStart > this.throttleWindowMs) {
      this.failures.delete(ip)
      return 0
    }
    return entry.lockedUntil
  }

  private recordFailure(ip: string, nowMs: number): void {
    const entry = this.failures.get(ip)
    if (entry === undefined || nowMs - entry.windowStart > this.throttleWindowMs) {
      this.failures.set(ip, { count: 1, windowStart: nowMs, lockedUntil: 0 })
      return
    }
    const count = entry.count + 1
    const lockedUntil = count >= this.maxFailures ? nowMs + this.lockMs : 0
    this.failures.set(ip, { count, windowStart: entry.windowStart, lockedUntil })
  }
}
