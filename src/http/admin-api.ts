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
import { ArtifactNotFoundError, CapabilityNotFoundError, ForbiddenError, InvalidRequestError } from '../shared/errors.ts'
import { parseJsonBody, readBody, writeJson } from './http-util.ts'
import { INTEGRATION_CAPABILITY_CHAT_PATH, INTEGRATION_PREFIX, INTEGRATION_STREAM_PATH, handleIntegrationDispatch } from './integration.ts'
import { describeApiSurface } from './api-docs.ts'
import { ADMIN_COOKIE_NAME } from '../biz/admin-auth.ts'
import { CAPABILITY_SLUG_RE } from '../biz/capability-store.ts'
import {
  CONTEXT_MAX_SERVER_URL_LENGTH,
  isContextOnFailure,
  isValidContextToolName,
  normalizeContextOrigin,
} from '../biz/context-contract.ts'
import { buildDefaultSkillDocument, parseSkillDocument } from '../shared/skill-doc.ts'
import { SkillRepositoryClient } from '../biz/skill-repository.ts'
import { SKILL_REPOSITORY_TIMEOUT_MS } from '../shared/skill-repository-config.ts'
import type { ContextSourceRow, ContextSourceSaveInput } from '../biz/context-store.ts'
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
/** 能力开放关系上的上下文来源配置端点（action: get / set / clear；可选 snapshots 只读摘要）。 */
export const ADMIN_CONTEXT_SOURCE_PATH = '/bizbridge/api/v1/admin/capabilities/context-source'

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

/** 取技能仓库只读客户端：管理台覆盖（数据库）> profile/注入的客户端 > profile 配置临时构建。 */
function skillRepositoryOf(runtime: BridgeRuntime): SkillRepositoryClient {
  const stored = runtime.skillRepositorySettings?.get() ?? null
  if (stored !== null) return new SkillRepositoryClient({ baseUrl: stored.baseUrl, timeoutMs: stored.timeoutMs })
  if (runtime.skillRepository !== undefined) return runtime.skillRepository
  const config = runtime.config?.biz?.skillRepository
  return new SkillRepositoryClient({
    baseUrl: config?.baseUrl ?? '',
    timeoutMs: config?.timeoutMs ?? SKILL_REPOSITORY_TIMEOUT_MS.default,
  })
}

/** 管理台显示的技能仓库有效配置：数据库覆盖 > profile/注入客户端；profile 作为重置后的默认。 */
function skillRepositoryConfigView(runtime: BridgeRuntime): {
  configured: boolean
  baseUrl: string
  timeoutMs: number
  source: 'database' | 'profile' | 'none'
  profile: { baseUrl: string; timeoutMs: number }
} {
  const configuredProfile = runtime.config?.biz?.skillRepository
  const injected = runtime.skillRepository
  const profile = configuredProfile ?? {
    baseUrl: injected?.baseUrl ?? '',
    timeoutMs: injected?.timeoutMs ?? SKILL_REPOSITORY_TIMEOUT_MS.default,
  }
  const stored = runtime.skillRepositorySettings?.get() ?? null
  const effective = stored ?? profile
  const source: 'database' | 'profile' | 'none' = stored !== null
    ? 'database'
    : (profile.baseUrl !== '' ? 'profile' : 'none')
  return {
    configured: effective.baseUrl !== '',
    baseUrl: effective.baseUrl,
    timeoutMs: effective.timeoutMs,
    source,
    profile: { baseUrl: profile.baseUrl, timeoutMs: profile.timeoutMs },
  }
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

function positiveInt(body: Record<string, unknown>, key: string): number {
  const value = int(body, key)
  if (value < 1) throw new InvalidRequestError(`${key} must be a positive integer`)
  return value
}

function nonEmptyStr(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new InvalidRequestError(`${key} must be a non-empty string`)
  }
  return value
}

/** 上下文来源校验用的 capability/client 存在性检查（与既有 grants 管理动作一致）。 */
function requireContextGrantTargets(runtime: BridgeRuntime, capabilityId: number, clientId: string) {
  if (runtime.capabilityStore.byId(capabilityId) === null) {
    throw new CapabilityNotFoundError(`capability ${capabilityId} does not exist`, { id: capabilityId })
  }
  const client = runtime.clientRegistry.get(clientId)
  if (client === null) throw new InvalidRequestError(`client "${clientId}" does not exist`)
  return client
}

