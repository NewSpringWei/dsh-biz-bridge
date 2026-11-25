/**
 * 能力平台管理面页面层（P5 A1 / React 版 R1）。
 *
 * 覆盖：内网限制、SPA 入口三路径、构建产物下发（扩展名白名单 / 长缓存 / 穿越拒绝）、
 * 页面不含业务数据、方法限制。数据面的读写由 `/bizbridge/api/v1/admin/*` 负责
 * （`tests/biz-admin-scope.test.ts` + `tests/biz-admin-api.test.ts`）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { openBridgeDb } from '../src/core/db.ts'
import { AdminAuth, hashAdminPassword } from '../src/biz/admin-auth.ts'
import {
  BIZ_ADMIN_ASSET_PREFIX,
  BIZ_ADMIN_LOGIN_PATH,
  handleBizAdminRequest,
  isPrivateAddress,
  loadBizAdminAssets,
  ownsBizAdminPath,
  readBizAdminHtml,
  type BizAdminAssets,
} from '../src/http/biz-admin-page.ts'
import { ForbiddenError, NotFoundError } from '../src/shared/errors.ts'
import type { BridgeRuntime } from '../src/shared/runtime.ts'

function fakeResponse(): {
  status: number
  headers: Record<string, unknown>
  body: string
  setHeader(name: string, value: unknown): void
  writeHead(status: number, headers?: Record<string, unknown>): void
  end(payload?: string | Buffer): void
} {
  return {
    status: 0,
    headers: {},
    body: '',
    setHeader(name: string, value: unknown) {
      this.headers[name.toLowerCase()] = value
    },
    writeHead(status: number, headers?: Record<string, unknown>) {
      this.status = status
      if (headers !== undefined) Object.assign(this.headers, headers)
    },
    end(payload?: string | Buffer) {
      this.body = payload === undefined ? '' : String(payload)
    },
  }
}

interface Harness {
  runtime: BridgeRuntime
  auth: AdminAuth
  assets: BizAdminAssets
  close(): void
}

function makeHarness(): Harness {
  const db = openBridgeDb({ path: ':memory:', journalMode: 'MEMORY', busyTimeout: 1000 })
  const auth = new AdminAuth(db, { passwordHash: hashAdminPassword('secret') })
  const runtime = { adminAuth: auth } as unknown as BridgeRuntime
  return { runtime, auth, assets: loadBizAdminAssets(), close: () => db.close() }
}

function request(method: string, pathname: string, options: { cookie?: string; remote?: string } = {}): unknown {
  return {
    method,
    url: pathname,
    headers: options.cookie === undefined ? {} : { cookie: options.cookie },
    socket: { remoteAddress: options.remote ?? '127.0.0.1' },
  }
}

function call(h: Harness, method: string, pathname: string, options: { cookie?: string; remote?: string } = {}): ReturnType<typeof fakeResponse> {
  const res = fakeResponse()
  const handled = handleBizAdminRequest(
    h.runtime,
    { req: request(method, pathname, options) as never, res: res as never, pathname, method },
    h.assets,
  )
  assert.equal(handled, true)
  return res
}

/** 构建产物里的实际资产文件名（未构建时返回空数组）。 */
function builtAssets(): { js: string | null; css: string | null } {
  const dir = join(loadBizAdminAssets().rootDir, 'assets')
  if (!existsSync(dir)) return { js: null, css: null }
  const names = readdirSync(dir)
  return {
    js: names.find((name) => name.endsWith('.js')) ?? null,
    css: names.find((name) => name.endsWith('.css')) ?? null,
  }
}

test('私有来源判定：loopback / 私网放行，公网拒绝', () => {
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '10.1.2.3', '172.16.0.9', '172.31.255.1', '192.168.1.20', '169.254.3.4', 'fd00::1']) {
    assert.equal(isPrivateAddress(address), true, address)
  }
  for (const address of ['8.8.8.8', '172.32.0.1', '203.0.113.9', '2001:db8::1'] as Array<string | undefined>) {
    assert.equal(isPrivateAddress(address), false, String(address))
  }
  assert.equal(isPrivateAddress(undefined), false)
})

