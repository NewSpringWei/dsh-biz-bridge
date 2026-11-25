/**
 * P4 `CapabilityStore` 测试（exec-capability-core.md §3.2）。
 *
 * 验收门：client+slug 与 route 唯一；route 格式白名单；分页与过滤；
 * 发布写 `current_version` 并启用；停用只置 enabled=0 不物理删；
 * 变更操作落审计（S3 起 `CapabilityStore` 直接接 `AuditLog`）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BridgeDb } from '../src/core/db.ts'
import { AuditLog } from '../src/biz/audit.ts'
import { CapabilityStore } from '../src/biz/capability-store.ts'
import {
  CapabilityExistsError,
  CapabilityNotFoundError,
  CapabilityRouteConflictError,
  InvalidRequestError,
} from '../src/shared/errors.ts'

function open(): { db: BridgeDb; audit: AuditLog; store: CapabilityStore } {
  const db = new BridgeDb({ path: ':memory:', journalMode: 'wal', busyTimeout: 5000 })
  const audit = new AuditLog(db)
  return { db, audit, store: new CapabilityStore(db, { audit }) }
}

function auditRows(db: BridgeDb): Array<Record<string, unknown>> {
  return db.prepare('SELECT action, target, result FROM biz_audit ORDER BY id').all() as unknown as Array<
    Record<string, unknown>
  >
}

test('create：默认 route/authMode、enabled=1、current_version=null', () => {
  const { db, store } = open()
  try {
    const row = store.create({ clientId: 'acme', slug: 'chat' })
    assert.equal(row.client_id, 'acme')
    assert.equal(row.slug, 'chat')
    assert.equal(row.route, '/bizbridge/cap/acme/chat/')
    assert.equal(row.auth_mode, 'authorize')
    assert.equal(row.enabled, true)
    assert.equal(row.current_version, null)
    assert.ok(row.created_at !== '')
  } finally {
    db.close()
  }
})

test('create：重复 client+slug → E_CAPABILITY_EXISTS', () => {
  const { db, store } = open()
  try {
    store.create({ clientId: 'acme', slug: 'chat' })
    assert.throws(() => store.create({ clientId: 'acme', slug: 'chat' }), CapabilityExistsError)
  } finally {
    db.close()
  }
})

test('create：route 冲突 → E_CAPABILITY_ROUTE_CONFLICT；格式非法同码', () => {
  const { db, store } = open()
  try {
    store.create({ clientId: 'acme', slug: 'chat', route: '/bizbridge/cap/acme/chat/' })
    assert.throws(
      () => store.create({ clientId: 'other', slug: 'x', route: '/bizbridge/cap/acme/chat/' }),
      CapabilityRouteConflictError,
    )
    assert.throws(
      () => store.create({ clientId: 'acme', slug: 'bad', route: '/bizbridge/cap/Acme/Bad/' }),
      CapabilityRouteConflictError,
    )
  } finally {
    db.close()
  }
})

test('create：非法 slug / authMode → InvalidRequestError', () => {
  const { db, store } = open()
  try {
    assert.throws(() => store.create({ clientId: 'acme', slug: 'Chat' }), InvalidRequestError)
    assert.throws(() => store.create({ clientId: 'acme', slug: 'x', authMode: 'nope' as never }), InvalidRequestError)
  } finally {
    db.close()
  }
})

test('update：局部更新 route/authMode/enabled；不存在 → E_CAPABILITY_NOT_FOUND', () => {
  const { db, store } = open()
  try {
    const row = store.create({ clientId: 'acme', slug: 'chat' })
    const updated = store.update(row.id, { route: '/bizbridge/cap/acme/chat2/', authMode: 'rsa', enabled: false })
    assert.equal(updated.route, '/bizbridge/cap/acme/chat2/')
    assert.equal(updated.auth_mode, 'rsa')
    assert.equal(updated.enabled, false)
    // slug 不变，按 client+slug 仍能取回
    assert.equal(store.get('acme', 'chat')?.id, row.id)
    assert.throws(() => store.update(999, { enabled: true }), CapabilityNotFoundError)
  } finally {
    db.close()
  }
})

test('update：把 route 改成别人的 route → 冲突', () => {
  const { db, store } = open()
  try {
    store.create({ clientId: 'acme', slug: 'a' })
    const b = store.create({ clientId: 'acme', slug: 'b' })
    assert.throws(
      () => store.update(b.id, { route: '/bizbridge/cap/acme/a/' }),
      CapabilityRouteConflictError,
    )
  } finally {
    db.close()
  }
})

test('list：分页、client 过滤、enabled 过滤、total', () => {
  const { db, store } = open()
  try {
    for (const slug of ['a', 'b', 'c']) store.create({ clientId: 'acme', slug })
    store.create({ clientId: 'other', slug: 'z' })
    const page1 = store.list({ pageSize: 2 })
    assert.equal(page1.total, 4)
    assert.equal(page1.items.length, 2)
    const page2 = store.list({ page: 2, pageSize: 2 })
    assert.equal(page2.items.length, 2)
    const acme = store.list({ clientId: 'acme' })
    assert.equal(acme.total, 3)
    store.disable(store.get('acme', 'a')!.id)
    const enabledOnly = store.list({ clientId: 'acme', enabled: true })
    assert.equal(enabledOnly.total, 2)
    assert.throws(() => store.list({ pageSize: 0 }), InvalidRequestError)
  } finally {
    db.close()
  }
})

test('publish：写 current_version 并强制启用', () => {
  const { db, store } = open()
  try {
    const row = store.create({ clientId: 'acme', slug: 'chat' })
    store.disable(row.id)
    const published = store.publish(row.id, '1.0.0')
    assert.equal(published.current_version, '1.0.0')
    assert.equal(published.enabled, true)
    assert.throws(() => store.publish(999, '1'), CapabilityNotFoundError)
  } finally {
    db.close()
  }
})

test('disable：只置 enabled=0，行保留；不存在 → 404', () => {
  const { db, store } = open()
  try {
    const row = store.create({ clientId: 'acme', slug: 'chat' })
    store.disable(row.id)
    const after = store.byId(row.id)
    assert.ok(after !== null)
    assert.equal(after.enabled, false)
    assert.equal(store.list().total, 1)
    assert.throws(() => store.disable(999), CapabilityNotFoundError)
  } finally {
    db.close()
  }
})

test('审计：create/update/publish/disable 各落一条 ok', () => {
  const { db, store } = open()
  try {
    const row = store.create({ clientId: 'acme', slug: 'chat' }, { actor: 'tester' })
    store.update(row.id, { authMode: 'rsa' }, { actor: 'tester' })
    store.publish(row.id, '1.0.0', { actor: 'tester' })
    store.disable(row.id, { actor: 'tester' })
    const rows = auditRows(db)
    assert.deepEqual(
      rows.map(entry => entry.action),
      ['capability.create', 'capability.update', 'capability.publish', 'capability.disable'],
    )
    assert.equal(rows[0]?.target, 'acme/chat')
    assert.equal(rows[0]?.result, 'ok')
  } finally {
    db.close()
  }
})
