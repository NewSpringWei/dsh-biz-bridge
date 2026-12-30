/**
 * 配置归一化与磁盘布局测试（§8）：
 * 单一 runtime 根 schema（草创期破坏性改版）——defaults、派生 data/logs/workspace、
 * client 工作区目录、非法输入校验。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve, join, isAbsolute } from 'node:path'
import { DEFAULTS, normalizeConfig, resolveRuntimeLayout, clientWorkspaceDir, sessionWorkspaceDir } from '../src/config/config.ts'
import { Config } from '../src/index.ts'

const ORIGINAL_CWD = process.cwd()

test('attachments: 开关与上限缺省、归一化、非法值拒绝', () => {
  const c = normalizeConfig(undefined)
  assert.equal(c.attachments.enabled, true)
  assert.equal(c.attachments.maxItems, 10)
  assert.equal(c.attachments.maxFileBytes, 32 * 1024 * 1024)
  assert.equal(c.attachments.maxTotalBytes, 64 * 1024 * 1024)
  assert.equal(c.attachments.fetchTimeout, 30)
  assert.deepEqual(c.attachments.allowedHosts, [])
  assert.deepEqual(c.attachments.outbound.exclude, ['attachments', 'node_modules', '.git', '.ssh', '.aws', '.kube', '.gnupg', '.docker'])

  const custom = normalizeConfig({
    attachments: {
      enabled: false,
      maxItems: 3,
      allowedHosts: ['files.biz.example.com'],
      outbound: { enabled: false, maxFiles: 2, exclude: ['tmp'] },
    },
  })
  assert.equal(custom.attachments.enabled, false)
  assert.equal(custom.attachments.maxItems, 3)
  assert.equal(custom.attachments.maxFileBytes, DEFAULTS.attachments.maxFileBytes)
  assert.deepEqual(custom.attachments.allowedHosts, ['files.biz.example.com'])
  assert.equal(custom.attachments.outbound.enabled, false)
  assert.equal(custom.attachments.outbound.maxFiles, 2)
  assert.equal(custom.attachments.outbound.maxFileBytes, 32 * 1024 * 1024)
  assert.deepEqual(custom.attachments.outbound.exclude, ['tmp'])

  assert.throws(() => normalizeConfig({ attachments: { maxItems: 0 } }), /attachments\.maxItems/)
  assert.throws(() => normalizeConfig({ attachments: { fetchTimeout: 0 } }), /attachments\.fetchTimeout/)
  assert.throws(() => normalizeConfig({ attachments: { enabled: 'yes' as unknown as boolean } }), /attachments\.enabled/)
  assert.throws(() => normalizeConfig({ attachments: { allowedHosts: [''] } }), /allowedHosts/)
  assert.throws(() => normalizeConfig({ attachments: { outbound: { maxFiles: 0 } } }), /outbound\.maxFiles/)
  assert.throws(() => normalizeConfig({ attachments: { outbound: { exclude: [''] } } }), /outbound\.exclude/)
})

test('attachments: schema 缺省值与 DEFAULTS 双源一致（防漂移）', () => {
  // index.ts 的 schemastery schema 与 config.ts 的 DEFAULTS 是两处声明，必须一致
  const fromSchema = Config({}) as { attachments: unknown }
  assert.deepEqual(JSON.parse(JSON.stringify(fromSchema.attachments)), JSON.parse(JSON.stringify(DEFAULTS.attachments)))
})

test('defaults applied when no config given', () => {
  const c = normalizeConfig(undefined)
  assert.equal(c.runtime.path, './runtime')
  assert.equal(c.database.journalMode, 'WAL')
  assert.equal(c.database.busyTimeout, 5000)
  assert.equal(c.auth.timestampWindow, 300)
  assert.equal(c.scheduler.pollInterval, 2)
  assert.equal(c.http.sseKeepalive, 15)
  // 旧键已移除：不再有 database.path / logging
  assert.ok(!('path' in c.database))
  assert.ok(!('logging' in c))
})

test('skillRepository: 缺省未启用、baseUrl 归一化与校验、timeout 范围、schema 与 DEFAULTS 一致', () => {
  const c = normalizeConfig(undefined)
  assert.deepEqual(c.biz.skillRepository, { baseUrl: '', timeoutMs: 5000 })

  const custom = normalizeConfig({
    biz: { skillRepository: { baseUrl: ' http://127.0.0.1:8080/api/app/v1/// ', timeoutMs: 2500 } },
  })
  assert.deepEqual(custom.biz.skillRepository, {
    baseUrl: 'http://127.0.0.1:8080/api/app/v1',
    timeoutMs: 2500,
  })

  assert.throws(
    () => normalizeConfig({ biz: { skillRepository: { baseUrl: 'ftp://example.test/api' } } }),
    /skillRepository\.baseUrl/,
  )
  assert.throws(
    () => normalizeConfig({ biz: { skillRepository: { baseUrl: 'http://user:pass@example.test/api' } } }),
    /skillRepository\.baseUrl/,
  )
  assert.throws(
    () => normalizeConfig({ biz: { skillRepository: { baseUrl: 123 as unknown as string } } }),
    /skillRepository\.baseUrl/,
  )
  assert.throws(
    () => normalizeConfig({ biz: { skillRepository: { timeoutMs: 50 } } }),
    /skillRepository\.timeoutMs/,
  )
  assert.throws(
    () => normalizeConfig({ biz: { skillRepository: { timeoutMs: 60_001 } } }),
    /skillRepository\.timeoutMs/,
  )

  const fromSchema = Config({}) as { biz: { skillRepository: unknown } }
  assert.deepEqual(
    JSON.parse(JSON.stringify(fromSchema.biz.skillRepository)),
    JSON.parse(JSON.stringify(DEFAULTS.biz.skillRepository)),
  )
})

test('speech: 缺省启用并沿用 DSH 语音设置、上限与枚举校验、schema 与 DEFAULTS 一致', () => {
  const c = normalizeConfig(undefined)
  assert.deepEqual(c.biz.speech, {
    enabled: true,
    maxAudioBytes: 2 * 1024 * 1024,
    maxDurationSeconds: 60,
    timeoutMs: 120_000,
    providerId: '',
    language: '',
  })

  const custom = normalizeConfig({
    biz: {
      speech: {
        enabled: false,
        maxAudioBytes: 1_000_000,
        maxDurationSeconds: 30,
        timeoutMs: 5000,
        providerId: ' sensevoice-local ',
        language: ' zh ',
      },
    },
  })
  assert.deepEqual(custom.biz.speech, {
    enabled: false,
    maxAudioBytes: 1_000_000,
    maxDurationSeconds: 30,
    timeoutMs: 5000,
    providerId: 'sensevoice-local',
    language: 'zh',
  })

  assert.throws(() => normalizeConfig({ biz: { speech: { enabled: 'yes' as unknown as boolean } } }), /biz\.speech\.enabled/)
  assert.throws(() => normalizeConfig({ biz: { speech: { maxAudioBytes: 45 } } }), /biz\.speech\.maxAudioBytes/)
  assert.throws(() => normalizeConfig({ biz: { speech: { maxAudioBytes: 4 * 1024 * 1024 + 1 } } }), /biz\.speech\.maxAudioBytes/)
  assert.throws(() => normalizeConfig({ biz: { speech: { maxDurationSeconds: 0 } } }), /biz\.speech\.maxDurationSeconds/)
  assert.throws(() => normalizeConfig({ biz: { speech: { maxDurationSeconds: 121 } } }), /biz\.speech\.maxDurationSeconds/)
  assert.throws(() => normalizeConfig({ biz: { speech: { timeoutMs: 999 } } }), /biz\.speech\.timeoutMs/)
  assert.throws(() => normalizeConfig({ biz: { speech: { timeoutMs: 600_001 } } }), /biz\.speech\.timeoutMs/)
  assert.throws(() => normalizeConfig({ biz: { speech: { providerId: 'bad id!' } } }), /biz\.speech\.providerId/)
  assert.throws(() => normalizeConfig({ biz: { speech: { language: 'zh-CN!' } } }), /biz\.speech\.language/)
  assert.throws(() => normalizeConfig({ biz: { speech: 'x' as never } }), /biz\.speech/)

  const fromSchema = Config({}) as { biz: { speech: unknown } }
  assert.deepEqual(
    JSON.parse(JSON.stringify(fromSchema.biz.speech)),
    JSON.parse(JSON.stringify(DEFAULTS.biz.speech)),
  )
})

test('deep partial override merges with defaults', () => {
  const c = normalizeConfig({
    runtime: { path: '/tmp/bridge-runtime' },
    database: { busyTimeout: 999 },
    scheduler: { maxConcurrency: 3 },
  })
  assert.equal(c.runtime.path, '/tmp/bridge-runtime')
  assert.equal(c.database.busyTimeout, 999)
  assert.equal(c.database.journalMode, 'WAL')
  assert.equal(c.scheduler.maxConcurrency, 3)
  assert.equal(c.scheduler.pollInterval, 2)
})

test('runtime layout derivation: relative base under cwd, fixed children', () => {
  const layout = resolveRuntimeLayout('./runtime')
  assert.ok(isAbsolute(layout.root))
  assert.equal(layout.root, resolve(ORIGINAL_CWD, 'runtime'))
  assert.equal(layout.dataDir, join(layout.root, 'data'))
  assert.equal(layout.logsDir, join(layout.root, 'logs'))
  assert.equal(layout.workspaceDir, join(layout.root, 'workspace'))
  assert.equal(layout.attachmentsDir, join(layout.root, 'attachments'))
  assert.equal(layout.dbFile, join(layout.dataDir, 'dsh-biz-bridge.db'))
  assert.equal(clientWorkspaceDir(layout.workspaceDir, 'biz-a'), join(layout.workspaceDir, 'biz-a'))
  const first = sessionWorkspaceDir(layout.workspaceDir, 'biz-a', 'biz-a:stream:s-1')
  const second = sessionWorkspaceDir(layout.workspaceDir, 'biz-a', 'biz-a:stream:s-2')
  assert.match(first, /[\\/]biz-a[\\/]sessions[\\/][0-9a-f]{16}$/)
  assert.notEqual(first, second)
  assert.equal(first, sessionWorkspaceDir(layout.workspaceDir, 'biz-a', 'biz-a:stream:s-1'))
  assert.equal(first.includes('biz-a:stream'), false)
})

test('runtime layout derivation: absolute root passthrough', () => {
  const layout = resolveRuntimeLayout('D:\\rt')
  assert.equal(layout.root, isAbsolute('D:\\rt') ? 'D:\\rt' : resolve(ORIGINAL_CWD, 'D:\\rt'))
})

test('invalid inputs throw', () => {
  assert.throws(() => normalizeConfig({ runtime: { path: '' } }))
  assert.throws(() => normalizeConfig({ runtime: { path: 42 as unknown as string } }))
  assert.throws(() => normalizeConfig({ database: { busyTimeout: -1 } }))
  assert.throws(() => normalizeConfig({ database: { journalMode: '' } }))
  assert.throws(() => normalizeConfig({ auth: { timestampWindow: -1 } }))
  assert.throws(() => normalizeConfig({ auth: { clients: [{ clientId: 'x', publicKey: '' }] } }))
  assert.throws(() => normalizeConfig({ scheduler: { pollInterval: 0 } }))
  assert.throws(() => normalizeConfig({ http: { sseKeepalive: 0 } }))
})
