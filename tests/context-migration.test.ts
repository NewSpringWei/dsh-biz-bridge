/**
 * v0.3（0.2.2）biz schema v8/v9/v10/v11 迁移 + 迁移前强制备份测试。
 *
 * 覆盖：新库直达 v11 不备份；真实 v7 文件库升级前生成 VACUUM INTO 一致性备份（校验完整性/
 * 版本/sha256/元数据）、保留既有数据与表；备份失败→E_SCHEMA_MIGRATION、连接关闭、原库仍是 v7
 * 且未建新表；移除故障后重开成功；库版本超前不备份直接拒绝；重复打开幂等。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BridgeDb } from '../src/core/db.ts'
import { BIZ_SCHEMA_VERSION } from '../src/biz/schema.ts'
import { backupBeforeBizMigration, needsPreMigrationBackup } from '../src/core/biz-migration-backup.ts'
import { BizError } from '../src/shared/errors.ts'

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-migrate-'))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

function open(path: string): BridgeDb {
  return new BridgeDb({ path, journalMode: 'wal', busyTimeout: 5000 })
}

interface RawDb {
  exec(sql: string): void
  prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined; all(...params: unknown[]): Array<Record<string, unknown>> }
  close(): void
}
function rawOpen(path: string, readOnly = false): RawDb {
  const Ctor = DatabaseSync as unknown as new (p: string, o?: { readOnly?: boolean }) => RawDb
  return readOnly ? new Ctor(path, { readOnly: true }) : new Ctor(path)
}

/** 造一个真实的 v7 文件库：先由当前版本建满并写入探针数据，再删去 v8 的两个表、v9 的 skill_md 列与 v10 的来源列与 v11 的 biz_setting 表并回退 user_version=7。 */
function makeV7FileDb(dbPath: string): void {
  const db = open(dbPath)
  db.exec(`INSERT INTO biz_audit (at, actor, action, target, detail, result)
           VALUES ('2026-01-01T00:00:00.000Z', 'admin', 'probe.before', 'x', '{"keep":true}', 'ok')`)
  db.exec(`INSERT INTO biz_context_snapshot (request_id, client_id, capability_id, capability_slug, session_id, biz_id, outcome, context_text, created_at)
           VALUES ('r-tmp', 'acme', 1, 'c', 's', 'b', 'ok', 'tmp', '2026-01-01T00:00:00.000Z')`)
  db.close()
  const raw = rawOpen(dbPath)
  raw.exec('DROP TABLE biz_context_snapshot')
  raw.exec('DROP TABLE biz_capability_context_source')
  raw.exec('DROP TABLE biz_setting')
  for (const column of [
    'source_kind', 'source_name', 'source_version', 'source_sha512',
    'source_updated_at', 'source_synced_at', 'source_content_hash',
  ]) {
    raw.exec(`ALTER TABLE biz_prompt DROP COLUMN ${column}`)
  }
  raw.exec('ALTER TABLE biz_prompt DROP COLUMN skill_md')
  raw.exec('PRAGMA user_version = 7')
  raw.close()
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

test('新库直达 v11、不触发备份、无 backups 目录；重复打开幂等', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'bridge.db')
    const db = open(dbPath)
    try {
      assert.equal(BIZ_SCHEMA_VERSION, 11)
      assert.equal(db.bizMigrationBackup, null)
      assert.deepEqual(db.bizMigration, { from: 0, to: 11 })
      assert.equal(existsSync(join(dir, 'backups')), false)
      const version = db.prepare('PRAGMA user_version').get()
      assert.equal(Number(version?.user_version), 11)
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'biz_context%' ORDER BY name").all().map(r => String(r.name))
      assert.deepEqual(tables, ['biz_context_snapshot'])
      const cols = db.prepare('PRAGMA table_info(biz_capability_context_source)').all().map(r => String(r.name))
      assert.deepEqual(cols, ['id', 'capability_id', 'client_id', 'server_url', 'tool_name', 'enabled', 'on_failure', 'created_by', 'created_at', 'updated_by', 'updated_at'])
      const snapCols = db.prepare('PRAGMA table_info(biz_context_snapshot)').all().map(r => String(r.name))
      assert.deepEqual(snapCols, ['id', 'request_id', 'client_id', 'capability_id', 'capability_slug', 'session_id', 'biz_id', 'outcome', 'error_kind', 'http_status', 'duration_ms', 'context_bytes', 'context_text', 'created_at'])
      const promptCols = db.prepare('PRAGMA table_info(biz_prompt)').all().map(r => String(r.name))
      assert.ok(promptCols.includes('skill_md'), 'v9 应新增 biz_prompt.skill_md')
      assert.ok(promptCols.includes('source_kind'), 'v10 应新增 biz_prompt.source_kind')
      assert.ok(promptCols.includes('source_name'), 'v10 应新增 biz_prompt.source_name')
      assert.ok(promptCols.includes('source_version'), 'v10 应新增 biz_prompt.source_version')
      assert.ok(promptCols.includes('source_sha512'), 'v10 应新增 biz_prompt.source_sha512')
      assert.ok(promptCols.includes('source_updated_at'), 'v10 应新增 biz_prompt.source_updated_at')
      assert.ok(promptCols.includes('source_synced_at'), 'v10 应新增 biz_prompt.source_synced_at')
      assert.ok(promptCols.includes('source_content_hash'), 'v10 应新增 biz_prompt.source_content_hash')
      const settingTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'biz_setting'").get()
      assert.equal(settingTable?.name, 'biz_setting', 'v11 应建出 biz_setting 表')
      const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_biz_%context%' ORDER BY name").all().map(r => String(r.name))
      assert.deepEqual(indexes, [
        'idx_biz_capability_context_source_client',
        'idx_biz_context_snapshot_client_biz',
        'idx_biz_context_snapshot_created',
        'idx_biz_context_snapshot_session',
      ])
      // 新表默认值/约束：enabled 默认 0、on_failure 默认 skip（与 ContextStore/管理台一致）；CHECK 拒绝非法值。
      db.exec(`INSERT INTO biz_capability_context_source (capability_id, client_id, server_url, created_by, created_at, updated_by, updated_at)
               VALUES (1, 'acme', 'https://a.test/mcp', 'admin', '2026-01-01T00:00:00.000Z', 'admin', '2026-01-01T00:00:00.000Z')`)
      const row = db.prepare('SELECT * FROM biz_capability_context_source WHERE capability_id = 1').get()
      assert.equal(Number(row?.enabled), 0)
      assert.equal(String(row?.tool_name), 'get_context')
      assert.equal(String(row?.on_failure), 'skip')
      assert.throws(() => db.exec(`INSERT INTO biz_capability_context_source (capability_id, client_id, server_url, created_at, updated_at) VALUES (1, 'acme', 'https://b.test/mcp', 'x', 'x')`), /UNIQUE/)
      assert.throws(() => db.exec(`INSERT INTO biz_capability_context_source (capability_id, client_id, server_url, enabled, on_failure, created_at, updated_at) VALUES (2, 'acme', 'https://c.test/mcp', 2, 'block', 'x', 'x')`), /CHECK/)
    } finally {
      db.close()
    }
    const again = open(dbPath)
    try {
      assert.equal(again.bizMigrationBackup, null)
      assert.deepEqual(again.bizMigration, { from: 11, to: 11 })
      assert.equal(existsSync(join(dir, 'backups')), false)
      assert.equal(again.prepare('SELECT * FROM biz_capability_context_source WHERE capability_id = 1').all().length, 1)
    } finally {
      again.close()
    }
  })
})

