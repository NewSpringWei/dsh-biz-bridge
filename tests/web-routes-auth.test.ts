/**
 * DSH 0.3.0 WebRoute.auth 声明与 panel 来源守卫回归（P1 / A2a）。
 *
 * 背景：0.3.0 起 WebRoute.auth 默认 'required'' —— 没有显式声明的路由要求宿主
 * webserver 给出已认证 peer，否则以 503（无 peer）/401（peer 失效）/403（deny）
 * 在插件之前拒绝。bridge 的 13 条路由全部显式声明 anonymous，鉴权由插件自身完成：
 *   - runtime 3 条（/bizbridge、/bizbridge/health、/bizbridge/shutdown）：
 *     RSA-SHA256 验签 + nonce（src/core/auth.ts）、esign（src/service/runtime-endpoint.ts）；
 *   - panel 7 条 + workspaces 3 条：GUI 同源管理面，handler 入口做 loopback/同源校验
 *     （src/panel/route-guard.ts）。
 *
 * 现有 tests/ 没有 webServer mock：本测试用 fake webServer 捕获 register 参数，
 * 逐条断言 kind/path/auth 与分组，防止回退成「没有 auth 字段 = 默认 required」。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply as applyPanel } from '../src/panel.ts'
import { PANEL_CONFIG_PATH } from '../src/panel/control.ts'
import { PANEL_ROUTE_AUTH, guardPanelRequest, isLoopbackAddress, isSameOriginRequest } from '../src/panel/route-guard.ts'
import {
  PANEL_HOST_PATH,
  PANEL_INSTANCES_PATH,
  PANEL_OPEN_LOGS_PATH,
  PANEL_START_PATH,
  PANEL_STATUS_PATH,
  PANEL_STOP_PATH,
} from '../src/panel/routes.ts'
import {
  PANEL_WORKSPACES_ARCHIVE_PATH,
  PANEL_WORKSPACES_PATH,
  PANEL_WORKSPACES_SYNC_PATH,
} from '../src/panel/workspaces.ts'
import { BRIDGE_PREFIX_PATH, SERVICE_ROUTE_AUTH, createServiceRoutes } from '../src/service/service-routes.ts'
import { HEALTH_PATH, SHUTDOWN_PATH } from '../src/service/runtime-endpoint.ts'

interface CapturedRoute {
  kind: string
  path: string
  handler: unknown
  auth?: unknown
}

/** 最小 fake webServer：只实现 register，记录注册参数并返回 dispose。 */
function fakeWebServer(): { routes: CapturedRoute[]; register(route: CapturedRoute): () => void } {
  const routes: CapturedRoute[] = []
  return {
    routes,
    register(route: CapturedRoute): () => void {
      routes.push(route)
      return () => {}
    },
  }
}

/** 最小 fake ctx：inject 同步回调；effect 同步执行 setup 以便捕获注册。 */
function fakePanelContext(webServer: ReturnType<typeof fakeWebServer>): unknown {
  const ctx = {
    webServer,
    workspaceRegistry: { list: async () => [] },
    sessionPersistence: { list: async () => [] },
    effect(setup: () => unknown) {
      const result = setup()
      return typeof result === 'function' ? result : () => {}
    },
    inject(_services: string[], callback: (scope: unknown) => void) {
      callback(ctx)
      return () => {}
    },
  }
  return ctx
}

test('runtime 角色：/bizbridge + health + shutdown 共 3 条，全部显式 anonymous', () => {
  const routes = createServiceRoutes({ bridge: () => {}, control: () => {} })
  assert.equal(routes.length, 3)
  assert.deepEqual(
    routes.map(route => ({ kind: route.kind, path: route.path, auth: route.auth })),
    [
      { kind: 'prefix', path: BRIDGE_PREFIX_PATH, auth: 'anonymous' },
      { kind: 'exact', path: HEALTH_PATH, auth: 'anonymous' },
      { kind: 'exact', path: SHUTDOWN_PATH, auth: 'anonymous' },
    ],
  )
  assert.equal(SERVICE_ROUTE_AUTH, 'anonymous')
})

test('panel 角色：7 条 exact + workspaces 3 条 = 10 条，全部显式 anonymous', () => {
  const webServer = fakeWebServer()
  applyPanel(fakePanelContext(webServer) as never, { serviceProfile: 'bizbridge' })
  assert.equal(webServer.routes.length, 10)

  const panelPaths = [
    PANEL_STATUS_PATH,
    PANEL_HOST_PATH,
    PANEL_INSTANCES_PATH,
    PANEL_CONFIG_PATH,
    PANEL_START_PATH,
    PANEL_STOP_PATH,
    PANEL_OPEN_LOGS_PATH,
  ]
  for (const path of panelPaths) {
    const route = webServer.routes.find(candidate => candidate.path === path)
    assert.ok(route !== undefined, 'missing panel route ' + path)
    assert.equal(route.kind, 'exact', path)
    assert.equal(route.auth, 'anonymous', path)
  }
  const workspacePaths = [PANEL_WORKSPACES_PATH, PANEL_WORKSPACES_SYNC_PATH, PANEL_WORKSPACES_ARCHIVE_PATH]
  for (const path of workspacePaths) {
    const route = webServer.routes.find(candidate => candidate.path === path)
    assert.ok(route !== undefined, 'missing workspaces route ' + path)
    assert.equal(route.kind, 'exact', path)
    assert.equal(route.auth, 'anonymous', path)
  }
  assert.equal(PANEL_ROUTE_AUTH, 'anonymous')
})

