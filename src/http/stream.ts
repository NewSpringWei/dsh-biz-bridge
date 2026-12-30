/**
 * 流式响应任务执行（§3.1 / §6.4.1）。
 *
 * 流程：验签/校验 → createTask(received) → openAgent → markProcessing →
 * SSE start → followup + whenIdle（期间 session/event 经 hub 转 SSE chunk）
 * → 归约结局 → 输出校验闸门（不通过则修复轮）→ 落库 → SSE done/error。
 *
 * 断连即取消（§3.1）：res 'close' 且未收尾 → db 置 cancelled +
 * hub.cancel(agent.cancel)，agent 中止后按 cancelled 收尾，不写回调。
 *
 * 入库后失败兜底（§3.1/§9）：openAgent 抛 SessionBusy → cancelled（409）；
 * 其余执行性错误 → failed（500）；均以终态落库 + task_logs + 响应携带 task_id。
 */

import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { BizError, SessionBusyError } from '../shared/errors.ts'
import { beginSse, endSse, sendError, sseData, ssePing, writeJson } from './http-util.ts'
import type { BridgeRuntime } from '../shared/runtime.ts'
import type { Caller } from '../core/auth.ts'
import { nowIso } from '../core/db.ts'
import {
  composeUserContent, discardInbound, downloadInbound, recordInbound, registerArtifacts, snapshotBeforeRun,
} from '../core/attachment-flow.ts'
import { toAttachmentEntry } from '../core/attachments.ts'
import { validateSubmitInput, type ValidatedSubmit } from '../core/submission.ts'
import { buildRepairMessage, evaluateOutputGate } from '../core/output-gate.ts'
import { observeCompletedOutput } from '../core/output-content-guard.ts'
import { mergeUsage } from '../core/usage.ts'
import { internalSessionId } from '../shared/session-id.ts'
import { recordUsageTokens } from '../biz/quota.ts'
import type { AttachmentEntry, RunOutcome, TaskAttachmentRow, TaskRow } from '../shared/types.ts'

const SSE_KEEPALIVE_MS = 15_000

/** 执行前失败以终态落库（§3.1 入库后失败兜底）。 */
function finalizePreExecutionFailure(
  runtime: BridgeRuntime,
  row: TaskRow,
  kind: 'cancelled' | 'failed',
  message: string,
): void {
  const now = nowIso()
  if (kind === 'cancelled') {
    runtime.db.cancelTask(row.id, message, now, ['processing', 'received'])
    runtime.db.addLog(row.id, 'cancelled', message, { reason: 'pre-execution' }, now)
    runtime.logger.info(`stream task ${row.id} cancelled before execution: ${message}`)
  } else {
    runtime.db.failTask(row.id, message, now)
    runtime.db.addLog(row.id, 'failed', message, { reason: 'pre-execution' }, now)
    runtime.logger.warn(`stream task ${row.id} failed before execution: ${message}`)
  }
}

/** handleStreamSubmit 的可选参数（用量归属等）。 */
export interface StreamSubmitOptions {
  /**
   * 用量归属的能力 ID：能力对话 = 能力 ID；一代平台 API（RSA 流式）与管理台
   * 接入测试 = 0。调用次数在任务入库后即记，token 在任务完成时按模型 usage 记。
   */
  capabilityId?: number
}

/**
 * 流式响应主处理器（已验签 + body 解析完成）。
 * 成功 → SSE；SSE 前置失败 → 统一 JSON 错误（携带 task_id）。
 */
