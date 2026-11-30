/**
 * P4 `AuditLog` 测试（exec-capability-core.md §3.8）。
 *
 * 验收门：只 INSERT（无更新删除 API）；`detail` 写入前脱敏——敏感键整值遮蔽、
 * 字符串里的内部会话 ID 替换为 `<session>`；`tail` 倒序且可限流；
 * 坏 detail（手工写入的非 JSON）读回时原样返回字符串。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BridgeDb } from '../src/core/db.ts'
import { AuditLog, redactDetail } from '../src/biz/audit.ts'

function open(): { db: BridgeDb; audit: AuditLog } {
  const db = new BridgeDb({ path: ':memory:', journalMode: 'wal', busyTimeout: 5000 })
  return { db, audit: new AuditLog(db) }
}

test('write：落库并可读回', () => {
  const { db, audit } = open()
  try {
    const row = audit.write({
      actor: 'admin',
      action: 'capability.create',
      target: 'acme/chat',
      detail: { id: 1 },
      result: 'ok',
    })
    assert.ok(row.id > 0)
    assert.equal(row.actor, 'admin')
    assert.equal(row.action, 'capability.create')
    assert.equal(row.target, 'acme/chat')
    assert.deepEqual(row.detail, { id: 1 })
    assert.equal(row.result, 'ok')
    assert.ok(row.at.includes('T'))
  } finally {
    db.close()
  }
})

test('write：detail 敏感键整值遮蔽', () => {
  const { db, audit } = open()
  try {
    const row = audit.write({
      actor: 'admin',
      action: 'admin.login',
      detail: {
        password: 'hunter2',
        nested: { token: 'abc', authorization: 'Bearer x', keep: 'visible' },
        list: [{ secret: 's' }],
      },
      result: 'deny',
    })
    assert.deepEqual(row.detail, {
      password: '[redacted]',
      nested: { token: '[redacted]', authorization: '[redacted]', keep: 'visible' },
      list: [{ secret: '[redacted]' }],
    })
  } finally {
    db.close()
  }
})

test('write：字符串里的内部会话 ID 脱敏', () => {
  const { db, audit } = open()
  try {
    const row = audit.write({
      actor: 'system',
      action: 'authorize.deny',
      detail: { reason: 'session acme:stream:s-1 rejected' },
      result: 'deny',
    })
    assert.deepEqual(row.detail, { reason: 'session <session> rejected' })
  } finally {
    db.close()
  }
})

test('write：空 actor / action 拒绝', () => {
  const { db, audit } = open()
  try {
    assert.throws(() => audit.write({ actor: '  ', action: 'x', result: 'ok' }), Error)
    assert.throws(() => audit.write({ actor: 'a', action: '', result: 'ok' }), Error)
  } finally {
    db.close()
  }
})

test('tail：按时间/id 倒序并限流', () => {
  const { db, audit } = open()
  try {
    for (const action of ['a', 'b', 'c']) {
      audit.write({ actor: 'admin', action, result: 'ok' })
    }
    const rows = audit.tail(2)
    assert.equal(rows.length, 2)
    assert.equal(rows[0]?.action, 'c')
    assert.equal(rows[1]?.action, 'b')
    assert.throws(() => audit.tail(0), Error)
    assert.throws(() => audit.tail(5000), Error)
  } finally {
    db.close()
  }
})

test('tail：detail 非 JSON 时原样返回字符串', () => {
  const { db, audit } = open()
  try {
    db.prepare('INSERT INTO biz_audit (at, actor, action, target, detail, result) VALUES (?, ?, ?, ?, ?, ?)').run(
      '2026-11-25T00:00:00.000Z',
      'admin',
      'legacy',
      null,
      'not-json',
      'ok',
    )
    const rows = audit.tail(1)
    assert.equal(rows[0]?.detail, 'not-json')
  } finally {
    db.close()
  }
})

test('query：服务端分页并按动作/结果过滤', () => {
  const { db, audit } = open()
  try {
    const rows: Array<[string, 'ok' | 'deny']> = [
      ['client.create', 'ok'],
      ['client.update', 'ok'],
      ['authorize.deny', 'deny'],
      ['capability.publish', 'ok'],
      ['admin.login', 'deny'],
    ]
    for (const [action, result] of rows) {
      audit.write({ actor: 'admin', action, result })
    }
    const first = audit.query({ page: 1, pageSize: 2 })
    assert.equal(first.total, 5)
    assert.equal(first.items.length, 2)
    const last = audit.query({ page: 3, pageSize: 2 })
    assert.equal(last.items.length, 1)
    const clients = audit.query({ action: 'client.', pageSize: 10 })
    assert.equal(clients.total, 2)
    assert.ok(clients.items.every((row) => row.action.startsWith('client.')))
    const denies = audit.query({ result: 'deny', pageSize: 10 })
    assert.equal(denies.total, 2)
    assert.ok(denies.items.every((row) => row.result === 'deny'))
    assert.equal(audit.query({ action: 'nobody', pageSize: 10 }).total, 0)
    assert.throws(() => audit.query({ page: 0 }), Error)
    assert.throws(() => audit.query({ pageSize: 500 }), Error)
  } finally {
    db.close()
  }
})

test('redactDetail：非对象标量原样返回', () => {
  assert.equal(redactDetail(42), 42)
  assert.equal(redactDetail(true), true)
  assert.equal(redactDetail(null), null)
  assert.equal(redactDetail('x'), 'x')
})
