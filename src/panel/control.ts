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
import {
  detectHostingEnv,
  startService,
  stopService,
  syncStoredPatchPort,
  type StartOutcome,
  type StopOutcome,
} from '../service/launcher.ts'
import { openServiceStore, resolveServiceDbPath, type ServiceConfig, type ServiceStore } from '../service/store.ts'
import { resolveLogsDir } from './open-logs.ts'
import { probeService, type ServiceProbe } from '../service/probe.ts'
import type {
  PanelHostingInfo,
  PanelRuntimeInfo,
  PanelServiceConfigView,
  PanelServiceState,
} from './status.ts'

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
  /** `service_config` 表的当前值。 */
  serviceConfig: PanelServiceConfigView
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
  const [probe, config] = await withStore(async store => {
    const config = store.readConfig()
    const probe = await probeService({
      store,
      logsDir: resolveLogsDir(),
      readLogs: options.includeLogs === true,
    })
    return [probe, config] as const
  })
  // profile 名以表为准：用户可能把服务 profile 换掉。
  const env = detectHostingEnv(config.profile)
  const hosting = {
    available: env.available,
    reason: env.reason,
    hint: env.available ? null : '当前不是便携包形态：请用 dsh-biz-bridge.cmd / dsh plugin add 手工部署桥接服务',
  }
  const base = {
    runtime: runtimeOf(probe),
    hosting,
    serviceConfig: {
      profile: config.profile,
      host: config.host,
      port: config.port,
      // 进程在跑（started / conflicted）时一律不给改：端口 next start 才生效。
      editable: env.available && (probe.state === 'stopped' || probe.state === 'stale'),
    },
    logTail: probe.logTail,
    logDir: resolveLogsDir(),
  }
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

/** 服务配置读写路径（POST，仅运行中禁改）。 */
export const PANEL_CONFIG_PATH = '/bizbridge/panel/config'

/**
 * 保存服务配置 → HTTP 响应体。
 *
 * 规则（m02754 第 2 点）：改端口/换 profile 都要重启才生效，因此进程活着时
 * 直接 409 拒绝，不做「先存下来下次生效」的隐式行为 —— 那种行为会让面板显示
 * 的配置和实际监听端口对不上。
 */
export async function runSaveConfig(input: {
  port?: unknown
  host?: unknown
  profile?: unknown
}): Promise<{ status: number; body: unknown }> {
  const wantedPort = input.port === undefined ? undefined : Number(input.port)
  if (wantedPort !== undefined && (!Number.isInteger(wantedPort) || wantedPort < 1024 || wantedPort > 65535)) {
    return {
      status: 400,
      body: { ok: false, status: 'bad-port', message: 'port must be an integer between 1024 and 65535' },
    }
  }
  return withStore(async store => {
    const config = store.readConfig()
    const probe = await probeService({ store, readLogs: false })
    if (probe.state === 'running' || probe.state === 'unreachable') {
      return {
        status: 409,
        body: { ok: false, status: 'running', message: 'stop the service before changing its configuration' },
      }
    }
    const patch: Partial<Pick<ServiceConfig, 'profile' | 'host' | 'port'>> = {}
    if (wantedPort !== undefined) patch.port = wantedPort
    if (typeof input.host === 'string' && input.host.trim() !== '') patch.host = input.host.trim()
    if (typeof input.profile === 'string' && input.profile.trim() !== '') patch.profile = input.profile.trim()
    if (Object.keys(patch).length === 0) {
      return {
        status: 200,
        body: {
          ok: true,
          serviceConfig: { profile: config.profile, host: config.host, port: config.port },
          patchSynced: false,
        },
      }
    }
    const next = store.writeConfig(patch)
    // 端口不是「下次启动才用」的纯配置：profile patch 里的 webserver 端口也要同步，
    // 否则下次启动会监听旧端口，界面显示的却是新端口。
    const patchSynced = syncStoredPatchPort(next)
    return {
      status: 200,
      body: {
        ok: true,
        serviceConfig: { profile: next.profile, host: next.host, port: next.port },
        patchSynced,
      },
    }
  })
}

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
