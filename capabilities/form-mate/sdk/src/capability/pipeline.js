/**
 * 能力的七个处理阶段（Pipes & Filters）。
 *
 * 每个阶段都有显式输入/输出，互不知道前后是谁：便于单测（注入 fake 端口）
 * 与替换（新能力只改需要改的阶段）。parse 阶段在 sections.js。
 * 依赖方向：本文件只依赖 shared/errors.js，不依赖 protocol/render。
 */

import { SdkError } from '../shared/errors.js'

/** sessionId 归一：业务系统提供的字符串，去空白；SDK 不生成、不兜底。 */
export function normalizeSessionId(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * ① intake：收集本次发送的输入与页面上下文。
 * - text/attachments 来自调用方（输入框与附件条）；
 * - payload 显式传入优先，否则调用页面钩子 getContext 现抓。
 * @returns {{ text: string, attachments: object[], payload: unknown, sessionId: string, bizId: string }}
 */
export function intake({ input = {}, hooks = {}, current = {}, maxAttachments = 20 }) {
  const text = typeof input.text === 'string' ? input.text.trim() : ''
  const attachments = Array.isArray(input.attachments) ? input.attachments.slice(0, maxAttachments) : []
  let payload = current.payload
  if (input.payload === undefined && typeof hooks.getContext === 'function') {
    try {
      const context = hooks.getContext()
      if (context !== undefined) payload = context
    } catch (error) {
      throw new SdkError('E_HOOK_FAILED', { detail: String(error?.message ?? error) })
    }
  }
  return {
    text,
    attachments,
    payload,
    sessionId: normalizeSessionId(current.sessionId),
    bizId: current.bizId,
  }
}

/**
 * ② assemble：组装能力语义请求，并校验业务系统必须提供的两个标识。
 * 缺任何一个都直接拒绝——静默兜底会掩盖业务系统校验缺失。
 */
export function assemble(draft) {
  if (!draft.bizId) throw new SdkError('E_NO_BIZ_ID')
  if (!draft.sessionId) throw new SdkError('E_NO_SESSION_ID')
  const request = { sessionId: draft.sessionId, bizId: draft.bizId }
  if (draft.payload !== undefined) request.payload = draft.payload
  if (draft.options && typeof draft.options === 'object') request.options = draft.options
  if (typeof draft.text === 'string' && draft.text !== '') request.text = draft.text
  if (Array.isArray(draft.attachments) && draft.attachments.length > 0) request.attachments = draft.attachments
  return request
}

/** ③ submit：交给 transport 发出；wire 细节（BFF/SSE）由协议适配器处理。 */
export function submit(transport, request, context) {
  return transport.sendChat(request, context)
}

/**
 * ④ receive：wire 事件归一为语义事件。
 * @returns {{ kind: 'start', taskId: string|null } | { kind: 'chunk', piece: string } | { kind: 'error', error: SdkError } | { kind: 'other' }}
 */
export function receive(name, data) {
  if (name === 'start') return { kind: 'start', taskId: data?.task_id ?? null }
  if (name === 'chunk') {
    const piece = typeof data?.content === 'string' ? data.content : ''
    return { kind: 'chunk', piece }
  }
  if (name === 'repair') {
    return {
      kind: 'repair',
      attempt: typeof data?.attempt === 'number' ? data.attempt : null,
      reason: typeof data?.reason === 'string' ? data.reason : null,
    }
  }
  if (name === 'done') {
    return { kind: 'done', result: typeof data?.result === 'string' ? data.result : null }
  }
  if (name === 'error') {
    const reason = data?.reason ?? {}
    const detail = reason.error ?? reason
    return {
      kind: 'error',
      error: new SdkError('E_STREAM_INCOMPLETE', {
        message: typeof detail?.message === 'string' ? detail.message : undefined,
        detail: detail?.code ?? reason.kind ?? 'stream error',
      }),
    }
  }
  return { kind: 'other' }
}

/** ⑤ present：把一段解析结果交给 view 显示（数据段不在此列）。 */
export function present(view, kind, piece) {
  if (!view) return
  if (kind === 'thinking') view.appendThinking(piece)
  else if (kind === 'reply') view.appendReply(piece)
}

/**
 * ⑦ apply：收尾后把结构化数据交给业务页面回填。
 * 只交出「【数据】」段：思考与自然语言回复留在对话框里，不参与页面解析。
 * 返回值约定：false = 未应用；string = 提示文案；{ note } = 提示文案；其它 = 已应用。
 */
export function apply(page, sections, taskId) {
  if (!page || typeof page.applyResult !== 'function') return undefined
  try {
    const result = page.applyResult(sections.payload, {
      taskId,
      thinking: sections.thinking,
      reply: sections.reply,
    })
    const note =
      typeof result === 'string'
        ? result
        : result === false
          ? '未应用到页面'
          : result && typeof result === 'object' && typeof result.note === 'string'
            ? result.note
            : '已应用到页面'
    return { ok: result !== false, note }
  } catch (error) {
    const message = `应用到页面失败：${error?.message ?? error}`
    return { ok: false, note: message, error: String(error?.message ?? error) }
  }
}
