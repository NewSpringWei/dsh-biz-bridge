/**
 * 业务后端阻断性确认（`exec-capability-core.md` §3.6 / D2-e）。
 *
 * 只要业务后端没有明确回 `{ ok: true }`，就一律拒绝（403）并留审计；
 * 业务凭证原样送到业务后端（但剥离桥接自有管理会话与内部头），不落日志/审计；
 * 业务数据不随确认请求下发；不跟随重定向。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openBridgeDb, type BridgeDb } from '../src/core/db.ts'
import { AuditLog } from '../src/biz/audit.ts'
import { Authorizer } from '../src/biz/authorize.ts'
import { AuthModeMismatchError, AuthorizeDeniedError } from '../src/shared/errors.ts'
import type { CapabilityRow } from '../src/biz/capability-store.ts'

const CAPABILITY: CapabilityRow = {
  id: 1,
  client_id: '',
  slug: 'hello',
  name: '填表助手',
  route: '/bizbridge/cap/hello/',
  auth_mode: 'authorize',
  description: '',
  enabled: true,
  current_version: '1.0.0',
  version_updated_at: '2026-11-25T00:00:00.000Z',
  created_at: '2026-11-25T00:00:00.000Z',
  updated_at: '2026-11-25T00:00:00.000Z',
}

const INPUT = {
  clientId: 'acme',
  capability: CAPABILITY,
  sessionId: 'biz-session-1',
  bizId: 'B-1',
  credentials: { cookie: 'sid=secret', authorization: 'Bearer token-xyz' },
}

function makeAudit(): { db: BridgeDb; audit: AuditLog } {
  const db = openBridgeDb({ path: ':memory:', journalMode: 'MEMORY', busyTimeout: 1000 })
  return { db, audit: new AuditLog(db) }
}

test('确认成功：业务后端收到定位参数（不含业务数据），返回 ok 才放行', async () => {
  const { db, audit } = makeAudit()
  try {
    let seen: unknown
    const authorizer = new Authorizer({
      clients: { get: () => ({ authorize_url: 'https://biz.test/authorize' }) },
      audit,
      fetchImpl: async (_url, init) => {
        seen = JSON.parse(String(init?.body))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
    })
    assert.deepEqual(await authorizer.authorize(INPUT), { ok: true })
    assert.deepEqual(seen, {
      clientId: 'acme',
      capability: { slug: 'hello', name: '填表助手' },
      sessionId: 'biz-session-1',
      bizId: 'B-1',
      credentials: INPUT.credentials,
    })
    assert.equal('payload' in (seen as Record<string, unknown>), false, '业务数据不得随确认请求下发')
    assert.equal('sdkFingerprint' in (seen as Record<string, unknown>), false, '指纹是桥接内部细节，不下发给业务系统')
    assert.equal(audit.tail(10).filter((row) => row.action === 'authorize.ok').length, 1)
  } finally {
    db.close()
  }
})

test('fail closed：网络错误 / 非 2xx / 非法 JSON / ok!==true 全部拒绝', async () => {
  const { db, audit } = makeAudit()
  try {
    const cases: Array<{ label: string; fetchImpl: typeof fetch }> = [
      { label: '网络错误', fetchImpl: async () => { throw new Error('ECONNREFUSED') } },
      { label: '非 2xx', fetchImpl: async () => new Response('{}', { status: 502 }) },
      { label: '非法 JSON', fetchImpl: async () => new Response('not json', { status: 200 }) },
      { label: 'ok=false', fetchImpl: async () => new Response(JSON.stringify({ ok: false, reason: 'no seat' }), { status: 200 }) },
      { label: '缺 ok', fetchImpl: async () => new Response(JSON.stringify({ reason: 'hmm' }), { status: 200 }) },
    ]
    for (const { label, fetchImpl } of cases) {
      const authorizer = new Authorizer({
        clients: { get: () => ({ authorize_url: 'https://biz.test/authorize' }) },
        audit,
        fetchImpl,
      })
      await assert.rejects(
        authorizer.authorize(INPUT),
        (error: unknown) => error instanceof AuthorizeDeniedError,
        label,
      )
    }
    const denies = audit.tail(20).filter((row) => row.action === 'authorize.deny')
    assert.equal(denies.length, cases.length)
    // 审计里不允许出现凭证值。
    for (const row of denies) {
      const text = JSON.stringify(row.detail)
      assert.ok(!text.includes('sid=secret'), '凭证不得进审计')
      assert.ok(!text.includes('token-xyz'), '凭证不得进审计')
    }
  } finally {
    db.close()
  }
})

test('未配置 authorize_url：拒绝且不发起请求', async () => {
  const { db, audit } = makeAudit()
  try {
    let called = 0
    const authorizer = new Authorizer({
      clients: { get: () => ({ authorize_url: '' }) },
      audit,
      fetchImpl: async () => {
        called += 1
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
    })
    await assert.rejects(authorizer.authorize(INPUT), (error: unknown) => error instanceof AuthorizeDeniedError)
    assert.equal(called, 0)
  } finally {
    db.close()
  }
})

test('出站凭证剥离：不把 bizbridge_admin 与 x-bridge-request-id 发给业务后端，且不跟随重定向', async () => {
  const { db, audit } = makeAudit()
  try {
    let seenInit: RequestInit | undefined
    let seenBody: Record<string, unknown> | undefined
    const authorizer = new Authorizer({
      clients: { get: () => ({ authorize_url: 'https://biz.test/authorize' }) },
      audit,
      fetchImpl: async (_url, init) => {
        seenInit = init
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
    })
    await authorizer.authorize({
      ...INPUT,
      credentials: {
        cookie: 'sid=secret; bizbridge_admin=admin-token; theme=dark',
        authorization: 'Bearer token-xyz',
        'x-tenant': 't1',
        'x-bridge-request-id': 'forged',
      },
    })
    assert.equal(seenInit?.redirect, 'manual', '不得跟随重定向')
    assert.deepEqual(seenBody?.credentials, {
      cookie: 'sid=secret; theme=dark',
      authorization: 'Bearer token-xyz',
      'x-tenant': 't1',
    })
  } finally {
    db.close()
  }
})

test('authorize 后端返回 3xx：不跟随重定向，按拒绝处理且不消耗响应体', async () => {
  const { db, audit } = makeAudit()
  try {
    const authorizer = new Authorizer({
      clients: { get: () => ({ authorize_url: 'https://biz.test/authorize' }) },
      audit,
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://evil.test/' } }),
    })
    await assert.rejects(
      authorizer.authorize(INPUT),
      (error: unknown) => error instanceof AuthorizeDeniedError && /redirect/i.test(error.message),
    )
  } finally {
    db.close()
  }
})

test('authMode=rsa 的能力不走确认链路', async () => {
  const authorizer = new Authorizer({
    clients: { get: () => ({ authorize_url: 'https://biz.test/authorize' }) },
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  })
  await assert.rejects(
    authorizer.authorize({ ...INPUT, capability: { ...CAPABILITY, auth_mode: 'rsa' } }),
    (error: unknown) => error instanceof AuthModeMismatchError,
  )
})