export async function handleStreamSubmit(
  runtime: BridgeRuntime,
  caller: Caller,
  body: Record<string, unknown>,
  res: ServerResponse,
  options: StreamSubmitOptions = {},
): Promise<void> {
  // 1. 校验 + 会话串行占位（§5.8）
  //    占位必须是**同步 check-and-set**：此前是"先预检、后在 runTurn 里标记 active"，
  //    两个并发同会话请求都能通过预检，第二个随后在 openAgent 撞上 DSH 的
  //    "already owned by an active write handle" 而落 500（且白插一条任务）。
  //    改为原子占位后，并发同会话稳定返回 409 SESSION_BUSY 且不入库。
  const input = validateSubmitInput(caller, 'stream', body, {
    enabled: runtime.config.attachments.enabled,
    maxItems: runtime.config.attachments.maxItems,
    allowedHosts: runtime.config.attachments.allowedHosts,
    denyInternalHosts: runtime.config.attachments.denyInternalHosts,
    allowInternalCallbackHosts: runtime.config.attachments.allowInternalCallbackHosts,
  })
  const sid = internalSessionId(input.clientId, input.sessionId, 'stream')
  if (!runtime.hub.reserve(sid)) {
    const busy = `session "${sid}" already has a running task`
    runtime.fileLogger.warn('stream', `session busy: ${busy}`, { sessionId: sid })
    sendError(res, new SessionBusyError(busy))
    return
  }
  try {
    await runStreamTask(runtime, input, sid, res, options)
  } finally {
    runtime.hub.release(sid)
  }
}

