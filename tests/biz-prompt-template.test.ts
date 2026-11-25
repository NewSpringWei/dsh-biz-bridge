/**
 * P4 `PromptTemplate` 测试（exec-capability-core.md §3.4）。
 *
 * 验收门：版本自动递增且只增不删；同一能力至多一个 published；
 * 渲染只做 `{{var}}` / `{{a.b}}` 替换、缺失变量为空串、不做二次展开；
 * 能力/版本不存在分别 404/400。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BridgeDb } from '../src/core/db.ts'
import { CapabilityStore } from '../src/biz/capability-store.ts'
import { PromptTemplate } from '../src/biz/prompt-template.ts'
import { CapabilityNotFoundError, InvalidRequestError } from '../src/shared/errors.ts'

function open(): {
  db: BridgeDb
  prompts: PromptTemplate
  capabilityId: number
} {
  const db = new BridgeDb({ path: ':memory:', journalMode: 'wal', busyTimeout: 5000 })
  const capability = new CapabilityStore(db).create({ clientId: 'acme', slug: 'chat' })
  return { db, prompts: new PromptTemplate(db), capabilityId: capability.id }
}

test('save：版本从 1 起自动递增，默认未发布', () => {
  const { db, prompts, capabilityId } = open()
  try {
    const v1 = prompts.save(capabilityId, { systemPolicy: 'be brief', userTemplate: 'hi {{name}}' })
    assert.equal(v1.version, '1')
    assert.equal(v1.published, false)
    assert.equal(v1.system_policy, 'be brief')
    const v2 = prompts.save(capabilityId, { systemPolicy: 'be brief', userTemplate: 'hi again' })
    assert.equal(v2.version, '2')
    assert.deepEqual(prompts.list(capabilityId).map(row => row.version), ['2', '1'])
  } finally {
    db.close()
  }
})

test('save：能力不存在 → E_CAPABILITY_NOT_FOUND', () => {
  const { db, prompts } = open()
  try {
    assert.throws(
      () => prompts.save(999, { systemPolicy: '', userTemplate: 'x' }),
      CapabilityNotFoundError,
    )
  } finally {
    db.close()
  }
})

test('publish：切换发布态，同一能力只留一个 published', () => {
  const { db, prompts, capabilityId } = open()
  try {
    prompts.save(capabilityId, { systemPolicy: '', userTemplate: 'v1' })
    prompts.save(capabilityId, { systemPolicy: '', userTemplate: 'v2' })
    prompts.publish(capabilityId, '1')
    assert.equal(prompts.resolvePublished(capabilityId)?.version, '1')
    prompts.publish(capabilityId, '2')
    assert.equal(prompts.resolvePublished(capabilityId)?.version, '2')
    const published = prompts.list(capabilityId).filter(row => row.published)
    assert.equal(published.length, 1)
    assert.throws(() => prompts.publish(capabilityId, '99'), InvalidRequestError)
  } finally {
    db.close()
  }
})

test('resolvePublished：未发布返回 null', () => {
  const { db, prompts, capabilityId } = open()
  try {
    prompts.save(capabilityId, { systemPolicy: '', userTemplate: 'x' })
    assert.equal(prompts.resolvePublished(capabilityId), null)
  } finally {
    db.close()
  }
})

test('render：{{var}} 替换、缺失为空串、a.b 嵌套取值', () => {
  const { db, prompts, capabilityId } = open()
  try {
    const row = prompts.save(capabilityId, {
      systemPolicy: '',
      userTemplate: '客户 {{customer.name}} 下单 {{orderId}}，备注：{{note}}！',
    })
    const text = prompts.render(row, {
      customer: { name: 'Acme' },
      orderId: 42,
      note: null,
    })
    assert.equal(text, '客户 Acme 下单 42，备注：！')
    // 数字/布尔/对象都有稳定序列化
    assert.equal(prompts.render(row, { customer: { name: 1 }, orderId: true, note: { a: 1 } }), '客户 1 下单 true，备注：{"a":1}！')
  } finally {
    db.close()
  }
})

test('render：单次替换，不展开替换结果里的占位符（防递归）', () => {
  const { db, prompts, capabilityId } = open()
  try {
    const row = prompts.save(capabilityId, { systemPolicy: '', userTemplate: '{{a}}' })
    assert.equal(prompts.render(row, { a: '{{b}}' }), '{{b}}')
  } finally {
    db.close()
  }
})

test('findVersion：按版本取回；不存在为 null', () => {
  const { db, prompts, capabilityId } = open()
  try {
    prompts.save(capabilityId, { systemPolicy: 'p', userTemplate: 't' })
    assert.equal(prompts.findVersion(capabilityId, '1')?.user_template, 't')
    assert.equal(prompts.findVersion(capabilityId, '9'), null)
  } finally {
    db.close()
  }
})
