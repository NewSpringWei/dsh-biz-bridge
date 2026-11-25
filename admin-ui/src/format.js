/** ISO 时间戳 → 「YYYY-MM-DD HH:mm:ss」展示形式（去掉 T/Z/毫秒）。 */
export function formatTime(iso) {
  if (typeof iso !== 'string' || iso === '') return '—'
  return iso
    .replace('T', ' ')
    .replace(/\.\d+(Z|[+-]\d{2}:?\d{2})$/, '')
    .replace(/Z$/, '')
}

/** 审计 detail 可能是对象/数组，统一转成可渲染文本。 */
export function formatDetail(value) {
  if (value === undefined || value === null || value === '') return '—'
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
