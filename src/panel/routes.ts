/**
 * panel 的 HTTP 路由（P1 只读两条 + P3 启停两条，全是 exact）。
 *
 * 为什么不注册 `kind:'prefix', path:'/bizbridge'`：runtime 入口已占用该前缀，
 * webserver 对同一 `(kind,path)` 的重复注册会 throw；exact 路由比 prefix 优先
 * 匹配，因此 `/bizbridge/panel/*` 与 runtime 的 `/bizbridge` 前缀可以共存。
 *
 * 方法约定：
 *   GET  /bizbridge/panel/status     状态快照（含运行态与可执行动作）
 *   GET  /bizbridge/panel/host       宿主诊断信息
 *   GET  /bizbridge/panel/instances  实例流水分页（?page=1&pageSize=20）
 *   POST /bizbridge/panel/start      启动 bizbridge profile
 *   POST /bizbridge/panel/stop       停止 bizbridge profile
 *   POST /bizbridge/panel/config     保存服务配置（运行中拒绝）
 *   POST /bizbridge/panel/open-logs  用系统文件管理器打开日志目录
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { parseJsonBody, readBody, writeJson } from '../http/http-util.ts'
import { guardPanelRequest } from './route-guard.ts'
import {
  PANEL_CONFIG_PATH,
  PANEL_INSTANCES_PATH,
  buildRuntimeView,
  runListInstances,
  runSaveConfig,
  runStart,
  runStop,
} from './control.ts'
import { PANEL_OPEN_LOGS_PATH, runOpenLogs } from './open-logs.ts'
import { composePanelStatus, readHostInfo } from './status.ts'

/** 纳管状态快照。 */
export const PANEL_STATUS_PATH = '/bizbridge/panel/status'

/** 宿主诊断信息（profile / dsh 版本 / node / platform）。 */
export const PANEL_HOST_PATH = '/bizbridge/panel/host'

/** 启动托管服务（POST）。 */
export const PANEL_START_PATH = '/bizbridge/panel/start'

/** 停止托管服务（POST）。 */
export const PANEL_STOP_PATH = '/bizbridge/panel/stop'

/** 用系统文件管理器打开日志目录（POST；`open-logs.ts` 里定义实际路径常量）。 */
export { PANEL_OPEN_LOGS_PATH }

/** 实例流水分页查询（GET；`control.ts` 里定义实际路径常量）。 */
export { PANEL_INSTANCES_PATH }

/** 服务配置保存（POST；`control.ts` 里定义实际路径常量）。 */
export { PANEL_CONFIG_PATH }

/** 从 req.url 取 pathname：只截掉查询串，不做编解码（webserver 的 exact 匹配已按 pathname 判等）。 */
function pathnameOf(req: IncomingMessage): string {
  const url = req.url ?? '/'
  const cut = url.indexOf('?')
  return cut === -1 ? url : url.slice(0, cut)
}

/** panel 的请求处理器（五条 exact 路由共用一个入口）。 */
export function createPanelHandler(ctx: Context, serviceProfile: string) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // 0.3.0 下 7 条路由声明 anonymous，来源校验放在 handler 入口（见 route-guard.ts）。
    if (!guardPanelRequest(req, res)) return
    const pathname = pathnameOf(req)
    const method = req.method ?? 'GET'
    if (pathname === PANEL_STATUS_PATH) {
      if (method !== 'GET' && method !== 'HEAD') {
        writeJson(res, 405, {
          error: { code: 'METHOD_NOT_ALLOWED', message: `method not allowed: ${method}`, details: {} },
        })
        return
      }
      const view = await buildRuntimeView({ includeLogs: true })
      writeJson(res, 200, composePanelStatus(ctx, serviceProfile, view))
      return
    }
    if (pathname === PANEL_HOST_PATH) {
      if (method !== 'GET' && method !== 'HEAD') {
        writeJson(res, 405, {
          error: { code: 'METHOD_NOT_ALLOWED', message: `method not allowed: ${method}`, details: {} },
        })
        return
      }
      writeJson(res, 200, readHostInfo(ctx))
      return
    }
    if (pathname === PANEL_INSTANCES_PATH) {
      if (method !== 'GET' && method !== 'HEAD') {
        writeJson(res, 405, {
          error: { code: 'METHOD_NOT_ALLOWED', message: `method not allowed: ${method}`, details: {} },
        })
        return
      }
      const page = Number(new URL(req.url ?? '/', 'http://localhost').searchParams.get('page') ?? '1')
      const pageSize = Number(new URL(req.url ?? '/', 'http://localhost').searchParams.get('pageSize') ?? '20')
      const result = await runListInstances(Number.isFinite(page) ? page : 1, Number.isFinite(pageSize) ? pageSize : 20)
      writeJson(res, result.status, result.body)
      return
    }
    if (pathname === PANEL_START_PATH || pathname === PANEL_STOP_PATH) {
      if (method !== 'POST') {
        writeJson(res, 405, {
          error: { code: 'METHOD_NOT_ALLOWED', message: `method not allowed: ${method}`, details: {} },
        })
        return
      }
      const result = pathname === PANEL_START_PATH ? await runStart() : await runStop()
      writeJson(res, result.status, result.body)
      return
    }
    if (pathname === PANEL_CONFIG_PATH) {
      if (method !== 'POST') {
        writeJson(res, 405, {
          error: { code: 'METHOD_NOT_ALLOWED', message: `method not allowed: ${method}`, details: {} },
        })
        return
      }
      let input: Record<string, unknown> = {}
      try {
        input = parseJsonBody(await readBody(req))
      } catch {
        writeJson(res, 400, {
          error: { code: 'BAD_REQUEST', message: 'request body is not valid JSON', details: {} },
        })
        return
      }
      const result = await runSaveConfig({ port: input.port, host: input.host, profile: input.profile })
      writeJson(res, result.status, result.body)
      return
    }
    if (pathname === PANEL_OPEN_LOGS_PATH) {
      if (method !== 'POST') {
        writeJson(res, 405, {
          error: { code: 'METHOD_NOT_ALLOWED', message: `method not allowed: ${method}`, details: {} },
        })
        return
      }
      const result = await runOpenLogs()
      writeJson(res, result.status, result.body)
      return
    }
    writeJson(res, 404, {
      error: { code: 'NOT_FOUND', message: `route not found: ${method} ${pathname}`, details: {} },
    })
  }
}
