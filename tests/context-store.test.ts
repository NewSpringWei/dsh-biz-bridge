/**
 * v0.3 上下文拓展接口：持久层（来源声明 / 快照 / 清理）+ 出站凭证规则 单测。
 * 覆盖：默认值与 upsert 保留字段、输入校验、审计摘要不含 URL 全串/凭证、
 * 快照只对 ok 存原文且按字节计、重复 requestId 拒绝、过期/行数/容量清理只动快照表。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BridgeDb } from '../src/core/db.ts'
import { AuditLog } from '../src/biz/audit.ts'
import { ContextStore } from '../src/biz/context-store.ts'
import { contextCredentialHeaders, credentialHeaders, INTERNAL_HEADERS } from '../src/biz/outbound-credentials.ts'
import { CONTEXT_CONFIG_DEFAULTS } from '../src/biz/context-contract.ts'
import { InvalidRequestError } from '../src/shared/errors.ts'

function fresh(): { db: BridgeDb; audit: AuditLog; store: ContextStore } {
  const db = new BridgeDb({ path: ':memory:', journalMode: 'memory', busyTimeout: 5000 })
  const audit = new AuditLog(db)
  const store = new ContextStore(db, audit)
  return { db, audit, store }
}

test('来源声明：新建默认关闭 + skip（可选降级）+ get_context；更新保留未提供字段；清除写审计', () => {
  const { db, audit, store } = fresh()
  try {
    assert.equal(store.getSource(7, 'acme'), null)
    assert.deepEqual(store.listSourcesByCapability(7), [])
    const created = store.saveSource({
      capabilityId: 7,
      clientId: 'acme',
      serverUrl: 'https://biz.example.test/tenant/acme/mcp?token=should-not-be-audited',
      actor: 'admin',
      now: '2026-12-16T00:00:00.000Z',
    })
    assert.equal(created.enabled, false)
    assert.equal(created.tool_name, 'get_context')
    assert.equal(created.on_failure, 'skip')
    assert.equal(created.created_by, 'admin')
    assert.equal(created.created_at, '2026-12-16T00:00:00.000Z')
    assert.equal(created.updated_by, 'admin')
    assert.equal(created.server_url, 'https://biz.example.test/tenant/acme/mcp?token=should-not-be-audited')
    let audits = audit.tail(10)
    assert.equal(audits.length, 1)
    assert.equal(audits[0].action, 'context.source.saved')
    assert.equal(audits[0].result, 'ok')
    assert.equal(audits[0].actor, 'admin')
    const auditJson = JSON.stringify(audits[0].detail)
    assert.ok(auditJson.includes('https://biz.example.test'), 'audit should contain origin')
    assert.ok(!auditJson.includes('token=should-not-be-audited'), 'audit must not contain URL path/query')
    assert.ok(!auditJson.includes('/tenant/acme/mcp'), 'audit must not contain URL path')
    assert.ok(auditJson.includes('"created":true'))

    // 更新：只给 enabled/toolName/onFailure，未给的字段沿用/保持（serverUrl 必填仍传原值）。
    const updated = store.saveSource({
      capabilityId: 7,
      clientId: 'acme',
      serverUrl: created.server_url,
      enabled: true,
      toolName: 'ctx.v2-read',
      onFailure: 'block',
      actor: 'ops',
      now: '2026-12-16T01:00:00.000Z',
    })
    assert.equal(updated.id, created.id)
    assert.equal(updated.enabled, true)
    assert.equal(updated.tool_name, 'ctx.v2-read')
    assert.equal(updated.on_failure, 'block')
    assert.equal(updated.created_by, 'admin')
    assert.equal(updated.created_at, '2026-12-16T00:00:00.000Z')
    assert.equal(updated.updated_by, 'ops')
    assert.equal(updated.updated_at, '2026-12-16T01:00:00.000Z')

    // 再次更新只给 enabled=false：toolName/onFailure 沿用旧值。
    const updated2 = store.saveSource({
      capabilityId: 7, clientId: 'acme', serverUrl: created.server_url, enabled: false, actor: 'ops',
      now: '2026-12-16T02:00:00.000Z',
    })
    assert.equal(updated2.enabled, false)
    assert.equal(updated2.tool_name, 'ctx.v2-read')
    assert.equal(updated2.on_failure, 'block')

    // 同一能力可挂多个 client；listSourcesByCapability 按 client 排序。
    store.saveSource({ capabilityId: 7, clientId: 'beta', serverUrl: 'https://biz.example.test/mcp', actor: 'admin' })
    assert.deepEqual(store.listSourcesByCapability(7).map(s => s.client_id), ['acme', 'beta'])

    audits = audit.tail(10)
    assert.equal(audits.filter(a => a.action === 'context.source.saved').length, 4)
    const opsAudits = audits.filter(a => a.action === 'context.source.saved' && String(a.actor) === 'ops' && String(a.target) === '7:acme')
    assert.equal(opsAudits.length, 2)
    // audits 按时间/id 倒序：最新一条是 updated2（只改 enabled），较早一条是首次更新（改 tool_name/enabled/on_failure）。
    const secondJson = JSON.stringify(opsAudits[1].detail)
    assert.ok(secondJson.includes('"changed":["tool_name","enabled","on_failure"]'))
    assert.ok(!secondJson.includes('should-not-be-audited'))
    const thirdJson = JSON.stringify(opsAudits[0].detail)
    assert.ok(thirdJson.includes('"changed":["enabled"]'))

    assert.equal(store.clearSource(7, 'acme', 'admin'), true)
    assert.equal(store.getSource(7, 'acme'), null)
    assert.equal(store.clearSource(7, 'acme', 'admin'), false, 'second clear is a no-op')
    const cleared = audit.tail(10).find(a => a.action === 'context.source.cleared')
    assert.ok(cleared)
    assert.equal(cleared.actor, 'admin')
    const clearedJson = JSON.stringify(cleared.detail)
    assert.ok(!clearedJson.includes('token=should-not-be-audited'))
    assert.ok(!clearedJson.includes('should-not-be-audited'))
    // 另一 client 的声明不受影响。
    assert.ok(store.getSource(7, 'beta') !== null)
  } finally {
    db.close()
  }
})

test('来源声明：校验失败抛 InvalidRequestError 且不落库不写审计', () => {
  const { db, audit, store } = fresh()
  try {
    const base = { capabilityId: 1, clientId: 'acme', serverUrl: 'https://biz.test/mcp', actor: 'admin' }
    assert.throws(() => store.saveSource({ ...base, capabilityId: 0 }), InvalidRequestError)
    assert.throws(() => store.saveSource({ ...base, capabilityId: 1.5 }), InvalidRequestError)
    assert.throws(() => store.saveSource({ ...base, clientId: '   ' }), InvalidRequestError)
    assert.throws(() => store.saveSource({ ...base, actor: '' }), InvalidRequestError)
    assert.throws(() => store.saveSource({ ...base, serverUrl: '  ' }), InvalidRequestError)
    assert.throws(() => store.saveSource({ ...base, toolName: 'bad tool!' }), InvalidRequestError)
    assert.throws(() => store.saveSource({ ...base, toolName: 'a'.repeat(65) }), InvalidRequestError)
    assert.throws(() => store.saveSource({ ...base, enabled: 'yes' as unknown as boolean }), InvalidRequestError)
    assert.throws(() => store.saveSource({ ...base, onFailure: 'retry' as unknown as 'block' }), InvalidRequestError)
    assert.equal(store.getSource(1, 'acme'), null)
    assert.equal(audit.tail(10).length, 0)
  } finally {
    db.close()
  }
})

test('快照：ok 存一份原文并按 UTF-8 字节计；其余 outcome 强制不存原文；不写审计', () => {
  const { db, audit, store } = fresh()
  try {
    const base = {
      clientId: 'acme', capabilityId: 5, capabilitySlug: 'refund', sessionId: 's-1', bizId: 'B-1', durationMs: 12,
    }
    const text = '订单 A-1：已发货 🚚\n备注 "原样"'
    const ok = store.writeSnapshot({
      ...base, requestId: 'req-ok', outcome: 'ok', contextBytes: 1 /* 以实际字节重算 */, contextText: text,
      now: '2026-12-16T00:00:01.000Z',
    })
    assert.equal(ok.outcome, 'ok')
    assert.equal(ok.context_text, text)
    assert.equal(ok.context_bytes, Buffer.byteLength(text, 'utf8'))
    assert.equal(ok.error_kind, null)
    assert.equal(ok.http_status, null)
    assert.equal(ok.duration_ms, 12)
    assert.equal(ok.created_at, '2026-12-16T00:00:01.000Z')

    // 非 ok：即使调用方误传 contextText 也不落原文，字节归零。
    const blocked = store.writeSnapshot({
      ...base, requestId: 'req-blocked', outcome: 'blocked', errorKind: 'tool_error', httpStatus: 502,
      contextBytes: 999, contextText: 'should never persist', now: '2026-12-16T00:00:02.000Z',
    })
    assert.equal(blocked.context_text, null)
    assert.equal(blocked.context_bytes, 0)
    assert.equal(blocked.error_kind, 'tool_error')
    assert.equal(blocked.http_status, 502)

    const empty = store.writeSnapshot({ ...base, requestId: 'req-empty', outcome: 'empty', contextBytes: 5, contextText: 'x' })
    assert.equal(empty.context_text, null)
    assert.equal(empty.context_bytes, 0)
    const timeoutBlocked = store.writeSnapshot({ ...base, requestId: 'req-timeout', outcome: 'blocked', errorKind: 'timeout', httpStatus: 504 })
    assert.equal(timeoutBlocked.http_status, 504)
    const skipped = store.writeSnapshot({ ...base, requestId: 'req-skip', outcome: 'skipped', errorKind: 'too_large', contextBytes: 123, contextText: 'x' })
    assert.equal(skipped.context_text, null)
    assert.equal(skipped.context_bytes, 0)

    // 审计不受快照写入影响。
    assert.equal(audit.tail(10).length, 0)

    // requestId 唯一。
    assert.throws(() => store.writeSnapshot({ ...base, requestId: 'req-ok', outcome: 'empty' }))

    // 校验：非法 outcome/errorKind/requestId。
    assert.throws(() => store.writeSnapshot({ ...base, requestId: 'r', outcome: 'weird' as unknown as 'ok' }), InvalidRequestError)
    assert.throws(() => store.writeSnapshot({ ...base, requestId: 'r', outcome: 'ok', errorKind: 'sql_injection' as unknown as 'timeout' }), InvalidRequestError)
    assert.throws(() => store.writeSnapshot({ ...base, requestId: '   ', outcome: 'ok' }), InvalidRequestError)

    // 回查/过滤/计数。
    assert.equal(store.countSnapshots(), 5)
    assert.equal(store.getSnapshot('req-ok')?.context_text, text)
    assert.equal(store.getSnapshot('missing'), null)
    assert.deepEqual(store.listSnapshots({ clientId: 'acme', bizId: 'B-1', outcome: 'blocked' }).map(s => s.request_id).sort(), ['req-blocked', 'req-timeout'])
    assert.deepEqual(store.listSnapshots({ sessionId: 's-1', outcome: 'empty' }).map(s => s.request_id), ['req-empty'])
    assert.equal(store.listSnapshots({ outcome: 'blocked', limit: 1 }).length, 1)
    assert.equal(store.listSnapshots({ outcome: 'ok' })[0].request_id, 'req-ok')
  } finally {
    db.close()
  }
})

