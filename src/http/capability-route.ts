/**
 * 浏览器侧能力路由（`exec-capability-core.md` §4.3 / §4.4 / §5；v3 能力池 + 分配）。
 *
 *   GET  /bizbridge/cap/<slug>/sdk.js                 下发当前发布制品（桥接注入指纹）
 *   POST /bizbridge/cap/<slug>/chat                    BFF：client → 分配 → 指纹 → authorize →
 *                                                     渲染 skill 提示词 → 直调 handleStreamSubmit
 *   POST /bizbridge/cap/<slug>/upload?name=<文件名>    SDK 直传附件：暂存桥接进程内，chat 用 id 引用
 *   POST /bizbridge/cap/<slug>/speech                  基础服务：语音转文字（复用能力准入与
 *                                                      authorize；不建任务、不写会话、不落盘音频）
 *
 * 旧形态 `/bizbridge/cap/<client>/<slug>/…` 仍兼容：路径里的 client 段作为请求的缺省 clientId。
 * 方案 A（用户拍板）：不转发 HTTP，直接进程内调 `handleStreamSubmit`，SSE 一路透传。
 * 前提是同域反代（不做 CORS），SDK 与 bridge 同源。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import type { BridgeRuntime } from '../shared/runtime.ts'
import {
  CapabilityNotFoundError,
  BffBodyInvalidError,
  ContextUnavailableError,
  ForbiddenError,
  InvalidRequestError,
  PayloadTooLargeError,
  SdkFingerprintMismatchError,
  SpeechUnavailableError,
} from '../shared/errors.ts'
import { maxSpeechBase64Length } from '../shared/speech.ts'
import {
  BRIDGE_UPLOAD_URI_PREFIX,
  bridgeUploadIdFromUri,
  normalizeMime,
  safeAttachmentFileName,
} from '../core/attachments.ts'
import { assertFingerprintFormat, assertFingerprintMatches } from '../biz/fingerprint.ts'
import { credentialHeaders, contextCredentialHeaders } from '../biz/outbound-credentials.ts'
import {
  CONTEXT_TOOL_NAME,
  contextHttpStatusFor,
  safeContextOrigin,
  type ContextErrorKind,
  type ContextOutcome,
  type ContextResult,
} from '../biz/context-contract.ts'
import { buildContextSection, buildMissingContextSection } from '../biz/context-inject.ts'
import { handleStreamSubmit } from './stream.ts'
import { parseJsonBody, readBody, writeJson } from './http-util.ts'

/** 能力路由前缀。 */
export const CAPABILITY_PREFIX = '/bizbridge/cap/'
/** BFF 请求外层版本（D2-b）。 */
export const BFF_REQUEST_VERSION = 'bff/req/1'

export interface CapabilityTarget {
  slug: string
  action: 'sdk.js' | 'chat' | 'upload' | 'speech'
  /** 旧路由 `/cap/<client>/<slug>/` 的 client 段；新路由为 undefined。 */
  legacyClientId?: string
}

/**
 * 解析 `/bizbridge/cap/<slug>/<sdk.js|chat>`（新）与
 * `/bizbridge/cap/<client>/<slug>/<sdk.js|chat>`（兼容旧形态）；不匹配返回 null。
 */
export function parseCapabilityPath(pathname: string): CapabilityTarget | null {
  if (!pathname.startsWith(CAPABILITY_PREFIX)) return null
  const rest = pathname.slice(CAPABILITY_PREFIX.length)
  const parts = rest.split('/').filter((part) => part.length > 0)
  if (parts.length === 2) {
    const [slug = '', action = ''] = parts
    if (action !== 'sdk.js' && action !== 'chat' && action !== 'upload' && action !== 'speech') return null
    return { slug, action }
  }
  if (parts.length === 3) {
    const [legacyClientId = '', slug = '', action = ''] = parts
    if (action !== 'sdk.js' && action !== 'chat' && action !== 'upload' && action !== 'speech') return null
    return { slug, action, legacyClientId }
  }
  return null
}

/** 能力当前版本记录（publishVersion 写入的指针）；没有版本历史时返回 null。 */
function currentCapabilityVersion(runtime: BridgeRuntime, capability: { id: number; current_version: string }) {
  if (capability.current_version === '') return null
  return runtime.capabilityStore.findVersion(capability.id, capability.current_version)
}

/**
 * 取当前生效制品：管理台手动选择的 active_artifact_version 优先，
 * 其次按能力当前版本指针（artifact_version），老数据回退到制品表的 published 标记；
 * 能力不存在 / 停用 / 未发布一律 fail closed。
 */
