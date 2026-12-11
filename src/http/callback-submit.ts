/**
 * 回调任务入队（§3.2 / §6.4.2）：立即返回 task_id + queued。
 *
 * 入站附件在入队前完成拉取落盘（§6.4.4）：业务方给的 URI 常为预签名地址，
 * 拖到调度器执行时可能已过期；此处失败则任务不入库，调用方拿到同步错误。
 *
 * 从 `http-api.ts` 抽出，供业务路由与管理台「接入测试」共用同一份入队实现。
 */

import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import type { BridgeRuntime } from '../shared/runtime.ts'
import type { Caller } from '../core/auth.ts'
import type { TaskAttachmentRow } from '../shared/types.ts'
import { validateSubmitInput } from '../core/submission.ts'
import { internalSessionId } from '../shared/session-id.ts'
import { nowIso } from '../core/db.ts'
import { discardInbound, downloadInbound, recordInbound } from '../core/attachment-flow.ts'
import { toAttachmentEntry } from '../core/attachments.ts'
import { writeJson } from './http-util.ts'

/**
 * 回调响应入队：校验 → 入站附件落盘 → 建任务 → 记日志 → 回 task_id。
 * 调用方拿到的 200 表示**已入队**，真正执行由调度器接手。
 */
export async function enqueueCallback(
  runtime: BridgeRuntime,
  caller: Caller,
  body: Record<string, unknown>,
  res: ServerResponse,
): Promise<void> {
  const input = validateSubmitInput(caller, 'callback', body, {
    enabled: runtime.config.attachments.enabled,
    maxItems: runtime.config.attachments.maxItems,
    allowedHosts: runtime.config.attachments.allowedHosts,
    denyInternalHosts: runtime.config.attachments.denyInternalHosts,
    allowInternalCallbackHosts: runtime.config.attachments.allowInternalCallbackHosts,
  })
  const sid = internalSessionId(input.clientId, input.sessionId, 'cb')
  const now = nowIso()
  const taskId = randomUUID()
  const prepared = await downloadInbound(runtime, {
    clientId: input.clientId,
    taskId,
    requests: input.attachmentRequests,
  })
  // 附件由 file 块随消息交付（DSH 投影为句柄文本），提示词不再描述附件位置。
  const runPrompt = input.prompt
  runtime.db.createTask({
    id: taskId,
    clientId: input.clientId,
    bizId: input.bizId,
    replaySeq: 0,
    sessionId: sid,
    prompt: runPrompt,
    type: 'callback',
    params: input.params,
    callbackUrl: input.callbackUrl,
    priority: input.priority ?? 0,
    scheduledAt: now,
    now,
  })
  let inbound: TaskAttachmentRow[]
  try {
    inbound = recordInbound(runtime, { clientId: input.clientId, taskId, prepared })
  } catch (error: unknown) {
    // 登记失败：账本无记录 → 已落盘文件不会被清理，就地回收避免孤儿文件（F9）
    await discardInbound(runtime, { clientId: input.clientId, taskId })
    throw error
  }
  if (inbound.length > 0) {
    runtime.db.addLog(taskId, 'attachments', `入站附件 ${inbound.length} 个已就绪`, {
      attachments: inbound.map(toAttachmentEntry),
    }, now)
  }
  // 用量计量：入队即记 1 次平台调用（token 待调度器执行完成时回填）。
  runtime.quotaMeter.record(input.clientId, 0, { calls: 1 }, new Date(now))
  runtime.db.addLog(taskId, 'received', '回调任务已入队', { biz_id: input.bizId, session_id: sid }, now)
  writeJson(res, 200, {
    task_id: taskId,
    status: 'queued',
    message: '任务已入队，等待处理',
    ext: { attachments: inbound.map(toAttachmentEntry) },
  })
}
