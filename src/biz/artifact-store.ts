/**
 * P4 SDK 制品存储（exec-capability-core.md §3.3）。
 *
 * - 只接受单个 `.js`，默认上限 2 MiB；sha256 由服务端计算（不接受客户端声称的哈希）。
 * - 落盘路径由服务端拼：`<rootDir>/<clientId>/<slug>/<version>/sdk.js`，clientId /
 *   slug / version 都先过格式白名单，杜绝路径穿越。
 * - 先写同目录临时文件再 `renameSync`（同分区原子替换），避免读到半截文件。
 * - 发布态在 `biz_artifact.published` 上表达（同一能力至多一行 published=1），
 *   `biz_capability.current_version` 与之同步；回滚即发布历史版本。
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DbConnection } from '../core/db.ts'
import { nowIso } from '../core/db.ts'
import {
  ArtifactNotFoundError,
  ArtifactTooLargeError,
  CapabilityNotFoundError,
  InvalidRequestError,
} from '../shared/errors.ts'
import type { AuditLog } from './audit.ts'

/** 默认制品上限：2 MiB。 */
export const DEFAULT_ARTIFACT_MAX_BYTES = 2 * 1024 * 1024

/** 制品行（`biz_artifact`）。 */
export interface ArtifactRow {
  id: number
  client_id: string
  capability_id: number
  version: string
  sha256: string
  size: number
  /** 落盘绝对路径。 */
  path: string
  uploaded_by: string | null
  uploaded_at: string
  published: boolean
}

export interface UploadArtifactInput {
  clientId: string
  slug: string
  version: string
  fileName: string
  bytes: Uint8Array
  uploadedBy?: string | null
}

/** 文件系统最小面（测试可注入内存实现，避免真写盘）。 */
export interface ArtifactFs {
  mkdirSync(path: string, options: { recursive: boolean }): void
  writeFileSync(path: string, data: Uint8Array): void
  renameSync(from: string, to: string): void
  rmSync(path: string, options: { force: boolean }): void
  readFileSync(path: string): Buffer
  existsSync(path: string): boolean
}

export interface ArtifactStoreOptions {
  /** 制品根目录（装配处传 `<runtime>/capabilities`）。 */
  rootDir: string
  maxBytes?: number
  audit?: AuditLog
  log?: (message: string) => void
  now?: () => string
  /** 注入文件系统（默认 node:fs）。 */
  fs?: ArtifactFs
}

/** 制品版本号白名单：字母数字开头，字母数字/点/下划线/连字符，1..64。 */
export const ARTIFACT_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

const NODE_FS: ArtifactFs = {
  mkdirSync: (path, options) => mkdirSync(path, options),
  writeFileSync: (path, data) => writeFileSync(path, data),
  renameSync: (from, to) => renameSync(from, to),
  rmSync: (path, options) => rmSync(path, options),
  readFileSync: path => readFileSync(path),
  existsSync: path => existsSync(path),
}

function mapRow(row: Record<string, unknown>): ArtifactRow {
  return {
    id: Number(row.id),
    client_id: String(row.client_id),
    capability_id: Number(row.capability_id),
    version: String(row.version),
    sha256: String(row.sha256),
    size: Number(row.size),
    path: String(row.path),
    uploaded_by: row.uploaded_by === null || row.uploaded_by === undefined ? null : String(row.uploaded_by),
    uploaded_at: String(row.uploaded_at),
    published: Number(row.published) !== 0,
  }
}

/** 制品存储。 */
export class ArtifactStore {
  private readonly db: DbConnection
  private readonly rootDir: string
  private readonly maxBytes: number
  private readonly audit: AuditLog | undefined
  private readonly log: (message: string) => void
  private readonly now: () => string
  private readonly fs: ArtifactFs

