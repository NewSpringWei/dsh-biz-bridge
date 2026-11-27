/**
 * 管理面 HTTP（§4.2 / §4.4 / D5）。
 *
 * 认证二选一，走同一套 handler：
 *   1. 管理员会话：`POST /bizbridge/api/v1/admin/session` 用配置里的密码哈希换 cookie；
 *   2. RSA 签名：带 `admin` scope 的现有 client 直接调同一路径（改造前的老路子）。
 * 入口层（http-api.ts）把 cookie 命中转成 `{clientId:'admin', scope:['admin']}` 的 caller，
 * 所以本模块只认 caller，不关心凭据形态。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { createPublicKey } from 'node:crypto'
import { ForbiddenError, InvalidRequestError } from '../shared/errors.ts'
import { parseJsonBody, readBody, writeJson } from './http-util.ts'
import { INTEGRATION_PREFIX, INTEGRATION_STREAM_PATH, handleIntegrationDispatch } from './integration.ts'
import { describeApiSurface } from './api-docs.ts'
import { ADMIN_COOKIE_NAME } from '../biz/admin-auth.ts'
import { CAPABILITY_ROUTE_RE, CAPABILITY_SLUG_RE } from '../biz/capability-store.ts'
import type { BridgeRuntime } from '../shared/runtime.ts'
import type { AuthScope } from '../shared/types.ts'
import type { UpsertClientInput } from '../biz/client-registry.ts'
import {
  handleSessionMessagesAction,
  handleStatsAction,
  handleTaskAction,
} from './task-actions.ts'

/** 管理面路由前缀（cookie 会话只在这个前缀内生效）。 */
export const ADMIN_PREFIX = '/bizbridge/api/v1/admin/'
/** 会话端点（登录/登出）。 */
export const ADMIN_SESSION_PATH = '/bizbridge/api/v1/admin/session'
/** 制品上传端点（raw body）。 */
export const ADMIN_ARTIFACT_PATH = '/bizbridge/api/v1/admin/capabilities/artifact'

const COOKIE_MAX_AGE_SECONDS = 8 * 60 * 60

/** 从 Cookie 头里取管理员 token（无则 null）。 */
export function adminTokenFromCookie(header: string | undefined): string | null {
  if (header === undefined || header.length === 0) return null
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    if (part.slice(0, index).trim() !== ADMIN_COOKIE_NAME) continue
    const value = part.slice(index + 1).trim()
    return value.length === 0 ? null : value
  }
  return null
}

/** 设置会话 cookie。 */
function setSessionCookie(res: ServerResponse, token: string, ttlMs: number): void {
  const seconds = Math.max(1, Math.floor(ttlMs / 1000))
  res.setHeader(
    'set-cookie',
    `${ADMIN_COOKIE_NAME}=${token}; Path=/bizbridge; HttpOnly; SameSite=Lax; Max-Age=${seconds}`,
  )
}

/** 清会话 cookie。 */
function clearSessionCookie(res: ServerResponse): void {
  res.setHeader('set-cookie', `${ADMIN_COOKIE_NAME}=; Path=/bizbridge; HttpOnly; SameSite=Lax; Max-Age=0`)
}

/** 登录：body `{password}`（免签名，入口层直接调用）。 */
export function handleAdminLogin(
  runtime: BridgeRuntime,
  req: IncomingMessage,
  body: Record<string, unknown>,
  res: ServerResponse,
): void {
  const password = body.password
  if (typeof password !== 'string') throw new InvalidRequestError('password must be a string')
  const ip = req.socket.remoteAddress ?? 'unknown'
  const result = runtime.adminAuth.login(password, { ip })
  setSessionCookie(res, result.token, runtime.config.biz.sessionTtlMs)
  runtime.fileLogger.info('admin', `login ok from ${ip}`)
  writeJson(res, 200, { ok: true, expires_at: result.expiresAt })
}

/** 登出：清 cookie 并删除会话（无 token 时幂等成功）。 */
export function handleAdminLogout(runtime: BridgeRuntime, req: IncomingMessage, res: ServerResponse): void {
  const token = adminTokenFromCookie(req.headers.cookie)
  if (token !== null) runtime.adminAuth.logout(token)
  clearSessionCookie(res)
  writeJson(res, 200, { ok: true })
}

/** 入口层用：cookie 有效则返回 caller，否则 null。 */
export function adminCallerFromRequest(
  runtime: BridgeRuntime,
  req: IncomingMessage,
): { clientId: string; scope: Array<'admin'> } | null {
  const token = adminTokenFromCookie(req.headers.cookie)
  if (token === null) return null
  return runtime.adminAuth.authenticate(token) === null ? null : { clientId: 'admin', scope: ['admin'] }
}