test('13 条路由合计：每一条都声明了显式 auth（不走 0.3.0 默认 required）', () => {
  const webServer = fakeWebServer()
  applyPanel(fakePanelContext(webServer) as never, { serviceProfile: 'bizbridge' })
  const runtimeRoutes = createServiceRoutes({ bridge: () => {}, control: () => {} })
  const all = [...runtimeRoutes, ...webServer.routes]
  assert.equal(all.length, 13)
  for (const route of all) {
    assert.equal(route.auth, 'anonymous', route.path)
    assert.equal(typeof route.handler, 'function', route.path)
  }
  // 分组：runtime 3 条（prefix + 2 exact）、panel 10 条（all exact）。
  assert.deepEqual(all.map(route => route.kind).sort(), ['exact', 'exact', 'exact', 'exact', 'exact', 'exact', 'exact', 'exact', 'exact', 'exact', 'exact', 'exact', 'prefix'])
})

/** 构造只有 headers/socket 的 fake 请求（guard 只读这两个字段）。 */
function fakeRequest(options: { remoteAddress?: string; origin?: string; host?: string }): never {
  const headers: Record<string, string> = {}
  if (options.origin !== undefined) headers.origin = options.origin
  if (options.host !== undefined) headers.host = options.host
  return { headers, socket: { remoteAddress: options.remoteAddress } } as never
}

/** 构造只支持 writeHead/end 的 fake 响应，记录状态码。 */
function fakeResponse(): { res: never; state: { status: number; headersSent: boolean; writableEnded: boolean; body?: string } } {
  const state: { status: number; headersSent: boolean; writableEnded: boolean; body?: string } = {
    status: 0,
    headersSent: false,
    writableEnded: false,
  }
  const res = {
    get headersSent() { return state.headersSent },
    get writableEnded() { return state.writableEnded },
    writeHead(status: number) { state.status = status; state.headersSent = true; return res },
    end(payload?: string) { state.body = payload; state.writableEnded = true; return res },
    setHeader() { return res },
  }
  return { res: res as never, state }
}

test('loopback 判定：127/8、::1、IPv4-mapped 为真，其余为假', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true)
  assert.equal(isLoopbackAddress('127.8.9.10'), true)
  assert.equal(isLoopbackAddress('::1'), true)
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackAddress('10.0.0.5'), false)
  assert.equal(isLoopbackAddress(undefined), false)
})

test('同源判定：Origin 的 host 必须与 Host 头一致', () => {
  assert.equal(isSameOriginRequest(fakeRequest({ origin: 'http://127.0.0.1:57486', host: '127.0.0.1:57486' })), true)
  assert.equal(isSameOriginRequest(fakeRequest({ origin: 'http://evil.example', host: '127.0.0.1:57486' })), false)
  assert.equal(isSameOriginRequest(fakeRequest({ host: '127.0.0.1:57486' })), false)
  assert.equal(isSameOriginRequest(fakeRequest({ origin: 'null' })), false)
})

test('来源守卫：本机回环直接放行（GUI 桌面同源 fetch）', () => {
  const { res } = fakeResponse()
  assert.equal(guardPanelRequest(fakeRequest({ remoteAddress: '127.0.0.1', host: '127.0.0.1:57486' }), res), true)
})

test('来源守卫：非回环但同源 Origin 放行（远程 GUI 场景）', () => {
  const { res } = fakeResponse()
  assert.equal(guardPanelRequest(fakeRequest({
    remoteAddress: '192.168.1.20',
    origin: 'http://192.168.1.10:57486',
    host: '192.168.1.10:57486',
  }), res), true)
})

test('来源守卫：非回环且异源/无 Origin → 403 插件错误码', () => {
  for (const origin of [undefined, 'http://evil.example', 'null']) {
    const { res, state } = fakeResponse()
    const allowed = guardPanelRequest(fakeRequest({
      remoteAddress: '192.168.1.20',
      origin,
      host: '192.168.1.10:57486',
    }), res)
    assert.equal(allowed, false, 'origin=' + String(origin))
    assert.equal(state.status, 403, 'origin=' + String(origin))
    assert.match(String(state.body), /PANEL_ORIGIN_FORBIDDEN/)
  }
})
