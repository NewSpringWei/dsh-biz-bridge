/**
 * 能力平台管理面（`exec-admin-ui.md` / `exec-admin-react.md`）。
 *
 * 只做「静态资源」这一层：SPA 入口 `index.html` 与构建产物 `assets/*`。
 * 登录态由前端通过 `/bizbridge/api/v1/admin/*` 的 401 判定，页面本身不返回业务数据。
 * 数据读写全部走既有的管理接口；页面不直接碰数据库。
 *
 * 隔离口径：
 * - 只服务 loopback 与私网来源；其它来源 403（即使持有 cookie）。
 * - 页面路由走 GET/HEAD；资产按扩展名白名单下发，拒绝路径穿越。
 * - 业务浏览器永远拿不到模板原文：管理台只在管理员会话内渲染模板编辑区。
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { BridgeRuntime } from '../shared/runtime.ts'
import { ForbiddenError, NotFoundError } from '../shared/errors.ts'

export const BIZ_ADMIN_PREFIX = '/bizbridge/admin/'
export const BIZ_ADMIN_LOGIN_PATH = '/bizbridge/admin/login'
export const BIZ_ADMIN_ASSET_PREFIX = '/bizbridge/admin/assets/'

/** 允许下发的资产扩展名（Vite 产物 + 字体）。 */
const ASSET_MIME: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
}

export interface BizAdminAssets {
  /** 产物目录：`<包根>/public/static/admin`。 */
  rootDir: string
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

const MISSING_PAGE =
  '<!doctype html><meta charset="utf-8"><title>业务桥接 · 管理台</title>' +
  '<style>body{background:#1b1b1c;color:#adb2b8;font:14px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;padding:48px}</style>' +
  '<h3 style="color:#f9fafb">管理台前端产物缺失</h3>' +
  '<p>请先构建 <code>code/admin-ui</code>（<code>npm run build:admin-ui</code>），产物会落到 <code>public/static/admin/</code>。</p>'

/**
 * 从磁盘读入管理台入口页（缺失时给最小兜底页，不阻塞启动）。
 * 资产按请求实时读盘，便于构建后无需重启即可生效。
 */
export function loadBizAdminAssets(startPath = fileURLToPath(import.meta.url)): BizAdminAssets {
  return { rootDir: join(packageRoot(startPath), 'public', 'static', 'admin') }
}

/** 每次请求读入口页，构建产物更新后刷新生效、无需重启。 */
export function readBizAdminHtml(assets: BizAdminAssets): string {
  try {
    return readFileSync(join(assets.rootDir, 'index.html'), 'utf8')
  } catch {
    return MISSING_PAGE
  }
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

interface ResolvedAsset {
  body: Buffer
  mime: string
}

/** 把资产名解析到磁盘路径；非法名字或不存在返回 null（调用方回 404）。 */
function resolveAsset(assets: BizAdminAssets, name: string): ResolvedAsset | null {
  if (name === '' || name.includes('/') || name.includes('\\') || name.includes('..') || name.includes('\0')) {
    return null
  }
  const mime = ASSET_MIME[extname(name).toLowerCase()]
  if (mime === undefined) return null
  const root = resolve(assets.rootDir)
  const target = resolve(root, 'assets', name)
  if (!target.startsWith(root + sep)) return null
  try {
    if (!statSync(target).isFile()) return null
    return { body: readFileSync(target), mime }
  } catch {
    return null
  }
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
  void runtime

  if (pathname.startsWith(BIZ_ADMIN_ASSET_PREFIX)) {
    const name = pathname.slice(BIZ_ADMIN_ASSET_PREFIX.length)
    const asset = resolveAsset(assets, name)
    if (asset === null) throw new NotFoundError(`unknown asset "${name}"`)
    res.writeHead(200, {
      'content-type': asset.mime,
      // Vite 产物文件名带内容 hash，可长缓存；入口 HTML 才是 no-store。
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
    })
    if (method === 'HEAD') {
      res.end()
    } else {
      res.end(asset.body)
    }
    return true
  }

  // `/bizbridge/admin`、`/bizbridge/admin/`、`/bizbridge/admin/login` 都进单页；
  // 登录态由前端探测（管理接口 401 → 登录视图），页面本身不含业务数据。
  if (
    pathname === '/bizbridge/admin' ||
    pathname === BIZ_ADMIN_PREFIX ||
    pathname === BIZ_ADMIN_LOGIN_PATH
  ) {
    if (method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end()
      return true
    }
    sendHtml(res, 200, readBizAdminHtml(assets))
    return true
  }

  throw new NotFoundError(`unknown admin page "${pathname}"`)
}
