/**
 * panel 的只读 HTTP 路由（P1 两条 exact）。
 *
 * 为什么不注册 `kind:'prefix', path:'/bizbridge'`：runtime 入口已占用该前缀，
 * webserver 对同一 `(kind,path)` 的重复注册会 throw；exact 路由比 prefix 优先
 * 匹配，因此 `/bizbridge/panel/*` 与 runtime 的 `/bizbridge` 前缀可以共存。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { writeJson } from '../http/http-util.ts'
import { buildPanelStatus, readHostInfo } from './status.ts'

/** 纳管状态快照（P1 恒 unmanaged）。 */
export const PANEL_STATUS_PATH = '/bizbridge/panel/status'

/** 宿主诊断信息（profile / dsh 版本 / node / platform）。 */
export const PANEL_HOST_PATH = '/bizbridge/panel/host'

/** 从 req.url 取 pathname：只截掉查询串，不做编解码（webserver 的 exact 匹配已按 pathname 判等）。 */
function pathnameOf(req: IncomingMessage): string {
  const url = req.url ?? '/'
  const cut = url.indexOf('?')
  return cut === -1 ? url : url.slice(0, cut)
}

/** panel 的请求处理器（两条 exact 路由共用一个入口）。 */
export function createPanelHandler(ctx: Context, serviceProfile: string) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== 'GET') {
      writeJson(res, 405, {
        error: { code: 'METHOD_NOT_ALLOWED', message: `method not allowed: ${req.method}`, details: {} },
      })
      return
    }
    const pathname = pathnameOf(req)
    if (pathname === PANEL_STATUS_PATH) {
      writeJson(res, 200, buildPanelStatus(ctx, serviceProfile))
      return
    }
    if (pathname === PANEL_HOST_PATH) {
      writeJson(res, 200, readHostInfo(ctx))
      return
    }
    writeJson(res, 404, {
      error: { code: 'NOT_FOUND', message: `route not found: ${req.method} ${pathname}`, details: {} },
    })
  }
}
