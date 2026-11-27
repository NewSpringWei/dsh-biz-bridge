/**
 * 能力平台共用版本号工具。
 *
 * 版本号由使用者填写，系统只校验「三段整数、每段 0..999」与同一能力内唯一，
 * 不比较大小、不强制递增（业务节奏由使用者决定）。
 */

import { InvalidRequestError } from '../shared/errors.ts'

/** 三段式版本号：0..999 的整数，形如 1.1.1 / 0.2.0。 */
export const THREE_PART_VERSION_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/

/** 校验并返回规范化后的版本号；不合法抛 400。 */
export function assertThreePartVersion(value: string, label = 'version'): string {
  const text = value.trim()
  if (!THREE_PART_VERSION_RE.test(text)) {
    throw new InvalidRequestError(`${label} "${value}" must be three dot-separated integers in 0..999 (e.g. 1.0.0)`)
  }
  return text
}

/** 三段式比较（仅用于展示排序；系统不限制版本必须增大）。 */
export function compareThreePartVersions(a: string, b: string): number {
  const left = a.split('.').map(part => Number(part))
  const right = b.split('.').map(part => Number(part))
  for (let i = 0; i < 3; i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}
