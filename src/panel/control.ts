/**
 * panel 的托管视图与控制动作（P3）。
 *
 * 只做「把 launcher 的结论翻译成面板语义」这一层：状态映射、动作清单、
 * 面向人的短码。启动/停止的重活都在 `../service/launcher.ts`。
 *
 * 状态枚举（status.ts 注释里预留的 P3 扩展）：
 *   unmanaged         → 不是便携包，无法托管（普通 DSH 安装）
 *   managed-stopped   → 可托管，当前没在跑
 *   managed-running   → 正在跑且健康
 *   orphan            → 描述符残留但进程已死（被强杀）
 *   conflicting       → 描述符在、进程在，但 health 不应答（刚启动 / 端口被占）
 */

import { detectHostingEnv, startService, stopService, type StartOutcome, type StopOutcome } from '../service/launcher.ts'
import { resolveLogsDir } from './open-logs.ts'
import { probeService, type ServiceProbe } from '../service/probe.ts'
import type { PanelHostingInfo, PanelRuntimeInfo, PanelServiceState } from './status.ts'

/** 面板看到的 runtime 运行态。 */
export interface PanelRuntimeView {
  state: PanelServiceState
  /** 面向人的短码（不是错误堆栈）。 */
  reason: string
  /** 当前可执行的动作：start / stop / cleanup / logs。 */
  actions: string[]
  runtime: PanelRuntimeInfo | null
  /** 托管环境（便携包）是否可用。 */
  hosting: PanelHostingInfo
  /** 日志尾部（仅详情请求时带）。 */
  logTail: string[]
  /** 日志目录绝对路径：界面上显示、`open-logs` 按钮也用同一个目录。 */
  logDir: string
}

function originOf(probe: ServiceProbe): string {
  const host = probe.descriptor?.host ?? '127.0.0.1'
  const shown = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return `http://${shown}:${probe.descriptor?.port ?? 0}`
}

/** 探测 + 托管环境 → 面板视图。 */
export async function buildRuntimeView(options: { includeLogs?: boolean } = {}): Promise<PanelRuntimeView> {
  const [probe, env] = [await probeService({ readLogs: options.includeLogs === true }), detectHostingEnv()]
  const hosting = {
    available: env.available,
    reason: env.reason,
    hint: env.available ? null : '当前不是便携包形态：请用 dsh-biz-bridge.cmd / dsh plugin add 手工部署桥接服务',
  }
  const runtimeOf = (p: ServiceProbe): PanelRuntimeView['runtime'] => {
    if (p.descriptor === null) return null
    return {
      pid: p.descriptor.pid,
      port: p.descriptor.port,
      origin: originOf(p),
      startedAt: p.descriptor.startedAt,
      uptimeMs: p.uptimeMs,
      healthy: p.state === 'running',
      version: p.descriptor.version,
    }
  }
  const base = { runtime: runtimeOf(probe), hosting, logTail: probe.logTail, logDir: resolveLogsDir() }
  if (probe.state === 'running') {
    return { ...base, state: 'managed-running', reason: 'healthy', actions: ['stop', 'logs'] }
  }
  if (probe.state === 'unreachable') {
    return { ...base, state: 'conflicting', reason: 'process-alive-but-unhealthy', actions: ['stop', 'logs'] }
  }
  if (probe.state === 'stale') {
    return { ...base, state: 'orphan', reason: 'stale-descriptor', actions: env.available ? ['start'] : [] }
  }
  if (env.available) {
    return { ...base, state: 'managed-stopped', reason: 'stopped', actions: ['start', 'logs'] }
  }
  return { ...base, state: 'unmanaged', reason: 'no-bundle', actions: [] }
}

/** 启动动作 → HTTP 响应体。 */
export async function runStart(): Promise<{ status: number; body: unknown }> {
  const outcome: StartOutcome = await startService()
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
  const outcome: StopOutcome = await stopService()
  const view = await buildRuntimeView()
  if (outcome.ok) return { status: 200, body: { ok: true, status: outcome.status, state: view.state } }
  return { status: 500, body: { ok: false, status: outcome.status, message: outcome.message, state: view.state } }
}
