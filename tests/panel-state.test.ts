/**
 * 面板状态映射（control.ts 的纯函数部分）。
 *
 * 这里只测「探测结论 → 面板语义」的翻译表；探测本身在 service-probe.test.ts，
 * 真启动/停止在 service-stop.test.ts。三块合起来覆盖托管链路。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildHostingGuide, configEditable, mapProbeState } from '../src/panel/control.ts'
import type { HostingEnv } from '../src/service/launcher.ts'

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

function hostingEnv(over: Partial<HostingEnv>): HostingEnv {
  return {
    available: false,
    reason: 'no-plugin',
    nodePath: 'C:\\node\\node.exe',
    cliPath: 'C:\\dsh\\lib\\bin.js',
    bundleRoot: null,
    templatesDir: null,
    tgzPath: 'C:\\pkg\\dsh-biz-bridge-0.2.1.tgz',
    dshHome: 'C:\\dsh-home',
    profileDir: 'C:\\dsh-home\\profiles\\bizbridge',
    ...over,
  }
}

test('buildHostingGuide：no-plugin 便携包拼出随包 node + CLI 的安装命令', () => {
  const guide = buildHostingGuide(
    hostingEnv({
      bundleRoot: 'D:\\bundle',
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      cliPath: 'D:\\bundle\\program\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js',
      templatesDir: 'D:\\bundle\\program\\templates',
    }),
    'bizbridge',
  )
  assert.equal(guide?.reason, 'no-plugin')
  assert.equal(guide?.steps.length, 4)
  assert.equal(guide?.command, '"C:\\Program Files\\nodejs\\node.exe" D:\\bundle\\program\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js plugin --profile bizbridge add C:\\pkg\\dsh-biz-bridge-0.2.1.tgz')
  assert.match(guide?.steps[3] ?? '', /scripts\\init\.cmd/)
})

test('buildHostingGuide：探测不到 CLI / tgz 时退回占位命令且不造假命令', () => {
  const noCli = buildHostingGuide(hostingEnv({ cliPath: '' }), 'bizbridge')
  assert.equal(noCli?.command, null)
  assert.match(noCli?.steps[1] ?? '', /<本插件的 tgz 绝对路径>/)
  assert.match(noCli?.steps[3] ?? '', /DSH_HOME/)

  const noTgz = buildHostingGuide(hostingEnv({ tgzPath: null }), 'bizbridge')
  assert.equal(noTgz?.command, null)
  assert.equal(noTgz?.tgzPath, null)
})

test('buildHostingGuide：no-cli 两步、可用时为 null', () => {
  const guide = buildHostingGuide(hostingEnv({ reason: 'no-cli' }), 'bizbridge')
  assert.equal(guide?.steps.length, 2)
  assert.equal(guide?.command, null)
  assert.equal(buildHostingGuide(hostingEnv({ available: true, reason: null }), 'bizbridge'), null)
})