function requireAdmin(caller: { clientId: string; scope: ReadonlyArray<string> }): void {
  if (!caller.scope.includes('admin')) {
    throw new ForbiddenError(`client "${caller.clientId}" lacks the admin scope`)
  }
}

/** 取必填字符串字段。 */
function str(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new InvalidRequestError(`${key} must be a non-empty string`)
  }
  return value
}

function optStr(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new InvalidRequestError(`${key} must be a string`)
  return value
}

function optInt(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key]
  if (value === undefined || value === null) return undefined
  if (!Number.isSafeInteger(value)) throw new InvalidRequestError(`${key} must be an integer`)
  return value as number
}

function int(body: Record<string, unknown>, key: string): number {
  const value = optInt(body, key)
  if (value === undefined) throw new InvalidRequestError(`${key} is required`)
  return value
}

function optBool(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new InvalidRequestError(`${key} must be a boolean`)
  return value
}

function optRecord(body: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = body[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw new InvalidRequestError(`${key} must be an object`)
  return value as Record<string, unknown>
}

/** 解析 scope：接受字符串数组或逗号分隔串；未知 scope 直接拒绝。 */
function parseScopes(body: Record<string, unknown>, key: string): AuthScope[] {
  const value = body[key]
  if (value === undefined || value === null) return []
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : null
  if (list === null) throw new InvalidRequestError(`${key} must be an array or a comma-separated string`)
  const scopes: AuthScope[] = []
  for (const item of list) {
    if (typeof item !== 'string') throw new InvalidRequestError(`${key} must contain strings`)
    const scope = item.trim()
    if (scope === '') continue
    if (scope !== 'stream' && scope !== 'callback' && scope !== 'admin') {
      throw new InvalidRequestError(`unknown scope "${scope}"`)
    }
    scopes.push(scope)
  }
  return scopes
}

/** 公钥必须是可解析的 RSA PEM（验签只支持 RSA-SHA256）。 */
function assertPublicKey(publicKey: string): void {
  let type: string | undefined
  try {
    type = createPublicKey(publicKey).asymmetricKeyType
  } catch {
    throw new InvalidRequestError('publicKey is not a valid PEM public key')
  }
  if (type !== 'rsa') throw new InvalidRequestError(`publicKey must be an RSA key (got ${String(type)})`)
}

/** 制品上传（raw body + x-file-name；query 带 clientId/slug/version）。 */
export async function handleArtifactUpload(
  runtime: BridgeRuntime,
  caller: { clientId: string; scope: ReadonlyArray<string> },
  req: IncomingMessage,
  pathname: string,
  res: ServerResponse,
  preRead?: Buffer,
): Promise<void> {
  requireAdmin(caller)
  const query = new URL(req.url ?? pathname, 'http://localhost').searchParams
  const clientId = query.get('clientId') ?? ''
  const slug = query.get('slug') ?? ''
  const version = query.get('version') ?? ''
  if (!CAPABILITY_SLUG_RE.test(slug)) {
    throw new InvalidRequestError(`slug "${slug}" must match ${CAPABILITY_SLUG_RE.source}`)
  }
  const fileName = (req.headers['x-file-name'] as string | undefined) ?? 'sdk.js'
  const bytes = preRead ?? (await readBody(req, runtime.config.biz.artifactMaxBytes + 1024))
  const row = runtime.artifactStore.upload({
    clientId,
    slug,
    version,
    fileName,
    bytes,
    uploadedBy: caller.clientId,
  })
  runtime.fileLogger.info('admin', `artifact uploaded: ${clientId}/${slug}@${version} (${row.size} bytes)`)
  writeJson(res, 200, {
    ok: true,
    artifact: { id: row.id, version: row.version, sha256: row.sha256, size: row.size, published: row.published },
  })
}

/** 管理面 JSON 路由（入口层已完成认证，caller 一定是 admin 或 RSA admin）。 */
export async function handleAdminDispatch(
  runtime: BridgeRuntime,
  caller: { clientId: string; scope: ReadonlyArray<string> },
  pathname: string,
  body: Record<string, unknown>,
  res: ServerResponse,
): Promise<void> {
  requireAdmin(caller)
  const actor = caller.clientId

  // 接入测试：流式试跑由入口单独处理（SSE），其余在此分发
  if (pathname.startsWith(INTEGRATION_PREFIX) && pathname !== INTEGRATION_STREAM_PATH) {
    if (await handleIntegrationDispatch(runtime, pathname, body, res)) return
  }

  // 运行区：任务 / 统计 / 会话消息（复用 ops 的 admin 分支，不新增 SQL）
  if (pathname === '/bizbridge/api/v1/admin/tasks') {
    writeJson(res, 200, handleTaskAction(runtime, body))
    return
  }
  if (pathname === '/bizbridge/api/v1/admin/docs') {
    writeJson(res, 200, { groups: describeApiSurface() })
    return
  }
  if (pathname === '/bizbridge/api/v1/admin/stats') {
    writeJson(res, 200, handleStatsAction(runtime))
    return
  }
  if (pathname === '/bizbridge/api/v1/admin/session-msgs') {
    writeJson(res, 200, await handleSessionMessagesAction(runtime, body))
    return
  }

  if (pathname === '/bizbridge/api/v1/admin/capabilities') {
    const action = body.action ?? 'list'
    if (action === 'list') {
      const page = runtime.capabilityStore.list({
        clientId: optStr(body, 'clientId'),
        enabled: optBool(body, 'enabled'),
        page: optInt(body, 'page'),
        pageSize: optInt(body, 'pageSize'),
      })
      writeJson(res, 200, page)
      return
    }
    if (action === 'get') {
      const row = runtime.capabilityStore.get(str(body, 'clientId'), str(body, 'slug'))
      writeJson(res, 200, { capability: row })
      return
    }
    if (action === 'create') {
      const row = runtime.capabilityStore.create(
        {
          clientId: str(body, 'clientId'),
          slug: str(body, 'slug'),
          route: optStr(body, 'route'),
          authMode: optStr(body, 'authMode') as 'authorize' | 'rsa' | undefined,
        },
        { actor },
      )
      writeJson(res, 200, { capability: row })
      return
    }
    if (action === 'update') {
      const patch: { route?: string; authMode?: 'authorize' | 'rsa'; enabled?: boolean } = {}
      const route = optStr(body, 'route')
      if (route !== undefined) {
        if (!CAPABILITY_ROUTE_RE.test(route)) throw new InvalidRequestError(`route must match ${CAPABILITY_ROUTE_RE.source}`)
        patch.route = route
      }
      const authMode = optStr(body, 'authMode')
      if (authMode !== undefined) patch.authMode = authMode as 'authorize' | 'rsa'
      const enabled = optBool(body, 'enabled')
      if (enabled !== undefined) patch.enabled = enabled
      writeJson(res, 200, { capability: runtime.capabilityStore.update(int(body, 'id'), patch, { actor }) })
      return
    }
    if (action === 'publish') {
      writeJson(res, 200, {
        capability: runtime.capabilityStore.publish(int(body, 'id'), str(body, 'version'), { actor }),
      })
      return
    }
    if (action === 'disable') {
      const id = int(body, 'id')
      runtime.capabilityStore.disable(id, { actor })
      writeJson(res, 200, { capability: runtime.capabilityStore.byId(id) })
      return
    }
    throw new InvalidRequestError(`unknown capabilities action "${String(action)}"`)
  }

  if (pathname === '/bizbridge/api/v1/admin/capabilities/artifact/publish') {
    const action = body.action ?? 'publish'
    const capabilityId = int(body, 'capabilityId')
    const version = str(body, 'version')
    const row =
      action === 'rollback'
        ? runtime.artifactStore.rollback(capabilityId, version, actor)
        : runtime.artifactStore.publish(capabilityId, version, actor)
    writeJson(res, 200, { artifact: row })
    return
  }

  if (pathname === '/bizbridge/api/v1/admin/capabilities/artifact/list') {
    writeJson(res, 200, { items: runtime.artifactStore.list(str(body, 'clientId'), str(body, 'slug')) })
    return
  }

  if (pathname === '/bizbridge/api/v1/admin/capabilities/prompt') {
    const action = body.action ?? 'list'
    const capabilityId = int(body, 'capabilityId')
    if (action === 'list') {
      writeJson(res, 200, { items: runtime.promptTemplate.list(capabilityId) })
      return
    }
    if (action === 'save') {
      const row = runtime.promptTemplate.save(
        capabilityId,
        { systemPolicy: str(body, 'systemPolicy'), userTemplate: str(body, 'userTemplate'), createdBy: actor },
        actor,
      )
      writeJson(res, 200, { prompt: row })
      return
    }
    if (action === 'publish') {
      writeJson(res, 200, { prompt: runtime.promptTemplate.publish(capabilityId, str(body, 'version'), actor) })
      return
    }
    if (action === 'resolve') {
      writeJson(res, 200, { prompt: runtime.promptTemplate.resolvePublished(capabilityId) })
      return
    }
    throw new InvalidRequestError(`unknown prompt action "${String(action)}"`)
  }

  if (pathname === '/bizbridge/api/v1/admin/clients') {
    const action = body.action ?? 'list'
    if (action === 'list') {
      const status = optStr(body, 'status')
      if (status !== undefined && status !== 'active' && status !== 'disabled') {
        throw new InvalidRequestError('status filter must be "active" or "disabled"')
      }
      writeJson(res, 200, { items: runtime.clientRegistry.list({ status }) })
      return
    }
    if (action === 'setStatus') {
      const status = str(body, 'status')
      if (status !== 'active' && status !== 'disabled') {
        throw new InvalidRequestError('status must be "active" or "disabled"')
      }
      runtime.clientRegistry.setStatus(str(body, 'clientId'), status)
      writeJson(res, 200, { client: runtime.clientRegistry.get(str(body, 'clientId')) })
      return
    }
    if (action === 'create' || action === 'update') {
      const clientId = str(body, 'clientId')
      const publicKey = str(body, 'publicKey')
      assertPublicKey(publicKey)
      const scope = parseScopes(body, 'scope')
      // admin 管理权限由管理台 cookie 会话实现，不再下发给业务 client（m02056）。
      if (scope.includes('admin')) {
        throw new InvalidRequestError('admin scope is managed by the admin console and cannot be assigned to a client')
      }
      const existed = runtime.clientRegistry.get(clientId) !== null
      const input: UpsertClientInput = { clientId, publicKey, scope }
      const displayName = optStr(body, 'displayName')
      const authorizeUrl = optStr(body, 'authorizeUrl')
      const note = optStr(body, 'note')
      if (displayName !== undefined) input.displayName = displayName
      if (authorizeUrl !== undefined) input.authorizeUrl = authorizeUrl
      if (note !== undefined) input.note = note
      const modelProvider = optStr(body, 'modelProvider')
      const modelName = optStr(body, 'modelName')
      const reasoningEffort = optStr(body, 'reasoningEffort')
      if ((modelProvider === undefined) !== (modelName === undefined)) {
        throw new InvalidRequestError('modelProvider and modelName must be provided together')
      }
      if (modelProvider !== undefined) input.modelProvider = modelProvider
      if (modelName !== undefined) input.modelName = modelName
      if (reasoningEffort !== undefined) input.reasoningEffort = reasoningEffort
      const row = runtime.clientRegistry.upsert(input)
      runtime.auditLog.write({
        actor,
        action: existed ? 'client.update' : 'client.create',
        target: clientId,
        detail: {
          scope: row.scope,
          modelProvider: row.model_provider,
          modelName: row.model_name,
          reasoningEffort: row.reasoning_effort,
        },
        result: 'ok',
      })
      writeJson(res, 200, { client: row })
      return
    }
    throw new InvalidRequestError(`unknown clients action "${String(action)}"`)
  }

  if (pathname === '/bizbridge/api/v1/admin/audit') {
    const limit = optInt(body, 'limit')
    writeJson(res, 200, { items: runtime.auditLog.tail(limit ?? 50) })
    return
  }

  if (pathname === '/bizbridge/api/v1/admin/quota') {
    const clientId = optStr(body, 'clientId')
    const day = optStr(body, 'day')
    if (body.action === 'snapshot') {
      writeJson(res, 200, {
        usage: runtime.quotaMeter.snapshot(str(body, 'clientId'), int(body, 'capabilityId'), day),
      })
      return
    }
    writeJson(res, 200, { items: runtime.quotaMeter.list({ clientId, day, limit: optInt(body, 'limit') }) })
    return
  }

  const detail = optRecord(body, 'detail')
  runtime.auditLog.write({
    actor,
    action: 'admin.unknown',
    target: pathname,
    detail: detail ?? {},
    result: 'deny',
  })
  writeJson(res, 404, {
    error: { code: 'NOT_FOUND', message: `admin route not found: ${pathname}`, details: {} },
  })
}

/** 入口层：读 body 并转交管理路由（JSON）。 */
export async function handleAdminJson(
  runtime: BridgeRuntime,
  caller: { clientId: string; scope: ReadonlyArray<string> },
  req: IncomingMessage,
  pathname: string,
  res: ServerResponse,
): Promise<void> {
  const raw = await readBody(req)
  await handleAdminDispatch(runtime, caller, pathname, parseJsonBody(raw), res)
}
