/**
 * 多轮（首轮 + 修复轮）token 用量累加（计划 §5.7）。
 *
 * 数字字段求和；未知类型字段取后者；任一侧为空时返回另一侧。
 */

export function mergeUsage(
  a: Record<string, unknown> | null | undefined,
  b: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (a === null || a === undefined) return b ?? null
  if (b === null || b === undefined) return a
  const merged: Record<string, unknown> = { ...a }
  for (const [key, value] of Object.entries(b)) {
    const previous = merged[key]
    merged[key] = typeof previous === 'number' && typeof value === 'number'
      ? previous + value
      : value
  }
  return merged
}
