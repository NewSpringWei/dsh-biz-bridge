/**
 * runtime 角色 3 条 HTTP 路由的鉴权声明（P1 / A2a）。
 *
 * DSH 0.3.0 起 WebRoute.auth 默认 'required'：未显式声明的路由要求宿主 webserver
 * 给出已认证 peer，否则 503/401/403。runtime 的 /bizbridge 前缀由外部业务客户端
 * 调用（RSA-SHA256 验签 + nonce 防重放，见 src/core/auth.ts），health/shutdown 由
 * panel 进程按 esign 调用，两者都不存在宿主 peer，因此 3 条统一显式声明
 * anonymous，鉴权仍由插件自身完成（需求 A2a：不能被 webserver 提前拒绝）。
 *
 * 路由描述集中在这里，index.ts 只负责注册；tests/web-routes-auth.test.ts 用
 * fake webServer 捕获 register 参数逐条断言，防止回退成「没有 auth = 默认 required」。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { HEALTH_PATH, SHUTDOWN_PATH } from './runtime-endpoint.ts'

/** runtime 3 条路由在 0.3.0 WebRoute.auth 上的声明（A2a 测试断言此值）。 */
export const SERVICE_ROUTE_AUTH = 'anonymous' as const

/** 业务路由统一前缀（与 /bizbridge/health、/bizbridge/shutdown 两条 exact 共存）。 */
export const BRIDGE_PREFIX_PATH = '/bizbridge'

/** 插件 HTTP handler 的最小形状（webServer 允许省略 peer 参数）。 */
export type ServiceRouteHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

/** 3 条路由共用的 handler 来源。 */
export interface ServiceRouteHandlers {
  /** /bizbridge 前缀：createBridgeHandler(runtime) 产出的整棵业务路由。 */
  bridge: ServiceRouteHandler
  /** health / shutdown 共用的控制面 handler。 */
  control: ServiceRouteHandler
}

/** 一条 runtime 路由的注册描述（kind/path/handler/auth 四元组）。 */
export interface ServiceRouteDescriptor {
  kind: 'prefix' | 'exact'
  path: string
  handler: ServiceRouteHandler
  auth: typeof SERVICE_ROUTE_AUTH
}

/**
 * 构造 runtime 角色的 3 条路由描述（保持 prefix → health → shutdown 的注册顺序）。
 * @param handlers /bizbridge 前缀与控制面 handler。
 * @returns 注册顺序固定的路由描述数组。
 */
export function createServiceRoutes(handlers: ServiceRouteHandlers): ServiceRouteDescriptor[] {
  return [
    { kind: 'prefix', path: BRIDGE_PREFIX_PATH, handler: handlers.bridge, auth: SERVICE_ROUTE_AUTH },
    { kind: 'exact', path: HEALTH_PATH, handler: handlers.control, auth: SERVICE_ROUTE_AUTH },
    { kind: 'exact', path: SHUTDOWN_PATH, handler: handlers.control, auth: SERVICE_ROUTE_AUTH },
  ]
}
