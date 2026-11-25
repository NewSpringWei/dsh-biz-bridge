/**
 * 管理面鉴权（S4）：密码哈希、session 落库、失败节流。
 * 全部用真实 SQLite（:memory:），不 mock DB——session 语义本身就是要验的东西。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { openBridgeDb } from '../src/core/db.ts'
import {
  AdminAuth, ADMIN_SESSION_TTL_MS, hashAdminPassword, hashSessionToken, verifyAdminPassword,
} from '../src/biz/admin-auth.ts'
import {
  AdminLockedError, AdminNotConfiguredError, AdminUnauthorizedError, InvalidRequestError,
} from '../src/shared/errors.ts'
import type { BridgeDb } from '../src/core/db.ts'

const PASSWORD = 'correct horse battery staple'
const HASH = hashAdminPassword(PASSWORD, '00112233445566778899aabbccddeeff')

function makeDb(): BridgeDb {
  return openBridgeDb({ path: ':memory:', journalMode: 'WAL', busyTimeout: 5000 })
}

function clock(startMs = Date.parse('2026-11-25T00:00:00.000Z')) {
  let current = startMs
  return {
    now: () => new Date(current),
    advance: (ms: number) => { current += ms },
  }
}

test('密码哈希：正确/错误/格式非法', () => {
  assert.equal(verifyAdminPassword(PASSWORD, HASH), true)
  assert.equal(verifyAdminPassword('wrong', HASH), false)
  // 长度不同的哈希也走 timingSafeEqual 之前的长度检查，不抛错
  assert.equal(verifyAdminPassword(PASSWORD, 'scrypt$00112233445566778899aabbccddeeff$deadbeef'), false)
  assert.equal(verifyAdminPassword(PASSWORD, 'plain-text'), false)
  assert.match(HASH, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/)
})

test('未配置密码：登录直接拒（E_ADMIN_NOT_CONFIGURED），不出 token', () => {
  const db = makeDb()
  const auth = new AdminAuth(db, { passwordHash: '' })
  assert.equal(auth.configured, false)
  assert.throws(() => auth.login(PASSWORD, { ip: '127.0.0.1' }), AdminNotConfiguredError)
  db.close()
})

test('登录成功：token 只存哈希、authenticate 命中、默认 8h 有效期', () => {
  const db = makeDb()
  const time = clock()
  const auth = new AdminAuth(db, { passwordHash: HASH, now: time.now })
  const result = auth.login(PASSWORD, { ip: '10.0.0.9' })
  assert.match(result.token, /^[0-9a-f]{64}$/)
  assert.equal(result.expiresAt, new Date(time.now().getTime() + ADMIN_SESSION_TTL_MS).toISOString())

  const rows = db.prepare('SELECT token_hash, expires_at FROM biz_admin_session').all()
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.token_hash, hashSessionToken(result.token))
  // DB 里绝不能出现明文 token
  assert.notEqual(rows[0]?.token_hash, result.token)

  const session = auth.authenticate(result.token)
  assert.notEqual(session, null)
  assert.equal(session?.expiresAt, result.expiresAt)
  // 未知 token / 空 token 一律 null
  assert.equal(auth.authenticate('0'.repeat(64)), null)
  assert.equal(auth.authenticate(undefined), null)
  assert.equal(auth.authenticate(''), null)
  db.close()
})

test('密码错误：401；连续失败到上限后 429 锁定；锁过期后可登录', () => {
  const db = makeDb()
  const time = clock()
  const auth = new AdminAuth(db, {
    passwordHash: HASH,
    now: time.now,
    throttle: { windowMs: 60_000, maxFailures: 3, lockMs: 10_000 },
  })
  const ip = '10.1.1.1'
  for (let i = 0; i < 3; i += 1) {
    assert.throws(() => auth.login('wrong', { ip }), AdminUnauthorizedError)
  }
  // 达到上限即锁：即使密码正确也拒绝，并给出剩余毫秒
  let lockedError: unknown
  try {
    auth.login(PASSWORD, { ip })
  } catch (error) {
    lockedError = error
  }
  assert.ok(lockedError instanceof AdminLockedError)
  const retryAfterMs = lockedError.details.retryAfterMs as number
  assert.ok(retryAfterMs > 0 && retryAfterMs <= 10_000)

  time.advance(10_001)
  const result = auth.login(PASSWORD, { ip })
  assert.match(result.token, /^[0-9a-f]{64}$/)
  db.close()
})

test('空密码 → InvalidRequestError；不产生失败计数', () => {
  const db = makeDb()
  const auth = new AdminAuth(db, { passwordHash: HASH, throttle: { maxFailures: 1, lockMs: 1000 } })
  assert.throws(() => auth.login('', { ip: '1.2.3.4' }), InvalidRequestError)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM biz_admin_session').get()?.n, 0)
  // 空密码不算失败，紧接着正确密码仍可登录
  assert.match(auth.login(PASSWORD, { ip: '1.2.3.4' }).token, /^[0-9a-f]{64}$/)
  db.close()
})

test('会话过期：authenticate 返回 null 并删除该行', () => {
  const db = makeDb()
  const time = clock()
  const auth = new AdminAuth(db, { passwordHash: HASH, now: time.now, sessionTtlMs: 1000 })
  const { token } = auth.login(PASSWORD, { ip: '10.2.2.2' })
  assert.notEqual(auth.authenticate(token), null)
  time.advance(1_001)
  assert.equal(auth.authenticate(token), null)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM biz_admin_session').get()?.n, 0)
  db.close()
})

test('logout 删除会话；cleanup 幂等清理过期行', () => {
  const db = makeDb()
  const time = clock()
  const auth = new AdminAuth(db, { passwordHash: HASH, now: time.now, sessionTtlMs: 500 })
  const { token } = auth.login(PASSWORD, { ip: '10.3.3.3' })
  auth.logout(token)
  assert.equal(auth.authenticate(token), null)
  // logout 未知 token 不抛错
  auth.logout('f'.repeat(64))

  auth.login(PASSWORD, { ip: '10.4.4.4' })
  assert.equal(auth.cleanup(), 0)
  time.advance(501)
  assert.equal(auth.cleanup(), 1)
  db.close()
})
