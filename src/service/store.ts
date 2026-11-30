/**
 * 服务管理存储（P3）— 桥接服务的配置与实例流水，落在 bridge 自己的 SQLite 里。
 *
 * 两张表，职责不重叠：
 * - `service_config`：服务侧参数（profile / host / port / auto_start）。单行表，
 *   panel 读它来拉起服务，管理面改它来改配置。运行中禁止改端口（由调用方把关）。
 * - `service_instance_log`：**只追加**的实例流水。没有任何 UPDATE / DELETE 入口——
 *   想改数据就必须有写口子，而这个口子本身就是风险。
 *
 * 事件分工（过去时）：
 *   - `started`：服务自己写（它生成 uid/issuedAt，是唯一知道自己起来了的人）
 *   - `stopped`：服务自己写（收到 shutdown、收尾完毕、退出前）
 *   - `failed` ：panel 写（spawn 出去但没等到健康）
 *   - `killed` ：panel 写（探查发现「最后一条是 started，但 pid 已经不在了」）
 *
 * 「拿回句柄」= 取最新一条事件，若为 `started`，用它的 uid/issuedAt/pid/host/port/version
 * 重算 esign（见 esign.ts），再用 `GET /bizbridge/health` 与 pid 存活双重确认。
 *
 * 数据库文件与 runtime 共用（`<DSH_HOME>/data/dsh-biz-bridge.db`），表由本模块
 * `CREATE TABLE IF NOT EXISTS` 幂等建立，不动业务表、不跑业务 migration。
 */

import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SERVICE_DB_RELATIVE_PATH } from './paths.ts'

/** 服务库相对 DSH_HOME 的路径（与数据根 `<DSH_HOME>/dsh-biz-bridge-home/runtime/` 对齐）。 */
export const SERVICE_DB_PATH = SERVICE_DB_RELATIVE_PATH

/** 缺省值：与便携包模板 program/templates/cordis.patch.yml 里的 webserver 行一致。 */
export const DEFAULT_SERVICE_PROFILE = 'bizbridge'
export const DEFAULT_SERVICE_HOST = '127.0.0.1'
export const DEFAULT_SERVICE_PORT = 42731

/** 服务的持久配置（单行，id 恒为 1）。 */
export interface ServiceConfig {
  profile: string
  host: string
  port: number
  autoStart: boolean
  updatedAt: string
}

/** 实例流水事件（全部过去时）。 */
export type ServiceEvent = 'started' | 'stopped' | 'killed' | 'failed'

/** 一条实例流水记录。 */
export interface ServiceEventRow {
  id: number
  event: ServiceEvent
  /** started 行才有：实例 UUID。 */
  uid: string | null
  /** 事件时间（ISO-8601 UTC）。 */
  issuedAt: string
  pid: number | null
  host: string | null
  port: number | null
  version: string | null
  /** 补充说明（failed/killed 的归因文字）。 */
  detail: string | null
}

/** 追加事件的输入。 */
export interface AppendEventInput {
  event: ServiceEvent
  uid?: string
  issuedAt?: string
  pid?: number
  host?: string
  port?: number
  version?: string
  detail?: string
}

/** 最小 SQLite 句柄（与 core/db.ts 同构，避免把业务库类型泄漏到管理面）。 */
interface DbConnection {
  exec(sql: string): void
  prepare(sql: string): {
    run(...params: Array<string | number | null>): { changes: number; lastInsertRowid: number | bigint }
    get(...params: Array<string | number | null>): Record<string, unknown> | undefined
    all(...params: Array<string | number | null>): Array<Record<string, unknown>>
  }
}

const SCHEMA = `
  -- service_config：服务配置。单行表，id CHECK 恒为 1，避免出现「两份配置」。
  CREATE TABLE IF NOT EXISTS service_config (
    id         INTEGER PRIMARY KEY CHECK (id = 1), -- 恒为 1
    profile    TEXT    NOT NULL DEFAULT 'bizbridge', -- 服务运行的 profile 名
    host       TEXT    NOT NULL DEFAULT '127.0.0.1', -- 监听地址
    port       INTEGER NOT NULL DEFAULT 42731,       -- 监听端口
    auto_start INTEGER NOT NULL DEFAULT 0,           -- 是否随宿主启动（0/1）
    updated_at TEXT    NOT NULL                      -- 最近修改时间（ISO-8601 UTC）
  );
  -- service_instance_log：实例流水。只 INSERT，永不 UPDATE / DELETE。
  CREATE TABLE IF NOT EXISTS service_instance_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT, -- 自增主键（越大越新）
    event      TEXT    NOT NULL,                  -- started | stopped | killed | failed
    uid        TEXT,                              -- 实例 UUID（started 行才有）
    issued_at  TEXT    NOT NULL,                  -- 事件时间（ISO-8601 UTC）
    pid        INTEGER,                           -- 服务进程 pid
    host       TEXT,                              -- 监听地址
    port       INTEGER,                           -- 监听端口
    version    TEXT,                              -- 插件版本
    detail     TEXT                               -- 补充说明（failed/killed 的归因）
  );
  CREATE INDEX IF NOT EXISTS idx_service_instance_log_event
    ON service_instance_log(event, id DESC);
`

/** 把 DSH_HOME 解析为服务库绝对路径。 */
export function resolveServiceDbPath(dshHome: string): string {
  return join(dshHome, SERVICE_DB_PATH)
}

