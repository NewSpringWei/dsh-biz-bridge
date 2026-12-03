/**
 * v3 `PromptTemplate` 测试：版本号由使用者填写（三段式），skill 化字段随版本保存。
 *
 * 验收门：同能力同版本重复 → 400；只增不删；草稿可编辑、已发布冻结、多个已发布可共存；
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

test('publish：草稿转发布态，多个版本可共存，resolvePublished 取最新', () => {
  const { db, prompts, capabilityId } = open()
  try {
    prompts.save(capabilityId, { ...BASE, version: '1.0.0', userTemplate: 'v1' })
    prompts.save(capabilityId, { ...BASE, version: '1.0.1', userTemplate: 'v2' })
    assert.equal(prompts.resolvePublished(capabilityId), null)
    prompts.publish(capabilityId, '1.0.0')
    assert.equal(prompts.resolvePublished(capabilityId)?.version, '1.0.0')
    prompts.publish(capabilityId, '1.0.1')
    assert.equal(prompts.resolvePublished(capabilityId)?.version, '1.0.1')
    const published = prompts.list(capabilityId).filter(row => row.published)
    assert.deepEqual(published.map(row => row.version).sort(), ['1.0.0', '1.0.1'])
    // 重复发布幂等，且不影响「取最新」的兜底。
    prompts.publish(capabilityId, '1.0.0')
    assert.equal(prompts.resolvePublished(capabilityId)?.version, '1.0.1')
    assert.throws(() => prompts.publish(capabilityId, '9.9.9'), InvalidRequestError)
  } finally {
    db.close()
  }
})

test('resolveEffective：生效指针 → 当前版本引用 → 最新已发布，草稿一律跳过', () => {
  const { db, prompts, capabilityId } = open()
  try {
    prompts.save(capabilityId, { ...BASE, version: '1.0.0', userTemplate: 'v1' })
    prompts.save(capabilityId, { ...BASE, version: '1.0.1', userTemplate: 'v2' })
    prompts.save(capabilityId, { ...BASE, version: '1.0.2', userTemplate: 'v3' })
    prompts.publish(capabilityId, '1.0.0')
    // 未命中任何指针 → 最新已发布版本。
    assert.equal(prompts.resolveEffective(capabilityId, null, null)?.version, '1.0.0')
    // 指针/引用指向草稿时视为未命中，回落到已发布版本。
    assert.equal(prompts.resolveEffective(capabilityId, '1.0.2', null)?.version, '1.0.0')
    assert.equal(prompts.resolveEffective(capabilityId, null, '1.0.1')?.version, '1.0.0')
    prompts.publish(capabilityId, '1.0.1')
    assert.equal(prompts.resolveEffective(capabilityId, '1.0.1', '1.0.0')?.version, '1.0.1')
    assert.equal(prompts.resolveEffective(capabilityId, '9.9.9', '1.0.0')?.version, '1.0.0')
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

test('update：仅草稿可编辑；已发布版本冻结 → 400', () => {
  const { db, prompts, capabilityId } = open()
  try {
    const saved = prompts.save(capabilityId, { ...BASE, version: '1.0.0', userTemplate: 'old' })
    const updated = prompts.update(capabilityId, '1.0.0', { systemPolicy: '硬约束', userTemplate: 'new {{name}}' })
    assert.equal(updated.id, saved.id)
    assert.equal(updated.user_template, 'new {{name}}')
    assert.equal(updated.system_policy, '硬约束')
    assert.ok(typeof updated.updated_at === 'string' && updated.updated_at !== '')
    prompts.publish(capabilityId, '1.0.0')
    assert.throws(() => prompts.update(capabilityId, '1.0.0', { ...BASE }), InvalidRequestError)
    assert.throws(() => prompts.update(capabilityId, '9.9.9', { ...BASE }), InvalidRequestError)
    assert.throws(() => prompts.update(999, '1.0.0', { ...BASE }), CapabilityNotFoundError)
  } finally {
    db.close()
  }
})

test('activate/resolveActive：只能激活已发布版本，生效可切换', () => {
  const { db, prompts, capabilityId } = open()
  try {
    prompts.save(capabilityId, { ...BASE, version: '1.0.0', userTemplate: 'v1' })
    prompts.save(capabilityId, { ...BASE, version: '1.0.1', userTemplate: 'v2' })
    assert.equal(prompts.resolveActive(capabilityId), null)
    assert.throws(() => prompts.activate(capabilityId, '1.0.1'), InvalidRequestError)
    prompts.publish(capabilityId, '1.0.0')
    prompts.publish(capabilityId, '1.0.1')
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