test(':memory: 不触发备份；needsPreMigrationBackup 仅对已有的滞后文件库为真', () => {
  const memory = new BridgeDb({ path: ':memory:', journalMode: 'memory', busyTimeout: 5000 })
  try {
    assert.equal(memory.bizMigrationBackup, null)
    assert.deepEqual(memory.bizMigration, { from: 0, to: 11 })
  } finally {
    memory.close()
  }
  assert.equal(needsPreMigrationBackup(':memory:', 7, 9), false)
  withTempDir((dir) => {
    const dbPath = join(dir, 'bridge.db')
    assert.equal(needsPreMigrationBackup(dbPath, 7, 9), false, 'nonexistent file is not a backup candidate')
    writeFileSync(dbPath, '')
    assert.equal(needsPreMigrationBackup(dbPath, 0, 9), false)
    assert.equal(needsPreMigrationBackup(dbPath, 8, 9), true)
    assert.equal(needsPreMigrationBackup(dbPath, 9, 9), false)
    assert.equal(needsPreMigrationBackup(dbPath, 10, 9), false)
    assert.equal(needsPreMigrationBackup(dbPath, 7, 9), true)
    assert.equal(needsPreMigrationBackup(dbPath, 1, 7), true)
  })
})

test('真实 v7 库升级：先 VACUUM INTO 备份并校验（user_version=7/完整性/sha256/meta），再迁到 v11，旧数据保留', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'bridge.db')
    makeV7FileDb(dbPath)
    // 确认夹具确实是 v7 且没有 v8 表。
    const before = rawOpen(dbPath, true)
    assert.equal(Number(before.prepare('PRAGMA user_version').get()?.user_version), 7)
    assert.equal(before.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE name = 'biz_context_snapshot'").get()?.c, 0)
    before.close()

    const db = open(dbPath)
    try {
      const backup = db.bizMigrationBackup
      assert.ok(backup !== null, 'v7 → v11 must create a backup')
      assert.equal(backup.from, 7)
      assert.equal(backup.to, 11)
      assert.deepEqual(db.bizMigration, { from: 7, to: 11 })
      assert.ok(backup.path.startsWith(join(dir, 'backups')))
      assert.ok(backup.path.includes('pre-v11-from-v7-'))
      assert.ok(backup.path.endsWith('.db'))
      assert.ok(existsSync(backup.path))
      assert.ok(existsSync(backup.metaPath))
      assert.equal(backup.bytes, statSync(backup.path).size)
      assert.equal(backup.sha256, sha256(backup.path))
      assert.match(backup.sha256, /^[0-9a-f]{64}$/)
      const meta = JSON.parse(readFileSync(backup.metaPath, 'utf8')) as Record<string, unknown>
      assert.equal(meta.from, 7)
      assert.equal(meta.to, 11)
      assert.equal(meta.sha256, backup.sha256)
      assert.equal(meta.bytes, backup.bytes)
      assert.equal(meta.path, backup.path)
      assert.equal(meta.sourceFile, dbPath)

      // 主库已迁到 v11：新表/列存在、旧探针数据保留、v8 临时行已被备份（主库不再含 r-tmp，因为它是被删除的 v8 夹具数据）。
      assert.equal(Number(db.prepare('PRAGMA user_version').get()?.user_version), 11)
      const auditRows = db.prepare("SELECT * FROM biz_audit WHERE action = 'probe.before'").all()
      assert.equal(auditRows.length, 1)
      assert.equal(String(auditRows[0].actor), 'admin')
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM biz_context_snapshot').get()?.c, 0)
      db.exec(`INSERT INTO biz_context_snapshot (request_id, client_id, capability_id, capability_slug, session_id, biz_id, outcome, created_at)
               VALUES ('r-new', 'acme', 1, 'c', 's', 'b', 'empty', '2026-01-02T00:00:00.000Z')`)

      // 备份文件是独立的 v7 快照：只读打开完整性 ok、user_version=7、无 v8 表、旧数据在。
      const backupDb = rawOpen(backup.path, true)
      try {
        const integrity = backupDb.prepare('PRAGMA integrity_check').all().map(r => String(Object.values(r)[0]))
        assert.deepEqual(integrity, ['ok'])
        assert.equal(Number(backupDb.prepare('PRAGMA user_version').get()?.user_version), 7)
        assert.equal(backupDb.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE name LIKE 'biz_context%'").get()?.c, 0)
        assert.equal(backupDb.prepare("SELECT COUNT(*) AS c FROM biz_audit WHERE action = 'probe.before'").get()?.c, 1)
      } finally {
        backupDb.close()
      }
      // 备份后对主库的写入不影响备份文件（重新只读打开仍无新行）。
      const after = rawOpen(backup.path, true)
      try {
        assert.equal(after.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE name LIKE 'biz_context%'").get()?.c, 0)
        assert.equal(after.prepare("SELECT COUNT(*) AS c FROM biz_audit WHERE action = 'probe.before'").get()?.c, 1)
      } finally {
        after.close()
      }
    } finally {
      db.close()
    }

    // 再次打开：已是最新，不再备份、不再迁移。
    const again = open(dbPath)
    try {
      assert.equal(again.bizMigrationBackup, null)
      assert.deepEqual(again.bizMigration, { from: 11, to: 11 })
      assert.equal(again.prepare("SELECT COUNT(*) AS c FROM biz_context_snapshot WHERE request_id = 'r-new'").get()?.c, 1)
    } finally {
      again.close()
    }
  })
})

