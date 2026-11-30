/**
 * P4 `QuotaMeter` 测试（exec-capability-core.md §3.7）。
 *
 * 验收门：同一天多次调用累加；跨天分桶；非法增量拒绝；按 client/day 过滤。
 * 语义是「只记不拦」——没有阈值判断，写不进去才是错误。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BridgeDb } from '../src/core/db.ts'
import { CapabilityStore } from '../src/biz/capability-store.ts'
import { QuotaMeter, recordUsageTokens, usageDay, usageDeltaFromUsage } from '../src/biz/quota.ts'
import { InvalidRequestError } from '../src/shared/errors.ts'

function open(): { db: BridgeDb; quota: QuotaMeter; capabilityId: number } {
  const db = new BridgeDb({ path: ':memory:', journalMode: 'wal', busyTimeout: 5000 })
  const capability = new CapabilityStore(db).create({ clientId: 'acme', slug: 'chat' })
  return { db, quota: new QuotaMeter(db), capabilityId: capability.id }
}

test('record：同一自然日 calls/tokens 累加', () => {
  const { db, quota, capabilityId } = open()
  try {
    const day = new Date('2026-11-25T03:00:00Z')
    quota.record('acme', capabilityId, { calls: 1, tokens: 100 }, day)
    const row = quota.record('acme', capabilityId, { calls: 2, tokens: 50 }, day)
    assert.equal(row.day, '2026-11-25')
    assert.equal(row.calls, 3)
    assert.equal(row.tokens, 150)
    assert.deepEqual(quota.snapshot('acme', capabilityId, '2026-11-25'), row)
  } finally {
    db.close()
  }
})

test('record：跨 UTC 自然日分桶', () => {
  const { db, quota, capabilityId } = open()
  try {
    quota.record('acme', capabilityId, { calls: 1 }, new Date('2026-11-25T23:59:59Z'))
    quota.record('acme', capabilityId, { calls: 1 }, new Date('2026-11-26T00:00:01Z'))
    assert.equal(quota.snapshot('acme', capabilityId, '2026-11-25')?.calls, 1)
    assert.equal(quota.snapshot('acme', capabilityId, '2026-11-26')?.calls, 1)
  } finally {
    db.close()
  }
})

test('record：非法增量/参数 → InvalidRequestError', () => {
  const { db, quota, capabilityId } = open()
  try {
    assert.throws(() => quota.record('acme', capabilityId, {}), InvalidRequestError)
    assert.throws(() => quota.record('acme', capabilityId, { calls: -1 }), InvalidRequestError)
    assert.throws(() => quota.record('acme', capabilityId, { tokens: 1.5 }), InvalidRequestError)
    assert.throws(() => quota.record('', capabilityId, { calls: 1 }), InvalidRequestError)
    assert.throws(() => quota.record('acme', 0, { calls: 1 }), InvalidRequestError)
  } finally {
    db.close()
  }
})

test('record：缺省字段按 0 处理', () => {
  const { db, quota, capabilityId } = open()
  try {
    const row = quota.record('acme', capabilityId, { tokens: 7 }, new Date('2026-11-25T00:00:00Z'))
    assert.equal(row.calls, 0)
    assert.equal(row.tokens, 7)
  } finally {
    db.close()
  }
})

test('snapshot：无记录返回 null', () => {
  const { db, quota, capabilityId } = open()
  try {
    assert.equal(quota.snapshot('acme', capabilityId, '2026-11-25'), null)
  } finally {
    db.close()
  }
})

test('list：按 client / day 过滤并倒序', () => {
  const { db, quota, capabilityId } = open()
  try {
    quota.record('acme', capabilityId, { calls: 1 }, new Date('2026-11-24T00:00:00Z'))
    quota.record('acme', capabilityId, { calls: 2 }, new Date('2026-11-25T00:00:00Z'))
    quota.record('other', capabilityId, { calls: 3 }, new Date('2026-11-25T00:00:00Z'))
    assert.equal(quota.list().length, 3)
    assert.equal(quota.list().map(row => row.day)[0], '2026-11-25')
    assert.equal(quota.list({ clientId: 'acme' }).length, 2)
    assert.equal(quota.list({ day: '2026-11-25' }).length, 2)
    assert.throws(() => quota.list({ limit: 0 }), InvalidRequestError)
  } finally {
    db.close()
  }
})

test('usageDay：UTC 口径与 toISOString 前 10 位一致', () => {
  assert.equal(usageDay(new Date('2026-11-25T23:59:59Z')), '2026-11-25')
  assert.equal(usageDay(new Date('2026-11-25T16:00:00Z')), '2026-11-25')
})

test('record：input/output/cacheRead/cacheWrite 分列累加，tokens 缺省按四项和推导', () => {
  const { db, quota, capabilityId } = open()
  try {
    const day = new Date('2026-11-25T00:00:00Z')
    let row = quota.record('acme', capabilityId, {
      calls: 1,
      inputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 5,
    }, day)
    assert.equal(row.tokens, 65)
    assert.equal(row.input_tokens, 10)
    assert.equal(row.output_tokens, 20)
    assert.equal(row.cache_read_tokens, 30)
    assert.equal(row.cache_write_tokens, 5)

    // 显式 tokens 时以它为准，细分列仍然各自累加。
    row = quota.record('acme', capabilityId, { tokens: 100, inputTokens: 1, outputTokens: 2 }, day)
    assert.equal(row.calls, 1)
    assert.equal(row.tokens, 165)
    assert.equal(row.input_tokens, 11)
    assert.equal(row.output_tokens, 22)
    assert.equal(row.cache_read_tokens, 30)
    assert.equal(row.cache_write_tokens, 5)
  } finally {
    db.close()
  }
})

test('usageDeltaFromUsage：totalTokens 优先、兼容 snake_case、全 0 返回 null', () => {
  assert.deepEqual(
    usageDeltaFromUsage({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, totalTokens: 100 }),
    { tokens: 100, inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
  )
  assert.deepEqual(
    usageDeltaFromUsage({ input_tokens: 5, output_tokens: 6 }),
    { tokens: 11, inputTokens: 5, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0 },
  )
  assert.equal(usageDeltaFromUsage({ inputTokens: 0 }), null)
  assert.equal(usageDeltaFromUsage(null), null)
  assert.equal(usageDeltaFromUsage(undefined), null)
  // 非法值（负数 / 小数 / 非数字）按缺失处理。
  assert.deepEqual(
    usageDeltaFromUsage({ inputTokens: -1, outputTokens: 1.5, cacheReadTokens: 7 }),
    { tokens: 7, inputTokens: 0, outputTokens: 0, cacheReadTokens: 7, cacheWriteTokens: 0 },
  )
})

test('recordUsageTokens：有 token 才写行，没有时不产生空行', () => {
  const { db, quota, capabilityId } = open()
  try {
    assert.equal(recordUsageTokens(quota, 'acme', capabilityId, { totalTokens: 0 }), null)
    assert.equal(quota.list().length, 0)
    const row = recordUsageTokens(quota, 'acme', capabilityId, { inputTokens: 3, outputTokens: 4 })
    assert.ok(row !== null)
    assert.equal(row.tokens, 7)
    assert.equal(row.input_tokens, 3)
    assert.equal(row.output_tokens, 4)
    assert.equal(row.calls, 0)
  } finally {
    db.close()
  }
})
