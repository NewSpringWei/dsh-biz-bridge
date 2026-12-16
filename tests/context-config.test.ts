/**
 * v0.3 上下文拓展接口配置段 `biz.context`：默认值与校验（启动即拒绝非法配置）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig } from '../src/config/config.ts'
import { CONTEXT_CONFIG_DEFAULTS, resolveContextConfig } from '../src/biz/context-contract.ts'

test('biz.context 默认值：与契约常量一致（超时 3000ms / 32KiB / 受信源空 / 私网默认拒绝 / 快照 30 天）', () => {
  const c = normalizeConfig(undefined)
  assert.deepEqual(c.biz.context, CONTEXT_CONFIG_DEFAULTS)
  assert.deepEqual(c.biz.context, {
    timeoutMs: 3000,
    maxBytes: 32768,
    trustedOrigins: [],
    allowPrivateAddresses: false,
    snapshotRetentionDays: 30,
    snapshotMaxRows: 50000,
    snapshotMaxBytes: 200 * 1024 * 1024,
  })
  // 默认数组不共享可变引用。
  c.biz.context.trustedOrigins.push('https://mutated.test')
  assert.deepEqual(normalizeConfig(undefined).biz.context.trustedOrigins, [])
  // 既有 biz 字段不受影响。
  assert.equal(c.biz.authorizeTimeoutMs, 5000)
  assert.equal(c.biz.artifactMaxBytes, 2 * 1024 * 1024)
})

test('biz.context 自定义值：受信 origins 规范化/去重，边界值接受', () => {
  const c = normalizeConfig({
    biz: {
      context: {
        timeoutMs: 30000,
        maxBytes: 65536,
        trustedOrigins: ['https://ctx.example.test:8443', ' https://ctx.example.test:8443 ', 'http://127.0.0.1:18080'],
        allowPrivateAddresses: true,
        snapshotRetentionDays: 3650,
        snapshotMaxRows: 1_000_000,
        snapshotMaxBytes: 1024,
      },
    },
  })
  assert.deepEqual(c.biz.context, {
    timeoutMs: 30000,
    maxBytes: 65536,
    trustedOrigins: ['https://ctx.example.test:8443', 'http://127.0.0.1:18080'],
    allowPrivateAddresses: true,
    snapshotRetentionDays: 3650,
    snapshotMaxRows: 1_000_000,
    snapshotMaxBytes: 1024,
  })
  const min = normalizeConfig({ biz: { context: { timeoutMs: 100, maxBytes: 1, snapshotRetentionDays: 1, snapshotMaxRows: 1, snapshotMaxBytes: 100 * 1024 * 1024 * 1024 } } })
  assert.equal(min.biz.context.timeoutMs, 100)
  assert.equal(min.biz.context.maxBytes, 1)
  assert.equal(min.biz.context.snapshotRetentionDays, 1)
  assert.equal(min.biz.context.snapshotMaxRows, 1)
  assert.equal(min.biz.context.snapshotMaxBytes, 100 * 1024 * 1024 * 1024)
  // 部分提供：其余回落默认。
  const partial = normalizeConfig({ biz: { context: { allowPrivateAddresses: true } } })
  assert.equal(partial.biz.context.allowPrivateAddresses, true)
  assert.equal(partial.biz.context.timeoutMs, 3000)
})

test('biz.context 非法值启动即拒绝（以 dsh-biz-bridge: config biz.context. 开头）', () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ timeoutMs: 99 }, /biz\.context\.timeoutMs must be an integer between 100 and 30000/],
    [{ timeoutMs: 30001 }, /biz\.context\.timeoutMs/],
    [{ timeoutMs: 1500.5 }, /biz\.context\.timeoutMs/],
    [{ timeoutMs: '3000' }, /biz\.context\.timeoutMs/],
    [{ maxBytes: 0 }, /biz\.context\.maxBytes must be an integer between 1 and 65536/],
    [{ maxBytes: 65537 }, /biz\.context\.maxBytes/],
    [{ maxBytes: 1.5 }, /biz\.context\.maxBytes/],
    [{ trustedOrigins: 'https://a.test' }, /biz\.context\.trustedOrigins must be an array/],
    [{ trustedOrigins: [''] }, /trustedOrigins entries/],
    [{ trustedOrigins: ['ftp://a.test'] }, /trustedOrigins entries/],
    [{ trustedOrigins: ['https://a.test/path'] }, /trustedOrigins entries/],
    [{ trustedOrigins: ['https://a.test/?x=1'] }, /trustedOrigins entries/],
    [{ trustedOrigins: ['https://user:pw@a.test'] }, /trustedOrigins entries/],
    [{ trustedOrigins: ['a.test'] }, /trustedOrigins entries/],
    [{ trustedOrigins: [123] }, /trustedOrigins entries/],
    [{ allowPrivateAddresses: 'yes' }, /allowPrivateAddresses must be a boolean/],
    [{ snapshotRetentionDays: 0 }, /biz\.context\.snapshotRetentionDays must be an integer between 1 and 3650/],
    [{ snapshotRetentionDays: 3651 }, /snapshotRetentionDays/],
    [{ snapshotMaxRows: 0 }, /snapshotMaxRows must be an integer between 1 and 1000000/],
    [{ snapshotMaxRows: 1_000_001 }, /snapshotMaxRows/],
    [{ snapshotMaxBytes: 1023 }, /snapshotMaxBytes must be an integer between 1024/],
    [{ snapshotMaxBytes: 100 * 1024 * 1024 * 1024 + 1 }, /snapshotMaxBytes/],
  ]
  for (const [context, pattern] of cases) {
    assert.throws(
      () => normalizeConfig({ biz: { context } as never }),
      (error: unknown) => error instanceof Error && error.message.startsWith('dsh-biz-bridge: config biz.context.') && pattern.test(error.message),
      `expected rejection for ${JSON.stringify(context)}`,
    )
  }
  assert.throws(() => normalizeConfig({ biz: { context: null as never } }), /biz\.context must be an object/)
  assert.throws(() => normalizeConfig({ biz: { context: [] as never } }), /biz\.context must be an object/)
})

test('resolveContextConfig：夹具半截配置回退/夹紧，不抛出', () => {
  assert.deepEqual(resolveContextConfig(), CONTEXT_CONFIG_DEFAULTS)
  assert.deepEqual(resolveContextConfig(null), CONTEXT_CONFIG_DEFAULTS)
  assert.equal(resolveContextConfig({ timeoutMs: 1 }).timeoutMs, 3000)
  assert.equal(resolveContextConfig({ timeoutMs: 500 }).timeoutMs, 500)
  assert.equal(resolveContextConfig({ maxBytes: 999999 }).maxBytes, 32768)
  assert.equal(resolveContextConfig({ maxBytes: 1000 }).maxBytes, 1000)
  assert.equal(resolveContextConfig({ snapshotRetentionDays: 0 }).snapshotRetentionDays, 30)
  assert.equal(resolveContextConfig({ snapshotMaxRows: 0 }).snapshotMaxRows, 50000)
  assert.equal(resolveContextConfig({ snapshotMaxBytes: 1 }).snapshotMaxBytes, 200 * 1024 * 1024)
  assert.equal(resolveContextConfig({ allowPrivateAddresses: true }).allowPrivateAddresses, true)
  assert.deepEqual(resolveContextConfig({ trustedOrigins: ['https://a.test', 1 as unknown as string] }).trustedOrigins, ['https://a.test'])
})