test('备份失败：E_SCHEMA_MIGRATION(backup_failed)、连接关闭、原库保持 v7 且不建新表；移除故障后重开成功', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'bridge.db')
    makeV7FileDb(dbPath)
    // 故障注入：backups 路径被普通文件占用 → mkdirSync 失败 → 备份失败。
    writeFileSync(join(dir, 'backups'), 'blocker')
    assert.throws(
      () => open(dbPath),
      (error: unknown) => {
        assert.ok(error instanceof BizError)
        assert.equal(error.code, 'E_SCHEMA_MIGRATION')
        assert.equal(error.details.reason, 'backup_failed')
        assert.match(error.message, /pre-migration backup failed/)
        return true
      },
    )
    // 原库未被迁移：仍是 v7、无 v8 表、探针数据仍在、旧版行为可继续用。
    const probe = rawOpen(dbPath)
    try {
      assert.equal(Number(probe.prepare('PRAGMA user_version').get()?.user_version), 7)
      assert.equal(probe.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE name IN ('biz_context_snapshot','biz_capability_context_source')").get()?.c, 0)
      assert.equal(probe.prepare("SELECT COUNT(*) AS c FROM biz_audit WHERE action = 'probe.before'").get()?.c, 1)
    } finally {
      probe.close()
    }
    // 未产生半成品备份文件（backups 仍是故障注入的普通文件）。
    assert.equal(statSync(join(dir, 'backups')).isFile(), true)

    // 移除故障后重开成功并生成备份。
    unlinkSync(join(dir, 'backups'))
    const db = open(dbPath)
    try {
      assert.deepEqual(db.bizMigration, { from: 7, to: 11 })
      assert.ok(db.bizMigrationBackup !== null)
      assert.equal(db.bizMigrationBackup.from, 7)
      assert.equal(db.bizMigrationBackup.sha256, sha256(db.bizMigrationBackup.path))
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM biz_audit WHERE action = 'probe.before'").get()?.c, 1)
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM biz_capability_context_source').get()?.c, 0)
    } finally {
      db.close()
    }
  })
})