  constructor(db: DbConnection, options: ArtifactStoreOptions) {
    this.db = db
    this.rootDir = options.rootDir
    this.maxBytes = options.maxBytes ?? DEFAULT_ARTIFACT_MAX_BYTES
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 1) {
      throw new InvalidRequestError('maxBytes must be a positive safe integer')
    }
    this.audit = options.audit
    this.log = options.log ?? (() => {})
    this.now = options.now ?? nowIso
    this.fs = options.fs ?? NODE_FS
  }

  /** 上传一个 SDK 版本（同能力同版本已存在 → 400）。 */
  upload(input: UploadArtifactInput): ArtifactRow {
    const capability = this.findCapability(input.clientId, input.slug)
    if (capability === null) {
      throw new CapabilityNotFoundError(`capability "${input.slug}" does not exist for client "${input.clientId}"`)
    }
    if (!ARTIFACT_VERSION_RE.test(input.version)) {
      throw new InvalidRequestError(`version "${input.version}" must match ${ARTIFACT_VERSION_RE.source}`)
    }
    if (!/\.js$/i.test(input.fileName)) {
      throw new InvalidRequestError(`artifact "${input.fileName}" must be a .js file`)
    }
    if (input.bytes.byteLength === 0) {
      throw new InvalidRequestError('artifact must be non-empty')
    }
    if (input.bytes.byteLength > this.maxBytes) {
      throw new ArtifactTooLargeError(input.bytes.byteLength, this.maxBytes)
    }
    const existing = this.findVersion(capability.id, input.version)
    if (existing !== null) {
      throw new InvalidRequestError(`artifact version "${input.version}" already exists for capability ${capability.id}`)
    }

    const sha256 = createHash('sha256').update(input.bytes).digest('hex')
    const finalPath = join(this.rootDir, capability.client_id, capability.slug, input.version, 'sdk.js')
    const tmpPath = `${finalPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
    this.fs.mkdirSync(dirname(finalPath), { recursive: true })
    try {
      this.fs.writeFileSync(tmpPath, input.bytes)
      this.fs.renameSync(tmpPath, finalPath)
    } catch (error) {
      try {
        this.fs.rmSync(tmpPath, { force: true })
      } catch {
        // 清理失败不掩盖原始错误。
      }
      throw error
    }

    const now = this.now()
    const result = this.db
      .prepare(
        `INSERT INTO biz_artifact (client_id, capability_id, version, sha256, size, path, uploaded_by, uploaded_at, published)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        capability.client_id,
        capability.id,
        input.version,
        sha256,
        input.bytes.byteLength,
        finalPath,
        input.uploadedBy ?? null,
        now,
      )
    const saved = this.findVersion(capability.id, input.version)
    if (saved === null) throw new Error('artifact vanished after insert')
    this.log(`artifact uploaded: ${capability.client_id}/${capability.slug}@${input.version} (${input.bytes.byteLength} bytes)`)
    this.audit?.write({
      actor: input.uploadedBy ?? 'admin',
      action: 'artifact.upload',
      target: `${capability.client_id}/${capability.slug}`,
      detail: { artifactId: Number(result.lastInsertRowid), version: input.version, sha256, size: input.bytes.byteLength },
      result: 'ok',
    })
    return saved
  }

  /** 发布指定版本（历史版本 published 归零）。 */
  publish(capabilityId: number, version: string, actor = 'admin'): ArtifactRow {
    return this.setPublished(capabilityId, version, actor, 'artifact.publish')
  }

  /** 回滚到某个历史版本（语义同 publish，审计动作不同）。 */
  rollback(capabilityId: number, version: string, actor = 'admin'): ArtifactRow {
    return this.setPublished(capabilityId, version, actor, 'artifact.rollback')
  }

  /** 当前发布版本；能力停用或无发布返回 null。 */
  resolvePublished(clientId: string, slug: string): ArtifactRow | null {
    const row = this.db
      .prepare(
        `SELECT a.* FROM biz_artifact a
           JOIN biz_capability c ON c.id = a.capability_id
          WHERE c.client_id = ? AND c.slug = ? AND a.published = 1`,
      )
      .get(clientId, slug)
    return row === undefined ? null : mapRow(row)
  }

  /** 读制品字节（校验仍在磁盘上；缺文件按不存在处理）。 */
  readBytes(row: ArtifactRow): Buffer {
    if (!this.fs.existsSync(row.path)) {
      throw new ArtifactNotFoundError(`artifact file is missing on disk: ${row.version}`, { id: row.id, path: row.path })
    }
    return this.fs.readFileSync(row.path)
  }

  /** 某能力的全部版本（从新到旧）。 */
  list(clientId: string, slug: string): ArtifactRow[] {
    const rows = this.db
      .prepare(
        `SELECT a.* FROM biz_artifact a
           JOIN biz_capability c ON c.id = a.capability_id
          WHERE c.client_id = ? AND c.slug = ?
          ORDER BY a.id DESC`,
      )
      .all(clientId, slug) as unknown as Array<Record<string, unknown>>
    return rows.map(mapRow)
  }

  /** 按能力 id + 版本取。 */
  findVersion(capabilityId: number, version: string): ArtifactRow | null {
    const row = this.db
      .prepare('SELECT * FROM biz_artifact WHERE capability_id = ? AND version = ?')
      .get(capabilityId, version)
    return row === undefined ? null : mapRow(row)
  }

  private setPublished(capabilityId: number, version: string, actor: string, action: string): ArtifactRow {
    const capability = this.findCapabilityById(capabilityId)
    if (capability === null) throw new CapabilityNotFoundError(`capability ${capabilityId} does not exist`)
    const target = this.findVersion(capabilityId, version)
    if (target === null) {
      throw new ArtifactNotFoundError(`artifact version "${version}" does not exist for capability ${capabilityId}`, {
        capabilityId,
        version,
      })
    }
    const now = this.now()
    this.db.exec('BEGIN')
    try {
      this.db.prepare('UPDATE biz_artifact SET published = 0 WHERE capability_id = ?').run(capabilityId)
      this.db.prepare('UPDATE biz_artifact SET published = 1 WHERE id = ?').run(target.id)
      this.db
        .prepare('UPDATE biz_capability SET current_version = ?, enabled = 1, updated_at = ? WHERE id = ?')
        .run(version, now, capabilityId)
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 回滚失败不掩盖原始错误。
      }
      throw error
    }
    this.log(`artifact ${action}: ${capability.client_id}/${capability.slug} -> ${version}`)
    this.audit?.write({
      actor,
      action,
      target: `${capability.client_id}/${capability.slug}`,
      detail: { capabilityId, version },
      result: 'ok',
    })
    const saved = this.findVersion(capabilityId, version)
    if (saved === null) throw new ArtifactNotFoundError(`artifact "${version}" vanished after publish`)
    return saved
  }

  private findCapability(clientId: string, slug: string): { id: number; client_id: string; slug: string } | null {
    const row = this.db
      .prepare('SELECT id, client_id, slug FROM biz_capability WHERE client_id = ? AND slug = ?')
      .get(clientId, slug)
    return row === undefined
      ? null
      : { id: Number(row.id), client_id: String(row.client_id), slug: String(row.slug) }
  }

  private findCapabilityById(id: number): { id: number; client_id: string; slug: string } | null {
    const row = this.db.prepare('SELECT id, client_id, slug FROM biz_capability WHERE id = ?').get(id)
    return row === undefined
      ? null
      : { id: Number(row.id), client_id: String(row.client_id), slug: String(row.slug) }
  }
}