/**
 * 校验并返回规范化后的 server_url：仅 http(s)、无 userinfo/fragment、无空白/控制字符、
 * 长度不超过契约上限。错误信息不回显配置值，避免 query/userinfo 进入错误/日志。
 */
function validateContextServerUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new InvalidRequestError('serverUrl must be a string')
  const serverUrl = raw.trim()
  if (serverUrl === '') throw new InvalidRequestError('serverUrl must be a non-empty string')
  if (serverUrl.length > CONTEXT_MAX_SERVER_URL_LENGTH) {
    throw new InvalidRequestError(`serverUrl must be at most ${CONTEXT_MAX_SERVER_URL_LENGTH} characters`)
  }
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(serverUrl)) {
    throw new InvalidRequestError('serverUrl must not contain whitespace or control characters')
  }
  let parsed: URL
  try {
    parsed = new URL(serverUrl)
  } catch {
    throw new InvalidRequestError('serverUrl must be a valid URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InvalidRequestError('serverUrl must use http or https')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new InvalidRequestError('serverUrl must not include userinfo')
  }
  if (parsed.hash !== '') throw new InvalidRequestError('serverUrl must not include a fragment')
  if (normalizeContextOrigin(serverUrl) === null) {
    throw new InvalidRequestError('serverUrl must be an http(s) URL without userinfo')
  }
  return serverUrl
}