export function requirePublishedArtifact(runtime: BridgeRuntime, target: CapabilityTarget) {
  const capability = runtime.capabilityStore.bySlug(target.slug)
  if (capability === null || !capability.enabled) {
    throw new CapabilityNotFoundError(
      `capability "${target.slug}" does not exist or is disabled`,
      { slug: target.slug },
    )
  }
  const current = currentCapabilityVersion(runtime, capability)
  const activeVersion = capability.active_artifact_version
  if (activeVersion !== null && activeVersion !== '') {
    const active = runtime.artifactStore.findVersion(capability.id, activeVersion)
    if (active === null) {
      throw new CapabilityNotFoundError(
        `capability "${target.slug}" active artifact ${activeVersion} is missing`,
        { slug: target.slug, version: activeVersion },
      )
    }
    return { capability, artifact: active, current }
  }
  if (current !== null && current.artifact_version !== '') {
    const pinned = runtime.artifactStore.findVersion(capability.id, current.artifact_version)
    if (pinned === null) {
      throw new CapabilityNotFoundError(
        `capability "${target.slug}" version ${current.version} references a missing artifact ${current.artifact_version}`,
        { slug: target.slug, version: current.version },
      )
    }
    return { capability, artifact: pinned, current }
  }
  const artifact = runtime.artifactStore.resolvePublished(target.slug)
  if (artifact === null) {
    throw new CapabilityNotFoundError(
      `capability "${target.slug}" has no published artifact yet`,
      { slug: target.slug },
    )
  }
  return { capability, artifact, current }
}

/**
 * 页面带着旧指纹来取 SDK 时（例如发布新版本后没刷新页面），不要把 403 直接暴露给业务页面：
 * 回一段极小的自愈脚本，让页面重新加载并从业务系统拿到当前指纹；带次数上限防死循环。
 */
const STALE_SDK_RELOAD_SCRIPT = `(function () {
  try {
    var key = 'bizbridge:sdk-stale-at';
    var last = Number(window.sessionStorage.getItem(key) || '0');
    var now = Date.now();
    console.warn('[bizbridge] SDK fingerprint is stale; reloading the page');
    if (now - last > 10000) {
      window.sessionStorage.setItem(key, String(now));
      window.location.reload();
    } else {
      window.sessionStorage.removeItem(key);
      console.error('[bizbridge] SDK is still stale after reloads; update the business system page');
    }
  } catch (error) {
    window.location.reload();
  }
})();
`

/** 指纹注入占位符：SDK 构建产物里保留，桥接下发 sdk.js 时替换为当前制品指纹。 */
const SDK_FINGERPRINT_PLACEHOLDER = '__BFF_SDK_FINGERPRINT__'

/**
 * 把当前制品指纹注入 SDK 字节。
 *
 * 业务页面不再需要 `?fp=`：桥接在下发 sdk.js 时把制品 sha256 写进 SDK 内部的
 * 占位符，SDK 请求 chat/upload 时自己携带。旧制品没有占位符时原样下发
 * （injected: false），页面上的旧 `?fp=` 路径继续可用。
 */
function injectSdkFingerprint(bytes: Buffer, fingerprint: string): { bytes: Buffer; injected: boolean } {
  const marker = Buffer.from(SDK_FINGERPRINT_PLACEHOLDER, 'utf8')
  const replacement = Buffer.from(fingerprint, 'utf8')
  let index = bytes.indexOf(marker)
  if (index === -1) return { bytes, injected: false }
  const chunks: Buffer[] = []
  let cursor = 0
  while (index !== -1) {
    chunks.push(bytes.subarray(cursor, index), replacement)
    cursor = index + marker.length
    index = bytes.indexOf(marker, cursor)
  }
  chunks.push(bytes.subarray(cursor))
  return { bytes: Buffer.concat(chunks), injected: true }
}

/**
 * GET sdk.js：下发当前发布制品，并把制品指纹注入 SDK 内部。
 *
 * - 页面不带 `?fp=`（推荐）：桥接注入当前指纹后下发；
 * - 页面仍带 `?fp=`（旧页面兼容）：格式非法照旧 403；与当前制品不符返回
 *   200 + `x-sdk-stale: 1` + 自愈脚本。
 */