function nowIso(): string {
  return new Date().toISOString()
}

/** 服务管理存储。构造即建表（幂等），并确保配置行存在。 */
export class ServiceStore {
  private readonly conn: DbConnection

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
    const Ctor = DatabaseSync as unknown as new (path: string) => DbConnection
    this.conn = new Ctor(dbPath)
    this.conn.exec('PRAGMA journal_mode = WAL')
    this.conn.exec('PRAGMA busy_timeout = 5000')
    this.conn.exec(SCHEMA)
    // 配置行只插一次：已存在则不动，避免覆盖用户改过的值。
    this.conn.prepare('INSERT OR IGNORE INTO service_config (id, updated_at) VALUES (1, ?)').run(nowIso())
  }

  /** 读服务配置（表由构造保证存在且有一行）。 */
  readConfig(): ServiceConfig {
    const row = this.conn.prepare(
      'SELECT profile, host, port, auto_start, updated_at FROM service_config WHERE id = 1',
    ).get()
    if (row === undefined) {
      return {
        profile: DEFAULT_SERVICE_PROFILE,
        host: DEFAULT_SERVICE_HOST,
        port: DEFAULT_SERVICE_PORT,
        autoStart: false,
        updatedAt: nowIso(),
      }
    }
    return {
      profile: String(row.profile),
      host: String(row.host),
      port: Number(row.port),
      autoStart: Number(row.auto_start) === 1,
      updatedAt: String(row.updated_at),
    }
  }

  /** 改服务配置。只写传入的字段，其余保持不变。运行中禁改由调用方把关。 */
  writeConfig(patch: Partial<Pick<ServiceConfig, 'profile' | 'host' | 'port' | 'autoStart'>>): ServiceConfig {
    const current = this.readConfig()
    const next: ServiceConfig = {
      profile: patch.profile ?? current.profile,
      host: patch.host ?? current.host,
      port: patch.port ?? current.port,
      autoStart: patch.autoStart ?? current.autoStart,
      updatedAt: nowIso(),
    }
    this.conn.prepare(
      'UPDATE service_config SET profile = ?, host = ?, port = ?, auto_start = ?, updated_at = ? WHERE id = 1',
    ).run(next.profile, next.host, next.port, next.autoStart ? 1 : 0, next.updatedAt)
    return next
  }

  /** 追加一条实例事件，返回自增主键。这是本表唯一的写入口。 */
  appendEvent(input: AppendEventInput): number {
    const result = this.conn.prepare(
      `INSERT INTO service_instance_log (event, uid, issued_at, pid, host, port, version, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.event,
      input.uid ?? null,
      input.issuedAt ?? nowIso(),
      input.pid ?? null,
      input.host ?? null,
      input.port ?? null,
      input.version ?? null,
      input.detail ?? null,
    )
    return Number(result.lastInsertRowid)
  }

  /** 最新一条事件（没有则 null）。 */
  lastEvent(): ServiceEventRow | null {
    const row = this.conn.prepare(
      `SELECT id, event, uid, issued_at, pid, host, port, version, detail
         FROM service_instance_log ORDER BY id DESC LIMIT 1`,
    ).get()
    return row === undefined ? null : this.mapRow(row)
  }

  /**
   * 取「可能还在跑的实例」：最新一条事件是 started 时返回它，否则 null。
   * 这只是候选——是否真活着要靠 pid 存活 + health 双重确认。
   */
  lastStarted(): ServiceEventRow | null {
    const latest = this.lastEvent()
    return latest !== null && latest.event === 'started' ? latest : null
  }

  /** 分页倒序列出实例流水（管理页查询接口）。 */
  listEvents(page: number, pageSize: number): { rows: ServiceEventRow[]; total: number } {
    const safePage = Number.isSafeInteger(page) && page >= 1 ? page : 1
    const safeSize = Number.isSafeInteger(pageSize) && pageSize >= 1 && pageSize <= 100 ? pageSize : 20
    const totalRow = this.conn.prepare('SELECT COUNT(*) AS total FROM service_instance_log').get()
    const total = totalRow === undefined ? 0 : Number(totalRow.total ?? 0)
    const rows = this.conn.prepare(
      `SELECT id, event, uid, issued_at, pid, host, port, version, detail
         FROM service_instance_log ORDER BY id DESC LIMIT ? OFFSET ?`,
    ).all(safeSize, (safePage - 1) * safeSize)
    return { rows: rows.map(row => this.mapRow(row)), total }
  }

  /** 关闭连接。 */
  close(): void {
    this.conn.close()
  }

  private mapRow(row: Record<string, unknown>): ServiceEventRow {
    const nullable = (value: unknown): string | null => (value === null || value === undefined ? null : String(value))
    const nullableNumber = (value: unknown): number | null =>
      value === null || value === undefined ? null : Number(value)
    return {
      id: Number(row.id),
      event: String(row.event) as ServiceEvent,
      uid: nullable(row.uid),
      issuedAt: String(row.issued_at),
      pid: nullableNumber(row.pid),
      host: nullable(row.host),
      port: nullableNumber(row.port),
      version: nullable(row.version),
      detail: nullable(row.detail),
    }
  }
}

/** 打开服务管理存储（工厂函数）。 */
export function openServiceStore(dbPath: string): ServiceStore {
  return new ServiceStore(dbPath)
}
