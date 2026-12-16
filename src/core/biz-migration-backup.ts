/**
 * biz_* 迁移前强制备份（设计 v0.3 §4.6 / 评审 SEC-01 / QA-03）。
 *
 * 规则：
 * - 仅文件库且 `0 < 当前 user_version < BIZ_SCHEMA_VERSION` 时触发（新建库、:memory:、
 *   已是最新或更高版本均不触发）。
 * - 用 SQLite `VACUUM INTO` 生成一致性快照（WAL 下亦可用；不依赖复制 -wal/-shm）。
 * - 备份生成后必须重新打开只读校验：`PRAGMA integrity_check` = ok 且 `user_version` 等于迁移前版本；
 *   再写 `.meta.json`（from/to/bytes/sha256）。任一步失败清理半成品并抛 E_SCHEMA_MIGRATION，
 *   调用方（BridgeDb）关闭连接、不继续迁移——原库保持迁移前状态可继续用旧版打开。
 * - 回滚 = 停服 → 装回旧版（0.2.1/任何支持旧版本的包）→ 用本备份文件恢复（替换 db 或改指向备份）。
 */

import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BizError } from '../shared/errors.ts'

export interface BizBackupInfo {
  /** 迁移前 user_version。 */
  from: number
  /** 目标版本。 */
  to: number
  /** 备份文件绝对路径。 */
  path: string
  /** 元数据文件路径（.meta.json）。 */
  metaPath: string
  /** 备份文件字节数。 */
  bytes: number
  /** 备份文件 SHA-256（hex）。 */
  sha256: string
  /** 备份生成时间（ISO-8601 UTC）。 */
  createdAt: string
}

/** 仅备份文件内实际存在的库文件；:memory: 永不备份。 */
export function isFileBackupCandidate(dbPath: string): boolean {
  return dbPath !== ':memory:' && dbPath !== '' && existsSync(dbPath)
}

/** 是否需要在该文件库迁移前备份：只对“已有 biz schema 且落后”的库触发。 */
export function needsPreMigrationBackup(dbPath: string, currentVersion: number, targetVersion: number): boolean {
  return isFileBackupCandidate(dbPath) && currentVersion > 0 && currentVersion < targetVersion
}

function sha256File(path: string): string {
  const hash = createHash('sha256')
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null)
      if (n <= 0) break
      hash.update(buffer.subarray(0, n))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

/** 只读打开备份并校验完整性 + user_version；失败抛普通 Error（调用方包装为 E_SCHEMA_MIGRATION）。 */
function verifyBackupFile(path: string, expectedVersion: number): void {
  const DbCtor = DatabaseSync as unknown as new (dbPath: string, options?: { readOnly?: boolean }) => {
    prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined; all(...params: unknown[]): Array<Record<string, unknown>> }
    close(): void
  }
  const check = new DbCtor(path, { readOnly: true })
  try {
    const integrity = check.prepare('PRAGMA integrity_check').all()
    const values = integrity.map(row => String(Object.values(row)[0] ?? ''))
    if (values.length !== 1 || values[0].toLowerCase() !== 'ok') {
      throw new Error(`backup integrity_check failed: ${values.slice(0, 3).join('; ')}`)
    }
    const versionRow = check.prepare('PRAGMA user_version').get()
    const version = Number(versionRow?.user_version ?? -1)
    if (version !== expectedVersion) {
      throw new Error(`backup user_version mismatch: expected ${expectedVersion}, got ${version}`)
    }
    const bizTables = check.prepare(
      "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name LIKE 'biz_%'",
    ).get()
    if (Number(bizTables?.c ?? 0) < 1) throw new Error('backup contains no biz_* tables')
  } finally {
    check.close()
  }
}

function backupFileName(from: number, to: number, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  return `pre-v${to}-from-v${from}-${stamp}.db`
}

function uniqueBackupPath(dir: string, base: string): string {
  const dot = base.lastIndexOf('.')
  const stem = dot === -1 ? base : base.slice(0, dot)
  const ext = dot === -1 ? '' : base.slice(dot)
  let candidate = join(dir, base)
  let index = 1
  while (existsSync(candidate) || existsSync(`${candidate}.meta.json`)) {
    candidate = join(dir, `${stem}-${index}${ext}`)
    index += 1
  }
  return candidate
}

/**
 * 在 biz 迁移前对文件库做强制一致性备份并校验。
 *
 * @throws BizError('E_SCHEMA_MIGRATION') 备份/校验/元数据写入任一步失败（半成品已尽力清理）。
 */
export function backupBeforeBizMigration(
  conn: { exec(sql: string): void },
  dbPath: string,
  fromVersion: number,
  toVersion: number,
  options: { now?: () => Date; backupDir?: string } = {},
): BizBackupInfo {
  const now = options.now?.() ?? new Date()
  const dir = options.backupDir ?? join(dirname(dbPath), 'backups')
  let target = ''
  let metaPath = ''
  try {
    mkdirSync(dir, { recursive: true })
    target = uniqueBackupPath(dir, backupFileName(fromVersion, toVersion, now))
    metaPath = `${target}.meta.json`
    const sqlTarget = target.replace(/'/g, "''")
    conn.exec(`VACUUM INTO '${sqlTarget}'`)
    verifyBackupFile(target, fromVersion)
    const bytes = statSync(target).size
    if (bytes <= 0) throw new Error('backup file is empty')
    const sha256 = sha256File(target)
    const info: BizBackupInfo = {
      from: fromVersion,
      to: toVersion,
      path: target,
      metaPath,
      bytes,
      sha256,
      createdAt: now.toISOString(),
    }
    writeFileSync(metaPath, `${JSON.stringify({ ...info, sourceFile: dbPath }, null, 2)}\n`, 'utf8')
    return info
  } catch (error) {
    // 清理半成品（仅清理本次尝试的目标文件；绝不触碰源库）。
    for (const file of [target, metaPath]) {
      if (file !== '') {
        try {
          rmSync(file, { force: true })
        } catch {
          // 清理失败不掩盖原始错误。
        }
      }
    }
    const message = error instanceof Error ? error.message : String(error)
    throw new BizError('E_SCHEMA_MIGRATION', `biz schema pre-migration backup failed: ${message}`, {
      from: fromVersion,
      to: toVersion,
      reason: 'backup_failed',
    })
  }
}
