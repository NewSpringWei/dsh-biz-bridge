/**
 * validate_structured_output 工具：把校验核心暴露给 agent，并留下 strict 证据。
 *
 * 工具在 agent loop 内被调用：模型先把打算返回的完整文本传进来，拿到 ok/errors；
 * 不通过就自己改、再调，直到通过后才输出最终结果。执行门禁（output-gate.ts）在
 * turn 结束后仍会独立复检，并核对 sha256 是否与最终文本一致。
 */

import { validateStructuredOutput, type OutputValidationError } from './output-validation.ts'
import type { OutputValidationRegistry } from './output-registry.ts'

export const OUTPUT_TOOL_NAME = 'validate_structured_output'

export const OUTPUT_TOOL_DESCRIPTION = [
  'Validate the exact final-answer text you intend to return against this bridge JSON output protocol',
  '(a single JSON object with top-level thinking/reply/data). Pass the raw text, not an object.',
  'Returns {ok, errors}; errors carry line/column when available.',
  'You MUST call this tool with your final text before returning it, and it MUST return ok=true.',
  'If it fails, fix the text and call it again. The bridge checks this call and re-validates the text;',
  'unvalidated or mismatched answers are rejected.',
].join(' ')

/** 工具定义（parameters/output schema 必需；具体注册面由宿主 tools 服务提供）。 */
export const OUTPUT_TOOL_DEFINITION = {
  name: OUTPUT_TOOL_NAME,
  description: OUTPUT_TOOL_DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      content: {
        type: 'string',
        description: 'The exact final-answer text to validate (raw JSON text, not a parsed object).',
      },
    },
    required: ['content'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        errors: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              line: { type: 'number' },
              column: { type: 'number' },
              path: { type: 'string' },
            },
            required: ['code', 'message'],
          },
        },
      },
      required: ['ok', 'errors'],
    },
    render(_args: unknown, value: unknown) {
      const result = value as OutputToolResult | undefined
      if (result?.ok === true) return [{ type: 'text', text: 'ok=true：结构化输出校验通过。' }]
      const errors = Array.isArray(result?.errors) ? result.errors : []
      const lines = errors.slice(0, 5).map((item) => {
        const where = item.line === undefined ? '' : ` @${item.line}:${item.column ?? 0}`
        return `${item.code}${where}: ${item.message}`
      })
      return [{ type: 'text', text: lines.length > 0 ? `ok=false：${lines.join('；')}` : 'ok=false：结构化输出校验未通过。' }]
    },
  },
}

/** 工具执行上下文里只用到 agent.session.id（与 DSH Agent 结构面一致）。 */
export interface OutputToolExecutionLike {
  agent?: { session?: { id?: unknown } }
}

export interface OutputToolResult {
  ok: boolean
  errors: OutputValidationError[]
}

/**
 * 创建工具 handler。
 * @param registry - 会话级证据表；有活动任务时记录 sha256 与结果。
 */
export function createOutputToolHandler(
  registry: OutputValidationRegistry,
): (args: { content?: unknown } | undefined, exec?: OutputToolExecutionLike) => Promise<OutputToolResult> {
  return async (args, exec) => {
    const raw = args?.content
    const content = typeof raw === 'string' ? raw : ''
    const result: OutputToolResult = typeof raw === 'string'
      ? validateStructuredOutput(content)
      : { ok: false, errors: [{ code: 'NOT_OBJECT', message: 'content must be a string' }] }
    const sessionId = exec?.agent?.session?.id
    if (typeof sessionId === 'string' && sessionId !== '') {
      registry.record(sessionId, content, result.ok)
    }
    return { ok: result.ok, errors: result.errors }
  }
}
