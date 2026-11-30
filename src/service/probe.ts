/**
 * 服务探测（P3，panel 侧只读）。
 *
 * 数据源只有一个：`service_instance_log` 里最新一条 `started` 事件。
 * 它给出 pid / host / port / uid / issuedAt，是唯一的「句柄」来源。
 *
 * 判定（两个手段都用上，缺一不可）：
 *   - 没有 started 行、配置端口也没人      → `stopped`
 *   - 有 started 行、但 pid 已不在         → `stale`（进程被外部杀掉；由 control 补 `killed`）
 *   - pid 在、health 应答 ok              → `running`
 *   - pid 在、health 不应答               → `unreachable`（刚拉起未就绪，或端口被占）
 *   - 本 home 没有活实例、配置端口却有健康应答 → `external`（别的 DSH_HOME 的实例占着端口）
 *
 * 探活一律走 `GET /bizbridge/health`，不问 DB 要「活着吗」——DB 只提供句柄。
 * 句柄只来自本 home 的 `service_instance_log`，所以能接管的实例天然限定在本 home；
 * `external` 只是「端口被占用」的只读展示，本面板不接管它（没有它的 uid/issuedAt，
 * 也就无法为它签名 shutdown）。
 * 本模块不做任何写操作。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isProcessAlive, originOf } from './descriptor.ts'
import { DEFAULT_SERVICE_HOST, DEFAULT_SERVICE_PORT, type ServiceEventRow, type ServiceStore } from './store.ts'

/** 探测结论。 */
export type ProbeState = 'stopped' | 'stale' | 'running' | 'unreachable' | 'external'

export interface HealthPayload {
  ok?: boolean
  pid?: number
  uptimeMs?: number
  version?: string
}

/** 外部实例（占着配置端口、但不属于本 DSH_HOME 流水）的自报信息。 */
export interface ExternalInstanceInfo {
  pid: number | null
  version: string | null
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
  /** state=external 时的外部实例信息；其余状态为 null。 */
  external: ExternalInstanceInfo | null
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
  const timeoutMs = options.timeoutMs ?? 1200
  const row = options.store.lastStarted()
  const logTail = options.readLogs === true ? readLogTail(options.logsDir ?? '') : []
  if (row !== null && row.pid !== null && row.host !== null && row.port !== null && isProcessAlive(row.pid)) {
    const health = await fetchHealth(row.host, row.port, timeoutMs)
    // health 自报的 pid 必须和我们记下的 pid 一致：否则是 pid 复用 —— 老进程已死，
    // 这个 pid 被别的进程（或新起的另一个服务）占了，不能当成「本实例还活着」。
    const healthy = health !== null && health.ok !== false
      && (typeof health.pid !== 'number' || health.pid === row.pid)
    let uptimeMs: number | null = null
    if (healthy && typeof health?.uptimeMs === 'number') {
      uptimeMs = health.uptimeMs
    } else {
      const started = Date.parse(row.issuedAt)
      if (Number.isFinite(started)) uptimeMs = Math.max(0, Date.now() - started)
    }
    return {
      state: healthy ? 'running' : 'unreachable',
      row,
      health,
      uptimeMs,
      logTail,
      external: null,
    }
  }
  // 本 home 没有活着的实例（从未启动，或记录的 pid 已死）：再问一次配置端口，
  // 看是不是别的 DSH_HOME 的实例占着 —— 那种实例只能展示，不能接管。
  const config = readConfigSafe(options.store)
  const foreign = await fetchHealth(config.host, config.port, timeoutMs)
  if (foreign !== null && foreign.ok !== false) {
    return {
      state: 'external',
      row,
      health: foreign,
      uptimeMs: typeof foreign.uptimeMs === 'number' ? foreign.uptimeMs : null,
      logTail,
      external: {
        pid: typeof foreign.pid === 'number' ? foreign.pid : null,
        version: typeof foreign.version === 'string' ? foreign.version : null,
      },
    }
  }
  let uptimeMs: number | null = null
  if (row !== null) {
    const started = Date.parse(row.issuedAt)
    if (Number.isFinite(started)) uptimeMs = Math.max(0, Date.now() - started)
  }
  return { state: row === null ? 'stopped' : 'stale', row, health: null, uptimeMs, logTail, external: null }
}

/** 读服务配置（DB 异常时退回缺省端口，探测不该因为配置读失败而抛错）。 */
function readConfigSafe(store: ServiceStore): { host: string; port: number } {
  try {
    const config = store.readConfig()
    return { host: config.host, port: config.port }
  } catch {
    return { host: DEFAULT_SERVICE_HOST, port: DEFAULT_SERVICE_PORT }
  }
}
