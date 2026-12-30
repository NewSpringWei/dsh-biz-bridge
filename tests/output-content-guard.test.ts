/**
 * 输出窄规则观察：只识别本系统路径/PEM 私钥标题，只记规则名与计数，不回显内容。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  observeCompletedOutput,
  scanOutputSensitivePatterns,
} from '../src/core/output-content-guard.ts'
import type { BridgeRuntime } from '../src/shared/runtime.ts'

const ROOT = 'F:\\work\\dsh-home\\dsh-biz-bridge-home\\runtime'

test('输出窄规则：普通业务回复不命中', () => {
  const raw = JSON.stringify({ thinking: '补全字段', reply: '故障类型请选择「硬件故障」', data: { fields: {}, notes: [] } })
  assert.deepEqual(scanOutputSensitivePatterns(raw, [ROOT]), { rules: [], hits: 0 })
})

test('输出窄规则：JSON 转义后的 runtime 路径与安装目录段都能命中', () => {
  const raw = JSON.stringify({
    thinking: '读取附件',
    reply: `附件在 ${join(ROOT, 'workspace', 'hc-approval', 'sessions', 'abc', 'x.txt')}`,
    data: {},
  })
  const observation = scanOutputSensitivePatterns(raw, [ROOT, join(ROOT, 'workspace')])
  assert.ok(observation.rules.includes('runtime_path'))
  assert.ok(observation.hits >= 1)
  assert.ok(observation.rules.includes('bridge_install_path'))

  // 磁盘其他位置的安装目录仍能被第二类规则识别；普通业务字段不会。
  const other = JSON.stringify({ reply: '路径 D:\\tools\\dsh-biz-bridge\\docs\\guide.md', data: {} })
  assert.deepEqual(scanOutputSensitivePatterns(other, [ROOT]).rules, ['bridge_install_path'])
})

test('输出窄规则：PEM 私钥块标题命中，普通文本不命中', () => {
  const raw = JSON.stringify({
    reply: '-----BEGIN PRIVATE KEY-----\nMIIB...\n-----END PRIVATE KEY-----',
    data: {},
  })
  const observation = scanOutputSensitivePatterns(raw, [ROOT])
  assert.deepEqual(observation.rules, ['pem_private_key'])
  assert.equal(observation.hits, 1)
  assert.deepEqual(scanOutputSensitivePatterns('公钥 -----BEGIN PUBLIC KEY-----', [ROOT]).rules, [])
})

test('输出观察：只在日志记规则名与计数，不记录原文/路径/密钥，且不改回复', () => {
  const dir = mkdtempSync(join(tmpdir(), 'biz-output-guard-'))
  try {
    const calls: Array<{ module: string; message: string; data?: Record<string, unknown> }> = []
    const runtime = {
      config: { runtime: { path: join(dir, 'runtime') } },
      fileLogger: {
        warn: (module: string, message: string, data?: Record<string, unknown>) => calls.push({ module, message, data }),
      },
    } as unknown as BridgeRuntime
    const secretPath = join(dir, 'runtime', 'workspace', 'hc-approval', 'sessions', 'abc', 'note.txt')
    const pem = '-----BEGIN PRIVATE KEY-----'
    const raw = JSON.stringify({ thinking: 'x', reply: `见 ${secretPath} ${pem}`, data: {} })
    const before = raw
    const observation = observeCompletedOutput(runtime, {
      taskId: 'task-1', clientId: 'hc-approval', capabilityId: 3, channel: 'stream',
    }, raw)
    assert.deepEqual([...observation.rules].sort(), ['pem_private_key', 'runtime_path'])
    assert.equal(raw, before, '观察不修改回复')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].module, 'output-guard')
    const logged = JSON.stringify(calls[0])
    assert.ok(!logged.includes('note.txt'), '日志不得包含匹配内容')
    assert.ok(!logged.includes('PRIVATE KEY'), '日志不得包含私钥标题')
    assert.ok(calls[0].data?.mode === 'observe')
    assert.deepEqual(calls[0].data?.rules, observation.rules)
    assert.equal(calls[0].data?.hits, observation.hits)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
