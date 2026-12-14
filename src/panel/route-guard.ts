/**
 * panel 管理面路由的来源守卫（P1 / A2a，D2）。
 *
 * 背景：DSH 0.3.0 起 WebRoute.auth 默认 'required' —— 未显式声明的路由要求宿主
 * webserver 给出已认证 peer，否则以 503（无 peer）/401（peer 失效）/403（deny）
 * 提前拒绝。panel 的 7 条状态/控制路由与 workspaces 3 条由 GUI 前端同源 fetch
 * 调用；若声明 required，没有宿主凭证的调用会被 webserver 挡在插件之外，面板
 * 整体失效。因此这 10 条显式声明 anonymous（见 src/panel.ts 的 auth 字段），
 * 并在 handler 入口用本模块做「自身校验」：
 *
 * 1. 来源地址是本机回环（127.0.0.0/8、::1、IPv4-mapped 127.x）→ 放行；
 * 2. 否则要求请求带同源 Origin（Origin 的 host 与 Host 头一致）→ 放行，
 *    覆盖 DSH 以非回环 host 提供远程 GUI 的场景；
 * 3. 其余（异源网页的 CSRF、无 Origin 的远程直连）→ 403 + 插件错误码，
 *    与 webserver 的 401/403/503 拒绝区分开（A2a 三态判据）。
 *
 * 该守卫只限制调用来源，不替代宿主的远程访问认证；panel 路由本身不读写业务数据。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { writeJson } from '../http/http-util.ts'

/** panel 10 条路由在 0.3.0 WebRoute.auth 上的声明（A2a 测试断言此值）。 */
export const PANEL_ROUTE_AUTH = 'anonymous' as const

/** 从 socket 远程地址判断回环（兼容 ::ffff: 映射形态）。 */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined || address === '') return false
  const plain = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
  return plain === '::1' || /^127\./.test(plain)
}

/** Origin 与 Host 是否同源；无 Origin、空值或解析失败一律返回 false。 */
export function isSameOriginRequest(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  const host = req.headers.host
  if (typeof origin !== 'string' || origin === '' || typeof host !== 'string' || host === '') return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/**
 * 校验 panel 管理面请求来源。
 * @param req 宿主 webserver 转入的请求。
 * @param res 用于写 403 拒绝响应。
 * @returns 放行返回 true；拒绝时已写好 403 插件错误响应并返回 false。
 */
export function guardPanelRequest(req: IncomingMessage, res: ServerResponse): boolean {
  if (isLoopbackAddress(req.socket?.remoteAddress)) return true
  if (isSameOriginRequest(req)) return true
  writeJson(res, 403, {
    error: {
      code: 'PANEL_ORIGIN_FORBIDDEN',
      message: 'panel routes only accept loopback or same-origin requests',
      details: {},
    },
  })
  return false
}
