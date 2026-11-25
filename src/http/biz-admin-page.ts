/**
 * 能力平台管理面（`exec-admin-ui.md` §1.1 / §2）。
 *
 * 只做「页面」这一层：登录页、管理台单页、两个静态资产。
 * 登录态校验复用 P4 的 `AdminAuth`（cookie `bizbridge_admin` → `biz_admin_session`），
 * 数据读写全部走既有的 `/bizbridge/api/v1/admin/*`，页面本身不直接碰数据库。
 *
 * 隔离口径：
 * - 只服务 loopback 与私网来源；其它来源 403（即使持有 cookie）。
 * - 页面路由走 GET/HEAD，未登录 302 到登录页，不返回任何业务数据。
 * - 业务浏览器永远拿不到模板原文：管理台只在管理员会话内渲染模板编辑区。
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { BridgeRuntime } from '../shared/runtime.ts'
import { ForbiddenError, NotFoundError } from '../shared/errors.ts'
import { adminTokenFromCookie } from './admin-api.ts'

export const BIZ_ADMIN_PREFIX = '/bizbridge/admin/'
export const BIZ_ADMIN_LOGIN_PATH = '/bizbridge/admin/login'
export const BIZ_ADMIN_ASSET_PREFIX = '/bizbridge/admin/assets/'

/** 允许下发的资产名（白名单，杜绝路径穿越）。 */
export const BIZ_ADMIN_ASSETS = ['biz-admin.js', 'biz-admin.css'] as const
export type BizAdminAssetName = (typeof BIZ_ADMIN_ASSETS)[number]

export interface BizAdminAssets {
  html: string
  loginHtml: string
  assets: Record<BizAdminAssetName, string>
}

const ASSET_MIME: Record<BizAdminAssetName, string> = {
  'biz-admin.js': 'text/javascript; charset=utf-8',
  'biz-admin.css': 'text/css; charset=utf-8',
}

/** 向上查找包根（含 package.json 的最近祖先目录），与 `admin-page.ts` 同口径。 */
function packageRoot(start: string): string {
  let current = start
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(current, 'package.json'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return start
}

/** 从磁盘读入管理台页面资源（缺失时给最小兜底页，不阻塞启动）。 */
export function loadBizAdminAssets(startPath = fileURLToPath(import.meta.url)): BizAdminAssets {
  const dir = join(packageRoot(startPath), 'public', 'static')
  const read = (name: string, fallback: string): string => {
    try {
      return readFileSync(join(dir, name), 'utf8')
    } catch {
      return fallback
    }
  }
  return {
    html: read('biz-admin.html', '<!doctype html><meta charset="utf-8"><title>业务桥接 · 管理台</title><p>管理台页面资源缺失。</p>'),
    loginHtml: read('biz-admin-login.html', '<!doctype html><meta charset="utf-8"><title>管理台登录</title><p>登录页资源缺失。</p>'),
    assets: {
      'biz-admin.js': read('biz-admin.js', '/* biz-admin.js missing */'),
      'biz-admin.css': read('biz-admin.css', '/* biz-admin.css missing */'),
    },
  } as BizAdminAssets
}

/** 是否为 loopback / 私网（RFC1918、ULA、link-local）。 */
export function isPrivateAddress(remote: string | undefined): boolean {
  if (remote === undefined || remote === '') return false
  let address = remote
  if (address.startsWith('::ffff:')) address = address.slice('::ffff:'.length)
  if (address === '::1' || address === '127.0.0.1') return true
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address)
  if (ipv4 !== null) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    if (a === 127) return true
    if (a === 10) return true
    if (a === 192 && b === 168) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 169 && b === 254) return true
    return false
  }
  const lower = address.toLowerCase()
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true // ULA fc00::/7
  if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true // link-local
  return false
}

export interface BizAdminRequestContext {
  req: IncomingMessage
  res: ServerResponse
  pathname: string
  method: string
}

/** 是否归本模块处理（页面 + 资产）。 */
export function ownsBizAdminPath(pathname: string): boolean {
  return pathname === '/bizbridge/admin' || pathname.startsWith(BIZ_ADMIN_PREFIX)
}

function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  })
  res.end(body)
}

/** 页面处理器：返回 `true` 表示请求已被本模块消费。 */
export function handleBizAdminRequest(
  runtime: BridgeRuntime,
  context: BizAdminRequestContext,
  assets: BizAdminAssets,
): boolean {
  const { req, res, pathname, method } = context
  if (!ownsBizAdminPath(pathname)) return false

  if (!isPrivateAddress(req.socket.remoteAddress)) {
    throw new ForbiddenError('管理台只允许本机或内网访问')
  }
  if (method !== 'GET' && method !== 'HEAD') {
    throw new NotFoundError(`method ${method} not allowed for ${pathname}`)
  }

  if (pathname === BIZ_ADMIN_LOGIN_PATH) {
    sendHtml(res, 200, assets.loginHtml)
    return true
  }

  if (pathname.startsWith(BIZ_ADMIN_ASSET_PREFIX)) {
    const name = pathname.slice(BIZ_ADMIN_ASSET_PREFIX.length)
    if (!(BIZ_ADMIN_ASSETS as readonly string[]).includes(name)) {
      throw new NotFoundError(`unknown asset "${name}"`)
    }
    const asset = name as BizAdminAssetName
    res.writeHead(200, {
      'content-type': ASSET_MIME[asset],
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    res.end(assets.assets[asset])
    return true
  }

  // `/bizbridge/admin` 与 `/bizbridge/admin/` 都进单页；未登录先去登录页。
  if (pathname === '/bizbridge/admin' || pathname === BIZ_ADMIN_PREFIX) {
    const token = adminTokenFromCookie(req.headers.cookie)
    const session = token === null ? null : runtime.adminAuth.authenticate(token)
    if (session === null) {
      res.writeHead(302, { location: BIZ_ADMIN_LOGIN_PATH, 'cache-control': 'no-store' })
      res.end()
      return true
    }
    sendHtml(res, 200, assets.html)
    return true
  }

  throw new NotFoundError(`unknown admin page "${pathname}"`)
}
