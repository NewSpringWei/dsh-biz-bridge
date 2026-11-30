/**
 * 管理台「接入测试」后端（P5.x R7）。
 *
 * 业务系统接入联调用：管理台**进程内代调用**既有处理链（零私钥、零回环 HTTP），
 * 身份由管理台选定的 client 生成 —— 只模拟该 client 已获授权的 scope，不越权。
 *
 *   POST /api/v1/admin/integration/stream          流式试跑（SSE 直通）
 *   POST /api/v1/admin/integration/callback        回调入队
 *   POST /api/v1/admin/integration/callback-trace  回调追踪
 *   POST /api/v1/admin/integration/models          模型目录
 *   POST /api/v1/admin/integration/sync            模型配置同步
 *   POST /api/v1/admin/integration/capability/sdk  能力接口测试：读取生效制品与代码
 *   POST /api/v1/admin/integration/capability/chat 能力接口测试：代调用能力对话（SSE 直通）
 */

import type { ServerResponse } from 'node:http'
import type { BridgeRuntime } from '../shared/runtime.ts'
import type { Caller } from '../core/auth.ts'
import { ForbiddenError, InvalidRequestError, NotFoundError } from '../shared/errors.ts'
import { collectModelCatalog } from '../core/models-config.ts'
import { buildBffStreamBody, clientModelLock, requirePublishedArtifact } from './capability-route.ts'
import { writeJson } from './http-util.ts'
import { handleStreamSubmit } from './stream.ts'
import { recordUsageTokens } from '../biz/quota.ts'
import { enqueueCallback } from './callback-submit.ts'
import { callbackTestStore } from './callback-test-server.ts'

export const INTEGRATION_PREFIX = '/bizbridge/api/v1/admin/integration/'
export const INTEGRATION_STREAM_PATH = `${INTEGRATION_PREFIX}stream`
export const INTEGRATION_CALLBACK_PATH = `${INTEGRATION_PREFIX}callback`
export const INTEGRATION_TRACE_PATH = `${INTEGRATION_PREFIX}callback-trace`
export const INTEGRATION_MODELS_PATH = `${INTEGRATION_PREFIX}models`
export const INTEGRATION_SYNC_PATH = `${INTEGRATION_PREFIX}sync`
export const INTEGRATION_CAPABILITY_SDK_PATH = `${INTEGRATION_PREFIX}capability/sdk`
export const INTEGRATION_CAPABILITY_CHAT_PATH = `${INTEGRATION_PREFIX}capability/chat`

export type IntegrationNeed = 'stream' | 'callback'

/**
 * 由选定 client 生成代调用身份。
 *
 * 管理台不能凭空获得业务身份：client 必须存在、启用、且**已登记对应 scope**，
 * 否则拒绝。这样接入测试产生的任务在业务侧看来与真实请求同源可审计。
 */
export function integrationCaller(runtime: BridgeRuntime, clientId: unknown, need: IntegrationNeed): Caller {
  if (typeof clientId !== 'string' || clientId === '') {
    throw new InvalidRequestError('clientId is required')
  }
  const client = runtime.clientRegistry.get(clientId)
  if (client === null) throw new NotFoundError(`client "${clientId}" not found`)
  if (client.status !== 'active') throw new InvalidRequestError(`client "${clientId}" is disabled`)
  if (!client.scope.includes(need)) {
    throw new ForbiddenError(`client "${clientId}" has no "${need}" scope`)
  }
  return { clientId, scope: [need] }
}

/** 流式试跑：与业务 `POST /api/v1/stream` 同一条 SSE 链路，仅身份来源不同。 */
export async function handleIntegrationStream(
  runtime: BridgeRuntime,
  body: Record<string, unknown>,
  res: ServerResponse,
): Promise<void> {
  const caller = integrationCaller(runtime, body.clientId, 'stream')
  const { clientId: _ignored, ...rest } = body
  await handleStreamSubmit(runtime, caller, rest, res)
}

