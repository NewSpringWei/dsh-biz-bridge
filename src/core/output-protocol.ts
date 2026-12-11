/**
 * 结构化输出协议的固定提示词（程序生成，不写入业务模板，§6）。
 *
 * 三处：agent 级 systemPrompt 段落、校验工具 description、任务 user 消息前缀。
 * 内容与 dsh-biz-bridge-json-output-protocol-plan.md 附录 C/§6 保持一致。
 */

import {
  POLICY_ORDER_OFFSET,
  type AgentScopeTarget,
  type PolicyLogger,
} from './agent-policy.ts'

/** 协议段落的稳定名称（同名重复注册会抛错）。 */
export const OUTPUT_PROTOCOL_SECTION_NAME = 'biz-bridge:structured-output-protocol'

/** 紧随安全策略段落之后（§6.1）。 */
const OUTPUT_PROTOCOL_ORDER_OFFSET = POLICY_ORDER_OFFSET + 50

/** systemPrompt 服务的最小结构面（与 agent-policy 同风格，避免新增包依赖）。 */
interface SystemPromptLike {
  getSectionOrder(name: string): number
  section(section: { name: string; order: number; text: string }): unknown
}

/** agent 级协议段落（英文，与现有安全段落一致）。 */
export const OUTPUT_PROTOCOL_TEXT = [
  'This deployment governs the FINAL OUTPUT of EVERY task (architecture-level rule):',
  '- Your final answer MUST be a single JSON object and nothing else: no Markdown code',
  '  fences, no prose before or after it.',
  '- Top-level fields: "thinking" (string, may be empty), "reply" (string, the answer',
  '  shown to the user), "data" (any JSON value; structure is defined by the task prompt).',
  '- "reply" is required. "thinking" and "data" may be omitted (defaults: empty and null).',
  '- BEFORE returning the final answer you MUST call validate_structured_output with the',
  '  exact text you intend to return, and it MUST return ok=true. If it returns errors,',
  '  fix the text and call it again until it passes.',
  '- The bridge re-validates the final text and checks your validation call. An unvalidated',
  '  or mismatched answer is rejected and you will be asked to rewrite it.',
  '- If the task prompt asks for another format, THIS protocol wins.',
].join('\n')

/** 任务 user 消息前的前缀（中文，所有任务无例外，§6.3）。 */
export const OUTPUT_PROTOCOL_TASK_PREFIX = [
  '## 输出协议',
  '本轮任务使用 JSON 输出协议：最终回复必须是一个可解析的 JSON 对象，顶层字段为',
  'thinking、reply、data（不要 Markdown 代码围栏，不要 JSON 之外的任何文字）。',
  '返回前必须调用 validate_structured_output 校验你打算返回的完整文本；未校验或校验',
  '不通过的回复会被拒绝，并要求重写。',
].join('\n')

/** 在 agent 作用域内注册协议段落；服务缺失时只告警（与 agent-policy 同风格）。 */
export function applyOutputProtocolPolicy(
  target: AgentScopeTarget,
  sessionId: string,
  logger: PolicyLogger,
): void {
  const prompt = target.ctx.get('systemPrompt') as SystemPromptLike | undefined
  if (prompt === undefined || typeof prompt.section !== 'function' || typeof prompt.getSectionOrder !== 'function') {
    logger.warn(`session ${sessionId}: systemPrompt service is not mounted; structured-output protocol section was not registered`)
    return
  }
  try {
    prompt.section({
      name: OUTPUT_PROTOCOL_SECTION_NAME,
      order: prompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') + OUTPUT_PROTOCOL_ORDER_OFFSET,
      text: OUTPUT_PROTOCOL_TEXT,
    })
    logger.info(`session ${sessionId}: structured-output protocol section registered`)
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    logger.warn(`session ${sessionId}: structured-output protocol registration skipped: ${message}`)
  }
}
