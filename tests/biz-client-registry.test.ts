/**
 * P4 `ClientRegistry` 测试（exec-capability-core.md D1/§3.1）。
 *
 * 验收门：upsert 落库并能被 `get` 读回；已存在的 client 只更新密钥/scope/展示信息，
 * 不把 disabled 悄悄改回 active；`importClients` 只补缺失、永不覆盖已有公钥；
 * `get` 走进程内缓存但 `upsert`/`setStatus` 会立即失效；`SignatureVerifier` 通过
 * `ClientLookup` 读 DB 后，禁用态与未知 client 同口径拒绝。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BridgeDb, type DbConnection } from '../src/core/db.ts'
import { ClientRegistry, parseScope } from '../src/biz/client-registry.ts'
import { NoopNonceSeen, SignatureVerifier } from '../src/core/auth.ts'
import { InvalidRequestError, UnauthorizedError } from '../src/shared/errors.ts'

const KEY_A = '-----BEGIN PUBLIC KEY-----\nQUJD\n-----END PUBLIC KEY-----'
const KEY_B = '-----BEGIN PUBLIC KEY-----\nREVG\n-----END PUBLIC KEY-----'

function open(): { db: BridgeDb; registry: ClientRegistry } {
  const db = new BridgeDb({ path: ':memory:', journalMode: 'wal', busyTimeout: 5000 })
  return { db, registry: new ClientRegistry(db) }
}

test('upsert 新 client：落库、scope 解析、status=active', () => {
  const { db, registry } = open()
  try {
    registry.upsert({
      clientId: 'acme',
      publicKey: KEY_A,
      scope: ['stream', 'admin'],
      displayName: 'Acme',
      authorizeUrl: 'https://acme.example/authorize',
    })
    const row = registry.get('acme')
    assert.ok(row !== null)
    assert.equal(row.public_key, KEY_A)
    assert.deepEqual(row.scope, ['stream', 'admin'])
    assert.equal(row.display_name, 'Acme')
    assert.equal(row.authorize_url, 'https://acme.example/authorize')
    assert.equal(row.status, 'active')
  } finally {
    db.close()
  }
})

test('upsert 已存在：更新公钥/scope/展示名，但不把 disabled 改回 active', () => {
  const { db, registry } = open()
  try {
    registry.upsert({ clientId: 'acme', publicKey: KEY_A, scope: ['stream'], displayName: 'Acme' })
    registry.setStatus('acme', 'disabled')
    registry.upsert({ clientId: 'acme', publicKey: KEY_B, scope: ['stream', 'admin'], displayName: 'Acme 2' })
    const row = registry.get('acme')
    assert.equal(row?.public_key, KEY_B)
    assert.deepEqual(row?.scope, ['stream', 'admin'])
    assert.equal(row?.display_name, 'Acme 2')
    assert.equal(row?.status, 'disabled')
  } finally {
    db.close()
  }
})

test('upsert 校验：非法 clientId / 空公钥 / 未知 scope 抛 InvalidRequestError', () => {
  const { db, registry } = open()
  try {
    assert.throws(() => registry.upsert({ clientId: 'bad id', publicKey: KEY_A, scope: [] }), InvalidRequestError)
    assert.throws(() => registry.upsert({ clientId: 'acme', publicKey: '   ', scope: [] }), InvalidRequestError)
    assert.throws(
      () => registry.upsert({ clientId: 'acme', publicKey: KEY_A, scope: ['nope' as never] }),
      InvalidRequestError,
    )
  } finally {
    db.close()
  }
})

test('setStatus：不存在的 client 抛错；禁用后验签拒绝，启用后放行到签名校验', () => {
  const { db, registry } = open()
  try {
    assert.throws(() => registry.setStatus('ghost', 'disabled'), InvalidRequestError)
    registry.upsert({ clientId: 'acme', publicKey: KEY_A, scope: ['stream'] })
    const verifier = new SignatureVerifier([], 300, registry.asLookup())
    const nonce = new NoopNonceSeen()
    const headers = {
      'x-client-id': 'acme',
      'x-timestamp': String(Math.floor(Date.now() / 1000)),
      'x-nonce': 'n-1',
      'x-signature': 'AAAA',
    }

    registry.setStatus('acme', 'disabled')
    assert.throws(
      () => verifier.verify(headers, 'POST', '/bizbridge/api/v1/stream', Buffer.alloc(0), nonce),
      (error: unknown) => error instanceof UnauthorizedError && error.message.includes('disabled'),
    )

    registry.setStatus('acme', 'active')
    // 启用后不再抱怨 disabled；签名是假的，所以停在签名校验这一步，而不是 unknown client。
    assert.throws(
      () => verifier.verify(headers, 'POST', '/bizbridge/api/v1/stream', Buffer.alloc(0), nonce),
      (error: unknown) => error instanceof UnauthorizedError && !error.message.includes('disabled'),
    )
    assert.deepEqual(verifier.describeClients(), [{ clientId: 'acme', scope: ['stream'] }])
  } finally {
    db.close()
  }
})

test('list 按 client_id 排序并可按状态过滤；count 反映条数', () => {
  const { db, registry } = open()
  try {
    registry.upsert({ clientId: 'zeta', publicKey: KEY_A, scope: ['stream'] })
    registry.upsert({ clientId: 'alpha', publicKey: KEY_A, scope: ['callback'] })
    registry.setStatus('zeta', 'disabled')
    assert.deepEqual(registry.list().map(row => row.client_id), ['alpha', 'zeta'])
    assert.deepEqual(registry.list({ status: 'active' }).map(row => row.client_id), ['alpha'])
    assert.deepEqual(registry.list({ status: 'disabled' }).map(row => row.client_id), ['zeta'])
    assert.equal(registry.count(), 2)
  } finally {
    db.close()
  }
})

test('importClients：只插缺失、不覆盖已有公钥，返回 inserted/skipped', () => {
  const { db, registry } = open()
  try {
    registry.upsert({ clientId: 'acme', publicKey: KEY_A, scope: ['stream'] })
    const result = registry.importClients([
      { clientId: 'acme', publicKey: KEY_B, scope: ['admin'] },
      { clientId: 'beta', publicKey: KEY_B, scope: ['callback'] },
    ])
    assert.deepEqual(result, { inserted: 1, skipped: 1 })
    assert.equal(registry.get('acme')?.public_key, KEY_A)
    assert.deepEqual(registry.get('acme')?.scope, ['stream'])
    assert.equal(registry.get('beta')?.note, 'imported from legacy source')
  } finally {
    db.close()
  }
})

test('get 缓存：重复读取不再查库；invalidate 后重查；未命中缓存 null', () => {
  let queries = 0
  const row: Record<string, unknown> = {
    client_id: 'acme',
    public_key: KEY_A,
    scope: '["stream"]',
    display_name: '',
    authorize_url: null,
    status: 'active',
    note: null,
    created_at: 'now',
    updated_at: 'now',
  }
  const db = {
    exec(): void {},
    prepare() {
      return {
        run() {
          return { changes: 0, lastInsertRowid: 0 }
        },
        get(...params: Array<string | number | null>) {
          queries += 1
          return params[0] === 'acme' ? row : undefined
        },
        all() {
          return [row]
        },
      }
    },
  } as unknown as DbConnection
  const registry = new ClientRegistry(db)

  assert.equal(registry.get('acme')?.client_id, 'acme')
  assert.equal(queries, 1)
  registry.get('acme')
  assert.equal(queries, 1)
  registry.invalidate('acme')
  registry.get('acme')
  assert.equal(queries, 2)

  assert.equal(registry.get('ghost'), null)
  assert.equal(queries, 3)
  registry.get('ghost')
  assert.equal(queries, 3)
})

test('parseScope：非法 JSON/非数组/未知 scope 都降级为空或过滤，不抛错', () => {
  assert.deepEqual(parseScope('["stream","admin"]'), ['stream', 'admin'])
  assert.deepEqual(parseScope('["stream","bogus",3]'), ['stream'])
  assert.deepEqual(parseScope('not-json'), [])
  assert.deepEqual(parseScope('{"a":1}'), [])
  assert.deepEqual(parseScope(null), [])
})

test('模型锁定：provider/model 成对落库，缺一半或只给推理等级都拒绝', () => {
  const { db, registry } = open()
  try {
    registry.upsert({
      clientId: 'locked',
      publicKey: KEY_A,
      scope: ['stream'],
      modelProvider: 'deepseek-official',
      modelName: 'deepseek-flash',
      reasoningEffort: 'high',
    })
    const row = registry.get('locked')
    assert.equal(row?.model_provider, 'deepseek-official')
    assert.equal(row?.model_name, 'deepseek-flash')
    assert.equal(row?.reasoning_effort, 'high')

    // 老调用方（配置导入/历史 patch）不带模型字段时，保留既有锁定。
    registry.upsert({ clientId: 'locked', publicKey: KEY_B, scope: ['stream'] })
    assert.equal(registry.get('locked')?.model_name, 'deepseek-flash')
    assert.equal(registry.get('locked')?.public_key, KEY_B)

    assert.throws(
      () => registry.upsert({ clientId: 'half', publicKey: KEY_A, scope: [], modelProvider: 'p' }),
      InvalidRequestError,
    )
    assert.throws(
      () => registry.upsert({ clientId: 'half', publicKey: KEY_A, scope: [], modelName: 'm' }),
      InvalidRequestError,
    )
    assert.throws(
      () => registry.upsert({ clientId: 'half', publicKey: KEY_A, scope: [], reasoningEffort: 'high' }),
      InvalidRequestError,
    )
    assert.equal(registry.get('half'), null)
  } finally {
    db.close()
  }
})
