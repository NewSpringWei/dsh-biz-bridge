/**
 * P4 `biz_*` 迁移测试（exec-capability-core.md §2.1）。
 *
 * 验收门：新库升到 `BIZ_SCHEMA_VERSION` 并建出全部 biz_* 表；重复打开幂等；
 * 没有 biz 表的老库被补齐且 tasks 表结构不变；库版本超前或迁移脚本失败时
 * 抛 `E_SCHEMA_MIGRATION`（服务宁可起不来，也不在半迁移状态运行）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BridgeDb } from '../src/core/db.ts'
import { BIZ_SCHEMA_VERSION, BIZ_MIGRATIONS, runBizMigrations, type MigratableDb } from '../src/biz/schema.ts'
import { CapabilityStore } from '../src/biz/capability-store.ts'
import { PromptTemplate } from '../src/biz/prompt-template.ts'
import { BizError } from '../src/shared/errors.ts'
import { skillMd } from './skill-fixture.ts'

/** 全部 `biz_*` 表（v3 起新增 grant 与 capability_version，测试要跟着 schema 演进）。 */
const BIZ_TABLES = [
  'biz_admin_session',
  'biz_artifact',
  'biz_audit',
  'biz_capability',
  'biz_capability_grant',
  'biz_capability_version',
  'biz_client',
  'biz_prompt',
  'biz_usage_daily',
] as const

function open(path: string): BridgeDb {
  return new BridgeDb({ path, journalMode: 'wal', busyTimeout: 5000 })
}