export function handleCapabilitySdk(
  runtime: BridgeRuntime,
  req: IncomingMessage,
  res: ServerResponse,
  target: CapabilityTarget,
): void {
  const { artifact } = requirePublishedArtifact(runtime, target)
  const expected = `sha256:${artifact.sha256}`
  const query = new URL(req.url ?? '/', 'http://localhost').searchParams
  const requested = query.get('fp')
  if (requested !== null && requested !== '') {
    const fingerprint = assertFingerprintFormat(requested)
    if (fingerprint !== expected) {
      runtime.fileLogger.warn('capability', `sdk stale: ${target.slug}@${artifact.version}`, { fingerprint })
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'x-sdk-stale': '1',
      })
      res.end(STALE_SDK_RELOAD_SCRIPT)
      return
    }
  }
  const source = runtime.artifactStore.readBytes(artifact)
  const { bytes, injected } = injectSdkFingerprint(source, expected)
  if (!injected) {
    runtime.fileLogger.warn('capability', `sdk artifact has no fingerprint placeholder: ${target.slug}@${artifact.version}`)
  }
  res.writeHead(200, {
    'content-type': 'application/javascript; charset=utf-8',
    'cache-control': 'no-store',
    'x-sdk-fingerprint': expected,
  })
  res.end(bytes)
  runtime.fileLogger.info('capability', `sdk served: ${target.slug}@${artifact.version}`, { fingerprint: expected, injected })
}

/**
 * 能力调用审计（chat / upload）。
 *
 * 与管理面审计（§3.8）不同：这里的审计是「调用留痕」，写失败只告警、不阻断
 * 能力调用本身（fail-open）——审计表故障不应让业务页面突然不可用。
 * 敏感字段仍走 AuditLog 的统一脱敏（键名命中、内部会话 ID 替换）。
 */