/** 回调试跑：与业务 `POST /api/v1/callback` 同一份入队实现。 */
export async function handleIntegrationCallback(
  runtime: BridgeRuntime,
  body: Record<string, unknown>,
  res: ServerResponse,
): Promise<void> {
  const caller = integrationCaller(runtime, body.clientId, 'callback')
  const { clientId: _ignored, ...rest } = body
  await enqueueCallback(runtime, caller, rest, res)
}

/** 回调追踪：读调度器写入测试接收器的内存条目（30 分钟 TTL）。 */
export function handleIntegrationTrace(runtime: BridgeRuntime, body: Record<string, unknown>): unknown {
  const raw = body.taskId ?? body.task_id
  if (typeof raw !== 'string' || raw === '') throw new InvalidRequestError('taskId is required')
  const entry = callbackTestStore.get(raw)
  const task = runtime.db.getTask(raw)
  if (entry === undefined) {
    return { task_id: raw, received: false, task_status: task?.status ?? null }
  }
  return { task_id: raw, received: true, task_status: task?.status ?? null, ...entry }
}

/** 模型目录：接入测试要选 provider/model/reasoningEffort，直接复用业务侧同一份读取。 */
export async function handleIntegrationModels(runtime: BridgeRuntime): Promise<unknown> {
  return collectModelCatalog(runtime.llm)
}

/** 模型配置同步：与 `/api/v1/sync` 同一个 runtime 方法（第一方工具入口）。 */
export async function handleIntegrationSync(runtime: BridgeRuntime): Promise<unknown> {
  return runtime.syncModels()
}

/** 读取必填字符串字段（能力接口测试复用）。 */
function requiredString(body: Record<string, unknown>, key: string, fallbackKey?: string): string {
  const value = body[key] ?? (fallbackKey === undefined ? undefined : body[fallbackKey])
  if (typeof value !== 'string' || value === '') throw new InvalidRequestError(`${key} is required`)
  return value
}

/**
 * 能力接口测试上下文：client 启用 → 能力启用且有生效制品 → 已分配给该 client → 生效提示词。
 * 与真实 chat 的差别只在「不校验浏览器指纹、不触达业务系统 authorize」，其余完全一致。
 */
function resolveCapabilityChatContext(runtime: BridgeRuntime, clientId: string, slug: string) {
  const client = runtime.clientRegistry.get(clientId)
  if (client === null) throw new NotFoundError(`client "${clientId}" not found`)
  if (client.status !== 'active') throw new InvalidRequestError(`client "${clientId}" is disabled`)
  const { capability, artifact, current } = requirePublishedArtifact(runtime, { slug, action: 'chat' })
  if (runtime.capabilityGrantStore.active(capability.id, clientId) === null) {
    throw new ForbiddenError(`capability "${slug}" is not granted to client "${clientId}"`)
  }
  const activePromptVersion = capability.active_prompt_version
  const prompt = activePromptVersion !== null && activePromptVersion !== ''
    ? runtime.promptTemplate.findVersion(capability.id, activePromptVersion)
    : current !== null && current.prompt_version !== ''
      ? runtime.promptTemplate.findVersion(capability.id, current.prompt_version)
      : runtime.promptTemplate.resolvePublished(capability.id)
  if (prompt === null) {
    throw new InvalidRequestError(`capability "${slug}" has no published prompt template`)
  }
  return { client, capability, artifact, prompt }
}

