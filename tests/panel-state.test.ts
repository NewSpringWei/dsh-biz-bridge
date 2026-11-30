/**
 * 面板状态映射（control.ts 的纯函数部分）。
 *
 * 这里只测「探测结论 → 面板语义」的翻译表；探测本身在 service-probe.test.ts，
 * 真启动/停止在 service-stop.test.ts。三块合起来覆盖托管链路。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { configEditable, mapProbeState } from '../src/panel/control.ts'

test('mapProbeState：running → started，可 stop，不可改配置', () => {
  const mapped = mapProbeState('running', true)
  assert.deepEqual(mapped, { state: 'started', reason: 'healthy', actions: ['stop', 'logs'] })
})

test('mapProbeState：unreachable → conflicted，可 stop 兜底', () => {
  const mapped = mapProbeState('unreachable', true)
  assert.deepEqual(mapped, {
    state: 'conflicted',
    reason: 'process-alive-but-unhealthy',
    actions: ['stop', 'logs'],
  })
})

test('mapProbeState：external → 只读展示，不给启停', () => {
  const mapped = mapProbeState('external', true)
  assert.deepEqual(mapped, { state: 'external', reason: 'foreign-instance', actions: ['logs'] })
})

test('mapProbeState：stale → orphaned；托管不可用时不给 start', () => {
  assert.deepEqual(mapProbeState('stale', true), {
    state: 'orphaned',
    reason: 'stale-instance',
    actions: ['start'],
  })
  assert.deepEqual(mapProbeState('stale', false), {
    state: 'orphaned',
    reason: 'stale-instance',
    actions: [],
  })
})

test('mapProbeState：托管可用才是 stopped，否则 unmanaged', () => {
  assert.deepEqual(mapProbeState('stopped', true), {
    state: 'stopped',
    reason: 'stopped',
    actions: ['start', 'logs'],
  })
  assert.deepEqual(mapProbeState('stopped', false), {
    state: 'unmanaged',
    reason: 'no-cli',
    actions: [],
  })
})

test('configEditable：跑着不可改；外部实例占端口反而要允许改', () => {
  assert.equal(configEditable('running', true), false)
  assert.equal(configEditable('unreachable', true), false)
  assert.equal(configEditable('external', true), true)
  assert.equal(configEditable('stale', true), true)
  assert.equal(configEditable('stopped', true), true)
  assert.equal(configEditable('stopped', false), false)
})
