/**
 * 运行区动作（管理台）：任务查询与操作、运行统计、会话消息查询。
 *
 * 设计：管理台走 cookie 会话，这里统一构造 admin caller，**复用 `src/core/ops.ts`
 * 既有的 op**（它们本身已有 admin 分支）——不新增 SQL，也不复制权限规则；
 * 与 RSA 业务路由共用同一套实现，避免两条链路行为漂移。
 */

import { nowIso } from '../core/db.ts'
import type { Caller } from '../core/auth.ts'
import {
  cancelOp,
  detailOp,
  listOp,
  logsOp,
  priorityOp,
  redeliverOp,
  replayOp,
  sessionMessagesOp,
  statsOp,
} from '../core/ops.ts'
import { InvalidRequestError, NotImplementedError, NotFoundError } from '../shared/errors.ts'
import type { BridgeRuntime } from '../shared/runtime.ts'

/** 管理台动作使用的调用者：跨 client 可见、可查会话消息。 */
export const ADMIN_CALLER: Caller = { clientId: 'admin', scope: ['admin'] }

/**
 * 取消任务。`cancelOp` 只改库；处理中任务还要通知 hub 中止 live agent，
 * 这段与 RSA 路由（`http-api.ts` 的 `/tasks/<id>/cancel`）共用，防止两处逻辑漂移。
 */
export function cancelTask(
  runtime: BridgeRuntime,
  taskId: string,
  caller: Caller,
): ReturnType<typeof cancelOp> {
  const task = runtime.db.getTask(taskId)
  if (task === undefined) throw new NotFoundError(`task "${taskId}" not found`)
  const result = cancelOp(runtime.db, taskId, caller)
  if (result.needAgentCancel) {
    const cancelled = runtime.hub.cancel(task.session_id, `caller cancelled task ${taskId}`)
    runtime.db.addLog(
      taskId,
      'cancelled',
      `调用方取消：中止 live agent（${cancelled ? '已通知' : '无活动 turn'}）`,
      {},
      nowIso(),
    )
    if (!cancelled) {
      // 处理中但 run 尚未注册（认领窗口）——由调度器执行前的状态复核兜底
      runtime.logger.warn(`cancel task ${taskId}: no active turn found; scheduler re-check guards execution`)
    }
  }
  return result
}

function requireTaskId(body: Record<string, unknown>): string {
  const raw = body.taskId ?? body.task_id
  if (typeof raw !== 'string' || raw === '') throw new InvalidRequestError('taskId is required')
  return raw
}

/** `/admin/tasks`：list / detail / logs / cancel / replay / redeliver / priority。 */
export function handleTaskAction(runtime: BridgeRuntime, body: Record<string, unknown>): unknown {
  const action = typeof body.action === 'string' ? body.action : ''
  if (action === 'list') {
    return listOp(runtime.db, ADMIN_CALLER, body)
  }
  switch (action) {
    case 'detail':
    case 'logs':
    case 'cancel':
    case 'replay':
    case 'redeliver':
    case 'priority': {
      const taskId = requireTaskId(body)
      if (action === 'detail') return detailOp(runtime.db, taskId, ADMIN_CALLER)
      if (action === 'logs') return logsOp(runtime.db, taskId, ADMIN_CALLER, body)
      if (action === 'cancel') return cancelTask(runtime, taskId, ADMIN_CALLER)
      if (action === 'replay') return replayOp(runtime.db, taskId, ADMIN_CALLER)
      if (action === 'redeliver') return redeliverOp(runtime.db, taskId, ADMIN_CALLER)
      return priorityOp(runtime.db, taskId, ADMIN_CALLER, body.priority)
    }
    default:
      throw new InvalidRequestError(`unknown task action "${action}"`)
  }
}

/** `/admin/stats`：运行统计（任务量/成功率/队列/回调）。 */
export function handleStatsAction(runtime: BridgeRuntime): unknown {
  return statsOp(runtime.db, ADMIN_CALLER)
}

/**
 * `/admin/session-msgs`：按任务或 session_id 投影对话消息。
 *
 * 优先用 `taskId`：对外接口里的 `session_id` 是**剥离前缀后的业务 id**
 * （`externalSessionId`），DSH 侧的会话 id 是内部的 `clientId:type:sessionId`，
 * 直接用业务 id 查会查不到。管理面从任务行拿内部 id 最可靠。
 */
export async function handleSessionMessagesAction(
  runtime: BridgeRuntime,
  body: Record<string, unknown>,
): Promise<unknown> {
  const taskRaw = body.taskId ?? body.task_id
  let sessionId: string
  if (typeof taskRaw === 'string' && taskRaw !== '') {
    const task = runtime.db.getTask(taskRaw)
    if (task === undefined) throw new NotFoundError(`task "${taskRaw}" not found`)
    sessionId = task.session_id
  } else {
    const raw = body.sessionId ?? body.session_id
    if (typeof raw !== 'string' || raw === '') {
      throw new InvalidRequestError('taskId or sessionId is required')
    }
    sessionId = raw
  }
  if (runtime.sessionQuery === undefined) {
    throw new NotImplementedError('sessionQuery service is not available')
  }
  return sessionMessagesOp(runtime.sessionQuery, sessionId, ADMIN_CALLER, body)
}
