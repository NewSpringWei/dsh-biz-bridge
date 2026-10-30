/**
 * runtime 侧的服务控制端点（P3）。
 *
 * 两个 exact 路由，挂在 runtime 自己的 webServer 上（与 `/bizbridge` prefix 共存，
 * webserver 的 exact 优先于 prefix）：
 *   - `GET  /bizbridge/health`   健康探针，免鉴权（不含任何敏感信息）
 *   - `POST /bizbridge/shutdown` 优雅退出，**需 esign**（`x-bizbridge-esign`）
 *
 * 不再写任何发现文件：启动时往 `service_instance_log` 追加一条 `started`
 * （带 uid / issuedAt / pid / host / port / version），退出前追加一条 `stopped`。
 * 这两行是 panel 侧唯一的句柄来源，也是 esign 的推导输入。
 *
 * 被强杀时 `stopped` 写不进来，panel 探查到 pid 不存在会补一条 `killed`。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeJson } from '../http/http-util.ts'
import { computeEsign, esignEquals } from './esign.ts'
import { openServiceStore, type ServiceStore } from './store.ts'

/** 健康探针路径。 */
export const HEALTH_PATH = '/bizbridge/health'

/** 优雅退出路径。 */
export const SHUTDOWN_PATH = '/bizbridge/shutdown'

/** esign 请求头。 */
export const ESIGN_HEADER = 'x-bizbridge-esign'

/** 从打包产物自身位置读插件版本（<包根>/lib/<entry>.mjs → <包根>/package.json）。 */
export function ownVersion(): string {
  try {
    const here = fileURLToPath(import.meta.url)
    const pkg = JSON.parse(readFileSync(join(dirname(here), '..', 'package.json'), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' ? pkg.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

export interface RuntimeControlOptions {
  port: number
  host: string
  runtimeRoot: string
  logsDir: string
  dbFile: string
  profile: string | null
  /** 优雅退出（关 db / 取消活动 run），由 index.ts 注入；之后进程自行退出。 */
  onShutdown: () => void
}

export interface RuntimeControl {
  /** 实例 UUID（每次启动新生成）。 */
  uid: string
  /** started 事件时间（ISO-8601 UTC）。 */
  issuedAt: string
  /** 插件版本。 */
  version: string
  /** 两条 exact 路由的公共 handler。 */
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  /** 进程退出前清理：追加 stopped 事件 + 关连接（幂等）。 */
  dispose: () => void
  startedMs: number
}

function pathnameOf(req: IncomingMessage): string {
  const url = req.url ?? '/'
  const cut = url.indexOf('?')
  return cut === -1 ? url : url.slice(0, cut)
}

/**
 * 创建服务控制面：生成实例身份 + 追加 started 事件 + 返回 handler。
 * 此函数有副作用（写一行日志表），只在 runtime 入口的 apply 里调用一次。
 */
export function createRuntimeControl(options: RuntimeControlOptions): RuntimeControl {
  const startedMs = Date.now()
  const uid = randomUUID()
  const issuedAt = new Date(startedMs).toISOString()
  const version = ownVersion()
  const pid = process.pid

  // 连接失败不应拖垮服务本体：写不进去就降级（面板看不到，但服务照跑）。
  let store: ServiceStore | null = null
  try {
    store = openServiceStore(options.dbFile)
    store.appendEvent({ event: 'started', uid, issuedAt, pid, host: options.host, port: options.port, version })
  } catch {
    store = null
  }

  const esign = computeEsign({ uid, issuedAt, pid, host: options.host, port: options.port, version })

  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    if (store !== null) {
      try {
        store.appendEvent({ event: 'stopped', uid, issuedAt: new Date().toISOString(), pid, host: options.host, port: options.port, version })
      } catch {
        // 退出路径上的异常不该阻止退出
      }
      try {
        store.close()
      } catch {
        // 同上
      }
      store = null
    }
  }

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const pathname = pathnameOf(req)
    if (pathname === HEALTH_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        writeJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: `method not allowed: ${req.method}` } })
        return
      }
      writeJson(res, 200, {
        ok: true,
        schema: 1,
        pid,
        uid,
        uptimeMs: Date.now() - startedMs,
        version,
      })
      return
    }
    if (pathname === SHUTDOWN_PATH) {
      if (req.method !== 'POST') {
        writeJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: `method not allowed: ${req.method}` } })
        return
      }
      const presented = typeof req.headers[ESIGN_HEADER] === 'string' ? String(req.headers[ESIGN_HEADER]) : ''
      if (presented === '' || !esignEquals(presented, esign)) {
        writeJson(res, 403, { error: { code: 'FORBIDDEN', message: 'invalid instance esign' } })
        return
      }
      writeJson(res, 200, { ok: true, pid, uid })
      // 先让响应刷出去，再退出：给 80ms 宽限，正好跨过一个事件循环回合。
      setTimeout(() => {
        try {
          options.onShutdown()
        } catch {
          // 退出路径上的异常不该阻止退出
        }
        dispose()
        process.exit(0)
      }, 80).unref()
      return
    }
    writeJson(res, 404, { error: { code: 'NOT_FOUND', message: `route not found: ${req.method} ${pathname}` } })
  }

  return { uid, issuedAt, version, handler, dispose, startedMs }
}
