/**
 * 技能仓库连接配置（管理台覆盖值）存储测试：归一化/校验、显式停用与重置、审计。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openBridgeDb } from '../src/core/db.ts'
import { AuditLog } from '../src/biz/audit.ts'
import { SkillRepositorySettingsStore } from '../src/biz/skill-repository-settings.ts'
import { InvalidRequestError } from '../src/shared/errors.ts'

test('无覆盖返回 null；写入覆盖归一化并持久化，空 baseUrl 表示显式停用', () => {
  const db = openBridgeDb({ path: ':memory:', journalMode: 'MEMORY', busyTimeout: 1000 })
  const auditLog = new AuditLog(db)
  supportTestStore(assert, db, auditLog)
  db.close()
})

function supportTestStore(assert, db, auditLog) {
  const settings = new SkillRepositorySettingsStore(db, { audit: auditLog })
  assert.equal(settings.get(), null)

  const saved = settings.set({ baseUrl: ' http://127.0.0.1:8080/api/app/v1/// ', timeoutMs: 2500 })
  assert.deepEqual(saved, { baseUrl: 'http://127.0.0.1:8080/api/app/v1', timeoutMs: 2500 })
  assert.deepEqual(settings.get(), saved)

  // 仅更新地址时 timeout 回落到默认值
  const withoutTimeout = settings.set({ baseUrl: 'https://skills.example.test/api/app/v1' })
  assert.deepEqual(withoutTimeout, { baseUrl: 'https://skills.example.test/api/app/v1', timeoutMs: 5000 })
  assert.deepEqual(settings.get(), withoutTimeout)

  // 空串覆盖 = 显式停用（区别于 null = 无覆盖，回退 profile）
  const disabled = settings.set({ baseUrl: '' })
  assert.deepEqual(disabled, { baseUrl: '', timeoutMs: 5000 })
  assert.deepEqual(settings.get(), { baseUrl: '', timeoutMs: 5000 })

  assert.throws(() => settings.set({ baseUrl: 'ftp://example.test/api' }), InvalidRequestError)
  assert.throws(() => settings.set({ baseUrl: 'http://user:pass@example.test/api' }), InvalidRequestError)
  assert.throws(() => settings.set({ baseUrl: 'http://example.test/api?x=1' }), InvalidRequestError)
  assert.throws(() => settings.set({ baseUrl: 'http://example.test/api#frag' }), InvalidRequestError)
  assert.throws(() => settings.set({ baseUrl: 'http://example.test/api', timeoutMs: 50 }), InvalidRequestError)
  assert.throws(() => settings.set({ baseUrl: 'http://example.test/api', timeoutMs: 60_001 }), InvalidRequestError)

  settings.clear()
  assert.equal(settings.get(), null)

  const actions = db.prepare("SELECT action FROM biz_audit WHERE action LIKE 'skillRepository.config.%' ORDER BY id").all()
  assert.deepEqual(actions.map((row) => String(row.action)), [
    'skillRepository.config.saved',
    'skillRepository.config.saved',
    'skillRepository.config.saved',
    'skillRepository.config.cleared',
  ])
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM biz_setting').get()?.c, 0)
}
