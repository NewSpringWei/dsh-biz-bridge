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
    assert.throws(() => quota.record('acme', -1, { calls: 1 }), InvalidRequestError)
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

test('record：capabilityId 0 表示平台 API 用量（一代 RSA 流式/回调）', () => {
  const { db, quota } = open()
  try {
    const row = quota.record('acme', 0, { calls: 1 }, new Date('2026-11-25T00:00:00Z'))
    assert.equal(row.capability_id, 0)
    assert.equal(row.calls, 1)
  } finally {
    db.close()
  }
})

test('summary：按客户端 + UTC 日聚合（忽略能力维度）并按日倒序', () => {
  const { db, quota, capabilityId } = open()
  try {
    quota.record('acme', capabilityId, { calls: 1, tokens: 10 }, new Date('2026-11-24T00:00:00Z'))
    quota.record('acme', capabilityId, { calls: 1, tokens: 5 }, new Date('2026-11-25T00:00:00Z'))
    quota.record('acme', 0, { calls: 2, tokens: 7 }, new Date('2026-11-25T00:00:00Z'))
    quota.record('other', 0, { calls: 3 }, new Date('2026-11-24T00:00:00Z'))
    const all = quota.summary()
    assert.equal(all.length, 3)
    assert.equal(all[0].client_id, 'acme')
    assert.equal(all[0].day, '2026-11-25')
    assert.equal(all[0].calls, 3)
    assert.equal(all[0].tokens, 12)
    // 区间含端点
    const window = quota.summary({ from: '2026-11-25', to: '2026-11-25' })
    assert.deepEqual(window.map((row) => row.client_id), ['acme'])
    assert.equal(quota.summary({ clientId: 'other' }).length, 1)
    assert.throws(() => quota.summary({ from: '2026/11/25' }), InvalidRequestError)
    assert.throws(() => quota.summary({ to: '2026-11-99x' }), InvalidRequestError)
  } finally {
    db.close()
  }
})

test('requests：按 client + UTC 日返回请求明细（来自 tasks，只带计量字段）', () => {
  const { db, quota } = open()
  try {
    const now = '2026-11-25T03:00:00.000Z'
    db.createTask({ id: 't1', clientId: 'acme', bizId: 'b1', replaySeq: 0, sessionId: 's1', prompt: 'hi', type: 'stream', params: {}, priority: 0, scheduledAt: now, now })
    db.createTask({ id: 't2', clientId: 'acme', bizId: 'b2', replaySeq: 0, sessionId: 's2', prompt: 'hi', type: 'callback', params: {}, callbackUrl: 'http://example.com/cb', priority: 0, scheduledAt: now, now })
    db.createTask({ id: 't3', clientId: 'other', bizId: 'b3', replaySeq: 0, sessionId: 's3', prompt: 'hi', type: 'stream', params: {}, priority: 0, scheduledAt: now, now })
    db.markProcessing('t1', now)
    db.completeTask('t1', { result: 'ok', usage: { totalTokens: 42, inputTokens: 12, outputTokens: 30 }, isCallback: false, now })
    const rows = quota.requests({ clientId: 'acme', day: '2026-11-25' })
    assert.equal(rows.length, 2)
    const completed = rows.find((row) => row.id === 't1')
    assert.ok(completed !== undefined)
    assert.deepEqual(completed.usage, { totalTokens: 42, inputTokens: 12, outputTokens: 30 })
    assert.equal(completed.completed_at, now)
    assert.equal(completed.type, 'stream')
    assert.equal(rows.find((row) => row.id === 't3'), undefined)
    assert.equal(quota.requests({ day: '2026-11-25' }).length, 3)
    assert.throws(() => quota.requests({ clientId: 'acme', day: 'bad' }), InvalidRequestError)
    assert.equal(quota.requests({ clientId: 'nobody', day: '2026-11-25' }).length, 0)
  } finally {
    db.close()
  }
})

test('summary：传 tzOffsetMinutes 时按本地日从 tasks 聚合', () => {
  const { db, quota } = open()
  try {
    const lateUtc = '2026-11-25T20:00:00.000Z' // 东八区 11-26 04:00
    const earlyUtc = '2026-11-25T03:00:00.000Z' // 东八区 11-25 11:00
    db.createTask({ id: 't1', clientId: 'acme', bizId: 'b1', replaySeq: 0, sessionId: 's1', prompt: 'hi', type: 'stream', params: {}, priority: 0, scheduledAt: lateUtc, now: lateUtc })
    db.createTask({ id: 't2', clientId: 'acme', bizId: 'b2', replaySeq: 0, sessionId: 's2', prompt: 'hi', type: 'callback', params: {}, callbackUrl: 'http://example.com/cb', priority: 0, scheduledAt: earlyUtc, now: earlyUtc })
    db.markProcessing('t1', lateUtc)
    db.completeTask('t1', { result: 'ok', usage: { totalTokens: 42, inputTokens: 12, outputTokens: 30 }, isCallback: false, now: lateUtc })
    const rows = quota.summary({ clientId: 'acme', tzOffsetMinutes: 480 })
    assert.equal(rows.length, 2)
    const byDay = new Map(rows.map((row) => [row.day, row]))
    assert.equal(byDay.get('2026-11-26')?.calls, 1)
    assert.equal(byDay.get('2026-11-26')?.tokens, 42)
    assert.equal(byDay.get('2026-11-26')?.input_tokens, 12)
    assert.equal(byDay.get('2026-11-25')?.calls, 1)
    assert.equal(byDay.get('2026-11-25')?.tokens, 0)
    // 本地日区间过滤（含端点）
    const window = quota.summary({ clientId: 'acme', from: '2026-11-26', to: '2026-11-26', tzOffsetMinutes: 480 })
    assert.deepEqual(window.map((row) => row.day), ['2026-11-26'])
    assert.throws(() => quota.summary({ tzOffsetMinutes: 9000 }), InvalidRequestError)
  } finally {
    db.close()
  }
})

test('requestsPage：按本地日分页返回请求明细', () => {
  const { db, quota } = open()
  try {
    const base = Date.parse('2026-11-25T20:00:00.000Z')
    for (const index of [0, 1, 2]) {
      const at = new Date(base + index * 1000).toISOString()
      const id = 'p' + index
      db.createTask({ id, clientId: 'acme', bizId: id, replaySeq: 0, sessionId: 's-' + id, prompt: 'hi', type: 'stream', params: {}, priority: 0, scheduledAt: at, now: at })
    }
    const first = quota.requestsPage({ clientId: 'acme', day: '2026-11-26', tzOffsetMinutes: 480, page: 1, pageSize: 2 })
    assert.equal(first.total, 3)
    assert.equal(first.items.length, 2)
    const second = quota.requestsPage({ clientId: 'acme', day: '2026-11-26', tzOffsetMinutes: 480, page: 2, pageSize: 2 })
    assert.equal(second.items.length, 1)
    // 不传时区时仍按 UTC 日
    assert.equal(quota.requestsPage({ clientId: 'acme', day: '2026-11-25', pageSize: 10 }).total, 3)
    assert.equal(quota.requestsPage({ clientId: 'acme', day: '2026-11-24', pageSize: 10 }).total, 0)
    assert.throws(() => quota.requestsPage({ day: '2026-11-26', page: 0 }), InvalidRequestError)
    assert.throws(() => quota.requestsPage({ day: '2026-11-26', pageSize: 200 }), InvalidRequestError)
    assert.throws(() => quota.requestsPage({ day: '2026-11-26', tzOffsetMinutes: 5000 }), InvalidRequestError)
  } finally {
    db.close()
  }
})
