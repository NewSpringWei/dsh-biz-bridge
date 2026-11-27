/**
 * P4 能力平台数据层 —— `biz_*` 表版本与迁移（exec-capability-core.md §2.1/§2.2）。
 *
 * - 版本号存 SQLite 头部的 `PRAGMA user_version`，与 tasks 层共用同一个库文件、
 *   但不共用版本语义：tasks 层没有版本号（`CREATE TABLE IF NOT EXISTS` 兜底），
 *   biz 层从 0 独立演进到 `BIZ_SCHEMA_VERSION`。
 * - 每一步迁移只允许 CREATE TABLE / CREATE INDEX / ALTER TABLE ADD COLUMN；
 *   禁止 DROP / RENAME / 改列类型 / 改已有表约束（老库只增不减）。
 * - 迁移在 `BridgeDb` 构造末尾执行，先于任何路由注册；失败抛
 *   `BizError('E_SCHEMA_MIGRATION')`，让服务起不来，避免半迁移状态运行。
 */

import { BizError } from '../shared/errors.ts'

/** 当前 biz 层 schema 版本。新增一组表/列时 +1，并补一条 `BIZ_MIGRATIONS`。 */
export const BIZ_SCHEMA_VERSION = 2

/**
 * 迁移只需要的最小连接面（`BridgeDb` 内部的 `DbConnection` 结构兼容）：
 * 读 `PRAGMA user_version`、执行 DDL、写回版本。
 */
export interface MigratableDb {
  exec(sql: string): void
  prepare(sql: string): {
    get(...params: Array<string | number | null>): Record<string, unknown> | undefined
  }
}

/**
 * 版本 n 的迁移脚本：把库从 n-1 升到 n。
 * SQL 里一条语句一个 `;`，整段在单个事务内执行。
 */
export const BIZ_MIGRATIONS: Readonly<Record<number, string>> = {
  1: `
-- biz_client：client 权威源（取代配置 auth.clients，配置只作首启种子）
CREATE TABLE IF NOT EXISTS biz_client (
  client_id     TEXT PRIMARY KEY,
  public_key    TEXT NOT NULL,
  scope         TEXT NOT NULL DEFAULT '[]',
  display_name  TEXT NOT NULL DEFAULT '',
  authorize_url TEXT,
  status        TEXT NOT NULL DEFAULT 'active',
  note          TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

-- biz_capability：能力注册表（一个 client 下若干 slug，各自绑定路由与认证模式）
CREATE TABLE IF NOT EXISTS biz_capability (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id       TEXT NOT NULL,
  slug            TEXT NOT NULL,
  route           TEXT NOT NULL,
  auth_mode       TEXT NOT NULL DEFAULT 'authorize',
  enabled         INTEGER NOT NULL DEFAULT 1,
  current_version TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (client_id, slug),
  UNIQUE (route)
);

CREATE INDEX IF NOT EXISTS idx_biz_capability_client ON biz_capability (client_id);

-- biz_artifact：SDK 制品元数据（文件落在 <runtime>/capabilities/<client>/<slug>/<version>/sdk.js）
CREATE TABLE IF NOT EXISTS biz_artifact (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id     TEXT NOT NULL,
  capability_id INTEGER NOT NULL,
  version       TEXT NOT NULL,
  sha256        TEXT NOT NULL,
  size          INTEGER NOT NULL,
  path          TEXT NOT NULL,
  uploaded_by   TEXT,
  uploaded_at   TEXT NOT NULL,
  published     INTEGER NOT NULL DEFAULT 0,
  UNIQUE (capability_id, version)
);

-- biz_prompt：提示词模板版本（发布态由 published 表达，历史版本只增不删）
CREATE TABLE IF NOT EXISTS biz_prompt (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  capability_id INTEGER NOT NULL,
  version       TEXT NOT NULL,
  system_policy TEXT NOT NULL DEFAULT '',
  user_template TEXT NOT NULL DEFAULT '',
  published     INTEGER NOT NULL DEFAULT 0,
  created_by    TEXT,
  created_at    TEXT NOT NULL,
  UNIQUE (capability_id, version)
);

-- biz_admin_session：管理面会话（只存 token 的 sha256，不存明文）
CREATE TABLE IF NOT EXISTS biz_admin_session (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_biz_admin_session_expires ON biz_admin_session (expires_at);

-- biz_usage_daily：用量（只记不拦，按自然日聚合）
CREATE TABLE IF NOT EXISTS biz_usage_daily (
  client_id     TEXT NOT NULL,
  capability_id INTEGER NOT NULL,
  day           TEXT NOT NULL,
  calls         INTEGER NOT NULL DEFAULT 0,
  tokens        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (client_id, capability_id, day)
);

-- biz_audit：审计（只 INSERT，不改不删）
CREATE TABLE IF NOT EXISTS biz_audit (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at     TEXT NOT NULL,
  actor  TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  result TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_biz_audit_at ON biz_audit (at);
CREATE INDEX IF NOT EXISTS idx_biz_audit_action ON biz_audit (action);
`,
  2: `
-- v2：client 级模型锁定（管理台新建/编辑 client 时必选 provider/model/reasoning）
ALTER TABLE biz_client ADD COLUMN model_provider TEXT NOT NULL DEFAULT '';
ALTER TABLE biz_client ADD COLUMN model_name TEXT NOT NULL DEFAULT '';
ALTER TABLE biz_client ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT '';
`,
}

/** 读当前 biz schema 版本；库头部异常时归零交由迁移报错。 */
function readUserVersion(conn: MigratableDb): number {
  const row = conn.prepare('PRAGMA user_version').get()
  const raw = row?.user_version
  const value = Number(raw ?? 0)
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

/**
 * 把库从当前 `user_version` 逐步迁移到 `BIZ_SCHEMA_VERSION`。
 *
 * @returns 迁移前后的版本号（已是最新时 from === to）。
 * @throws BizError('E_SCHEMA_MIGRATION') 迁移脚本失败，或库版本高于插件版本。
 */
export function runBizMigrations(conn: MigratableDb): { from: number; to: number } {
  const from = readUserVersion(conn)
  if (from > BIZ_SCHEMA_VERSION) {
    throw new BizError(
      'E_SCHEMA_MIGRATION',
      `biz schema version ${from} is newer than this plugin supports (${BIZ_SCHEMA_VERSION})`,
      { from, supported: BIZ_SCHEMA_VERSION },
    )
  }
  let version = from
  while (version < BIZ_SCHEMA_VERSION) {
    const step = version + 1
    const sql = BIZ_MIGRATIONS[step]
    if (sql === undefined) {
      throw new BizError('E_SCHEMA_MIGRATION', `biz schema migration ${step} is missing`, { from, step })
    }
    try {
      conn.exec('BEGIN')
      conn.exec(sql)
      conn.exec(`PRAGMA user_version = ${step}`)
      conn.exec('COMMIT')
    } catch (error) {
      try {
        conn.exec('ROLLBACK')
      } catch {
        // 回滚失败不掩盖原始错误。
      }
      const message = error instanceof Error ? error.message : String(error)
      throw new BizError(
        'E_SCHEMA_MIGRATION',
        `biz schema migration ${step} failed: ${message}`,
        { from, step },
      )
    }
    version = step
  }
  return { from, to: version }
}