test('只接管 /bizbridge/admin 前缀', () => {
  assert.equal(ownsBizAdminPath('/bizbridge/admin'), true)
  assert.equal(ownsBizAdminPath('/bizbridge/admin/'), true)
  assert.equal(ownsBizAdminPath('/bizbridge/admin/login'), true)
  assert.equal(ownsBizAdminPath('/bizbridge/admin/assets/x.js'), true)
  assert.equal(ownsBizAdminPath('/bizbridge/api/v1/admin/session'), false)
  assert.equal(ownsBizAdminPath('/bizbridge/static/index.html'), false)
})

test('SPA 入口：三个路径都回单页且不缓存，登录态由前端探测', () => {
  const h = makeHarness()
  try {
    for (const pathname of ['/bizbridge/admin', '/bizbridge/admin/', BIZ_ADMIN_LOGIN_PATH]) {
      const res = call(h, 'GET', pathname)
      assert.equal(res.status, 200, pathname)
      assert.match(String(res.headers['content-type']), /text\/html/)
      assert.equal(res.headers['cache-control'], 'no-store')
      assert.equal(res.headers['x-frame-options'], 'DENY')
      assert.ok(res.body.length > 0, pathname)
    }
    // 页面壳不含模板原文与业务字段
    for (const secret of ['systemPolicy', 'userTemplate', 'public_key', 'BEGIN PUBLIC KEY']) {
      assert.doesNotMatch(readBizAdminHtml(h.assets), new RegExp(secret), secret)
    }
  } finally {
    h.close()
  }
})

test('资产下发：真实构建产物可读，MIME 正确且长缓存', () => {
  const h = makeHarness()
  try {
    const { js } = builtAssets()
    if (js === null) {
      // 未构建前端时产物目录为空；此处不阻塞（构建链由 package.json 保证）
      assert.equal(readBizAdminHtml(h.assets).includes('管理台前端产物缺失'), true)
      return
    }
    const res = call(h, 'GET', `${BIZ_ADMIN_ASSET_PREFIX}${js}`)
    assert.equal(res.status, 200)
    assert.match(String(res.headers['content-type']), /text\/javascript/)
    assert.match(String(res.headers['cache-control']), /immutable/)
    assert.ok(res.body.length > 0)
  } finally {
    h.close()
  }
})

test('资产白名单：穿越、未知扩展名、不存在 404', () => {
  const h = makeHarness()
  try {
    for (const name of ['../package.json', '..%2fpackage.json', 'admin.html', 'index.html', 'evil.exe']) {
      assert.throws(
        () => call(h, 'GET', `${BIZ_ADMIN_ASSET_PREFIX}${name}`),
        (error: unknown) => error instanceof NotFoundError,
        name,
      )
    }
  } finally {
    h.close()
  }
})

test('非内网来源：页面与资产都 403', () => {
  const h = makeHarness()
  try {
    const login = h.auth.login('secret', { ip: '127.0.0.1' })
    const cookie = `bizbridge_admin=${login.token}`
    assert.throws(
      () => call(h, 'GET', '/bizbridge/admin/', { cookie, remote: '203.0.113.9' }),
      (error: unknown) => error instanceof ForbiddenError,
    )
    assert.throws(
      () => call(h, 'GET', `${BIZ_ADMIN_ASSET_PREFIX}whatever.js`, { remote: '8.8.8.8' }),
      (error: unknown) => error instanceof ForbiddenError,
    )
  } finally {
    h.close()
  }
})

test('页面只接受 GET/HEAD，写方法 404', () => {
  const h = makeHarness()
  try {
    assert.throws(
      () => call(h, 'POST', '/bizbridge/admin/'),
      (error: unknown) => error instanceof NotFoundError,
    )
    const head = call(h, 'HEAD', '/bizbridge/admin/')
    assert.equal(head.status, 200)
  } finally {
    h.close()
  }
})
