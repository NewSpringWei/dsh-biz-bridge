/**
 * 管理面与业务面的身份隔离（P5 A5）。
 *
 * 关键口径：
 *   - 管理会话 cookie 只对 `/bizbridge/api/v1/admin/*` 生效，绝不构成业务接口身份；
 *   - 业务接口的 RSA 签名头才是身份来源，cookie 被忽略；
 *   - 管理页面/接口只服务本机与内网来源。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openBridgeDb } from '../src/core/db.ts'
import { NonceCache, SignatureVerifier } from '../src/core/auth.ts'
import { AdminAuth, hashAdminPassword } from '../src/biz/admin-auth.ts'
import { ClientRegistry } from '../src/biz/client-registry.ts'
import { AuditLog } from '../src/biz/audit.ts'
import { CapabilityStore } from '../src/biz/capability-store.ts'
import { ArtifactStore } from '../src/biz/artifact-store.ts'
import { PromptTemplate } from '../src/biz/prompt-template.ts'
import { QuotaMeter } from '../src/biz/quota.ts'
import { createBridgeHandler } from '../src/http/http-api.ts'
import type { BridgeRuntime } from '../src/shared/runtime.ts'

function fakeRequest(method: string, url: string, headers: Record<string, string> = {}, remote = '127.0.0.1'): never {
  const req = Readable.from([]) as unknown as Record<string, unknown>
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:42730', ...headers }
  req.socket = { remoteAddress: remote }
  return req as never
}

interface FakeResponse {
  status: number
  body: string
  headers: Record<string, unknown>
  headersSent: boolean
  writableEnded: boolean
  setHeader(name: string, value: unknown): void
  writeHead(status: number, headers?: Record<string, unknown>): void
  end(payload?: string): void
}

function fakeResponse(): FakeResponse {
  return {
    status: 0,
    body: '',
    headers: {},
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: unknown) {
      this.headers[name.toLowerCase()] = value
    },
    writeHead(status: number, headers?: Record<string, unknown>) {
      this.status = status
      this.headersSent = true
      if (headers !== undefined) Object.assign(this.headers, headers)
    },
    end(payload?: string) {
      this.body = payload ?? ''
      this.writableEnded = true
    },
  }
}

interface Harness {
  runtime: BridgeRuntime
  db: ReturnType<typeof openBridgeDb>
  rootDir: string
  handler: ReturnType<typeof createBridgeHandler>
}

function makeHarness(): Harness {
  const db = openBridgeDb({ path: ':memory:', journalMode: 'MEMORY', busyTimeout: 1000 })
  const rootDir = mkdtempSync(join(tmpdir(), 'biz-admin-scope-'))
  const auditLog = new AuditLog(db)
  const clientRegistry = new ClientRegistry(db)
  const adminAuth = new AdminAuth(db, { passwordHash: hashAdminPassword('secret') })
  const noop = (): void => {}
  const runtime = {
    config: {
      biz: { artifactMaxBytes: 1024 * 1024, sessionTtlMs: 60_000, capabilitiesDir: rootDir },
      auth: { timestampWindow: 300, clients: [] },
      http: { sseKeepalive: 15_000 },
      runtime: { path: rootDir },
    },
    db,
    adminAuth,
    clientRegistry,
    capabilityStore: new CapabilityStore(db, { audit: auditLog }),
    artifactStore: new ArtifactStore(db, { rootDir, audit: auditLog }),
    promptTemplate: new PromptTemplate(db, { audit: auditLog }),
    quotaMeter: new QuotaMeter(db),
    auditLog,
    verifier: new SignatureVerifier([], 300_000),
    nonceSeen: new NonceCache(100, 300),
    fileLogger: { info: noop, warn: noop, error: noop },
    staticFiles: { exists: () => false, read: () => null, contentType: () => 'text/plain' },
  } as unknown as BridgeRuntime
  return { runtime, db, rootDir, handler: createBridgeHandler(runtime) }
}

function cleanup(h: Harness): void {
  h.db.close()
  rmSync(h.rootDir, { recursive: true, force: true })
}

test('管理 cookie 不能当业务身份：带 cookie 调 /api/v1/stream 仍然 401', async () => {
  const h = makeHarness()
  try {
    const login = h.runtime.adminAuth.login('secret', { ip: '127.0.0.1' })
    const res = fakeResponse()
    await h.handler(
      fakeRequest('POST', '/bizbridge/api/v1/stream', { cookie: `bizbridge_admin=${login.token}` }),
      res as never,
    )
    assert.equal(res.status, 401)
    assert.match(res.body, /UNAUTHORIZED/)
  } finally {
    cleanup(h)
  }
})

test('管理 cookie 只对 admin 前缀生效：未登录管理接口回 401', async () => {
  const h = makeHarness()
  try {
    const res = fakeResponse()
    await h.handler(fakeRequest('POST', '/bizbridge/api/v1/admin/capabilities', {}), res as never)
    assert.equal(res.status, 401)
  } finally {
    cleanup(h)
  }
})

test('管理会话可进管理接口（cookie 命中即免 RSA）', async () => {
  const h = makeHarness()
  try {
    const login = h.runtime.adminAuth.login('secret', { ip: '127.0.0.1' })
    const res = fakeResponse()
    await h.handler(
      fakeRequest('POST', '/bizbridge/api/v1/admin/capabilities', { cookie: `bizbridge_admin=${login.token}` }),
      res as never,
    )
    assert.equal(res.status, 200)
    assert.match(res.body, /"items"/)
  } finally {
    cleanup(h)
  }
})

test('非内网来源即使有合法会话：管理页面与管理接口都 403', async () => {
  const h = makeHarness()
  try {
    const login = h.runtime.adminAuth.login('secret', { ip: '127.0.0.1' })
    const cookie = `bizbridge_admin=${login.token}`
    const page = fakeResponse()
    await h.handler(fakeRequest('GET', '/bizbridge/admin/', { cookie }, '203.0.113.9'), page as never)
    assert.equal(page.status, 403)

    const apiRes = fakeResponse()
    await h.handler(
      fakeRequest('POST', '/bizbridge/api/v1/admin/capabilities', { cookie }, '203.0.113.9'),
      apiRes as never,
    )
    assert.equal(apiRes.status, 403)
  } finally {
    cleanup(h)
  }
})

test('管理写操作校验同源：跨源 Origin 的登录与管理调用被拒', async () => {
  const h = makeHarness()
  try {
    const res = fakeResponse()
    await h.handler(
      fakeRequest(
        'POST',
        '/bizbridge/api/v1/admin/session',
        { origin: 'https://evil.example' },
        '127.0.0.1',
      ),
      res as never,
    )
    assert.equal(res.status, 403)
  } finally {
    cleanup(h)
  }
})
