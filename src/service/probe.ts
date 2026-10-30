/**
 * 服务探测（P3，panel 侧只读）。
 *
 * 判定顺序（越靠前越可信）：
 *   1. 描述符不存在                → `stopped`
 *   2. 描述符在、pid 不在          → `stale`（进程被强杀，文件残留）
 *   3. pid 在、health 应答 ok      → `running`
 *   4. pid 在、health 不应答       → `starting`（刚拉起还没就绪）或 `unreachable`
 *
 * 本模块只读文件系统与 HTTP，不建目录、不写文件、不碰 SQLite。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  isProcessAlive,
  originOf,
  readServiceDescriptor,
  type ServiceDescriptor,
} from './descriptor.ts'

/** 探测结论。 */
export type ProbeState = 'stopped' | 'stale' | 'running' | 'unreachable'

export interface HealthPayload {
  ok?: boolean
  pid?: number
  uptimeMs?: number
  version?: string
}

export interface ServiceProbe {
  state: ProbeState
  /** 描述符（state 为 stopped 时为 null）。 */
  descriptor: ServiceDescriptor | null
  /** 最近一次 health 结果（未应答则 null）。 */
  health: HealthPayload | null
  /** panel 侧算的 uptime（健康应答用服务端 uptimeMs，否则用 startedAt 推算）。 */
  uptimeMs: number | null
  /** 日志尾部（最近若干行，倒序前的原始顺序）。 */
  logTail: string[]
}

/** 日志尾部默认行数。 */
export const LOG_TAIL_LINES = 40

/** 读日志目录里当天最新的日志文件尾部。 */
export function readLogTail(logsDir: string, lines: number = LOG_TAIL_LINES): string[] {
  if (logsDir === '') return []
  let newest: { path: string; mtime: number } | null = null
  try {
    for (const entry of readdirSync(logsDir)) {
      if (!entry.startsWith('dsh_biz_bridge_') || !entry.endsWith('.log')) continue
      const path = join(logsDir, entry)
      const mtime = statSync(path).mtimeMs
      if (newest === null || mtime > newest.mtime) newest = { path, mtime }
    }
  } catch {
    return []
  }
  if (newest === null) return []
  try {
    const raw = readFileSync(newest.path, 'utf8')
    const all = raw.split('\n').filter(line => line !== '')
    return all.slice(-Math.max(1, lines))
  } catch {
    return []
  }
}

/** 请求 runtime 的 `/bizbridge/health`。任何网络/超时错误都返回 null。 */
async function fetchHealth(descriptor: ServiceDescriptor, timeoutMs: number): Promise<HealthPayload | null> {
  try {
    const response = await fetch(`${originOf(descriptor)}/bizbridge/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return null
    const body = (await response.json()) as unknown
    if (typeof body !== 'object' || body === null) return null
    return body as HealthPayload
  } catch {
    return null
  }
}

/**
 * 探测服务。
 * @param options.descriptorPath 描述符路径（测试注入）
 * @param options.timeoutMs health 请求超时（默认 1200ms；面板状态轮询要快）
 * @param options.readLogs 是否附带日志尾部（状态轮询可关掉，详情页再开）
 */
export async function probeService(options: {
  descriptorPath?: string
  timeoutMs?: number
  readLogs?: boolean
} = {}): Promise<ServiceProbe> {
  const descriptor = readServiceDescriptor(options.descriptorPath)
  if (descriptor === null) {
    return { state: 'stopped', descriptor: null, health: null, uptimeMs: null, logTail: [] }
  }
  const alive = isProcessAlive(descriptor.pid)
  const health = alive ? await fetchHealth(descriptor, options.timeoutMs ?? 1200) : null
  const healthy = health !== null && health.ok !== false
  const state: ProbeState = !alive ? 'stale' : healthy ? 'running' : 'unreachable'
  let uptimeMs: number | null = null
  if (healthy && typeof health?.uptimeMs === 'number') {
    uptimeMs = health.uptimeMs
  } else if (descriptor.startedAt !== '') {
    const started = Date.parse(descriptor.startedAt)
    if (Number.isFinite(started)) uptimeMs = Math.max(0, Date.now() - started)
  }
  return {
    state,
    descriptor,
    health,
    uptimeMs,
    logTail: options.readLogs === true ? readLogTail(descriptor.logsDir) : [],
  }
}