/** server_url 必须与 client.authorize_url 同源，或命中 biz.context.trustedOrigins（逐项规范化比较）。 */
function assertContextServerOrigin(
  runtime: BridgeRuntime,
  serverUrl: string,
  authorizeUrl: string | null,
): void {
  const origin = normalizeContextOrigin(serverUrl)
  if (origin === null) throw new InvalidRequestError('serverUrl must be an http(s) URL without userinfo')
  if (typeof authorizeUrl === 'string' && authorizeUrl.trim() !== '') {
    if (normalizeContextOrigin(authorizeUrl.trim()) === origin) return
  }
  const trusted = runtime.config.biz?.context?.trustedOrigins
  if (Array.isArray(trusted)) {
    for (const entry of trusted) {
      if (typeof entry !== 'string') continue
      if (normalizeContextOrigin(entry) === origin) return
    }
  }
  throw new InvalidRequestError('serverUrl must be same-origin with client authorize_url or in trustedOrigins')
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
  const slug = query.get('slug') ?? ''
  const version = query.get('version') ?? ''
  const description = query.get('description') ?? ''
  if (!CAPABILITY_SLUG_RE.test(slug)) {
    throw new InvalidRequestError(`slug "${slug}" must match ${CAPABILITY_SLUG_RE.source}`)
  }
  const fileName = (req.headers['x-file-name'] as string | undefined) ?? 'sdk.js'
  const bytes = preRead ?? (await readBody(req, runtime.config.biz.artifactMaxBytes + 1024))
  const row = runtime.artifactStore.upload({
    slug,
    version,
    fileName,
    bytes,
    uploadedBy: caller.clientId,
    description,
  })
  runtime.fileLogger.info('admin', `artifact uploaded: ${slug}@${version} (${row.size} bytes)`)
  writeJson(res, 200, {
    ok: true,
    artifact: {
      id: row.id,
      version: row.version,
      sha256: row.sha256,
      size: row.size,
      published: row.published,
      description: row.description,
    },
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
  if (
    pathname.startsWith(INTEGRATION_PREFIX)
    && pathname !== INTEGRATION_STREAM_PATH
    && pathname !== INTEGRATION_CAPABILITY_CHAT_PATH
) {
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
        enabled: optBool(body, 'enabled'),
        keyword: optStr(body, 'keyword'),
        page: optInt(body, 'page'),
        pageSize: optInt(body, 'pageSize'),
      })
      writeJson(res, 200, page)
      return
    }
    if (action === 'get') {
      const id = optInt(body, 'id')
      const slug = optStr(body, 'slug')
      const row = id !== undefined
        ? runtime.capabilityStore.byId(id)
        : slug !== undefined
          ? runtime.capabilityStore.bySlug(slug)
          : null
      if (row === null) {
        writeJson(res, 200, { capability: null })
        return
      }
      writeJson(res, 200, {
        capability: row,
        versions: runtime.capabilityStore.versions(row.id),
        artifacts: runtime.artifactStore.list(row.slug),
        prompts: runtime.promptTemplate.list(row.id),
        grants: runtime.capabilityGrantStore.list({ capabilityId: row.id }),
        activeArtifact: runtime.artifactStore.resolveActive(row.id),
        activePrompt: runtime.promptTemplate.resolveActive(row.id),
      })
      return
    }
    if (action === 'create') {
      const row = runtime.capabilityStore.create(
        {
          slug: str(body, 'slug'),
          name: optStr(body, 'name'),
          description: optStr(body, 'description'),
          route: optStr(body, 'route'),
          authMode: optStr(body, 'authMode') as 'authorize' | 'rsa' | undefined,
        },
        { actor },
      )
      // 新能力默认带一个初始提示词模板草稿：编辑后发布、再激活即可使用。
      const prompt = runtime.promptTemplate.save(
        row.id,
        {
          version: '1.0.0',
          skillMd: buildDefaultSkillDocument({ slug: row.slug, name: row.name, description: row.description }),
          userTemplate: '',
          createdBy: actor,
        },
        actor,
      )
      writeJson(res, 200, { capability: runtime.capabilityStore.byId(row.id), prompt })
      return
    }
    if (action === 'update') {
      const patch: { name?: string; description?: string; route?: string; authMode?: 'authorize' | 'rsa'; enabled?: boolean } = {}
      const name = optStr(body, 'name')
      const description = optStr(body, 'description')
      const route = optStr(body, 'route')
      const authMode = optStr(body, 'authMode')
      const enabled = optBool(body, 'enabled')
      if (name !== undefined) patch.name = name
      if (description !== undefined) patch.description = description
      if (route !== undefined) patch.route = route
      if (authMode !== undefined) patch.authMode = authMode as 'authorize' | 'rsa'
      if (enabled !== undefined) patch.enabled = enabled
      writeJson(res, 200, { capability: runtime.capabilityStore.update(int(body, 'id'), patch, { actor }) })
      return
    }
    if (action === 'publish') {
      const id = int(body, 'id')
      const version = str(body, 'version')
      const artifactVersion = optStr(body, 'artifactVersion')
      const promptVersion = optStr(body, 'promptVersion')
      if (artifactVersion !== undefined && runtime.artifactStore.findVersion(id, artifactVersion) === null) {
        throw new InvalidRequestError(`artifact version "${artifactVersion}" does not exist for capability ${id}`)
      }
      if (promptVersion !== undefined && runtime.promptTemplate.findVersion(id, promptVersion) === null) {
        throw new InvalidRequestError(`prompt version "${promptVersion}" does not exist for capability ${id}`)
      }
      const record = runtime.capabilityStore.publishVersion(
        { capabilityId: id, version, artifactVersion, promptVersion, note: optStr(body, 'note'), createdBy: actor },
        { actor },
      )
      writeJson(res, 200, { version: record, capability: runtime.capabilityStore.byId(id) })
      return
    }
    if (action === 'activate') {
      const id = int(body, 'id')
      const version = str(body, 'version')
      runtime.capabilityStore.activateVersion(id, version, { actor })
      writeJson(res, 200, {
        capability: runtime.capabilityStore.byId(id),
        versions: runtime.capabilityStore.versions(id),
        activeArtifact: runtime.artifactStore.resolveActive(id),
        activePrompt: runtime.promptTemplate.resolveActive(id),
      })
      return
    }
    if (action === 'versions') {
      const capabilityId = int(body, 'capabilityId')
      writeJson(res, 200, {
        capability: runtime.capabilityStore.byId(capabilityId),
        items: runtime.capabilityStore.versions(capabilityId),
      })
      return
    }
    if (action === 'disable') {
      const id = int(body, 'id')
      runtime.capabilityStore.disable(id, { actor })
      writeJson(res, 200, { capability: runtime.capabilityStore.byId(id) })
      return
    }
    if (action === 'delete') {
      runtime.capabilityStore.delete(int(body, 'id'), { actor })
      writeJson(res, 200, { ok: true })
      return
    }
    throw new InvalidRequestError(`unknown capabilities action "${String(action)}"`)
  }

  if (pathname === '/bizbridge/api/v1/admin/capabilities/grants') {
    const action = body.action ?? 'list'
    if (action === 'list') {
      const status = optStr(body, 'status')
      if (status !== undefined && status !== 'active' && status !== 'revoked') {
        throw new InvalidRequestError('status filter must be "active" or "revoked"')
      }
      writeJson(res, 200, {
        items: runtime.capabilityGrantStore.list({
          capabilityId: optInt(body, 'capabilityId'),
          clientId: optStr(body, 'clientId'),
          status,
        }),
      })
      return
    }
    if (action === 'grant') {
      const capabilityId = int(body, 'capabilityId')
      const clientId = str(body, 'clientId')
      if (runtime.clientRegistry.get(clientId) === null) {
        throw new InvalidRequestError(`client "${clientId}" does not exist`)
      }
      const grant = runtime.capabilityGrantStore.grant({
        capabilityId,
        clientId,
        confirmUrl: optStr(body, 'confirmUrl') ?? null,
        note: optStr(body, 'note') ?? null,
        actor,
      })
      writeJson(res, 200, { grant })
      return
    }
    if (action === 'revoke') {
      writeJson(res, 200, {
        grant: runtime.capabilityGrantStore.revoke(int(body, 'capabilityId'), str(body, 'clientId'), actor),
      })
      return
    }
    throw new InvalidRequestError(`unknown grants action "${String(action)}"`)
  }

  if (pathname === ADMIN_CONTEXT_SOURCE_PATH) {
    const action = body.action
    if (action !== 'get' && action !== 'set' && action !== 'clear' && action !== 'snapshots') {
      throw new InvalidRequestError(`unknown context source action "${String(action)}"`)
    }
    const store = runtime.contextStore
    if (store === undefined) throw new Error('contextStore service is not available')

    // 只读运维查询：仅返回快照摘要，绝不包含 context_text 原文。
    if (action === 'snapshots') {
      const filter: { clientId?: string; bizId?: string; sessionId?: string; limit?: number } = {}
      for (const key of ['clientId', 'bizId', 'sessionId'] as const) {
        const value = body[key]
        if (value === undefined) continue
        if (typeof value !== 'string' || value.length === 0) {
          throw new InvalidRequestError(`${key} must be a non-empty string`)
        }
        filter[key] = value
      }
      if (body.limit !== undefined) {
        if (typeof body.limit !== 'number' || !Number.isSafeInteger(body.limit) || body.limit < 1 || body.limit > 1000) {
          throw new InvalidRequestError('limit must be an integer between 1 and 1000')
        }
        filter.limit = body.limit
      }
      const items = store.listSnapshots(filter).map((row) => ({
        id: row.id,
        request_id: row.request_id,
        client_id: row.client_id,
        capability_id: row.capability_id,
        capability_slug: row.capability_slug,
        session_id: row.session_id,
        biz_id: row.biz_id,
        outcome: row.outcome,
        error_kind: row.error_kind,
        http_status: row.http_status,
        duration_ms: row.duration_ms,
        context_bytes: row.context_bytes,
        created_at: row.created_at,
      }))
      writeJson(res, 200, { items })
      return
    }

    if (action === 'get') {
      const capabilityId = positiveInt(body, 'capabilityId')
      const clientId = nonEmptyStr(body, 'clientId')
      requireContextGrantTargets(runtime, capabilityId, clientId)
      writeJson(res, 200, { source: store.getSource(capabilityId, clientId) })
      return
    }

    if (action === 'set') {
      const capabilityId = positiveInt(body, 'capabilityId')
      const clientId = nonEmptyStr(body, 'clientId')
      const client = requireContextGrantTargets(runtime, capabilityId, clientId)
      // 只有生效中的开放关系才允许保存；已撤销 grant 仅可读取/清除。
      if (runtime.capabilityGrantStore.active(capabilityId, clientId) === null) {
        throw new InvalidRequestError(`capability ${capabilityId} is not actively granted to client "${clientId}"`)
      }
      const serverUrl = validateContextServerUrl(body.serverUrl)
      assertContextServerOrigin(runtime, serverUrl, client.authorize_url)
      const input: ContextSourceSaveInput = { capabilityId, clientId, serverUrl, actor }
      if (body.toolName !== undefined) {
        if (!isValidContextToolName(body.toolName)) {
          throw new InvalidRequestError('toolName must match ^[A-Za-z0-9_.-]{1,64}$')
        }
        input.toolName = body.toolName
      }
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') throw new InvalidRequestError('enabled must be a boolean')
        input.enabled = body.enabled
      }
      if (body.onFailure !== undefined) {
        if (!isContextOnFailure(body.onFailure)) {
          throw new InvalidRequestError('onFailure must be \'block\' or \'skip\'')
        }
        input.onFailure = body.onFailure
      }
      const source: ContextSourceRow = store.saveSource(input)
      writeJson(res, 200, { source })
      return
    }

    const capabilityId = positiveInt(body, 'capabilityId')
    const clientId = nonEmptyStr(body, 'clientId')
    requireContextGrantTargets(runtime, capabilityId, clientId)
    writeJson(res, 200, { cleared: store.clearSource(capabilityId, clientId, actor) })
    return
  }

  if (pathname === '/bizbridge/api/v1/admin/capabilities/artifact/publish') {
    const action = body.action ?? 'publish'
    const capabilityId = int(body, 'capabilityId')
    const version = str(body, 'version')
    const row =
      action === 'activate'
        ? runtime.artifactStore.activate(capabilityId, version, actor)
        : action === 'rollback'
          ? runtime.artifactStore.rollback(capabilityId, version, actor)
          : runtime.artifactStore.publish(capabilityId, version, actor)
    writeJson(res, 200, { artifact: row, capability: runtime.capabilityStore.byId(capabilityId) })
    return
  }

  if (pathname === '/bizbridge/api/v1/admin/capabilities/artifact/list') {
    writeJson(res, 200, { items: runtime.artifactStore.list(str(body, 'slug')) })
    return
  }

  if (pathname === '/bizbridge/api/v1/admin/capabilities/prompt') {
    const action = body.action ?? 'list'
    if (action === 'remote-config-get') {
      writeJson(res, 200, { config: skillRepositoryConfigView(runtime) })
      return
    }
    if (action === 'remote-config-set') {
      const settings = runtime.skillRepositorySettings
      if (settings === undefined) throw new InvalidRequestError('skill repository settings are not available')
      if (typeof body.baseUrl !== 'string') {
        throw new InvalidRequestError('baseUrl must be a string (empty disables the skill repository)')
      }
      let timeoutMs: number | undefined
      if (body.timeoutMs !== undefined) {
        if (typeof body.timeoutMs !== 'number') throw new InvalidRequestError('timeoutMs must be a number')
        timeoutMs = body.timeoutMs
      }
      settings.set({ baseUrl: body.baseUrl, timeoutMs }, actor)
      writeJson(res, 200, { config: skillRepositoryConfigView(runtime) })
      return
    }
    if (action === 'remote-config-reset') {
      const settings = runtime.skillRepositorySettings
      if (settings === undefined) throw new InvalidRequestError('skill repository settings are not available')
      settings.clear(actor)
      writeJson(res, 200, { config: skillRepositoryConfigView(runtime) })
      return
    }
    if (action === 'remote-list') {
      const repository = skillRepositoryOf(runtime)
      const config = skillRepositoryConfigView(runtime)
      if (!repository.configured) {
        writeJson(res, 200, { ...config, items: [] })
        return
      }
      const items = await repository.list()
      writeJson(res, 200, { ...config, items })
      return
    }
    if (action === 'remote-detail') {
      const repository = skillRepositoryOf(runtime)
      if (!repository.configured) {
        throw new InvalidRequestError('skill repository is not configured (biz.skillRepository.baseUrl)')
      }
      const item = await repository.detail(str(body, 'name'))
      parseSkillDocument(item.content)
      writeJson(res, 200, { configured: true, baseUrl: repository.baseUrl, item })
      return
    }
    const capabilityId = int(body, 'capabilityId')
    if (action === 'remote-import') {
      const repository = skillRepositoryOf(runtime)
      if (!repository.configured) {
        throw new InvalidRequestError('skill repository is not configured (biz.skillRepository.baseUrl)')
      }
      const remote = await repository.detail(str(body, 'name'))
      parseSkillDocument(remote.content)
      // user_template 属 bridge 私有运行期模板，远程 Skill 不包含它：
      // 未显式传入时沿用当前生效版本（其次最近已发布/最新草稿），避免导入丢失已有用户模板。
      const inherited = runtime.promptTemplate.resolveActive(capabilityId)
        ?? runtime.promptTemplate.resolvePublished(capabilityId)
        ?? runtime.promptTemplate.list(capabilityId)[0]
        ?? null
      const row = runtime.promptTemplate.save(
        capabilityId,
        {
          version: str(body, 'version'),
          skillMd: remote.content,
          userTemplate: optStr(body, 'userTemplate') ?? inherited?.user_template ?? '',
          createdBy: actor,
          source: {
            kind: 'skill-repository',
            name: remote.name,
            version: remote.version,
            sha512: remote.sha512,
            updatedAt: new Date(remote.updatedAt).toISOString(),
          },
        },
        actor,
      )
      writeJson(res, 200, { prompt: row })
      return
    }
    if (action === 'list') {
      writeJson(res, 200, { items: runtime.promptTemplate.list(capabilityId) })
      return
    }
    if (action === 'save') {
      const row = runtime.promptTemplate.save(
        capabilityId,
        {
          version: str(body, 'version'),
          skillMd: str(body, 'skillMd'),
          userTemplate: optStr(body, 'userTemplate') ?? '',
          createdBy: actor,
        },
        actor,
      )
      writeJson(res, 200, { prompt: row })
      return
    }
    if (action === 'update') {
      const row = runtime.promptTemplate.update(
        capabilityId,
        str(body, 'version'),
        {
          skillMd: str(body, 'skillMd'),
          userTemplate: optStr(body, 'userTemplate') ?? '',
        },
        actor,
      )
      writeJson(res, 200, { prompt: row })
      return
    }
    if (action === 'publish') {
      writeJson(res, 200, { prompt: runtime.promptTemplate.publish(capabilityId, str(body, 'version'), actor) })
      return
    }
    if (action === 'activate') {
      writeJson(res, 200, {
        prompt: runtime.promptTemplate.activate(capabilityId, str(body, 'version'), actor),
        capability: runtime.capabilityStore.byId(capabilityId),
      })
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
    // 管理台审计页：服务端分页 + 动作/结果过滤；tail 仍给概览页取最近 N 条。
    if (body.action === 'page') {
      writeJson(res, 200, runtime.auditLog.query({
        page: optInt(body, 'page'),
        pageSize: optInt(body, 'pageSize'),
        action: optStr(body, 'actionLike'),
        result: optStr(body, 'result'),
      }))
      return
    }
    const limit = optInt(body, 'limit')
    writeJson(res, 200, { items: runtime.auditLog.tail(limit ?? 50) })
    return
  }

  if (pathname === '/bizbridge/api/v1/admin/quota') {
    const clientId = optStr(body, 'clientId')
    if (body.action === 'snapshot') {
      writeJson(res, 200, {
        usage: runtime.quotaMeter.snapshot(str(body, 'clientId'), int(body, 'capabilityId'), optStr(body, 'day')),
      })
      return
    }
    // 管理台用量页：按客户端 + 本地日聚合（传 tzOffsetMinutes；默认近 10 天，不传 from/to 即全量）。
    if (body.action === 'summary') {
      writeJson(res, 200, {
        items: runtime.quotaMeter.summary({
          clientId,
          from: optStr(body, 'from'),
          to: optStr(body, 'to'),
          tzOffsetMinutes: optInt(body, 'tzOffsetMinutes'),
        }),
      })
      return
    }
    // 每日明细（管理台抽屉）：按本地日分页取 tasks 里的请求计量。
    if (body.action === 'requests') {
      writeJson(res, 200, runtime.quotaMeter.requestsPage({
        clientId,
        day: str(body, 'day'),
        tzOffsetMinutes: optInt(body, 'tzOffsetMinutes'),
        page: optInt(body, 'page'),
        pageSize: optInt(body, 'pageSize'),
      }))
      return
    }
    const day = optStr(body, 'day')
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

/** 管理台制品下载端点（GET + admin cookie 会话）。 */
export const ADMIN_ARTIFACT_DOWNLOAD_PATH = '/bizbridge/api/v1/admin/capabilities/artifact/download'

/** GET 下载一个制品版本；文件名用 <slug>-<version>.js。 */
export function handleArtifactDownload(runtime: BridgeRuntime, req: IncomingMessage, res: ServerResponse): void {
  const token = adminTokenFromCookie(req.headers.cookie)
  if (token === null || runtime.adminAuth.authenticate(token) === null) {
    writeJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'admin session required', details: {} } })
    return
  }
  const query = new URL(req.url ?? '/', 'http://localhost').searchParams
  const id = Number(query.get('id'))
  if (!Number.isSafeInteger(id) || id < 1) throw new InvalidRequestError('id must be a positive integer')
  const artifact = runtime.artifactStore.byId(id)
  if (artifact === null) throw new ArtifactNotFoundError(`artifact ${id} does not exist`, { id })
  const capability = runtime.capabilityStore.byId(artifact.capability_id)
  const slug = capability?.slug ?? String(artifact.capability_id)
  const bytes = runtime.artifactStore.readBytes(artifact)
  const fileName = `${slug}-${artifact.version}.js`
  res.writeHead(200, {
    'content-type': 'application/javascript; charset=utf-8',
    'content-disposition': `attachment; filename="${fileName}"`,
    'content-length': String(bytes.length),
    'cache-control': 'no-store',
  })
  res.end(bytes)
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
