/**
 * panel 的托管视图与控制动作（P3）。
 *
 * 只做「把 launcher 的结论翻译成面板语义」这一层：状态映射、动作清单、
 * 面向人的短码。启动/停止的重活都在 `../service/launcher.ts`。
 *
 * 状态枚举（过去时：描述的是「服务处在这个既成状态」）：
 *   unmanaged    → 不是便携包，无法托管（普通 DSH 安装）
 *   stopped      → 可托管，当前没在跑
 *   started      → 正在跑且健康
 *   orphaned     → 流水里有 started 行，但进程已死（被强杀）
 *   conflicted   → 进程在、health 不应答（刚启动 / 端口被占 / 非本服务）
 *
 * 所有判定都基于 `service_instance_log`（见 service/store.ts）：面板不读任何
 * 发现文件，只看流水 + pid 存活 + `/bizbridge/health` 自证。
 */

import { resolveDshHome } from '../service/descriptor.ts'
import { detectHostingEnv, startService, stopService, type StartOutcome, type StopOutcome } from '../service/launcher.ts'
import { openServiceStore, resolveServiceDbPath, type ServiceStore } from '../service/store.ts'
import { resolveLogsDir } from './open-logs.ts'
import { probeService, type ServiceProbe } from '../service/probe.ts'
import type { PanelHostingInfo, PanelRuntimeInfo, PanelServiceState } from './status.ts'

/** 面板看到的 runtime 运行态。 */
export interface PanelRuntimeView {
  state: PanelServiceState
  /** 面向人的短码（不是错误堆栈）。 */
  reason: string
  /** 当前可执行的动作：start / stop / logs。 */
  actions: string[]
  runtime: PanelRuntimeInfo | null
  /** 托管环境（便携包）是否可用。 */
  hosting: PanelHostingInfo
  /** 日志尾部（仅详情请求时带）。 */
  logTail: string[]
  /** 日志目录绝对路径：界面上显示、`open-logs` 按钮也用同一个目录。 */
  logDir: string
}

/**
 * 每次动作开一个短连接。
 * SQLite 的 WAL 允许宿主进程与 runtime 进程同时读写，open/close 成本在毫秒级，
 * 比让 panel 插件长期持有连接更简单（也就不会出现连接泄漏）。
 */
function withStore<T>(work: (store: ServiceStore) => Promise<T>): Promise<T> {
  const store = openServiceStore(resolveServiceDbPath(resolveDshHome()))
  return work(store).finally(() => store.close())
}

function runtimeOf(probe: ServiceProbe): PanelRuntimeView['runtime'] {
  const row = probe.row
  if (row === null || row.pid === null || row.port === null) return null
  return {
    pid: row.pid,
    port: row.port,
    origin: originOfRow(row.host, row.port),
    startedAt: row.issuedAt,
    uptimeMs: probe.uptimeMs,
    healthy: probe.state === 'running',
    version: row.version ?? 'unknown',
  }
}

function originOfRow(host: string | null, port: number): string {
  const raw = host ?? '127.0.0.1'
  const shown = raw.includes(':') && !raw.startsWith('[') ? `[${raw}]` : raw
  return `http://${shown}:${port}`
}

/** 探测 + 托管环境 → 面板视图。 */
export async function buildRuntimeView(options: { includeLogs?: boolean } = {}): Promise<PanelRuntimeView> {
  const [probe, env] = await withStore(async store => [
    await probeService({
      store,
      logsDir: resolveLogsDir(),
      readLogs: options.includeLogs === true,
    }),
    detectHostingEnv(),
  ] as const)
  const hosting = {
    available: env.available,
    reason: env.reason,
    hint: env.available ? null : '当前不是便携包形态：请用 dsh-biz-bridge.cmd / dsh plugin add 手工部署桥接服务',
  }
  const base = { runtime: runtimeOf(probe), hosting, logTail: probe.logTail, logDir: resolveLogsDir() }
  if (probe.state === 'running') {
    return { ...base, state: 'started', reason: 'healthy', actions: ['stop', 'logs'] }
  }
  if (probe.state === 'unreachable') {
    return { ...base, state: 'conflicted', reason: 'process-alive-but-unhealthy', actions: ['stop', 'logs'] }
  }
  if (probe.state === 'stale') {
    return { ...base, state: 'orphaned', reason: 'stale-instance', actions: env.available ? ['start'] : [] }
  }
  if (env.available) {
    return { ...base, state: 'stopped', reason: 'stopped', actions: ['start', 'logs'] }
  }
  return { ...base, state: 'unmanaged', reason: 'no-bundle', actions: [] }
}

/** 启动动作 → HTTP 响应体。 */
export async function runStart(): Promise<{ status: number; body: unknown }> {
  const outcome: StartOutcome = await withStore(store => startService({ store }))
  const view = await buildRuntimeView()
  if (outcome.ok) return { status: 200, body: { ok: true, status: outcome.status, runtime: view.runtime, state: view.state } }
  const code =
    outcome.status === 'already-running' || outcome.status === 'already-starting'
      ? 409
      : outcome.status === 'no-bundle'
        ? 501
        : 500
  return { status: code, body: { ok: false, status: outcome.status, message: outcome.message, state: view.state } }
}

/** 停止动作 → HTTP 响应体。 */
export async function runStop(): Promise<{ status: number; body: unknown }> {
  const outcome: StopOutcome = await withStore(store => stopService({ store }))
  const view = await buildRuntimeView()
  if (outcome.ok) return { status: 200, body: { ok: true, status: outcome.status, state: view.state } }
  return { status: 500, body: { ok: false, status: outcome.status, message: outcome.message, state: view.state } }
}

/** 实例流水查询路径（GET，分页倒序）。 */
export const PANEL_INSTANCES_PATH = '/bizbridge/panel/instances'

/**
 * 实例流水 → HTTP 响应体。
 * 只读接口：管理页的「实例记录」按钮打开 Modal 时按页拉取。
 */
export async function runListInstances(page: number, pageSize: number): Promise<{ status: number; body: unknown }> {
  return withStore(async store => {
    const listed = store.listEvents(page, pageSize)
    return {
      status: 200,
      body: { ok: true, page, pageSize, total: listed.total, rows: listed.rows },
    }
  })
}
