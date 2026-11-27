/**
 * 浏览器侧能力路由（`exec-capability-core.md` §4.3 / §4.4 / §5）。
 *
 *   GET  /bizbridge/cap/<client>/<slug>/sdk.js?fp=<sha256:…>  下发当前发布制品
 *   POST /bizbridge/cap/<client>/<slug>/chat                   BFF：指纹 → authorize →
 *                                                             渲染模板 → 直调 handleStreamSubmit
 *
 * 方案 A（用户拍板）：不转发 HTTP，直接进程内调 `handleStreamSubmit`，SSE 一路透传。
 * 前提是同域反代（不做 CORS），SDK 与 bridge 同源。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { BridgeRuntime } from '../shared/runtime.ts'
import { CapabilityNotFoundError, BffBodyInvalidError, InvalidRequestError } from '../shared/errors.ts'
import { assertFingerprintFormat, assertFingerprintMatches } from '../biz/fingerprint.ts'
import { handleStreamSubmit } from './stream.ts'
import { parseJsonBody, readBody, writeJson } from './http-util.ts'

/** 能力路由前缀。 */
export const CAPABILITY_PREFIX = '/bizbridge/cap/'
/** BFF 请求外层版本（D2-b）。 */
export const BFF_REQUEST_VERSION = 'bff/req/1'

interface CapabilityTarget {
  clientId: string
  slug: string
  action: 'sdk.js' | 'chat'
}

/** 解析 `/bizbridge/cap/<client>/<slug>/<sdk.js|chat>`；不匹配返回 null。 */
export function parseCapabilityPath(pathname: string): CapabilityTarget | null {
  if (!pathname.startsWith(CAPABILITY_PREFIX)) return null
  const rest = pathname.slice(CAPABILITY_PREFIX.length)
  const parts = rest.split('/').filter((part) => part.length > 0)
  if (parts.length !== 3) return null
  const [clientId = '', slug = '', action = ''] = parts
  if (action !== 'sdk.js' && action !== 'chat') return null
  return { clientId, slug, action }
}

/** 取当前发布制品；能力不存在 / 停用 / 未发布都按不存在处理（fail closed）。 */
function requirePublishedArtifact(runtime: BridgeRuntime, target: CapabilityTarget) {
  const capability = runtime.capabilityStore.get(target.clientId, target.slug)
  if (capability === null || !capability.enabled) {
    throw new CapabilityNotFoundError(
      `capability "${target.slug}" does not exist or is disabled for client "${target.clientId}"`,
      { clientId: target.clientId, slug: target.slug },
    )
  }
  const artifact = runtime.artifactStore.resolvePublished(target.clientId, target.slug)
  if (artifact === null) {
    throw new CapabilityNotFoundError(
      `capability "${target.slug}" has no published artifact yet`,
      { clientId: target.clientId, slug: target.slug },
    )
  }
  return { capability, artifact }
}

/** GET sdk.js：指纹校验后下发当前发布制品。 */
export function handleCapabilitySdk(
  runtime: BridgeRuntime,
  req: IncomingMessage,
  res: ServerResponse,
  target: CapabilityTarget,
): void {
  const { artifact } = requirePublishedArtifact(runtime, target)
  const query = new URL(req.url ?? '/', 'http://localhost').searchParams
  const fingerprint = assertFingerprintFormat(query.get('fp'))
  assertFingerprintMatches(artifact, fingerprint)
  const bytes = runtime.artifactStore.readBytes(artifact)
  res.writeHead(200, {
    'content-type': 'application/javascript; charset=utf-8',
    'cache-control': 'no-store',
    'x-sdk-fingerprint': fingerprint,
  })
  res.end(bytes)
  runtime.fileLogger.info('capability', `sdk served: ${target.clientId}/${target.slug}@${artifact.version}`, {
    fingerprint,
  })
}

/** 校验 `bff/req/1` 外层；返回规范化字段。 */
function parseBffBody(body: Record<string, unknown>): {
  sessionId: string
  bizId: string
  sdkFingerprint: string
  payload: unknown
  options: Record<string, unknown> | undefined
} {
  const version = body.version
  if (version !== BFF_REQUEST_VERSION) {
    throw new BffBodyInvalidError(`version must be "${BFF_REQUEST_VERSION}"`, { version })
  }
  const sessionId = body.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new BffBodyInvalidError('sessionId is required')
  }
  const bizId = body.bizId
  if (typeof bizId !== 'string' || bizId.length === 0) {
    throw new BffBodyInvalidError('bizId is required')
  }
  const sdkFingerprint = assertFingerprintFormat(body.sdkFingerprint)
  const options = body.options
  if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
    throw new BffBodyInvalidError('options must be an object')
  }
  return {
    sessionId,
    bizId,
    sdkFingerprint,
    payload: body.payload,
    options: options as Record<string, unknown> | undefined,
  }
}

/** 透传给业务后端的凭证头：cookie / authorization / 自定义 x-*（内部头除外）。 */
const INTERNAL_HEADERS = new Set(['x-client-id', 'x-timestamp', 'x-nonce', 'x-signature', 'x-file-name'])

function credentialHeaders(headers: IncomingMessage['headers']): Record<string, string> {
  const credentials: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (lower === 'cookie' || lower === 'authorization') {
      credentials[lower] = Array.isArray(value) ? value.join('; ') : value
      continue
    }
    if (lower.startsWith('x-') && !INTERNAL_HEADERS.has(lower)) {
      credentials[lower] = Array.isArray(value) ? value.join(', ') : value
    }
  }
  return credentials
}

