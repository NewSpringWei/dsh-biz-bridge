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
 */

import type { ServerResponse } from 'node:http'
import type { BridgeRuntime } from '../shared/runtime.ts'
import type { Caller } from '../core/auth.ts'
import { ForbiddenError, InvalidRequestError, NotFoundError } from '../shared/errors.ts'
import { collectModelCatalog } from '../core/models-config.ts'
import { writeJson } from './http-util.ts'
import { handleStreamSubmit } from './stream.ts'
import { enqueueCallback } from './callback-submit.ts'
import { callbackTestStore } from './callback-test-server.ts'

export const INTEGRATION_PREFIX = '/bizbridge/api/v1/admin/integration/'
export const INTEGRATION_STREAM_PATH = `${INTEGRATION_PREFIX}stream`
export const INTEGRATION_CALLBACK_PATH = `${INTEGRATION_PREFIX}callback`
export const INTEGRATION_TRACE_PATH = `${INTEGRATION_PREFIX}callback-trace`
export const INTEGRATION_MODELS_PATH = `${INTEGRATION_PREFIX}models`
export const INTEGRATION_SYNC_PATH = `${INTEGRATION_PREFIX}sync`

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

/** JSON 类接入测试路由的分发（stream 走 SSE，由入口单独处理）。 */
export async function handleIntegrationDispatch(
  runtime: BridgeRuntime,
  pathname: string,
  body: Record<string, unknown>,
  res: ServerResponse,
): Promise<boolean> {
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