function withTempDir(run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'biz-migrate-'))
  try {
    run(join(dir, 'bridge.db'))
  } finally {
    // Windows 上偶发句柄未释放导致 EPERM，重试几次再放弃。
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

function readNames(path: string, sql: string): string[] {
  const conn = new DatabaseSync(path)
  try {
    const rows = conn.prepare(sql).all() as unknown as Array<Record<string, unknown>>
    return rows.map(row => String(row.name))
  } finally {
    conn.close()
  }
}

function readUserVersion(path: string): number {
  const conn = new DatabaseSync(path)
  try {
    const row = conn.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined
    return Number(row?.user_version ?? 0)
  } finally {
    conn.close()
  }
}

test('新库：建出全部 biz_* 表并把 user_version 写成 BIZ_SCHEMA_VERSION', () => {
  withTempDir((path) => {
    open(path).close()
    const names = readNames(path, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    for (const table of BIZ_TABLES) assert.ok(names.includes(table), `缺少表 ${table}`)
    assert.equal(readUserVersion(path), BIZ_SCHEMA_VERSION)
    // v6：用量表带四个 token 细分列（tokens 仍是总量）。
    const usageColumns = readNames(path, 'PRAGMA table_info(biz_usage_daily)')
    for (const column of ['calls', 'tokens', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens']) {
      assert.ok(usageColumns.includes(column), `biz_usage_daily 缺少列 ${column}`)
    }
  })
})

test('幂等：重复打开同一库不重复迁移、不报错', () => {
  withTempDir((path) => {
    open(path).close()
    open(path).close()
    assert.equal(readUserVersion(path), BIZ_SCHEMA_VERSION)
    const names = readNames(path, "SELECT name FROM sqlite_master WHERE type='table'")
    for (const table of BIZ_TABLES) assert.ok(names.includes(table))
  })
})

test('v12：撤回 4.5 上下文供给后，新库不含其专用表且从 v11 升级时删除', () => {
  withTempDir((path) => {
    open(path).close()
    const fresh = readNames(path, "SELECT name FROM sqlite_master WHERE type='table'")
    for (const table of ['biz_capability_context_source', 'biz_context_snapshot']) {
      assert.ok(!fresh.includes(table), `新库不应再包含 ${table}`)
    }

    // 模拟 v11 存量库：表存在且 user_version=11，再次打开只执行迁移 12。
    const conn = new DatabaseSync(path)
    conn.exec('CREATE TABLE biz_capability_context_source (id INTEGER PRIMARY KEY)')
    conn.exec('CREATE TABLE biz_context_snapshot (id INTEGER PRIMARY KEY)')
    conn.exec('PRAGMA user_version = 11')
    conn.close()

    open(path).close()
    const upgraded = readNames(path, "SELECT name FROM sqlite_master WHERE type='table'")
    for (const table of ['biz_capability_context_source', 'biz_context_snapshot']) {
      assert.ok(!upgraded.includes(table), `v11 升级后应删除 ${table}`)
    }
    assert.equal(readUserVersion(path), BIZ_SCHEMA_VERSION)
  })
})

test('老库兼容：缺 biz_* 表且 user_version=0 时补齐，且 tasks 表结构不变', () => {
  withTempDir((path) => {
    // 先造出真实的 tasks 表（当前版本建库），再退回"老库"：删 biz 表 + 版本归零。
    open(path).close()
    const conn = new DatabaseSync(path)
    const before = (conn.prepare('PRAGMA table_info(tasks)').all() as unknown as Array<{ name: unknown }>)
      .map(column => String(column.name))
    for (const table of BIZ_TABLES) conn.exec(`DROP TABLE ${table}`)
    conn.exec('PRAGMA user_version = 0')
    conn.close()

    open(path).close()

    const names = readNames(path, "SELECT name FROM sqlite_master WHERE type='table'")
    for (const table of BIZ_TABLES) assert.ok(names.includes(table), `缺少表 ${table}`)
    const check = new DatabaseSync(path)
    const after = (check.prepare('PRAGMA table_info(tasks)').all() as unknown as Array<{ name: unknown }>)
      .map(column => String(column.name))
    check.close()
    assert.deepEqual(after, before)
    assert.equal(readUserVersion(path), BIZ_SCHEMA_VERSION)
  })
})

test('库版本高于插件：抛 E_SCHEMA_MIGRATION，不静默降级', () => {
  const conn = new DatabaseSync(':memory:')
  try {
    conn.exec('PRAGMA user_version = 99')
    assert.throws(
      () => runBizMigrations(conn as unknown as MigratableDb),
      (error: unknown) => {
        assert.ok(error instanceof BizError, '应抛 BizError')
        assert.equal(error.code, 'E_SCHEMA_MIGRATION')
        return true
      },
    )
  } finally {
    conn.close()
  }
})

test('迁移脚本失败：回滚并抛 E_SCHEMA_MIGRATION', () => {
  const executed: string[] = []
  const fake: MigratableDb = {
    exec(sql: string): void {
      executed.push(sql)
      if (sql === BIZ_MIGRATIONS[1]) throw new Error('disk I/O error')
    },
    prepare(_sql: string): { get(): Record<string, unknown> } {
      return { get: () => ({ user_version: 0 }) }
    },
  }
  assert.throws(
    () => runBizMigrations(fake),
    (error: unknown) => {
      assert.ok(error instanceof BizError)
      assert.equal(error.code, 'E_SCHEMA_MIGRATION')
      assert.match(error.message, /disk I\/O error/)
      return true
    },
  )
  assert.equal(executed[0], 'BEGIN')
  assert.equal(executed.at(-1), 'ROLLBACK')
})

test('v7：历史被能力版本引用的提示词补发布态，未引用的草稿保持未发布', () => {
  withTempDir((path) => {
    {
      const db = open(path)
      try {
        const capability = new CapabilityStore(db).create({ slug: 'chat' })
        const prompts = new PromptTemplate(db)
        prompts.save(capability.id, { version: '1.0.0', skillMd: skillMd('chat', '测试 Skill', '引用版'), userTemplate: 't' })
        prompts.save(capability.id, { version: '1.0.1', skillMd: skillMd('chat', '测试 Skill', '草稿'), userTemplate: 't' })
        // 历史发布记录：能力版本 2.0.0 引用提示词 1.0.0（旧库中该模板仍 published=0）。
        new CapabilityStore(db).publishVersion({
          capabilityId: capability.id,
          version: '2.0.0',
          promptVersion: '1.0.0',
        })
      } finally {
        db.close()
      }
    }
    // 退回 v6 并清掉发布态，模拟旧库。
    {
      const conn = new DatabaseSync(path)
      try {
        conn.exec('UPDATE biz_prompt SET published = 0')
        for (const column of [
          'source_kind', 'source_name', 'source_version', 'source_sha512',
          'source_updated_at', 'source_synced_at', 'source_content_hash',
        ]) {
          conn.exec(`ALTER TABLE biz_prompt DROP COLUMN ${column}`)
        }
        conn.exec('ALTER TABLE biz_prompt DROP COLUMN skill_md')
        conn.exec('DROP TABLE biz_setting')
        conn.exec('PRAGMA user_version = 6')
      } finally {
        conn.close()
      }
    }
    open(path).close() // 触发 v7 迁移
    const conn = new DatabaseSync(path)
    try {
      const rows = conn.prepare('SELECT version, published FROM biz_prompt ORDER BY version').all() as unknown as Array<{
        version: unknown
        published: unknown
      }>
      assert.deepEqual(
        rows.map(row => [String(row.version), Number(row.published)]),
        [['1.0.0', 1], ['1.0.1', 0]],
      )
    } finally {
      conn.close()
    }
    assert.equal(readUserVersion(path), BIZ_SCHEMA_VERSION)
  })
})
