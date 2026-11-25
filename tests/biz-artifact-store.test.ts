/**
 * P4 `ArtifactStore` 测试（exec-capability-core.md §3.3）。
 *
 * 验收门：sha256 由服务端计算；单文件 `.js` 与 2 MiB 上限；版本重复拒绝；
 * 发布切换 published 并同步 `biz_capability.current_version`；回滚发布历史版本；
 * 路径由服务端拼装（版本号白名单挡住 `../`）；文件缺失按制品不存在处理。
 * 文件系统注入内存实现（`FakeFs`），不真写盘。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { BridgeDb } from '../src/core/db.ts'
import { AuditLog } from '../src/biz/audit.ts'
import { ArtifactStore, type ArtifactFs } from '../src/biz/artifact-store.ts'
import { CapabilityStore } from '../src/biz/capability-store.ts'
import {
  ArtifactNotFoundError,
  ArtifactTooLargeError,
  CapabilityNotFoundError,
  InvalidRequestError,
} from '../src/shared/errors.ts'

interface FakeFs extends ArtifactFs {
  files: Map<string, Buffer>
}

function fakeFs(): FakeFs {
  const files = new Map<string, Buffer>()
  return {
    files,
    mkdirSync: () => {},
    writeFileSync: (path, data) => {
      files.set(path, Buffer.from(data))
    },
    renameSync: (from, to) => {
      const data = files.get(from)
      if (data === undefined) throw new Error(`ENOENT: ${from}`)
      files.delete(from)
      files.set(to, data)
    },
    rmSync: path => {
      files.delete(path)
    },
    readFileSync: path => {
      const data = files.get(path)
      if (data === undefined) throw new Error(`ENOENT: ${path}`)
      return data
    },
    existsSync: path => files.has(path),
  }
}

function open(rootDir = 'C:\\runtime\\capabilities'): {
  db: BridgeDb
  fs: FakeFs
  capabilities: CapabilityStore
  artifacts: ArtifactStore
  capabilityId: number
} {
  const db = new BridgeDb({ path: ':memory:', journalMode: 'wal', busyTimeout: 5000 })
  const fs = fakeFs()
  const audit = new AuditLog(db)
  const capabilities = new CapabilityStore(db, { audit })
  const capability = capabilities.create({ clientId: 'acme', slug: 'chat' })
  const artifacts = new ArtifactStore(db, { rootDir, fs, maxBytes: 1024, audit })
  return { db, fs, capabilities, artifacts, capabilityId: capability.id }
}

const SDK = Buffer.from('export default function mount() { return 1 }\n', 'utf8')

test('upload：服务端 sha256、落盘路径与行字段', () => {
  const { db, fs, artifacts, capabilityId } = open()
  try {
    const row = artifacts.upload({
      clientId: 'acme',
      slug: 'chat',
      version: '1.0.0',
      fileName: 'sdk.js',
      bytes: SDK,
      uploadedBy: 'tester',
    })
    assert.equal(row.capability_id, capabilityId)
    assert.equal(row.version, '1.0.0')
    assert.equal(row.sha256, createHash('sha256').update(SDK).digest('hex'))
    assert.equal(row.size, SDK.byteLength)
    assert.equal(row.published, false)
    assert.equal(row.uploaded_by, 'tester')
    assert.equal(row.path, join('C:\\runtime\\capabilities', 'acme', 'chat', '1.0.0', 'sdk.js'))
    assert.deepEqual(fs.files.get(row.path), SDK)
    assert.equal(fs.files.size, 1, '临时文件应已 rename 掉')
  } finally {
    db.close()
  }
})

test('upload：超过 maxBytes → E_ARTIFACT_TOO_LARGE(413)', () => {
  const { db, artifacts } = open()
  try {
    const big = Buffer.alloc(1025)
    assert.throws(
      () => artifacts.upload({ clientId: 'acme', slug: 'chat', version: '1', fileName: 'sdk.js', bytes: big }),
      ArtifactTooLargeError,
    )
  } finally {
    db.close()
  }
})

test('upload：非 .js / 非法版本 / 路径穿越 → InvalidRequestError', () => {
  const { db, artifacts } = open()
  try {
    assert.throws(
      () => artifacts.upload({ clientId: 'acme', slug: 'chat', version: '1', fileName: 'sdk.mjs', bytes: SDK }),
      InvalidRequestError,
    )
    assert.throws(
      () => artifacts.upload({ clientId: 'acme', slug: 'chat', version: '../evil', fileName: 'sdk.js', bytes: SDK }),
      InvalidRequestError,
    )
    assert.throws(
      () => artifacts.upload({ clientId: 'acme', slug: 'chat', version: '1', fileName: 'sdk.js', bytes: SDK.slice(0, 0) }),
      InvalidRequestError,
    )
  } finally {
    db.close()
  }
})

test('upload：同能力同版本重复 → InvalidRequestError', () => {
  const { db, artifacts } = open()
  try {
    artifacts.upload({ clientId: 'acme', slug: 'chat', version: '1.0.0', fileName: 'sdk.js', bytes: SDK })
    assert.throws(
      () => artifacts.upload({ clientId: 'acme', slug: 'chat', version: '1.0.0', fileName: 'sdk.js', bytes: SDK }),
      InvalidRequestError,
    )
  } finally {
    db.close()
  }
})

test('upload：能力不存在 → E_CAPABILITY_NOT_FOUND', () => {
  const { db, artifacts } = open()
  try {
    assert.throws(
      () => artifacts.upload({ clientId: 'acme', slug: 'nope', version: '1', fileName: 'sdk.js', bytes: SDK }),
      CapabilityNotFoundError,
    )
  } finally {
    db.close()
  }
})

test('publish：切换 published 并同步 capability.current_version', () => {
  const { db, artifacts, capabilities, capabilityId } = open()
  try {
    artifacts.upload({ clientId: 'acme', slug: 'chat', version: '1.0.0', fileName: 'sdk.js', bytes: SDK })
    artifacts.upload({ clientId: 'acme', slug: 'chat', version: '1.1.0', fileName: 'sdk.js', bytes: SDK })
    artifacts.publish(capabilityId, '1.0.0')
    assert.equal(artifacts.resolvePublished('acme', 'chat')?.version, '1.0.0')
    artifacts.publish(capabilityId, '1.1.0')
    assert.equal(artifacts.resolvePublished('acme', 'chat')?.version, '1.1.0')
    assert.equal(capabilities.byId(capabilityId)?.current_version, '1.1.0')
    // 同一能力只允许一行 published=1
    const published = artifacts.list('acme', 'chat').filter(row => row.published)
    assert.equal(published.length, 1)
    assert.throws(() => artifacts.publish(capabilityId, '9.9.9'), ArtifactNotFoundError)
  } finally {
    db.close()
  }
})

test('rollback：发布历史版本，审计动作区分', () => {
  const { db, artifacts, capabilities, capabilityId } = open()
  try {
    artifacts.upload({ clientId: 'acme', slug: 'chat', version: '1.0.0', fileName: 'sdk.js', bytes: SDK })
    artifacts.upload({ clientId: 'acme', slug: 'chat', version: '2.0.0', fileName: 'sdk.js', bytes: SDK })
    artifacts.publish(capabilityId, '2.0.0')
    const rolled = artifacts.rollback(capabilityId, '1.0.0')
    assert.equal(rolled.published, true)
    assert.equal(artifacts.resolvePublished('acme', 'chat')?.version, '1.0.0')
    assert.equal(capabilities.byId(capabilityId)?.current_version, '1.0.0')
    const actions = (db.prepare('SELECT action FROM biz_audit ORDER BY id').all() as unknown as Array<
      Record<string, unknown>
    >).map(row => String(row.action))
    assert.ok(actions.includes('artifact.rollback'))
    assert.ok(actions.includes('artifact.publish'))
  } finally {
    db.close()
  }
})

test('readBytes：读回原内容；文件缺失 → E_ARTIFACT_NOT_FOUND', () => {
  const { db, fs, artifacts, capabilityId } = open()
  try {
    const row = artifacts.upload({ clientId: 'acme', slug: 'chat', version: '1', fileName: 'sdk.js', bytes: SDK })
    assert.deepEqual(artifacts.readBytes(row), SDK)
    fs.files.delete(row.path)
    assert.throws(() => artifacts.readBytes(row), ArtifactNotFoundError)
    void capabilityId
  } finally {
    db.close()
  }
})

test('list：按上传先后倒序', () => {
  const { db, artifacts } = open()
  try {
    artifacts.upload({ clientId: 'acme', slug: 'chat', version: '1', fileName: 'sdk.js', bytes: SDK })
    artifacts.upload({ clientId: 'acme', slug: 'chat', version: '2', fileName: 'sdk.js', bytes: SDK })
    artifacts.upload({ clientId: 'acme', slug: 'chat', version: '3', fileName: 'sdk.js', bytes: SDK })
    assert.deepEqual(artifacts.list('acme', 'chat').map(row => row.version), ['3', '2', '1'])
  } finally {
    db.close()
  }
})

test('publish：能力不存在 / 版本不存在分别 404', () => {
  const { db, artifacts, capabilityId } = open()
  try {
    assert.throws(() => artifacts.publish(999, '1'), CapabilityNotFoundError)
    assert.throws(() => artifacts.publish(capabilityId, 'nope'), ArtifactNotFoundError)
  } finally {
    db.close()
  }
})
