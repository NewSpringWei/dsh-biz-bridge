/**
 * 服务探测（P3，panel 侧只读）。
 *
 * 数据源只有一个：`service_instance_log` 里最新一条 `started` 事件。
 * 它给出 pid / host / port / uid / issuedAt，是唯一的「句柄」来源。
 *
 * 判定（两个手段都用上，缺一不可）：
 *   - 没有 started 行                    → `stopped`
 *   - 有 started 行、但 pid 已不在        → `stale`（进程被外部杀掉；由 control 补 `killed`）
 *   - pid 在、health 应答 ok             → `running`
 *   - pid 在、health 不应答              → `unreachable`（刚拉起未就绪，或端口被占）
 *
 * 探活一律走 `GET /bizbridge/health`，不问 DB 要「活着吗」——DB 只提供句柄。
 * 本模块不做任何写操作。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isProcessAlive, originOf } from './descriptor.ts'
import type { ServiceEventRow, ServiceStore } from './store.ts'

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
  /** 最新一条 started 事件行（stopped 时为 null）。 */
  row: ServiceEventRow | null
  /** 最近一次 health 结果（未应答则 null）。 */
  health: HealthPayload | null
  /** panel 侧算的 uptime（健康应答用服务端 uptimeMs，否则用 issuedAt 推算）。 */
  uptimeMs: number | null
  /** 日志尾部（原始顺序）。 */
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
async function fetchHealth(host: string, port: number, timeoutMs: number): Promise<HealthPayload | null> {
  try {
    const response = await fetch(`${originOf({ host, port })}/bizbridge/health`, {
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
 * @param options.store 服务管理存储（已打开）
 * @param options.logsDir 日志目录（不给则不读日志）
 * @param options.timeoutMs health 请求超时（默认 1200ms；面板状态轮询要快）
 * @param options.readLogs 是否附带日志尾部（状态轮询可关掉，详情页再开）
 */
export async function probeService(options: {
  store: ServiceStore
  logsDir?: string
  timeoutMs?: number
  readLogs?: boolean
}): Promise<ServiceProbe> {
  const row = options.store.lastStarted()
  if (row === null || row.pid === null || row.host === null || row.port === null) {
    return { state: 'stopped', row: null, health: null, uptimeMs: null, logTail: [] }
  }
  const alive = isProcessAlive(row.pid)
  const health = alive ? await fetchHealth(row.host, row.port, options.timeoutMs ?? 1200) : null
  // health 自报的 pid 必须和我们记下的 pid 一致：否则是 pid 复用 —— 老进程已死，
  // 这个 pid 被别的进程（或新起的另一个服务）占了，不能当成「本实例还活着」。
  const healthy = health !== null && health.ok !== false
    && (typeof health.pid !== 'number' || health.pid === row.pid)
  const state: ProbeState = !alive ? 'stale' : healthy ? 'running' : 'unreachable'
  let uptimeMs: number | null = null
  if (healthy && typeof health?.uptimeMs === 'number') {
    uptimeMs = health.uptimeMs
  } else {
    const started = Date.parse(row.issuedAt)
    if (Number.isFinite(started)) uptimeMs = Math.max(0, Date.now() - started)
  }
  return {
    state,
    row,
    health,
    uptimeMs,
    logTail: options.readLogs === true ? readLogTail(options.logsDir ?? '') : [],
  }
}
