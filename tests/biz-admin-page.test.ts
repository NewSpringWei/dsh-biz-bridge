/**
 * 能力平台管理面页面层（P5 A1）。
 *
 * 覆盖：未登录 302、登录页与资产白名单、内网限制、会话生效后进管理台。
 * 数据面的读写由 `/bizbridge/api/v1/admin/*` 负责（P4 已有用例），这里只测页面层。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openBridgeDb } from '../src/core/db.ts'
import { AdminAuth, hashAdminPassword } from '../src/biz/admin-auth.ts'
import {
  BIZ_ADMIN_ASSET_PREFIX,
  BIZ_ADMIN_LOGIN_PATH,
  handleBizAdminRequest,
  isPrivateAddress,
  loadBizAdminAssets,
  ownsBizAdminPath,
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
  assert.equal(ownsBizAdminPath('/bizbridge/api/v1/admin/session'), false)
  assert.equal(ownsBizAdminPath('/bizbridge/static/index.html'), false)
})

test('未登录访问管理台：302 到登录页且不返回页面内容', () => {
  const h = makeHarness()
  try {
    const res = call(h, 'GET', '/bizbridge/admin/')
    assert.equal(res.status, 302)
    assert.equal(res.headers.location, BIZ_ADMIN_LOGIN_PATH)
    assert.equal(res.body, '')
  } finally {
    h.close()
  }
})

test('登录页与静态资产：免鉴权、内容类型正确、白名单外 404', () => {
  const h = makeHarness()
  try {
    const login = call(h, 'GET', BIZ_ADMIN_LOGIN_PATH)
    assert.equal(login.status, 200)
    assert.match(String(login.headers['content-type']), /text\/html/)
    assert.match(login.body, /管理员密码/)

    const css = call(h, 'GET', `${BIZ_ADMIN_ASSET_PREFIX}biz-admin.css`)
    assert.equal(css.status, 200)
    assert.match(String(css.headers['content-type']), /text\/css/)
    assert.match(css.body, /--bg/)

    const js = call(h, 'GET', `${BIZ_ADMIN_ASSET_PREFIX}biz-admin.js`)
    assert.equal(js.status, 200)
    assert.match(String(js.headers['content-type']), /text\/javascript/)
    assert.match(js.body, /ADMIN_API/)

    assert.throws(
      () => call(h, 'GET', `${BIZ_ADMIN_ASSET_PREFIX}../package.json`),
      (error: unknown) => error instanceof NotFoundError,
    )
    assert.throws(
      () => call(h, 'GET', `${BIZ_ADMIN_ASSET_PREFIX}admin.html`),
      (error: unknown) => error instanceof NotFoundError,
    )
  } finally {
    h.close()
  }
})

test('登录后进入管理台：200 且不泄露业务数据', () => {
  const h = makeHarness()
  try {
    const login = h.auth.login('secret', { ip: '127.0.0.1' })
    const cookie = `bizbridge_admin=${login.token}`
    const res = call(h, 'GET', '/bizbridge/admin/', { cookie })
    assert.equal(res.status, 200)
    assert.match(res.body, /业务桥接 · 管理台/)
    // 管理台 HTML 只有骨架，不含模板原文与业务字段。
    assert.doesNotMatch(res.body, /systemPolicy|userTemplate/)
  } finally {
    h.close()
  }
})

test('过期/伪造 cookie 仍回登录页', () => {
  const h = makeHarness()
  try {
    const res = call(h, 'GET', '/bizbridge/admin/', { cookie: 'bizbridge_admin=forged' })
    assert.equal(res.status, 302)
    assert.equal(res.headers.location, BIZ_ADMIN_LOGIN_PATH)
  } finally {
    h.close()
  }
})

test('非内网来源：即使有合法会话也 403', () => {
  const h = makeHarness()
  try {
    const login = h.auth.login('secret', { ip: '127.0.0.1' })
    assert.throws(
      () => call(h, 'GET', '/bizbridge/admin/', { cookie: `bizbridge_admin=${login.token}`, remote: '203.0.113.9' }),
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
  } finally {
    h.close()
  }
})
