/**
 * 日志/审计脱敏（P4 审计与对外错误共用口径）。
 *
 * - 内部会话 ID 形如 `<clientId>:<stream|cb>:<外部会话 id>`，上游错误信息可能把它
 *   原样带出；对外文本里替换为 `<session>`。
 * - `redactValue` 对对象/数组递归应用同一规则。
 * - 审计额外的敏感键遮蔽见 `src/biz/audit.ts`（`redactDetail`），不复用这里，
 *   因为那是审计表的写入策略。
 */

const INTERNAL_SESSION_RE = /[A-Za-z0-9_-]{1,128}:(?:stream|cb):[A-Za-z0-9:._%-]{1,256}/g

/** 把文本中的内部会话 ID 替换掉。 */
export function redactSessionIds(text: string): string {
  return text.replace(INTERNAL_SESSION_RE, '<session>')
}

/** 递归脱敏（对象/数组/字符串）。 */
export function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactSessionIds(value)
  if (Array.isArray(value)) return value.map(redactValue)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) out[key] = redactValue(entry)
    return out
  }
  return value
}
