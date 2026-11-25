/**
 * SDK 指纹校验（`exec-capability-core.md` §4.5）。
 *
 * 指纹 = 当前发布制品的 sha256（`sha256:<hex>`）。校验先于 authorize：
 * 格式不对 → E_SDK_FINGERPRINT_INVALID；格式对但与发布版本不符 → E_SDK_FINGERPRINT_MISMATCH。
 * 两步失败都不触碰业务后端与 agent。
 */

import { SdkFingerprintInvalidError, SdkFingerprintMismatchError } from '../shared/errors.ts'
import type { ArtifactRow } from './artifact-store.ts'

/** 指纹形态：`sha256:` + 64 位小写十六进制（与制品存储的 sha256 列同口径）。 */
export const SDK_FINGERPRINT_RE = /^sha256:[0-9a-f]{64}$/

/** 只校验形态（不查库）。 */
export function assertFingerprintFormat(fingerprint: unknown): string {
  if (typeof fingerprint !== 'string' || fingerprint.length === 0) {
    throw new SdkFingerprintInvalidError('sdkFingerprint is required')
  }
  if (!SDK_FINGERPRINT_RE.test(fingerprint)) {
    throw new SdkFingerprintInvalidError(`sdkFingerprint must match ${SDK_FINGERPRINT_RE.source}`, { fingerprint })
  }
  return fingerprint
}

/** 与当前发布制品比对（制品为 null 表示还没发布，同样拒绝）。 */
export function assertFingerprintMatches(published: ArtifactRow | null, fingerprint: string): ArtifactRow {
  if (published === null) {
    throw new SdkFingerprintMismatchError('', fingerprint)
  }
  const expected = `sha256:${published.sha256}`
  if (expected !== fingerprint) {
    throw new SdkFingerprintMismatchError(expected, fingerprint)
  }
  return published
}
