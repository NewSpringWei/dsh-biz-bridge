/**
 * 结构化输出校验记录（strict 证据）—— 进程内、按会话、不落库。
 *
 * 职责：记录 agent 每次调用 validate_structured_output 的「内容指纹 + 是否通过」。
 * 执行门禁据此判断两件事：本任务是否真的自校验过；校验的是不是最终返回的那段文本。
 * 只存 sha256，不存原文（业务数据不扩散）。
 */

import { createHash } from 'node:crypto'

/** 内容指纹：sha256(UTF-8)，与工具、gate 共用。 */
export function hashContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/** 一次工具调用的证据。 */
export interface OutputCallRecord {
  hash: string
  ok: boolean
  at: number
}

interface SessionEntry {
  taskId: string
  records: OutputCallRecord[]
}

/**
 * 会话级的校验记录表。
 *
 * 生命周期由 gate 控制：任务开始 begin、任务结束 end（成功/失败/取消都要 end）。
 * 同一会话由 RunHub 串行化，不存在两个任务同时记录。
 */
export class OutputValidationRegistry {
  private readonly entries = new Map<string, SessionEntry>()

  begin(sessionId: string, taskId: string): void {
    this.entries.set(sessionId, { taskId, records: [] })
  }

  end(sessionId: string): void {
    this.entries.delete(sessionId)
  }

  /** 记录一次调用；会话没有活动任务时不记录并返回 false。 */
  record(sessionId: string, content: string, ok: boolean): boolean {
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return false
    entry.records.push({ hash: hashContent(content), ok, at: Date.now() })
    return true
  }

  /** 当前任务的全部记录（按调用顺序的副本）。 */
  records(sessionId: string): OutputCallRecord[] {
    const entry = this.entries.get(sessionId)
    return entry === undefined ? [] : entry.records.slice()
  }

  taskId(sessionId: string): string | undefined {
    return this.entries.get(sessionId)?.taskId
  }
}
