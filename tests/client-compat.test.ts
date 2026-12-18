/**
 * 客户端兼容性展示与已删除槽位回归（DSH 0.3.0-rc.4 适配）。
 *
 * client.js 的插件详情页「兼容性」卡把 engines 写成了字面量；rc.1 适配时
 * 只改了 package.json，卡片仍显示 ^0.2.2-rc.5 / ≥ 22。这里锁住三件事：
 *   1. 中英文两处 compatDshValue 与 package.json engines.dsh 一致；
 *   2. 中英文两处 compatNodeValue 与 package.json engines.node 一致；
 *   3. 不再注册宿主 0.3.0 已删除的 settings.plugins.tab 入口。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  engines: { node: string; dsh: string }
}
const client = readFileSync(join(root, 'client.js'), 'utf8')

function valuesOf(key: string): string[] {
  return [...client.matchAll(new RegExp(`${key}:\\s*'([^']+)'`, 'g'))].map(match => match[1]!)
}

test('兼容性卡：中英文 compatDshValue 与 package.json engines.dsh 一致', () => {
  const values = valuesOf('compatDshValue')
  assert.equal(values.length, 2, 'zh/en 各应有一处 compatDshValue')
  for (const value of values) assert.equal(value, pkg.engines.dsh)
})

test('兼容性卡：中英文 compatNodeValue 与 package.json engines.node 一致', () => {
  const values = valuesOf('compatNodeValue')
  assert.equal(values.length, 2, 'zh/en 各应有一处 compatNodeValue')
  for (const value of values) assert.equal(value, pkg.engines.node)
})

test('client.js 不再注册 settings.plugins.tab 入口与 ui.showPluginsTab', () => {
  assert.doesNotMatch(client, /'settings\.plugins\.tab'/)
  assert.doesNotMatch(client, /showPluginsTab/)
})
