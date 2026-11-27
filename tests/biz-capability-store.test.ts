/**
 * v3 `CapabilityStore` 测试：能力池不再绑定 client。
 *
 * 验收门：slug 唯一、route 格式白名单与唯一；分页/关键字/启用过滤；
 * 发布写版本历史与 current_version 并启用；停用只置 enabled=0；
 * 变更操作落审计（target 用 slug）。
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

test('create：默认 name/route/authMode、enabled=1、未发布、client_id 为空', () => {
  const { db, store } = open()
  try {
    const row = store.create({ slug: 'form-mate' })
    assert.equal(row.client_id, '')
    assert.equal(row.slug, 'form-mate')
    assert.equal(row.name, 'form-mate')
    assert.equal(row.route, '/bizbridge/cap/form-mate/')
    assert.equal(row.auth_mode, 'authorize')
    assert.equal(row.enabled, true)
    assert.equal(row.current_version, null)
    assert.equal(row.version_updated_at, null)
    assert.ok(row.created_at !== '')
  } finally {
    db.close()
  }
})

test('create：slug 重复 → E_CAPABILITY_EXISTS；route 冲突/格式非法 → 409', () => {
  const { db, store } = open()
  try {
    store.create({ slug: 'chat', name: '对话' })
    assert.throws(() => store.create({ slug: 'chat' }), CapabilityExistsError)
    store.create({ slug: 'other', route: '/bizbridge/cap/other/' })
    assert.throws(() => store.create({ slug: 'third', route: '/bizbridge/cap/other/' }), CapabilityRouteConflictError)
    assert.throws(() => store.create({ slug: 'bad', route: '/bizbridge/cap/Bad/' }), CapabilityRouteConflictError)
  } finally {
    db.close()
  }
})

test('create：非法 slug / authMode → InvalidRequestError', () => {
  const { db, store } = open()
  try {
    assert.throws(() => store.create({ slug: 'Chat' }), InvalidRequestError)
    assert.throws(() => store.create({ slug: 'x', authMode: 'nope' as never }), InvalidRequestError)
  } finally {
    db.close()
  }
})

test('update：局部更新 name/description/route/authMode/enabled；不存在 → 404', () => {
  const { db, store } = open()
  try {
    const row = store.create({ slug: 'chat' })
    const updated = store.update(row.id, {
      name: '填表助手',
      description: '把页面表单交给模型回填',
      route: '/bizbridge/cap/chat2/',
      authMode: 'rsa',
      enabled: false,
    })
    assert.equal(updated.name, '填表助手')
    assert.equal(updated.description, '把页面表单交给模型回填')
    assert.equal(updated.route, '/bizbridge/cap/chat2/')
    assert.equal(updated.auth_mode, 'rsa')
    assert.equal(updated.enabled, false)
    assert.equal(store.bySlug('chat')?.id, row.id)
    assert.throws(() => store.update(999, { enabled: true }), CapabilityNotFoundError)
    assert.throws(() => store.update(row.id, { name: '  ' }), InvalidRequestError)
  } finally {
    db.close()
  }
})

test('update：把 route 改成别人的 route → 冲突', () => {
  const { db, store } = open()
  try {
    store.create({ slug: 'a' })
    const b = store.create({ slug: 'b' })
    assert.throws(() => store.update(b.id, { route: '/bizbridge/cap/a/' }), CapabilityRouteConflictError)
  } finally {
    db.close()
  }
})

test('list：分页、关键字与 enabled 过滤、total', () => {
  const { db, store } = open()
  try {
    for (const slug of ['alpha', 'beta', 'gamma']) store.create({ slug, name: `能力-${slug}` })
    store.create({ slug: 'delta', name: '填表助手' })
    const page1 = store.list({ pageSize: 2 })
    assert.equal(page1.total, 4)
    assert.equal(page1.items.length, 2)
    const page2 = store.list({ page: 2, pageSize: 2 })
    assert.equal(page2.items.length, 2)
    assert.equal(store.list({ keyword: '填表' }).total, 1)
    assert.equal(store.list({ keyword: 'cap/beta' }).total, 1)
    store.disable(store.bySlug('alpha')!.id)
    assert.equal(store.list({ enabled: true }).total, 3)
    assert.equal(store.list({ enabled: false }).total, 1)
    assert.throws(() => store.list({ pageSize: 0 }), InvalidRequestError)
  } finally {
    db.close()
  }
})

test('publishVersion：版本历史 + current_version + 强制启用', () => {
  const { db, store } = open()
  try {
    const row = store.create({ slug: 'chat' })
    store.disable(row.id)
    const version = store.publishVersion({
      capabilityId: row.id,
      version: '1.0.0',
      artifactVersion: '1.0.1',
      promptVersion: '1.0.2',
      note: '首个版本',
    })
    assert.equal(version.version, '1.0.0')
    assert.equal(version.artifact_version, '1.0.1')
    assert.equal(version.prompt_version, '1.0.2')
    const after = store.byId(row.id)
    assert.equal(after?.current_version, '1.0.0')
    assert.equal(after?.enabled, true)
    assert.ok(typeof after?.version_updated_at === 'string')
    assert.throws(
      () => store.publishVersion({ capabilityId: row.id, version: '1.0.0' }),
      InvalidRequestError,
    )
    assert.throws(
      () => store.publishVersion({ capabilityId: row.id, version: '1.0' }),
      InvalidRequestError,
    )
    assert.throws(() => store.publishVersion({ capabilityId: 999, version: '1.0.0' }), CapabilityNotFoundError)
  } finally {
    db.close()
  }
})

test('versions/findVersion：从新到旧，按版本取回', () => {
  const { db, store } = open()
  try {
    const row = store.create({ slug: 'chat' })
    store.publishVersion({ capabilityId: row.id, version: '1.0.0' })
    store.publishVersion({ capabilityId: row.id, version: '1.0.1' })
    const list = store.versions(row.id)
    assert.deepEqual(list.map(v => v.version), ['1.0.1', '1.0.0'])
    assert.equal(store.findVersion(row.id, '1.0.0')?.version, '1.0.0')
    assert.equal(store.findVersion(row.id, '9.9.9'), null)
  } finally {
    db.close()
  }
})

test('disable：只置 enabled=0，行保留；不存在 → 404', () => {
  const { db, store } = open()
  try {
    const row = store.create({ slug: 'chat' })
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

test('审计：create/update/publish/disable 各落一条 ok，target 用 slug', () => {
  const { db, store } = open()
  try {
    const row = store.create({ slug: 'chat' }, { actor: 'tester' })
    store.update(row.id, { authMode: 'rsa' }, { actor: 'tester' })
    store.publishVersion({ capabilityId: row.id, version: '1.0.0' }, { actor: 'tester' })
    store.disable(row.id, { actor: 'tester' })
    const rows = auditRows(db)
    assert.deepEqual(
      rows.map(entry => entry.action),
      ['capability.create', 'capability.update', 'capability.publish', 'capability.disable'],
    )
    assert.equal(rows[0]?.target, 'chat')
    assert.equal(rows[0]?.result, 'ok')
  } finally {
    db.close()
  }
})

test('activateVersion：切换 current_version，同步生效指针并强制启用', () => {
  const { db, store } = open()
  try {
    const row = store.create({ slug: 'chat' })
    store.publishVersion({ capabilityId: row.id, version: '1.0.0', artifactVersion: '1.0.0', promptVersion: '1.0.0' })
    store.publishVersion({ capabilityId: row.id, version: '1.1.0', artifactVersion: '1.1.0', promptVersion: '1.1.0' })
    store.disable(row.id)
    const activated = store.activateVersion(row.id, '1.0.0')
    assert.equal(activated.version, '1.0.0')
    assert.ok(typeof activated.updated_at === 'string' && activated.updated_at !== '')
    const after = store.byId(row.id)
    assert.equal(after?.current_version, '1.0.0')
    assert.equal(after?.active_artifact_version, '1.0.0')
    assert.equal(after?.active_prompt_version, '1.0.0')
    assert.equal(after?.enabled, true)
    assert.throws(() => store.activateVersion(row.id, '9.9.9'), InvalidRequestError)
    assert.throws(() => store.activateVersion(999, '1.0.0'), CapabilityNotFoundError)
  } finally {
    db.close()
  }
})
