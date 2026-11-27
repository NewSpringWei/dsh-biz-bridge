/**
 * v3 `PromptTemplate` 测试：版本号由使用者填写（三段式），skill 化字段随版本保存。
 *
 * 验收门：同能力同版本重复 → 400；只增不删；同一能力至多一个 published；
 * 渲染只做 {{var}} / {{a.b}} 替换、缺失变量为空串、不做二次展开；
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
  const capability = new CapabilityStore(db).create({ slug: 'chat' })
  return { db, prompts: new PromptTemplate(db), capabilityId: capability.id }
}

const BASE = { systemPolicy: 'be brief', userTemplate: 'hi {{name}}' }

test('save：三段式版本、skill 字段落库，默认未发布', () => {
  const { db, prompts, capabilityId } = open()
  try {
    const v1 = prompts.save(capabilityId, {
      ...BASE,
      version: '1.0.0',
      description: '填表助手',
      whenToUse: '页面有表单且用户要求回填时',
      examples: '示例一',
      outputContract: '{\"fields\":{}}',
    })
    assert.equal(v1.version, '1.0.0')
    assert.equal(v1.published, false)
    assert.equal(v1.system_policy, 'be brief')
    assert.equal(v1.description, '填表助手')
    assert.equal(v1.when_to_use, '页面有表单且用户要求回填时')
    assert.equal(v1.examples, '示例一')
    assert.equal(v1.output_contract, '{"fields":{}}')
    const v2 = prompts.save(capabilityId, { ...BASE, version: '1.0.1', userTemplate: 'hi again' })
    assert.equal(v2.version, '1.0.1')
    assert.deepEqual(prompts.list(capabilityId).map(row => row.version), ['1.0.1', '1.0.0'])
  } finally {
    db.close()
  }
})

test('save：版本号非法或重复 → InvalidRequestError；能力不存在 → 404', () => {
  const { db, prompts, capabilityId } = open()
  try {
    assert.throws(() => prompts.save(capabilityId, { ...BASE, version: '1' }), InvalidRequestError)
    prompts.save(capabilityId, { ...BASE, version: '1.0.0' })
    assert.throws(() => prompts.save(capabilityId, { ...BASE, version: '1.0.0' }), InvalidRequestError)
    assert.throws(() => prompts.save(999, { ...BASE, version: '1.0.0' }), CapabilityNotFoundError)
  } finally {
    db.close()
  }
})

test('publish：切换发布态，同一能力只留一个 published', () => {
  const { db, prompts, capabilityId } = open()
  try {
    prompts.save(capabilityId, { ...BASE, version: '1.0.0', userTemplate: 'v1' })
    prompts.save(capabilityId, { ...BASE, version: '1.0.1', userTemplate: 'v2' })
    prompts.publish(capabilityId, '1.0.0')
    assert.equal(prompts.resolvePublished(capabilityId)?.version, '1.0.0')
    prompts.publish(capabilityId, '1.0.1')
    assert.equal(prompts.resolvePublished(capabilityId)?.version, '1.0.1')
    const published = prompts.list(capabilityId).filter(row => row.published)
    assert.equal(published.length, 1)
    assert.throws(() => prompts.publish(capabilityId, '9.9.9'), InvalidRequestError)
  } finally {
    db.close()
  }
})

test('resolvePublished：未发布返回 null', () => {
  const { db, prompts, capabilityId } = open()
  try {
    prompts.save(capabilityId, { ...BASE, version: '1.0.0' })
    assert.equal(prompts.resolvePublished(capabilityId), null)
  } finally {
    db.close()
  }
})

test('render：{{var}} 替换、缺失为空串、a.b 嵌套取值', () => {
  const { db, prompts, capabilityId } = open()
  try {
    const row = prompts.save(capabilityId, {
      ...BASE,
      version: '1.0.0',
      userTemplate: '客户 {{customer.name}} 下单 {{orderId}}，备注：{{note}}！',
    })
    const text = prompts.render(row, {
      customer: { name: 'Acme' },
      orderId: 42,
      note: null,
    })
    assert.equal(text, '客户 Acme 下单 42，备注：！')
    assert.equal(
      prompts.render(row, { customer: { name: 1 }, orderId: true, note: { a: 1 } }),
      '客户 1 下单 true，备注：{"a":1}！',
    )
  } finally {
    db.close()
  }
})

test('render：单次替换，不展开替换结果里的占位符（防递归）', () => {
  const { db, prompts, capabilityId } = open()
  try {
    const row = prompts.save(capabilityId, { ...BASE, version: '1.0.0', userTemplate: '{{a}}' })
    assert.equal(prompts.render(row, { a: '{{b}}' }), '{{b}}')
  } finally {
    db.close()
  }
})

test('systemText：systemPolicy 与 skill 段落拼接', () => {
  const { db, prompts, capabilityId } = open()
  try {
    const row = prompts.save(capabilityId, {
      ...BASE,
      version: '1.0.0',
      systemPolicy: '你是填表助手。',
      description: '把页面表单交给模型回填',
      whenToUse: '用户要求填表时',
      outputContract: '输出 JSON',
    })
    const text = prompts.systemText(row)
    assert.ok(text.includes('你是填表助手。'))
    assert.ok(text.includes('把页面表单交给模型回填'))
    assert.ok(text.includes('用户要求填表时'))
    assert.ok(text.includes('输出 JSON'))
  } finally {
    db.close()
  }
})

test('update：覆盖已有版本内容并刷新 updated_at；版本不存在 → 400', () => {
  const { db, prompts, capabilityId } = open()
  try {
    const saved = prompts.save(capabilityId, { ...BASE, version: '1.0.0', userTemplate: 'old' })
    const updated = prompts.update(capabilityId, '1.0.0', { systemPolicy: '硬约束', userTemplate: 'new {{name}}' })
    assert.equal(updated.id, saved.id)
    assert.equal(updated.user_template, 'new {{name}}')
    assert.equal(updated.system_policy, '硬约束')
    assert.ok(typeof updated.updated_at === 'string' && updated.updated_at !== '')
    assert.throws(() => prompts.update(capabilityId, '9.9.9', { ...BASE }), InvalidRequestError)
    assert.throws(() => prompts.update(999, '1.0.0', { ...BASE }), CapabilityNotFoundError)
  } finally {
    db.close()
  }
})

test('activate/resolveActive：操作者选择的版本单独生效', () => {
  const { db, prompts, capabilityId } = open()
  try {
    prompts.save(capabilityId, { ...BASE, version: '1.0.0', userTemplate: 'v1' })
    prompts.save(capabilityId, { ...BASE, version: '1.0.1', userTemplate: 'v2' })
    assert.equal(prompts.resolveActive(capabilityId), null)
    prompts.activate(capabilityId, '1.0.1')
    assert.equal(prompts.resolveActive(capabilityId)?.version, '1.0.1')
    assert.equal(prompts.resolveActive(capabilityId)?.user_template, 'v2')
    prompts.activate(capabilityId, '1.0.0')
    assert.equal(prompts.resolveActive(capabilityId)?.user_template, 'v1')
    assert.throws(() => prompts.activate(capabilityId, '9.9.9'), InvalidRequestError)
  } finally {
    db.close()
  }
})

test('findVersion：按版本取回；不存在为 null', () => {
  const { db, prompts, capabilityId } = open()
  try {
    prompts.save(capabilityId, { ...BASE, version: '1.0.0', userTemplate: 't' })
    assert.equal(prompts.findVersion(capabilityId, '1.0.0')?.user_template, 't')
    assert.equal(prompts.findVersion(capabilityId, '9.9.9'), null)
  } finally {
    db.close()
  }
})