function auditCapabilityCall(
  runtime: BridgeRuntime,
  action: 'capability.chat' | 'capability.upload' | 'capability.speech',
  clientId: string,
  capability: { slug: string },
  detail: Record<string, unknown>,
): void {
  try {
    runtime.auditLog.write({ actor: clientId, action, target: capability.slug, detail, result: 'ok' })
  } catch (error: unknown) {
    runtime.fileLogger.warn('capability', `audit write failed: ${action} ${capability.slug}`, {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** POST upload：SDK 直传附件（方案 A）。先做与 chat 相同的准入检查，再把字节暂存在进程内。 */
export async function handleCapabilityUpload(
  runtime: BridgeRuntime,
  req: IncomingMessage,
  res: ServerResponse,
  target: CapabilityTarget,
): Promise<void> {
  if (!runtime.config.attachments.enabled) {
    throw new InvalidRequestError('attachments are disabled by configuration (attachments.enabled=false)')
  }
  const { capability, artifact } = requirePublishedArtifact(runtime, target)
  const query = new URL(req.url ?? '/', 'http://localhost').searchParams
  const clientId = resolveClientId(target, { clientId: query.get('clientId') ?? undefined }, req.headers)

  // client 必须启用，且能力已分配给该 client。
  const client = runtime.clientRegistry.get(clientId)
  if (client === null || client.status !== 'active') {
    throw new ForbiddenError(`client "${clientId}" does not exist or is disabled`)
  }
  if (runtime.capabilityGrantStore.active(capability.id, clientId) === null) {
    throw new ForbiddenError(`capability "${capability.slug}" is not granted to client "${clientId}"`)
  }
  const headerFingerprint = req.headers['x-sdk-fingerprint']
  const fingerprint = assertFingerprintFormat(
    query.get('fp') ?? (typeof headerFingerprint === 'string' ? headerFingerprint : undefined),
  )
  assertFingerprintMatches(artifact, fingerprint)
  const sdkVersion = noteSdkVersion(runtime, target, artifact, req)

  // 体积上限：先看声明的 Content-Length，再让 readBody 在读取过程中兜底。
  const maxBytes = runtime.config.attachments.maxFileBytes
  const declared = Number.parseInt(String(req.headers['content-length'] ?? ''), 10)
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new PayloadTooLargeError(`upload exceeds the ${maxBytes}-byte attachment limit`)
  }
  const data = await readBody(req, maxBytes)
  if (data.byteLength === 0) {
    throw new InvalidRequestError('upload body must not be empty')
  }

  const name = safeAttachmentFileName(query.get('name') ?? 'attachment')
  const mime = normalizeMime(req.headers['content-type'])
  const blob = runtime.uploadStore.create({ clientId, name, mime, data })
  runtime.fileLogger.info('capability', `upload stored: ${clientId}/${target.slug}`, {
    id: blob.id,
    bytes: blob.bytes,
    mime: blob.mime,
    sdkVersion,
  })
  auditCapabilityCall(runtime, 'capability.upload', clientId, capability, {
    version: artifact.version,
    uploadId: blob.id,
    name: blob.name,
    mime: blob.mime,
    bytes: blob.bytes,
    sha256: blob.sha256,
    sdkVersion,
  })
  writeJson(res, 200, {
    ok: true,
    id: blob.id,
    name: blob.name,
    mime: blob.mime ?? '',
    bytes: blob.bytes,
    sha256: blob.sha256,
  })
}

/**
 * POST speech：能力页面内语音转文字（平台基础服务，不属于某个独立能力）。
 *
 * 复用能力 BFF 的准入：已发布且启用的能力、启用且已分配的 client、SDK 指纹、业务 authorize；
 * 之后调用与固定 API 相同的 SpeechTranscriber（biz.speech 开关/上限/Provider 选择完全共用）。
 * 不建任务、不写会话日志、不落盘音频、不触发模型；返回 { text, audioSeconds, inferenceSeconds, provider }。
 */
export async function handleCapabilitySpeech(
  runtime: BridgeRuntime,
  req: IncomingMessage,
  res: ServerResponse,
  target: CapabilityTarget,
): Promise<void> {
  const limit = maxSpeechBase64Length(runtime.config.biz.speech.maxAudioBytes) + 8192
  const rawBody = await readBody(req, limit)
  const body = parseJsonBody(rawBody)
  const request = parseBffBody(body)
  const { capability, artifact } = requirePublishedArtifact(runtime, target)
  const clientId = resolveClientId(target, request, req.headers)

  const client = runtime.clientRegistry.get(clientId)
  if (client === null || client.status !== 'active') {
    throw new ForbiddenError(`client "${clientId}" does not exist or is disabled`)
  }
  if (runtime.capabilityGrantStore.active(capability.id, clientId) === null) {
    throw new ForbiddenError(`capability "${capability.slug}" is not granted to client "${clientId}"`)
  }
  assertFingerprintMatches(artifact, request.sdkFingerprint)
  const sdkVersion = noteSdkVersion(runtime, target, artifact, req)

  const audio = body.audio
  if (typeof audio !== 'string' || audio === '') {
    throw new InvalidRequestError('audio must be a non-empty standard base64 string')
  }

  await runtime.authorizer.authorize({
    clientId,
    capability,
    sessionId: request.sessionId,
    bizId: request.bizId,
    credentials: credentialHeaders(req.headers),
  })

  if (runtime.speech === undefined) {
    throw new SpeechUnavailableError('speech transcription is not configured')
  }
  const controller = new AbortController()
  const onClose = (): void => {
    if (!res.writableEnded) controller.abort()
  }
  res.on('close', onClose)
  try {
    const result = await runtime.speech.transcribe(audio, controller.signal)
    runtime.fileLogger.info('speech', `transcribed by ${clientId}/${target.slug}`, {
      provider: result.provider,
      audioSeconds: result.audioSeconds,
      inferenceSeconds: result.inferenceSeconds,
      chars: result.text.length,
    })
    auditCapabilityCall(runtime, 'capability.speech', clientId, capability, {
      bizId: request.bizId,
      sessionId: request.sessionId,
      version: artifact.version,
      sdkVersion,
      provider: result.provider,
      audioSeconds: result.audioSeconds,
      inferenceSeconds: result.inferenceSeconds,
      chars: result.text.length,
    })
    writeJson(res, 200, result)
  } catch (error) {
    if (controller.signal.aborted) return
    throw error
  } finally {
    res.off('close', onClose)
  }
}

/** 用户输入的文字上限（字符数）；防止把整页内容塞进提示词。 */
const MAX_CHAT_TEXT_LENGTH = 20000
/** 一次对话最多携带的附件条数。 */
const MAX_CHAT_ATTACHMENTS = 20

/** 校验 `bff/req/1` 外层；返回规范化字段。 */
function parseBffBody(body: Record<string, unknown>): {
  sessionId: string
  bizId: string
  sdkFingerprint: string
  payload: unknown
  options: Record<string, unknown> | undefined
  clientId: string | undefined
  text: string | undefined
  attachments: unknown[] | undefined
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
  const clientId = body.clientId
  if (clientId !== undefined && (typeof clientId !== 'string' || clientId.length === 0)) {
    throw new BffBodyInvalidError('clientId must be a non-empty string', { clientId })
  }
  // 对话输入：可选，但要给就非空，且限制长度（防止把整页内容塞进提示词）。
  const text = body.text
  if (text !== undefined) {
    if (typeof text !== 'string' || text.trim() === '') {
      throw new BffBodyInvalidError('text must be a non-empty string', { text: typeof text })
    }
    if (text.length > MAX_CHAT_TEXT_LENGTH) {
      throw new BffBodyInvalidError(`text is too long (max ${MAX_CHAT_TEXT_LENGTH} characters)`, {
        length: text.length,
      })
    }
  }
  // 附件元数据：桥接不解析内容，只按 uri 回拉；限制条数。
  const attachments = body.attachments
  if (attachments !== undefined) {
    if (!Array.isArray(attachments)) {
      throw new BffBodyInvalidError('attachments must be an array')
    }
    if (attachments.length > MAX_CHAT_ATTACHMENTS) {
      throw new BffBodyInvalidError(`attachments must contain at most ${MAX_CHAT_ATTACHMENTS} items`, {
        length: attachments.length,
      })
    }
  }
  return {
    sessionId,
    bizId,
    sdkFingerprint,
    payload: body.payload,
    options: options as Record<string, unknown> | undefined,
    clientId: clientId as string | undefined,
    text: text as string | undefined,
    attachments: attachments as unknown[] | undefined,
  }
}

/**
 * 解析本次调用的 clientId：body.clientId 优先，其次旧路由的 client 段，
 * 最后接受内部签名通道的 `x-client-id` 头。
 */
function resolveClientId(
  target: CapabilityTarget,
  request: { clientId: string | undefined },
  headers: IncomingMessage['headers'],
): string {
  const headerValue = headers['x-client-id']
  const headerClientId = Array.isArray(headerValue) ? headerValue[0] : headerValue
  const clientId = request.clientId ?? target.legacyClientId ?? headerClientId
  if (clientId === undefined || clientId === '') {
    throw new BffBodyInvalidError(
      'clientId is required: send it in the body or use /bizbridge/cap/<client>/<slug>/chat',
      { slug: target.slug },
    )
  }
  return clientId
}

/**
 * 读 SDK 版本头并观测版本偏差：与当前生效制品版本不一致只告警、不拦截，
 * 便于发版后观察业务页面是否还挂着旧 SDK。版本号只存在于 SDK 内部，业务侧无感。
 */
function noteSdkVersion(
  runtime: BridgeRuntime,
  target: CapabilityTarget,
  artifact: { version: string },
  req: IncomingMessage,
): string | undefined {
  const raw = req.headers['x-sdk-version']
  const value = Array.isArray(raw) ? raw[0] : raw
  const version = typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  if (version !== undefined && version !== artifact.version) {
    runtime.fileLogger.warn('capability', `sdk version skew: ${target.slug} sdk=${version} artifact=${artifact.version}`)
  }
  return version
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

/**
 * 把业务系统给的会话标识归一化成 DSH 的 wire-safe 片段。
 *
 * 只保留 `[A-Za-z0-9_-]`，其余字符换成 `-`；清洗后为空时回退到 fallback（bizId）；
 * 最后截到 96 字符，给 `cap-<slug>-` 前缀留出余量，整体不超 128。
 */
function safeWireSegment(value: string, fallback: string): string {
  const cleanup = (input: string): string =>
    input.replace(/[^A-Za-z0-9_-]/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '')
  const base = cleanup(value) !== '' ? cleanup(value) : cleanup(fallback)
  return base.slice(0, 96)
}

/**
 * 组装能力聊天的用户消息：系统提示词、渲染后的模板、可选上下文段、可选用户输入，
 * 各非空段用空行连接。上下文段位于模板之后、用户输入之前，不参与模板渲染。
 */
export function composeCapabilityPrompt(
  systemText: string,
  rendered: string,
  contextSection?: string,
  userText?: string,
): string {
  const sections = [systemText, rendered]
  if (contextSection !== undefined && contextSection !== '') sections.push(contextSection)
  if (userText !== undefined && userText.trim() !== '') {
    sections.push(`## 用户输入\n${userText.trim()}`)
  }
  return sections.filter((part) => part !== '').join('\n\n')
}

/** 组装直调 stream 的提交体（复用 `validateSubmitInput` 的既有外形）。 */
export function buildBffStreamBody(
  target: CapabilityTarget,
  clientId: string,
  request: {
    sessionId: string
    bizId: string
    options?: Record<string, unknown>
    text?: string
    attachments?: unknown[]
  },
  renderedPrompt: string,
  lockedModel?: ClientModelLock,
): Record<string, unknown> {
  // 会话命名：能力路由的会话与业务 stream 隔离（同名 sessionId 不撞车）。
  // 会话键取自业务系统给的 sessionId：同一页面内的多轮对话复用同一个会话，
  // 刷新页面换 sessionId 即开新会话。bizId 每轮都变，只做幂等键与追溯标记，不参与命名。
  // 注意 assertWireId 只允许 [A-Za-z0-9_-]，业务系统给的 sessionId 要先归一化。
  const sessionId = `cap-${target.slug}-${safeWireSegment(request.sessionId, request.bizId)}`
  const attachmentRequests = chatAttachmentRequests(request.attachments)
  return {
    session_id: sessionId.length > 128 ? sessionId.slice(0, 128) : sessionId,
    biz_id: request.bizId,
    prompt: renderedPrompt,
    params: {
      capability: {
        clientId,
        slug: target.slug,
        bizId: request.bizId,
        sessionId: request.sessionId,
      },
      // agent 覆盖字段（V1 封闭清单）：浏览器可按需指定模型，没指定时沿用池的默认。
      // 管理台锁定的模型字段放最后，覆盖浏览器传入的 provider/model/reasoningEffort。
      ...pickAgentParams(request.options),
      ...(lockedModel ?? {}),
    },
    // 附件声明交给 stream 的入站附件机制（回拉、落盘、DSH 准入）；没有就不带。
    ...(attachmentRequests.length > 0 ? { attachments: attachmentRequests } : {}),
  }
}

/**
 * 把 SDK 上报的附件元数据归一化成 stream 的入站附件声明。
 * 两种来源：业务系统上传的 `uri`（HTTP 拉取），或 SDK 直传桥接后的 `id`
 * （编码成 `bridge-upload:<id>`，由进程内上传暂存读取）；缺地址的条目直接丢弃。
 */
export function chatAttachmentRequests(value: unknown[] | undefined): Array<Record<string, string>> {
  if (value === undefined) return []
  const out: Array<Record<string, string>> = []
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const raw = entry as Record<string, unknown>
    const uri = raw.uri
    const uploadId = raw.id
    let resolved: string | null = null
    if (typeof uri === 'string' && uri.trim() !== '') {
      resolved = uri.trim()
    } else if (
      typeof uploadId === 'string'
      && bridgeUploadIdFromUri(BRIDGE_UPLOAD_URI_PREFIX + uploadId.trim()) !== null
    ) {
      resolved = BRIDGE_UPLOAD_URI_PREFIX + uploadId.trim()
    }
    if (resolved === null) continue
    const mime = typeof raw.mime === 'string' ? raw.mime.trim().toLowerCase() : ''
    const request: Record<string, string> = {
      type: mime.startsWith('image/') ? 'image' : 'file',
      uri: resolved,
    }
    const name = raw.name
    if (typeof name === 'string' && name.trim() !== '') request.name = name.trim()
    if (mime !== '') request.mime = mime
    out.push(request)
  }
  return out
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

/** 路由层一次上下文供给的最终结论（none 不落盘、不记录）。 */
interface ContextSupply {
  outcome: 'none' | ContextOutcome
  requestId: string
  errorKind: ContextErrorKind | null
  durationMs: number
  contextBytes: number
  contextText: string | null
  injectionSection?: string
}

type ContextSourceSnapshot = {
  server_url: string
  tool_name: string
  on_failure: 'block' | 'skip'
} | null

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 执行一次上下文供给并归类结果。路由在此只读来源元数据与策略，
 * 真正的取数与错误分类委托给 `ContextProvider`；碰撞耗尽归为 `invalid_response`。
 */
async function resolveChatContext(
  runtime: BridgeRuntime,
  capability: { id: number; slug: string; name: string },
  clientId: string,
  request: { sessionId: string; bizId: string },
  requestHeaders: IncomingMessage['headers'],
  source: ContextSourceSnapshot,
  requestId: string,
): Promise<ContextSupply> {
  const provider = runtime.contextProvider
  if (provider === undefined || runtime.contextStore === undefined) {
    return { outcome: 'none', requestId, errorKind: null, durationMs: 0, contextBytes: 0, contextText: null }
  }
  const failed = (errorKind: ContextErrorKind, durationMs: number, id: string): ContextSupply => {
    // 最初设计 D7：默认（可选来源）降级继续并保留缺失标记；只有显式 block 的必需来源才拦截。
    const blocked = source?.on_failure === 'block'
    return {
      outcome: blocked ? 'blocked' : 'skipped',
      requestId: id,
      errorKind,
      durationMs,
      contextBytes: 0,
      contextText: null,
      ...(blocked ? {} : { injectionSection: buildMissingContextSection(errorKind) }),
    }
  }
  let result: ContextResult
  try {
    result = await provider.resolve({
      capability: { id: capability.id, slug: capability.slug, name: capability.name },
      clientId,
      sessionId: request.sessionId,
      bizId: request.bizId,
      credentials: contextCredentialHeaders(requestHeaders),
      authorizeUrl: runtime.clientRegistry.get(clientId)?.authorize_url ?? null,
      requestId,
    })
  } catch {
    return failed('invalid_response', 0, requestId)
  }
  if (result.status === 'none') {
    return { outcome: 'none', requestId, errorKind: null, durationMs: 0, contextBytes: 0, contextText: null }
  }
  const id = typeof result.requestId === 'string' && result.requestId !== '' ? result.requestId : requestId
  if (result.status === 'failed') return failed(result.errorKind, result.durationMs, id)
  if (result.status === 'empty') {
    return {
      outcome: 'empty',
      requestId: id,
      errorKind: null,
      durationMs: result.durationMs,
      contextBytes: 0,
      contextText: null,
    }
  }
  if (result.status === 'ok') {
    try {
      const injectionSection = buildContextSection(result.text)
      return {
        outcome: 'ok',
        requestId: id,
        errorKind: null,
        durationMs: result.durationMs,
        contextBytes: result.bytes,
        contextText: result.text,
        injectionSection,
      }
    } catch {
      return failed('invalid_response', result.durationMs, id)
    }
  }
  return failed('invalid_response', 0, id)
}

/** POST chat：BFF 直调 stream。 */
export async function handleCapabilityChat(
  runtime: BridgeRuntime,
  req: IncomingMessage,
  res: ServerResponse,
  target: CapabilityTarget,
  submit: typeof handleStreamSubmit = handleStreamSubmit,
): Promise<void> {
  const rawBody = await readBody(req)
  const body = parseJsonBody(rawBody)
  const request = parseBffBody(body)
  const { capability, artifact, current } = requirePublishedArtifact(runtime, target)
  const clientId = resolveClientId(target, request, req.headers)

  // 1. v3 能力池 + 分配：client 必须启用，且能力已分配给该 client。
  const client = runtime.clientRegistry.get(clientId)
  if (client === null || client.status !== 'active') {
    throw new ForbiddenError(`client "${clientId}" does not exist or is disabled`)
  }
  if (runtime.capabilityGrantStore.active(capability.id, clientId) === null) {
    throw new ForbiddenError(`capability "${capability.slug}" is not granted to client "${clientId}"`)
  }

  // 2. 指纹先于 authorize（§4.5）：不通过绝不触碰业务后端与 agent。
  assertFingerprintMatches(artifact, request.sdkFingerprint)
  const sdkVersion = noteSdkVersion(runtime, target, artifact, req)

  // 管理台在 client 层锁定的模型：即使浏览器传了 options，也以这里的配置为准。
  const lockedModel = clientModelLock(client)

  // 3. 阻断性确认（D2-e）：凭证与定位信息交给业务系统判定；业务数据不随确认请求下发。
  //    指纹是桥接内部协议细节，不随确认请求下发给业务系统。
  await runtime.authorizer.authorize({
    clientId,
    capability,
    sessionId: request.sessionId,
    bizId: request.bizId,
    credentials: credentialHeaders(req.headers),
  })

  // 4. 渲染 skill 提示词：手动选择的 active_prompt_version 优先，其次能力当前版本的
  //    prompt_version，老数据回退到 published 标记；草稿版本不参与运行时。
  const prompt = runtime.promptTemplate.resolveEffective(
    capability.id,
    capability.active_prompt_version,
    current !== null ? current.prompt_version : null,
  )
  if (prompt === null) {
    throw new InvalidRequestError(`capability "${target.slug}" has no published prompt template`)
  }
  const rendered = runtime.promptTemplate.render(prompt, {
    bizId: request.bizId,
    sessionId: request.sessionId,
    payload: request.payload,
    options: request.options,
  })
  const systemText = runtime.promptTemplate.systemText(prompt)
  // 4b. 上下文拓展（v0.3）：仅在 authorize 放行且本地模板准备完成后取数。
  //     none（未声明/未启用）零记录、零注入；失败按来源策略拦截或降级。
  const requestId = randomUUID()
  let source: ContextSourceSnapshot = null
  if (runtime.contextProvider !== undefined && runtime.contextStore !== undefined) {
    try {
      const row = runtime.contextStore.getSource(capability.id, clientId)
      if (row !== null) {
        source = {
          server_url: row.server_url,
          tool_name: row.tool_name,
          on_failure: row.on_failure === 'block' ? 'block' : 'skip',
        }
      }
    } catch {
      // Store 读取异常由 Provider 统一归类为 network_error；日志元数据回退默认值。
    }
  }
  const supply = await resolveChatContext(runtime, capability, clientId, request, req.headers, source, requestId)
  if (supply.outcome !== 'none' && runtime.contextStore !== undefined) {
    const blocked = supply.outcome === 'blocked'
    const httpStatus = blocked && supply.errorKind !== null ? contextHttpStatusFor(supply.errorKind) : null
    try {
      runtime.contextStore.writeSnapshot({
        requestId: supply.requestId,
        clientId,
        capabilityId: capability.id,
        capabilitySlug: capability.slug,
        sessionId: request.sessionId,
        bizId: request.bizId,
        outcome: supply.outcome,
        errorKind: supply.errorKind,
        httpStatus,
        durationMs: supply.durationMs,
        contextBytes: supply.contextBytes,
        contextText: supply.contextText,
      })
    } catch (error: unknown) {
      runtime.fileLogger.warn('context', 'context snapshot write failed', {
        requestId: supply.requestId,
        outcome: supply.outcome,
        error: errorMessage(error),
      })
    }
    const decision = supply.outcome === 'ok'
      ? 'inject'
      : supply.outcome === 'empty'
        ? 'continue'
        : supply.outcome === 'blocked' ? 'block' : 'skip'
    const logData = {
      requestId: supply.requestId,
      clientId,
      capabilitySlug: capability.slug,
      bizId: request.bizId,
      sessionId: request.sessionId,
      toolName: source?.tool_name || CONTEXT_TOOL_NAME,
      serverOrigin: source === null ? '' : safeContextOrigin(source.server_url),
      outcome: supply.outcome,
      decision,
      errorKind: supply.errorKind,
      durationMs: supply.durationMs,
      contextBytes: supply.contextBytes,
      httpStatus,
    }
    if (supply.outcome === 'blocked') {
      runtime.fileLogger.warn('context', `context blocked: ${supply.requestId}`, logData)
    } else if (supply.outcome === 'skipped') {
      runtime.fileLogger.warn('context', `context skipped: ${supply.requestId}`, logData)
    } else {
      runtime.fileLogger.info('context', `context ${supply.outcome}: ${supply.requestId}`, logData)
    }
    const action = supply.outcome === 'blocked'
      ? 'context.blocked'
      : supply.outcome === 'skipped' ? 'context.degraded' : null
    if (action !== null) {
      const detail = supply.outcome === 'blocked'
        ? {
            requestId: supply.requestId,
            errorKind: supply.errorKind,
            durationMs: supply.durationMs,
            httpStatus,
          }
        : {
            requestId: supply.requestId,
            errorKind: supply.errorKind,
            durationMs: supply.durationMs,
          }
      try {
        runtime.auditLog.write({
          actor: clientId,
          action,
          target: capability.slug,
          detail,
          result: supply.outcome === 'blocked' ? 'error' : 'ok',
        })
      } catch (error: unknown) {
        runtime.fileLogger.warn('context', `audit write failed: ${action} ${capability.slug}`, {
          requestId: supply.requestId,
          error: errorMessage(error),
        })
      }
    }
    if (supply.outcome === 'blocked') {
      throw new ContextUnavailableError(supply.errorKind ?? 'network_error')
    }
  }
  // 用户这次说的话单独成段，放在 skill 提示词与上下文段之后。
  const composedPrompt = composeCapabilityPrompt(systemText, rendered, supply.injectionSection, request.text)

  // 5. 直调 stream（方案 A）：会话命名隔离，任务照常进 tasks；
  //    调用次数与 token 由 stream 层统一计量（capabilityId 区分能力调用与平台 API）。
  runtime.fileLogger.info('capability', `bff → stream: ${clientId}/${target.slug} biz=${request.bizId}`, {
    sessionId: request.sessionId,
    fingerprint: request.sdkFingerprint,
    sdkVersion,
  })
  auditCapabilityCall(runtime, 'capability.chat', clientId, capability, {
    bizId: request.bizId,
    sessionId: request.sessionId,
    version: artifact.version,
    sdkVersion,
    attachmentCount: chatAttachmentRequests(request.attachments).length,
    ...(lockedModel === undefined ? {} : { provider: lockedModel.provider ?? null, model: lockedModel.model ?? null }),
  })
  await submit(
    runtime,
    { clientId, scope: ['stream'] },
    buildBffStreamBody(target, clientId, request, composedPrompt, lockedModel),
    res,
    { capabilityId: capability.id },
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