test('库版本超前：不备份、直接 E_SCHEMA_MIGRATION，原库 user_version 不变', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'bridge.db')
    makeV7FileDb(dbPath)
    const raw = rawOpen(dbPath)
    raw.exec('PRAGMA user_version = 99')
    raw.close()
    assert.throws(
      () => open(dbPath),
      (error: unknown) => error instanceof BizError && error.code === 'E_SCHEMA_MIGRATION' && /newer than this plugin supports/.test(error.message),
    )
    assert.equal(existsSync(join(dir, 'backups')), false)
    const check = rawOpen(dbPath, true)
    try {
      assert.equal(Number(check.prepare('PRAGMA user_version').get()?.user_version), 99)
      assert.equal(check.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE name = 'biz_context_snapshot'").get()?.c, 0)
    } finally {
      check.close()
    }
  })
})

test('backupBeforeBizMigration：可注入时钟与备份目录，元数据 ISO 时间与唯一文件名', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'bridge.db')
    makeV7FileDb(dbPath)
    const raw = rawOpen(dbPath)
    try {
      const backupDir = join(dir, 'custom-backups')
      const info = backupBeforeBizMigration(raw, dbPath, 7, 8, {
        now: () => new Date('2026-12-16T03:04:05.678Z'),
        backupDir,
      })
      assert.equal(info.createdAt, '2026-12-16T03:04:05.678Z')
      assert.equal(info.path, join(backupDir, 'pre-v8-from-v7-2026-12-16T03-04-05-678Z.db'))
      assert.equal(info.metaPath, `${info.path}.meta.json`)
      assert.equal(info.bytes, statSync(info.path).size)
      assert.equal(info.sha256, sha256(info.path))
      // 同一时刻再次备份 → 文件名追加 -1，不覆盖首份。
      const second = backupBeforeBizMigration(raw, dbPath, 7, 8, {
        now: () => new Date('2026-12-16T03:04:05.678Z'),
        backupDir,
      })
      assert.notEqual(second.path, info.path)
      assert.ok(second.path.endsWith('-1.db'))
      assert.equal(second.sha256, info.sha256)
    } finally {
      raw.close()
    }
  })
})
