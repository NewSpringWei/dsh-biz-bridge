/**
 * 回调测试接收器（内存存储，30 分钟 TTL，仅用于接入联调）。
 *
 * 从 `http-api.ts` 抽出：管理台「接入测试」需要读同一份存储做「回调追踪」，
 * 因此把 store 与两个 handler 放到独立模块，业务路由与管理面共用。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { BridgeRuntime } from '../shared/runtime.ts'
import type { Caller } from '../core/auth.ts'
import { requireTaskOwned } from '../core/ops.ts'
import { CALLBACK_TEST_TOKEN_HEADER } from '../shared/callback-test.ts'
import { writeJson } from './http-util.ts'

export interface CallbackTestEntry {
  task_id: string
  biz_id: string
  status: string
  result: unknown
  received_at: string
  raw_body: unknown
}

export const callbackTestStore = new Map<string, CallbackTestEntry>()
const CALLBACK_TEST_TTL_MS = 30 * 60 * 1000 // 30 分钟自动清理

/**
 * 回调测试接收端点：**仅本插件的调度器可写**。
 *
 * 该端点曾经免签名——任何能连到端口的人都能注入伪造的“回调已到达”，
 * 页面会把它当成真实投递展示（复审 F2）。现在要求携带每次激活随机生成的
 * 内部令牌；令牌从不暴露给客户端，故外部无法写入，而页面“回调追踪”照常工作
 * （投递始终由调度器完成，见 scheduler.postJson）。
 */
export function handleCallbackTestReceive(
  runtime: BridgeRuntime,
  headers: IncomingMessage['headers'],
  body: unknown,
  res: ServerResponse,
): void {
  const token = headers[CALLBACK_TEST_TOKEN_HEADER]
  if (typeof token !== 'string' || token !== runtime.callbackTestToken) {
    runtime.fileLogger.warn('callback-test', 'rejected write to callback test receiver: missing/invalid internal token')
    writeJson(res, 403, {
      error: {
        code: 'FORBIDDEN',
        message: 'callback test receiver only accepts deliveries from the bridge scheduler',
        details: {},
      },
    })
    return
  }
  const entry = body as Record<string, unknown>
  const taskId = typeof entry.task_id === 'string' ? entry.task_id : 'unknown'
  const now = new Date().toISOString()
  callbackTestStore.set(taskId, {
    task_id: taskId,
    biz_id: typeof entry.biz_id === 'string' ? entry.biz_id : '',
    status: typeof entry.status === 'string' ? entry.status : 'unknown',
    result: entry.result ?? null,
    received_at: now,
    raw_body: body,
  })
  const cutoff = Date.now() - CALLBACK_TEST_TTL_MS
  for (const [id, e] of callbackTestStore) {
    if (new Date(e.received_at).getTime() < cutoff) callbackTestStore.delete(id)
  }
  writeJson(res, 200, { ok: true, task_id: taskId, received_at: now })
}

/**
 * 回调测试状态查询：仅 `admin` 或**该任务所属 client** 可查（复审 F1）。
 * 归属判定复用 `requireTaskOwned`：admin 放行、非属主 403、任务不存在 404。
 */
export function handleCallbackTestStatus(
  runtime: BridgeRuntime,
  taskId: string,
  caller: Caller,
  res: ServerResponse,
): void {
  requireTaskOwned(runtime.db, taskId, caller)
  const entry = callbackTestStore.get(taskId)
  if (entry === undefined) {
    writeJson(res, 200, { task_id: taskId, received: false })
    return
  }
  writeJson(res, 200, { task_id: taskId, received: true, ...entry })
}
