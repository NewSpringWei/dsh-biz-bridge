/**
 * runtime 侧的服务控制端点（P3）。
 *
 * 两个 exact 路由，挂在 runtime 自己的 webServer 上（与 `/bizbridge` prefix 共存，
 * webserver 的 exact 优先于 prefix）：
 *   - `GET  /bizbridge/health`   健康探针，免鉴权（不含任何敏感信息）
 *   - `POST /bizbridge/shutdown` 优雅退出，**需描述符里的 token**（`x-bizbridge-token`）
 *
 * 启动时把自身事实写进 `<DSH_HOME>/bizbridge/service.json`（见 descriptor.ts），
 * 正常退出时删除；被强杀时残留由 panel 侧 `stale` 判定处理。
 */

import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeJson } from '../http/http-util.ts'
import {
  removeServiceDescriptor,
  resolveDshHome,
  serviceFilePath,
  writeServiceDescriptor,
  type ServiceDescriptor,
} from './descriptor.ts'

/** 健康探针路径。 */
export const HEALTH_PATH = '/bizbridge/health'

/** 优雅退出路径。 */
export const SHUTDOWN_PATH = '/bizbridge/shutdown'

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
  /** 本机 token（只进描述符，不进任何响应）。 */
  token: string
  descriptor: ServiceDescriptor
  /** 两条 exact 路由的公共 handler。 */
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  /** 进程退出前清理（幂等）。 */
  dispose: () => void
  startedMs: number
}

function pathnameOf(req: IncomingMessage): string {
  const url = req.url ?? '/'
  const cut = url.indexOf('?')
  return cut === -1 ? url : url.slice(0, cut)
}

/**
 * 创建服务控制面：写描述符 + 生成 token + 返回 handler。
 * 此函数有副作用（落一个文件），只在 runtime 入口的 apply 里调用一次。
 */
export function createRuntimeControl(options: RuntimeControlOptions): RuntimeControl {
  const startedMs = Date.now()
  const token = randomBytes(24).toString('base64url')
  const dshHome = resolveDshHome()
  const descriptor: ServiceDescriptor = {
    schema: 1,
    pid: process.pid,
    host: options.host,
    port: options.port,
    startedAt: new Date(startedMs).toISOString(),
    token,
    version: ownVersion(),
    profile: options.profile,
    runtimeRoot: options.runtimeRoot,
    logsDir: options.logsDir,
    dbFile: options.dbFile,
    dshHome,
  }
  writeServiceDescriptor(descriptor, serviceFilePath(dshHome))

  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    removeServiceDescriptor(serviceFilePath(dshHome))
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
        pid: process.pid,
        uptimeMs: Date.now() - startedMs,
        version: descriptor.version,
      })
      return
    }
    if (pathname === SHUTDOWN_PATH) {
      if (req.method !== 'POST') {
        writeJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: `method not allowed: ${req.method}` } })
        return
      }
      const presented = typeof req.headers['x-bizbridge-token'] === 'string' ? req.headers['x-bizbridge-token'] : ''
      if (presented !== token) {
        writeJson(res, 403, { error: { code: 'FORBIDDEN', message: 'invalid shutdown token' } })
        return
      }
      writeJson(res, 200, { ok: true, pid: process.pid })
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

  return { token, descriptor, handler, dispose, startedMs }
}
