/**
 * 时间展示统一走访问者本地时区：ISO 时间戳 → 「YYYY-MM-DD HH:mm:ss」。
 * 后端存储与传输为 ISO 时间戳，这里只做展示层转换（展示统一本地时区，不再标注 UTC）。
 */
export function formatTime(value) {
  if (value === undefined || value === null || value === '') return '—'
  const time = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(time.getTime())) {
    // 无法解析的字符串（如纯日期聚合键）原样返回，避免展示成 1970。
    return typeof value === 'string' ? value : '—'
  }
  const pad = (part) => String(part).padStart(2, '0')
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())} `
    + `${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}`
}

/** 兼容旧调用点：本地时区展示（与 formatTime 同义）。 */
export function formatLocalTime(value) {
  return formatTime(value)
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