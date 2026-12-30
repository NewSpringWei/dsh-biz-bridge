/**
 * 输出窄规则观察（轻量；默认只记日志，不修改、不拦截模型回复）。
 *
 * 规则刻意保持窄，只覆盖明确属于本系统的敏感形态：
 * 1. 桥接 runtime 绝对路径（按当前配置派生：runtime / workspace / attachments）；
 * 2. 路径中出现 `dsh-biz-bridge`、`dsh-biz-bridge-home`、`dsh-home` 的安装/运行目录；
 * 3. PEM 私钥块标题。
 *
 * 扫描结果不回显匹配内容，日志只记规则名与命中数；后续是否脱敏/拒绝另行决定。
 */

import { resolveRuntimeLayout } from '../config/config.ts'
import type { BridgeRuntime } from '../shared/runtime.ts'

export type OutputObservationRule = 'runtime_path' | 'bridge_install_path' | 'pem_private_key'

export interface OutputObservation {
  /** 命中的规则（去重、保持固定顺序）。 */
  rules: OutputObservationRule[]
  /** 命中计数（不返回匹配文本）。 */
  hits: number
}

const PRIVATE_KEY_HEADER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g
/** 归一化（JSON 转义的反斜杠 → 正斜杠、小写）后匹配安装/运行目录段。 */
const BRIDGE_INSTALL_SEGMENT = /(?:\/|^)(?:dsh-biz-bridge(?:-home)?|dsh-home)(?:\/|$)/i

/**
 * 把 JSON 文本的路径形态归一化：`F:\\foo\\bar` → `f:/foo/bar`。
 * 只用于识别路径，不改动原回复。
 */
function normalizeForScan(text: string): string {
  return text.replace(/\\\\/g, '\\').replace(/\\/g, '/').toLowerCase()
}

function normalizedRoots(roots: readonly string[]): string[] {
  const seen = new Set<string>()
  for (const root of roots) {
    const normalized = normalizeForScan(root).replace(/\/+$/, '')
    if (normalized !== '') seen.add(normalized)
  }
  return [...seen]
}

/**
 * 纯函数扫描，便于单测与后续复用。
 * @param raw 最终回复原文（JSON 字符串）
 * @param roots 当前桥接的绝对路径根（如 runtime / workspace / attachments）
 */
export function scanOutputSensitivePatterns(raw: string, roots: readonly string[]): OutputObservation {
  const rules: OutputObservationRule[] = []
  let hits = 0

  const normalized = normalizeForScan(raw)
  let pathHits = 0
  for (const root of normalizedRoots(roots)) {
    let from = 0
    while (true) {
      const index = normalized.indexOf(root, from)
      if (index === -1) break
      pathHits += 1
      from = index + root.length
    }
  }
  if (pathHits > 0) {
    rules.push('runtime_path')
    hits += pathHits
  }
  if (BRIDGE_INSTALL_SEGMENT.test(normalized)) {
    rules.push('bridge_install_path')
    hits += 1
  }

  const pemHits = raw.match(PRIVATE_KEY_HEADER)?.length ?? 0
  if (pemHits > 0) {
    rules.push('pem_private_key')
    hits += pemHits
  }
  return { rules, hits }
}

export interface OutputObserveScope {
  taskId: string
  clientId: string
  capabilityId?: number | null
  channel: 'stream' | 'callback'
}

/**
 * 对已完成任务的最终回复做窄规则观察。只写日志（module=output-guard, mode=observe），
 * 不写任务结果、不写审计、不记录匹配文本或回复原文。
 */
export function observeCompletedOutput(
  runtime: Pick<BridgeRuntime, 'config' | 'fileLogger'>,
  scope: OutputObserveScope,
  raw: string,
): OutputObservation {
  const layout = resolveRuntimeLayout(runtime.config.runtime.path)
  const observation = scanOutputSensitivePatterns(raw, [layout.root, layout.workspaceDir, layout.attachmentsDir])
  if (observation.rules.length === 0) return observation

  runtime.fileLogger.warn('output-guard', `narrow output rules hit (observe only): ${observation.rules.join(', ')}`, {
    taskId: scope.taskId,
    clientId: scope.clientId,
    channel: scope.channel,
    ...(scope.capabilityId !== undefined && scope.capabilityId !== null ? { capabilityId: scope.capabilityId } : {}),
    rules: observation.rules,
    hits: observation.hits,
    mode: 'observe',
  })
  return observation
}