/** 占位成功后的执行主体（§3.1 步骤 2–7）。调用方负责 reserve/release。 */
async function runStreamTask(
  runtime: BridgeRuntime,
  input: ValidatedSubmit,
  sid: string,
  res: ServerResponse,
  options: StreamSubmitOptions,
): Promise<void> {
  const { db } = runtime
  // 2. 入库 received + 日志
  const now = nowIso()
  const taskId = randomUUID()
  // 2a. 入站附件：提交时即拉取落盘（§6.4.4）。失败则任务不入库，直接按统一错误返回。
  const prepared = await downloadInbound(runtime, {
    clientId: input.clientId,
    taskId,
    requests: input.attachmentRequests,
  })
  // 附件由 file 块随消息交付（DSH 投影为句柄文本），提示词不再描述附件位置。
  const runPrompt = input.prompt
  const row = db.createTask({
    id: taskId,
    clientId: input.clientId,
    bizId: input.bizId,
    replaySeq: 0,
    sessionId: sid,
    prompt: input.prompt,
    type: 'stream',
    params: input.params,
    priority: 0,
    scheduledAt: now,
    now,
  })
  // 2a. 用量计量：任务入库即记 1 次调用（token 待完成时回填）；平台 API 的能力维度记为 0。
  const capabilityId = options.capabilityId ?? 0
  runtime.quotaMeter.record(input.clientId, capabilityId, { calls: 1 }, new Date(now))
  let inbound: TaskAttachmentRow[]
  try {
    inbound = recordInbound(runtime, { clientId: input.clientId, taskId, prepared })
  } catch (error: unknown) {
    // 登记失败：账本无记录 → 已落盘文件不会被清理，就地回收避免孤儿文件（F9）
    await discardInbound(runtime, { clientId: input.clientId, taskId })
    throw error
  }
  if (inbound.length > 0) {
    db.addLog(taskId, 'attachments', `入站附件 ${inbound.length} 个已就绪`, {
      attachments: inbound.map(toAttachmentEntry),
    }, now)
  }
  db.addLog(taskId, 'received', '流式任务已接收', { biz_id: input.bizId, session_id: sid }, now)
  runtime.fileLogger.info('stream', `task ${taskId} created`, { bizId: input.bizId, sessionId: sid, clientId: input.clientId })

  // 2b. 出站产物基线 + 内容块组装（含附件准入）；失败按"入库后失败兜底"落终态。
  let content
  let artifactBaseline
  try {
    artifactBaseline = await snapshotBeforeRun(runtime, sid)
    content = await composeUserContent(runtime, {
      taskId,
      clientId: input.clientId,
      prompt: runPrompt,
    })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    finalizePreExecutionFailure(runtime, row, 'failed', `附件准备失败：${message}`)
    sendError(res, error)
    return
  }

  // 3. openAgent（§5.2.1）；失败按“入库后失败兜底”落终态
  let agent
  try {
    agent = await runtime.pool.openAgent(sid, input.agentOverrides)
    runtime.fileLogger.info('stream', `task ${taskId} agent opened`, { sessionId: sid })
  } catch (error: unknown) {
    if (error instanceof SessionBusyError) {
      finalizePreExecutionFailure(runtime, row, 'cancelled', `会话忙，任务放弃：${error.message}`)
      sendError(res, error)
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    finalizePreExecutionFailure(runtime, row, 'failed', `打开会话失败：${message}`)
    if (error instanceof BizError) {
      sendError(res, error)
    } else {
      writeJson(res, 500, {
        error: { code: 'INTERNAL', message: `openAgent 失败：${message}`, details: { task_id: taskId } },
      })
    }
    return
  }

  // 4. received → processing（SSE 转发前置，§3.1）；期间被取消则不再开始
  const progressed = db.markProcessing(taskId, nowIso())
  if (!progressed) {
    writeJson(res, 400, {
      error: { code: 'INVALID_REQUEST', message: '任务在开始前已被取消', details: { task_id: taskId } },
    })
    return
  }
  db.addLog(taskId, 'processing', '开始执行（会话决策：复用/resume/create）', {}, nowIso())

  // 5. SSE 通道（断连即取消）
  beginSse(res)
  runtime.fileLogger.info('stream', `task ${taskId} SSE started`)
  let settled = false
  let clientGone = false
  let keepalive: ReturnType<typeof setInterval> | undefined

  const stop = (): void => {
    if (keepalive !== undefined) {
      clearInterval(keepalive)
      keepalive = undefined
    }
    endSse(res)
  }
  res.on('close', () => {
    clientGone = true
    if (settled) return
    const message = '客户端断开连接，任务已取消'
    const cancelled = db.cancelTask(taskId, message, nowIso(), ['processing'])
    if (cancelled > 0) db.addLog(taskId, 'cancelled', message, { reason: 'disconnect' })
    runtime.hub.cancel(sid, 'client disconnected')
    runtime.logger.info(`stream task ${taskId} cancelled on client disconnect`)
  })

  sseData(res, { event: 'start', task_id: taskId, attachments: inbound.map(toAttachmentEntry) })
  keepalive = setInterval(() => ssePing(res), SSE_KEEPALIVE_MS)
  keepalive.unref?.() // 不让 keepalive 独自撑住事件循环（复审 F4）

  runtime.outputRegistry.begin(sid, taskId)
  let outcome: RunOutcome = { kind: 'failed', result: '', message: '任务未执行' }
  let usage: Record<string, unknown> | null = null
  let attempt = 0
  try {
    // 6. 驱动 turn：session/event → SSE chunk 实时转发；每 assistant/message 落一条日志
    outcome = await runtime.hub.runTurn({
      sessionId: sid,
      taskId,
      content,
      agent,
      messageFactory: runtime.messageFactory,
      onTextDelta: (text: string) => {
        sseData(res, { event: 'chunk', content: text })
      },
      onReasoningDelta: (text: string) => {
        sseData(res, { event: 'reasoning', content: text })
      },
      onAssistantMessage: (turn: number, text: string, messageUsage: Record<string, unknown> | null) => {
        db.addLog(taskId, 'chunk', text, { turn, usage: messageUsage ?? undefined })
      },
    })
    usage = outcome.usage ?? null

    // 6a. 输出校验闸门（§5.2）：语法兜底 + 工具自校验记录 + 同一文本；
    //     不通过则追加修复消息重开一轮，硬约束无轮数/时长上限，仅外部取消终止。
    while (true) {
      settled = true
      if (outcome.kind !== 'completed') break
      const decision = evaluateOutputGate(outcome.result, runtime.outputRegistry.records(sid))
      if (decision.ok) break
      if (clientGone) {
        outcome = { kind: 'cancelled', result: '', message: '客户端断开连接，任务已取消' }
        break
      }
      attempt += 1
      sseData(res, { event: 'repair', attempt, reason: decision.reason, errors: decision.errors })
      db.addLog(taskId, 'repair', `输出未通过校验：${decision.reason}`, {
        attempt,
        reason: decision.reason,
        errors: decision.errors,
      })
      runtime.fileLogger.info('stream', `task ${taskId} output repair #${attempt}: ${decision.reason}`)
      settled = false
      const repaired = await runtime.hub.runTurn({
        sessionId: sid,
        taskId,
        content: [{ type: 'text', text: buildRepairMessage(decision) }],
        agent,
        messageFactory: runtime.messageFactory,
        onAssistantMessage: (turn: number, text: string, messageUsage: Record<string, unknown> | null) => {
          db.addLog(taskId, 'chunk', text, { turn, usage: messageUsage ?? undefined, repair: attempt })
        },
      })
      usage = mergeUsage(usage, repaired.usage ?? null)
      outcome = { ...repaired, usage }
    }
  runtime.outputRegistry.end(sid)

    // 7. 按结局落库（终态由 SQL WHERE status 守卫，不覆盖并发取消）+ SSE 终帧
    const endTime = nowIso()
    if (outcome.kind === 'completed') {
      // 窄规则观察（默认只记日志、不改回复）：本系统路径 / 安装目录段 / PEM 私钥块。
      observeCompletedOutput(runtime, {
        taskId, clientId: input.clientId, capabilityId, channel: 'stream',
      }, outcome.result)
      // 7a. 出站产物登记（§6.4.5）：快照差异 → 账本 → done 帧清单；登记失败不影响任务完成
      let artifacts: AttachmentEntry[] = []
      try {
        artifacts = await registerArtifacts(runtime, {
          taskId,
          clientId: input.clientId,
          sessionId: sid,
          before: artifactBaseline,
        })
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error)
        runtime.fileLogger.error('attachments', `task ${taskId}: artifact registration failed`, { error: detail })
        db.addLog(taskId, 'attachments', `产物登记失败：${detail}`, {}, endTime)
      }
      db.completeTask(taskId, { result: outcome.result, usage, isCallback: false, now: endTime })
      db.addLog(taskId, 'completed', '任务完成', { usage: outcome.usage ?? undefined }, endTime)
      runtime.fileLogger.info('stream', `task ${taskId} completed`, { usage: outcome.usage ?? undefined })
      // 完成时按模型 usage 回填 token 计量（没有 usage 时不产生空行）。
      const usageRow = recordUsageTokens(runtime.quotaMeter, input.clientId, capabilityId, outcome.usage)
      if (usageRow !== null) {
        runtime.fileLogger.info('stream', `task ${taskId} token usage recorded`, {
          clientId: input.clientId,
          capabilityId,
          tokens: usageRow.tokens,
        })
      }
      if (!clientGone) {
        sseData(res, { event: 'done', task_id: taskId, usage, attachments: artifacts, result: outcome.result })
      }
    } else if (outcome.kind === 'failed') {
      db.failTask(taskId, outcome.message, endTime)
      db.addLog(taskId, 'failed', outcome.message, { reason: outcome.reason }, endTime)
      runtime.fileLogger.error('stream', `task ${taskId} failed: ${outcome.message}`)
      if (!clientGone) {
        sseData(res, { event: 'error', task_id: taskId, reason: outcome.reason ?? { kind: 'error', message: outcome.message } })
      }
    } else {
      db.cancelTask(taskId, outcome.message, endTime, ['processing'])
      db.addLog(taskId, 'cancelled', outcome.message, {}, endTime)
      runtime.fileLogger.info('stream', `task ${taskId} cancelled: ${outcome.message}`)
      if (!clientGone) {
        sseData(res, { event: 'error', task_id: taskId, reason: { kind: 'aborted', message: outcome.message } })
      }
    }
  } finally {
    // 正常收尾与落库抛错都要停表并结束 SSE；否则 keepalive 会泄漏、
    // 连接既不收尾也不报错（复审 F3/F4 同源）。
    runtime.outputRegistry.end(sid)
    stop()
  }
}