test('清理：过期→行数上限→容量上限依次生效，只删最旧，只动 biz_context_snapshot', () => {
  const { db, audit, store } = fresh()
  try {
    // 一条任务与一条审计作为“既有表不动”的探针。
    db.createTask({
      id: 'task-keep', clientId: 'acme', bizId: 'B', replaySeq: 0, sessionId: 's', prompt: 'p', type: 'stream',
      priority: 0, scheduledAt: '2026-01-01T00:00:00.000Z', now: '2026-01-01T00:00:00.000Z',
    })
    audit.write({ actor: 'admin', action: 'probe.keep', result: 'ok' })

    const base = { clientId: 'acme', capabilityId: 1, capabilitySlug: 'c', sessionId: 's', bizId: 'B', durationMs: 1 }
    const add = (requestId: string, text: string, at: string): void => {
      store.writeSnapshot({ ...base, requestId, outcome: 'ok', contextBytes: 0, contextText: text, now: at })
    }
    // 10 条 ok：t1 最旧 4 字节、t2 8 字节、t3 12 字节、其余各 4 字节；另有 1 条非 ok 不占字节。
    add('r01', 'aaaa', '2026-01-01T00:00:01.000Z')
    add('r02', 'bbbbbbbb', '2026-01-01T00:00:02.000Z')
    add('r03', 'cccccccccccc', '2026-01-01T00:00:03.000Z')
    for (let i = 4; i <= 10; i += 1) {
      add(`r${String(i).padStart(2, '0')}`, 'dddd', `2026-01-01T00:00:${String(10 + i)}.000Z`)
    }
    store.writeSnapshot({ ...base, requestId: 'r11', outcome: 'empty', now: '2026-01-01T00:00:30.000Z' })
    assert.equal(store.countSnapshots(), 11)

    // 仅过期清理（保留 30 天；now=2026-03-15 → cutoff=2026-02-13，全部过期）。
    const allExpired = store.cleanupSnapshots({ retentionDays: 30, maxRows: 100, maxBytes: 1024 * 1024, nowMs: Date.parse('2026-03-15T00:00:00.000Z') })
    assert.deepEqual(allExpired, { expiredDeleted: 11, overflowDeleted: 0, oversizeDeleted: 0, remaining: 0 })
    assert.equal(store.countSnapshots(), 0)

    // 重新灌入并按行数上限清理：maxRows=3 → 删最旧 8 条。
    for (let i = 1; i <= 10; i += 1) add(`r${String(i).padStart(2, '0')}`, 'dddd', `2026-01-01T00:00:${String(10 + i)}.000Z`)
    store.writeSnapshot({ ...base, requestId: 'r11', outcome: 'empty', now: '2026-01-01T00:00:30.000Z' })
    const overflow = store.cleanupSnapshots({ retentionDays: 3650, maxRows: 3, maxBytes: 1024 * 1024, nowMs: Date.parse('2026-01-02T00:00:00.000Z') })
    assert.equal(overflow.expiredDeleted, 0)
    assert.equal(overflow.overflowDeleted, 8)
    assert.equal(overflow.oversizeDeleted, 0)
    assert.equal(overflow.remaining, 3)
    assert.deepEqual(store.listSnapshots({ limit: 10 }).map(s => s.request_id).sort(), ['r09', 'r10', 'r11'])

    // 容量上限：清空后写入 4 条 ok（字节 4/8/12/4，总 28）；maxBytes=12 → 从最旧删：删 r01(4)→24，删 r02(8)→16，删 r03(12)→4 ≤12；剩 r04。
    db.exec('DELETE FROM biz_context_snapshot')
    add('r01', 'aaaa', '2026-01-01T00:00:01.000Z')
    add('r02', 'bbbbbbbb', '2026-01-01T00:00:02.000Z')
    add('r03', 'cccccccccccc', '2026-01-01T00:00:03.000Z')
    add('r04', 'dddd', '2026-01-01T00:00:04.000Z')
    const oversize = store.cleanupSnapshots({ retentionDays: 3650, maxRows: 100, maxBytes: 12, nowMs: Date.parse('2026-01-02T00:00:00.000Z') })
    assert.equal(oversize.oversizeDeleted, 3)
    assert.equal(oversize.overflowDeleted, 0)
    assert.equal(oversize.remaining, 1)
    assert.deepEqual(store.listSnapshots({ limit: 10 }).map(s => s.request_id), ['r04'])

    // 既有表未被清理影响。
    assert.ok(db.getTask('task-keep') !== undefined)
    assert.ok(audit.tail(10).some(a => a.action === 'probe.keep'))
  } finally {
    db.close()
  }
})

