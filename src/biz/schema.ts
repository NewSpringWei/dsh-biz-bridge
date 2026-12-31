/**
 * P4 能力平台数据层 —— `biz_*` 表版本与迁移（exec-capability-core.md §2.1/§2.2）。
 *
 * - 版本号存 SQLite 头部的 `PRAGMA user_version`，与 tasks 层共用同一个库文件、
 *   但不共用版本语义：tasks 层没有版本号（`CREATE TABLE IF NOT EXISTS` 兜底），
 *   biz 层从 0 独立演进到 `BIZ_SCHEMA_VERSION`。
 * - 迁移总体只增不减：不 RENAME / 不改列类型 / 不改已有表约束；唯一例外是为**整块撤回的
 *   功能**新增一条迁移 DROP 其专用表（v12 删除已撤回的 4.5 上下文供给两张表）。历史迁移
 *   文本不改，新库按 1..v 依次执行，老库升级同样经过该迁移。
 * - 迁移在 `BridgeDb` 构造末尾执行，先于任何路由注册；失败抛
 *   `BizError('E_SCHEMA_MIGRATION')`，让服务起不来，避免半迁移状态运行。
 */

import { BizError } from '../shared/errors.ts'

/** 当前 biz 层 schema 版本。新增一组表/列时 +1，并补一条 `BIZ_MIGRATIONS`。 */
export const BIZ_SCHEMA_VERSION = 12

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
  3: `
-- v3：能力不再绑定 client；新增「分配（grant）」与「能力版本历史」；
-- 提示词升级为 skill 式描述；路由归一为 /bizbridge/cap/<slug>/。
ALTER TABLE biz_capability ADD COLUMN name TEXT NOT NULL DEFAULT '';
ALTER TABLE biz_capability ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE biz_capability ADD COLUMN version_updated_at TEXT;

ALTER TABLE biz_prompt ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE biz_prompt ADD COLUMN when_to_use TEXT NOT NULL DEFAULT '';
ALTER TABLE biz_prompt ADD COLUMN examples TEXT NOT NULL DEFAULT '';
ALTER TABLE biz_prompt ADD COLUMN output_contract TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS biz_capability_grant (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  capability_id INTEGER NOT NULL,
  client_id     TEXT NOT NULL,
  confirm_url   TEXT,
  status        TEXT NOT NULL DEFAULT 'active',
  granted_by    TEXT NOT NULL DEFAULT 'admin',
  granted_at    TEXT NOT NULL,
  revoked_at    TEXT,
  note          TEXT,
  UNIQUE (capability_id, client_id)
);

CREATE INDEX IF NOT EXISTS idx_biz_capability_grant_client ON biz_capability_grant (client_id);
CREATE INDEX IF NOT EXISTS idx_biz_capability_grant_capability ON biz_capability_grant (capability_id);

CREATE TABLE IF NOT EXISTS biz_capability_version (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  capability_id    INTEGER NOT NULL,
  version          TEXT NOT NULL,
  artifact_version TEXT,
  prompt_version   TEXT,
  note             TEXT,
  created_by       TEXT,
  created_at       TEXT NOT NULL,
  UNIQUE (capability_id, version)
);

CREATE INDEX IF NOT EXISTS idx_biz_capability_version_capability ON biz_capability_version (capability_id);

-- 旧数据：client 绑定的能力 = 公共能力 + 该 client 的一条分配记录。
INSERT OR IGNORE INTO biz_capability_grant (capability_id, client_id, confirm_url, status, granted_by, granted_at, note)
  SELECT id, client_id, NULL, 'active', 'migration', created_at, 'migrated from client-bound capability'
  FROM biz_capability
  WHERE client_id <> '';

UPDATE biz_capability SET name = slug WHERE name = '';

UPDATE biz_capability
  SET route = '/bizbridge/cap/' || slug || '/'
  WHERE client_id <> ''
    AND route <> '/bizbridge/cap/' || slug || '/'
    AND NOT EXISTS (
      SELECT 1 FROM biz_capability other
      WHERE other.id <> biz_capability.id
        AND other.route = '/bizbridge/cap/' || biz_capability.slug || '/'
    );

-- slug 在旧库里可以跨 client 重复；只清理不重复的行，重复行保留旧绑定不影响新能力池。
UPDATE biz_capability
  SET client_id = ''
  WHERE client_id <> ''
    AND NOT EXISTS (
      SELECT 1 FROM biz_capability other
      WHERE other.id <> biz_capability.id AND other.slug = biz_capability.slug
    );

-- 旧提示词版本是纯整数（1、2…）；统一成三段式，便于与能力版本并列展示。
UPDATE biz_prompt SET version = version || '.0.0' WHERE version NOT LIKE '%.%.%';
`,
  4: `
-- v4：能力详情页由操作者手动选择生效的制品/模板版本；SDK 制品增加描述。
ALTER TABLE biz_artifact ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE biz_capability ADD COLUMN active_artifact_version TEXT;
ALTER TABLE biz_capability ADD COLUMN active_prompt_version TEXT;
`,
  5: `
-- v5：能力版本与提示词模板增加更新时间（查看弹窗展示创建/更新时间；旧行回退 created_at）。
ALTER TABLE biz_prompt ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
ALTER TABLE biz_capability_version ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
`,
  6: `
-- v6：用量细分 token 消耗（输入/输出/缓存读/缓存写）；tokens 继续存总量。
ALTER TABLE biz_usage_daily ADD COLUMN input_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE biz_usage_daily ADD COLUMN output_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE biz_usage_daily ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE biz_usage_daily ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0;
`,
  7: `
-- v7：提示词三态化——草稿（published=0）可编辑、已发布（published=1）冻结；
-- 允许同一能力多个已发布版本共存，便于历史能力版本回切。
-- 历史库中被能力版本或生效指针引用的旧模板补发布态，否则回切时无法激活。
UPDATE biz_prompt
   SET published = 1
 WHERE published = 0
   AND (
     EXISTS (
       SELECT 1 FROM biz_capability_version v
        WHERE v.capability_id = biz_prompt.capability_id
          AND v.prompt_version = biz_prompt.version
     )
     OR EXISTS (
       SELECT 1 FROM biz_capability c
        WHERE c.id = biz_prompt.capability_id
          AND c.active_prompt_version = biz_prompt.version
     )
    );
`,
  // v8（0.2.2）：上下文拓展接口（MCP 上下文供给，设计 v0.3 §4）。
  // 来源声明：(能力, client) 至多一条；默认关闭（enabled=0）。
  // 注意：v8 原建表时 on_failure 的列默认值是历史值 'block'；2026-12-30 起 DDL 默认改为
  // 'skip'，与最初 D7（缺省可选降级并保留缺失标记）及 ContextStore/管理台默认一致。
  // 存量库的列默认无法在既有迁移规则（只增不减）下改写，但应用层 INSERT 始终显式带该列，
  // 因此存量库的实际行为同样是 skip；显式 'block' 仍按必需来源处理。
  // 快照：一次调用（或一次跳过）一条，request_id 唯一；只存一份原文（context_text），不存信封/注入段副本。
  8: `
CREATE TABLE IF NOT EXISTS biz_capability_context_source (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  capability_id INTEGER NOT NULL,
  client_id     TEXT NOT NULL,
  server_url    TEXT NOT NULL,
  tool_name     TEXT NOT NULL DEFAULT 'get_context',
  enabled       INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  on_failure    TEXT NOT NULL DEFAULT 'skip' CHECK (on_failure IN ('block', 'skip')),
  created_by    TEXT,
  created_at    TEXT NOT NULL,
  updated_by    TEXT,
  updated_at    TEXT NOT NULL,
  UNIQUE (capability_id, client_id)
);
CREATE INDEX IF NOT EXISTS idx_biz_capability_context_source_client
  ON biz_capability_context_source(client_id);
-- biz_context_snapshot：上下文供给快照（原文仅一份；blocked/skipped 行 context_text 为 NULL）。
CREATE TABLE IF NOT EXISTS biz_context_snapshot (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id     TEXT NOT NULL UNIQUE,
  client_id      TEXT NOT NULL,
  capability_id  INTEGER NOT NULL,
  capability_slug TEXT NOT NULL,
  session_id     TEXT NOT NULL,
  biz_id         TEXT NOT NULL,
  outcome        TEXT NOT NULL CHECK (outcome IN ('ok', 'empty', 'failed', 'blocked', 'skipped')),
  error_kind     TEXT,
  http_status    INTEGER,
  duration_ms    INTEGER NOT NULL DEFAULT 0,
  context_bytes  INTEGER NOT NULL DEFAULT 0,
  context_text   TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_biz_context_snapshot_client_biz
  ON biz_context_snapshot(client_id, biz_id, created_at);
CREATE INDEX IF NOT EXISTS idx_biz_context_snapshot_session
  ON biz_context_snapshot(session_id);
CREATE INDEX IF NOT EXISTS idx_biz_context_snapshot_created
  ON biz_context_snapshot(created_at);
`,
  9: `
-- v9：提示词模板按通用 Skill 协议存储（SKILL.md 原文：frontmatter + 正文）。
-- 旧版自定义提示词列（system_policy / user_template 以外的字段）不再使用，也不删除旧列。
-- 旧行 skill_md 默认为空串，属于旧协议数据，不参与新运行时（本次不考虑向前兼容）。
ALTER TABLE biz_prompt ADD COLUMN skill_md TEXT NOT NULL DEFAULT '';
`,
  10: `
-- v10：提示词模板可记录来自 SkillRepository 的来源（本地模板来源字段为空）。
-- source_content_hash 记录导入时的 SKILL.md 内容摘要；本地编辑不更新它，
-- 便于区分“与导入时一致”与“导入后被本地修改”。
ALTER TABLE biz_prompt ADD COLUMN source_kind TEXT NOT NULL DEFAULT '';
ALTER TABLE biz_prompt ADD COLUMN source_name TEXT NOT NULL DEFAULT '';
ALTER TABLE biz_prompt ADD COLUMN source_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE biz_prompt ADD COLUMN source_sha512 TEXT NOT NULL DEFAULT '';
ALTER TABLE biz_prompt ADD COLUMN source_updated_at TEXT NOT NULL DEFAULT '';
ALTER TABLE biz_prompt ADD COLUMN source_synced_at TEXT NOT NULL DEFAULT '';
ALTER TABLE biz_prompt ADD COLUMN source_content_hash TEXT NOT NULL DEFAULT '';
`,
  11: `
-- v11：管理台可覆盖技能仓库连接配置（key-value）。
-- 未写入时使用 profile 的 biz.skillRepository 默认配置；写入空 base_url 表示显式停用远程导入。
CREATE TABLE IF NOT EXISTS biz_setting (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  12: `
-- v12：整块撤回 4.5「上下文供给」探索，删除该功能专用的来源声明表与快照表。
-- 迁移 8 作为历史保持原样：老库升级时先建后删，新库同样按 1..12 依次执行。
DROP TABLE IF EXISTS biz_context_snapshot;
DROP TABLE IF EXISTS biz_capability_context_source;
`,
}

/** 读当前 biz schema 版本；库头部异常时归零交由迁移报错。 */
export function readBizSchemaVersion(conn: MigratableDb): number {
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
  const from = readBizSchemaVersion(conn)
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