/** 管理台在 client 上锁定的模型字段；缺省字段表示不覆盖请求 options。 */
export interface ClientModelLock {
  provider?: string
  model?: string
  reasoningEffort?: string
}

/** 把 client 行的模型锁定转成 stream params 覆盖项；未锁定返回 undefined。 */
export function clientModelLock(
  client: { model_provider?: string; model_name?: string; reasoning_effort?: string } | null,
): ClientModelLock | undefined {
  if (client === null) return undefined
  const lock: ClientModelLock = {}
  if ((client.model_provider ?? '') !== '') lock.provider = client.model_provider
  if ((client.model_name ?? '') !== '') lock.model = client.model_name
  if ((client.reasoning_effort ?? '') !== '') lock.reasoningEffort = client.reasoning_effort
  return Object.keys(lock).length === 0 ? undefined : lock
}

/** 组装直调 stream 的提交体（复用 `validateSubmitInput` 的既有外形）。 */
export function buildBffStreamBody(
  target: CapabilityTarget,
  request: { sessionId: string; bizId: string; options?: Record<string, unknown> },
  renderedPrompt: string,
  lockedModel?: ClientModelLock,
): Record<string, unknown> {
  // 会话命名：能力路由的会话与业务 stream 隔离（同名 bizId 不撞车）。
  // 注意 assertWireId 只允许 [A-Za-z0-9_-]，不能用冒号；超长按 128 截断。
  const sessionId = `cap-${target.slug}-${request.bizId}`
  return {
    session_id: sessionId.length > 128 ? sessionId.slice(0, 128) : sessionId,
    biz_id: request.bizId,
    prompt: renderedPrompt,
    params: {
      capability: {
        clientId: target.clientId,
        slug: target.slug,
        bizId: request.bizId,
        sessionId: request.sessionId,
      },
      // agent 覆盖字段（V1 封闭清单）：浏览器可按需指定模型，没指定时沿用池的默认。
      // 管理台锁定的模型字段放最后，覆盖浏览器传入的 provider/model/reasoningEffort。
      ...pickAgentParams(request.options),
      ...(lockedModel ?? {}),
    },
  }
}

/** 只放行 AgentOptions 的四个字段，其余 options 不下传（防止污染 params）。 */
function pickAgentParams(options: Record<string, unknown> | undefined): Record<string, unknown> {
  if (options === undefined) return {}
  const out: Record<string, unknown> = {}
  for (const key of ['provider', 'model', 'reasoningEffort', 'maxTokens'] as const) {
    if (options[key] !== undefined) out[key] = options[key]
  }
  return out
}

/** POST chat：BFF 直调 stream。 */
export async function handleCapabilityChat(
  runtime: BridgeRuntime,
  req: IncomingMessage,
  res: ServerResponse,
  target: CapabilityTarget,
): Promise<void> {
  const rawBody = await readBody(req)
  const body = parseJsonBody(rawBody)
  const request = parseBffBody(body)
  const { capability, artifact } = requirePublishedArtifact(runtime, target)

  // 1. 指纹先于 authorize（§4.5）：不通过绝不触碰业务后端与 agent。
  assertFingerprintMatches(artifact, request.sdkFingerprint)

  // 管理台在 client 层锁定的模型：即使浏览器传了 options，也以这里的配置为准。
  const lockedModel = clientModelLock(runtime.clientRegistry.get(target.clientId))

  // 2. 阻断性确认（D2-e）：凭证与业务数据原样交给业务系统判定。
  await runtime.authorizer.authorize({
    clientId: target.clientId,
    capability,
    sessionId: request.sessionId,
    bizId: request.bizId,
    sdkFingerprint: request.sdkFingerprint,
    credentials: credentialHeaders(req.headers),
    payload: request.payload,
  })

  // 3. 渲染用户模板（能力当前发布版本）。
  const prompt = runtime.promptTemplate.resolvePublished(capability.id)
  if (prompt === null) {
    throw new InvalidRequestError(`capability "${target.slug}" has no published prompt template`)
  }
  const rendered = runtime.promptTemplate.render(prompt, {
    bizId: request.bizId,
    sessionId: request.sessionId,
    payload: request.payload,
    options: request.options,
  })
  // systemPolicy 与 userTemplate 一起构成模型指令：两者都来自能力的发布模板。
  // 只渲染 userTemplate 会把系统侧约束丢掉，模型就会回「审计建议」而不是回填 JSON。
  const composedPrompt =
    prompt.system_policy.trim() === '' ? rendered : `${prompt.system_policy.trim()}\n\n${rendered}`

  // 4. 直调 stream（方案 A）：会话命名隔离，任务照常进 tasks。
  runtime.quotaMeter.record(target.clientId, capability.id, { calls: 1 })
  runtime.fileLogger.info('capability', `bff → stream: ${target.clientId}/${target.slug} biz=${request.bizId}`, {
    sessionId: request.sessionId,
    fingerprint: request.sdkFingerprint,
  })
  await handleStreamSubmit(
    runtime,
    { clientId: target.clientId, scope: ['stream'] },
    buildBffStreamBody(target, request, composedPrompt, lockedModel),
    res,
  )
}

/** 能力路由的方法/动作不匹配（如 GET chat、POST sdk.js）→ 404。 */
export function rejectCapabilityMethod(
  runtime: BridgeRuntime,
  res: ServerResponse,
  pathname: string,
  method: string | undefined,
): void {
  runtime.fileLogger.warn('capability', `method not allowed: ${method ?? '?'} ${pathname}`)
  writeJson(res, 404, {
    error: { code: 'NOT_FOUND', message: `capability route not found: ${method ?? '?'} ${pathname}`, details: {} },
  })
}