test('出站凭证：历史规则不变；上下文规则剥离 bizbridge_admin Cookie 与 x-bridge-request-id', () => {
  assert.ok(INTERNAL_HEADERS.has('x-signature'))
  const headers: Record<string, string | string[] | undefined> = {
    cookie: 'sid=abc; bizbridge_admin=top-secret; theme=dark',
    authorization: 'Bearer x',
    'x-tenant': 't1',
    'x-signature': 'sig',
    'x-sdk-version': '0.3.0',
    'x-client-id': 'acme',
    'x-bridge-request-id': 'forged',
    host: 'bridge.local',
    'content-type': 'application/json',
    'x-multi': ['a', 'b'],
    'x-empty': undefined,
  }
  const legacy = credentialHeaders(headers)
  assert.deepEqual(legacy, {
    cookie: 'sid=abc; bizbridge_admin=top-secret; theme=dark',
    authorization: 'Bearer x',
    'x-tenant': 't1',
    'x-bridge-request-id': 'forged',
    'x-multi': 'a, b',
  })
  const ctxCreds = contextCredentialHeaders(headers)
  assert.deepEqual(ctxCreds, {
    cookie: 'sid=abc; theme=dark',
    authorization: 'Bearer x',
    'x-tenant': 't1',
    'x-multi': 'a, b',
  })
  // 仅管理台 Cookie → cookie 键被整体删除；值为空/带空格也能剥；不修改入参对象。
  assert.deepEqual(contextCredentialHeaders({ cookie: 'bizbridge_admin=zzz', authorization: 'Bearer y' }), { authorization: 'Bearer y' })
  assert.deepEqual(contextCredentialHeaders({ cookie: 'a=1;bizbridge_admin=zzz;b=2' }).cookie, 'a=1; b=2')
  assert.deepEqual(contextCredentialHeaders({ cookie: 'bizbridge_admin=zzz; biz=1' }).cookie, 'biz=1')
  assert.equal(headers.cookie, 'sid=abc; bizbridge_admin=top-secret; theme=dark')
  // authorization/cookie 数组按历史规则 join；没有凭证时返回空对象。
  assert.deepEqual(contextCredentialHeaders({ authorization: ['Bearer a', 'Bearer b'], cookie: ['x=1', 'y=2'] }), { authorization: 'Bearer a; Bearer b', cookie: 'x=1; y=2' })
  assert.deepEqual(contextCredentialHeaders({ host: 'x', 'content-type': 'text/plain' }), {})
  // 默认上下文配置与契约常量一致（防漂移哨兵）。
  assert.equal(CONTEXT_CONFIG_DEFAULTS.timeoutMs, 3000)
  assert.equal(CONTEXT_CONFIG_DEFAULTS.maxBytes, 32768)
})
