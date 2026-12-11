/**
 * 最终输出校验闸门（§5.2）：语法兜底 + 自校验记录 + 同一文本。
 *
 * 流式与回调两路共用同一判定；修复轮无限循环由调用方实现（硬约束，不设轮数/时长）。
 */

import { hashContent, type OutputCallRecord } from './output-registry.ts'
import {
  validateStructuredOutput,
  type JsonOutput,
  type OutputValidationError,
} from './output-validation.ts'

export type OutputGateReason = 'invalid' | 'not_validated' | 'mismatch'

export interface OutputGateDecision {
  ok: boolean
  /** 被校验的最终文本原文（修复消息与日志都只看摘要，不落原文）。 */
  raw: string
  value?: JsonOutput
  reason?: OutputGateReason
  errors: OutputValidationError[]
}

/**
 * 判定 completed 结局能否放行：
 * 1. validateStructuredOutput 必须通过（独立于工具记录的兜底）；
 * 2. 本任务内必须至少有一条 ok:true 的工具记录；
 * 3. 最近一条 ok:true 的 hash 必须等于最终文本的 sha256。
 */
export function evaluateOutputGate(
  raw: string,
  records: readonly OutputCallRecord[],
): OutputGateDecision {
  const validation = validateStructuredOutput(raw)
  if (!validation.ok || validation.value === undefined) {
    return { ok: false, raw, reason: 'invalid', errors: validation.errors }
  }
  let okCall: OutputCallRecord | undefined
  for (let index = records.length - 1; index >= 0; index -= 1) {
    if (records[index].ok) {
      okCall = records[index]
      break
    }
  }
  if (okCall === undefined) {
    return { ok: false, raw, reason: 'not_validated', errors: [] }
  }
  if (okCall.hash !== hashContent(raw)) {
    return { ok: false, raw, reason: 'mismatch', errors: [] }
  }
  return { ok: true, raw, value: validation.value, errors: [] }
}

const REPAIR_NOT_VALIDATED = '你还没有用 validate_structured_output 校验最终回复。请先调用该工具，传入你打算返回的完整 JSON 文本；只有校验返回 ok=true 后，才能输出最终结果。'

const REPAIR_MISMATCH = '你校验的文本与最终返回的文本不一致。请用最终要返回的完整 JSON 文本重新调用 validate_structured_output，通过后再输出结果。'

const REPAIR_INVALID = '你上一条回复不是合法的 JSON，无法被系统接受。错误如下：\n{{errors}}\n\n请修正后重新调用 validate_structured_output，通过后再输出最终结果。只输出一个 JSON 对象，只包含 thinking、reply、data 三个顶层字段；不要输出 Markdown 代码围栏、解释或任何 JSON 之外的文字。'

/** 错误摘要：最多 limit 条，只含错误类别与位置，不含模型原文。 */
export function formatRepairErrors(
  errors: readonly OutputValidationError[],
  limit = 5,
): string[] {
  return errors.slice(0, limit).map((error) => {
    const position = error.line === undefined
      ? ''
      : `（第 ${error.line} 行${error.column === undefined ? '' : `第 ${error.column} 列`}）`
    return `- ${error.message}${position}`
  })
}

/** 修复消息固定模板（计划附录 C），只含错误摘要，不含模型原文。 */
export function buildRepairMessage(decision: OutputGateDecision): string {
  if (decision.reason === 'not_validated') return REPAIR_NOT_VALIDATED
  if (decision.reason === 'mismatch') return REPAIR_MISMATCH
  const lines = formatRepairErrors(decision.errors)
  const errors = lines.length > 0
    ? lines.join('\n')
    : '- 无法定位具体错误，请检查 JSON 语法与顶层字段。'
  return REPAIR_INVALID.replace('{{errors}}', errors)
}