/** 能力接口测试：返回当前生效制品（代码即 SDK 下发内容）与指纹，便于核对浏览器实际执行的东西。 */
export function handleIntegrationCapabilitySdk(
  runtime: BridgeRuntime,
  body: Record<string, unknown>,
): unknown {
  const clientId = requiredString(body, 'clientId')
  const slug = requiredString(body, 'slug')
  const { capability, artifact, prompt } = resolveCapabilityChatContext(runtime, clientId, slug)
  const content = runtime.artifactStore.readBytes(artifact).toString('utf8')
  return {
    capability: { id: capability.id, slug: capability.slug, name: capability.name },
    clientId,
    artifact: {
      id: artifact.id,
      version: artifact.version,
      sha256: artifact.sha256,
      size: artifact.size,
      fingerprint: `sha256:${artifact.sha256}`,
    },
    prompt: { version: prompt.version },
    content,
    uploadUrl: `/bizbridge/cap/${clientId}/${slug}/upload`,
    chatUrl: `/bizbridge/cap/${clientId}/${slug}/chat`,
  }
}

/** 能力接口测试：跳过浏览器指纹与业务 authorize，直接代调用能力对话（其余链路与真实 chat 相同）。 */
export async function handleIntegrationCapabilityChat(
  runtime: BridgeRuntime,
  body: Record<string, unknown>,
  res: ServerResponse,
): Promise<void> {
  const clientId = requiredString(body, 'clientId')
  const slug = requiredString(body, 'slug')
  // 管理台「接入测试」统一用 snake_case，直连脚本也接受 camelCase。
  const sessionId = requiredString(body, 'sessionId', 'session_id')
  const bizId = requiredString(body, 'bizId', 'biz_id')
  const rawText = body.text ?? body.prompt
  const text = typeof rawText === 'string' && rawText.trim() !== '' ? rawText.trim() : undefined
  const payload = body.payload
  const attachments = Array.isArray(body.attachments) ? body.attachments : undefined
  const { client, capability, prompt } = resolveCapabilityChatContext(runtime, clientId, slug)
  const rendered = runtime.promptTemplate.render(prompt, { bizId, sessionId, payload, options: undefined })
  const systemText = runtime.promptTemplate.systemText(prompt)
  const sections = [systemText, rendered]
  if (text !== undefined) sections.push(`## 用户输入\n${text}`)
  const composedPrompt = sections.filter((part) => part !== '').join('\n\n')
  runtime.quotaMeter.record(clientId, capability.id, { calls: 1 })
  runtime.fileLogger.info('capability', `integration capability chat → stream: ${clientId}/${slug} biz=${bizId}`, {
    sessionId,
  })
  await handleStreamSubmit(
    runtime,
    { clientId, scope: ['stream'] },
    buildBffStreamBody({ slug, action: 'chat' }, clientId, { sessionId, bizId, text, attachments }, composedPrompt, clientModelLock(client)),
    res,
    {
      onCompleted: (usage, taskId) => {
        const row = recordUsageTokens(runtime.quotaMeter, clientId, capability.id, usage)
        if (row !== null) {
          runtime.fileLogger.info('capability', `integration task ${taskId} token usage recorded`, {
            clientId,
            capabilityId: capability.id,
            tokens: row.tokens,
          })
        }
      },
    },
  )
}

/** JSON 类接入测试路由的分发（stream 走 SSE，由入口单独处理）。 */
export async function handleIntegrationDispatch(
  runtime: BridgeRuntime,
  pathname: string,
  body: Record<string, unknown>,
  res: ServerResponse,
): Promise<boolean> {
  if (pathname === INTEGRATION_CAPABILITY_SDK_PATH) {
    writeJson(res, 200, handleIntegrationCapabilitySdk(runtime, body))
    return true
  }
  switch (pathname) {
    case INTEGRATION_CALLBACK_PATH:
      await handleIntegrationCallback(runtime, body, res)
      return true
    case INTEGRATION_TRACE_PATH:
      writeJson(res, 200, handleIntegrationTrace(runtime, body))
      return true
    case INTEGRATION_MODELS_PATH:
      writeJson(res, 200, await handleIntegrationModels(runtime))
      return true
    case INTEGRATION_SYNC_PATH:
      writeJson(res, 200, await handleIntegrationSync(runtime))
      return true
    default:
      return false
  }
}
