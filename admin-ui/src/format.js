/** ISO 时间戳 → 「YYYY-MM-DD HH:mm:ss」展示形式（去掉 T/Z/毫秒）。 */
export function formatTime(iso) {
  if (typeof iso !== 'string' || iso === '') return '—'
  return iso
    .replace('T', ' ')
    .replace(/\.\d+(Z|[+-]\d{2}:?\d{2})$/, '')
    .replace(/Z$/, '')
}
