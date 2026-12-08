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
 *   external     → 本 home 没有活实例，配置端口被别的 DSH_HOME 的实例占着（只展示、不接管）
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
  type HostingEnv,
  type StartOutcome,
  type StopOutcome,
} from '../service/launcher.ts'
import { openServiceStore, resolveServiceDbPath, type ServiceConfig, type ServiceStore } from '../service/store.ts'
import { resolveLogsDir } from './open-logs.ts'
import { probeService, type ProbeState, type ServiceProbe } from '../service/probe.ts'
import type {
  PanelExternalInfo,
  PanelHostingGuide,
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
  /** state=external 时的外部实例信息（只展示，不接管）。 */
  external: PanelExternalInfo | null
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

function externalOf(probe: ServiceProbe, config: ServiceConfig): PanelExternalInfo | null {
  if (probe.state !== 'external' || probe.external === null) return null
  return {
    pid: probe.external.pid,
    port: config.port,
    origin: originOfRow(config.host, config.port),
    version: probe.external.version,
  }
}

/**
 * 探测状态 → 面板状态/短码/动作。
 *
 * 纯函数，便于单测；托管环境不可用时只有 stale 还认「进程残留」，
 * 其余一律 unmanaged（不知道 CLI 就不敢承诺能拉起）。
 */
export function mapProbeState(
  probeState: ProbeState,
  hostingAvailable: boolean,
): { state: PanelServiceState; reason: string; actions: string[] } {
  if (probeState === 'running') return { state: 'started', reason: 'healthy', actions: ['stop', 'logs'] }
  if (probeState === 'unreachable') {
    return { state: 'conflicted', reason: 'process-alive-but-unhealthy', actions: ['stop', 'logs'] }
  }
  if (probeState === 'external') {
    // 外部实例没有本 home 的 uid/issuedAt，无法为它签名 shutdown：不给启停，只让看日志。
    return { state: 'external', reason: 'foreign-instance', actions: ['logs'] }
  }
  if (probeState === 'stale') return { state: 'orphaned', reason: 'stale-instance', actions: hostingAvailable ? ['start'] : [] }
  if (hostingAvailable) return { state: 'stopped', reason: 'stopped', actions: ['start', 'logs'] }
  return { state: 'unmanaged', reason: 'no-cli', actions: [] }
}

/**
 * 服务端口/宿主配置是否可改。
 *
 * 进程在跑（started / conflicted）时不可改：端口下次启动才生效，留着会让
 * 界面显示的配置和实际监听端口对不上。外部实例占着端口时反而要允许改 ——
 * 换个端口是用户绕开它的唯一出路，否则面板会一直提示「改端口」却不让改。
 */
export function configEditable(probeState: ProbeState, hostingAvailable: boolean): boolean {
  if (!hostingAvailable) return false
  return probeState === 'stopped' || probeState === 'stale' || probeState === 'external'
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
    hint: env.available ? null : hostingHint(env.reason),
    guide: env.available ? null : buildHostingGuide(env, config.profile),
  }
  const base = {
    runtime: runtimeOf(probe),
    external: externalOf(probe, config),
    hosting,
    serviceConfig: {
      profile: config.profile,
      host: config.host,
      port: config.port,
      editable: configEditable(probe.state, env.available),
    },
    logTail: probe.logTail,
    logDir: resolveLogsDir(),
  }
  const mapped = mapProbeState(probe.state, env.available)
  if (mapped.state === 'unmanaged') return { ...base, ...mapped, reason: env.reason ?? mapped.reason }
  return { ...base, ...mapped }
}

/** 不可托管时给用户看的可执行提示（按运行时定位的缺失项区分）。 */
function hostingHint(reason: string | null): string {
  if (reason === 'no-plugin') return '服务 profile 还没安装插件：请先执行 dsh plugin --profile <profile> add <tgz 绝对路径>'
  if (reason === 'no-cli') return '无法定位 dsh CLI：请从 dsh 运行时或便携包启动脚本打开本面板'
  if (reason === 'no-package') return '便携包不完整：program/packages 里缺少 dsh-biz-bridge-*.tgz'
  return '缺少可用的 dsh 运行时，无法托管桥接服务'
}

/** 给命令里的路径加引号（Windows 路径可能含空格）。 */
function quoteArg(value: string): string {
  return /\s/.test(value) ? '"' + value + '"' : value
}

/**
 * 安装命令：便携包用随包的 node + dsh CLI，普通安装退回 PATH 上的 dsh。
 * 缺 CLI 或缺 tgz 时返回 null —— 此时步骤文案改成占位符，不让用户复制一条跑不通的命令。
 */
function installCommand(env: HostingEnv, profile: string): string | null {
  if (env.cliPath === '' || env.tgzPath === null) return null
  const cli = env.bundleRoot === null ? 'dsh' : quoteArg(env.nodePath) + ' ' + quoteArg(env.cliPath)
  return cli + ' plugin --profile ' + profile + ' add ' + quoteArg(env.tgzPath)
}

/**
 * 首次部署引导：把「装插件 → 刷新 → 启动」拆成可执行步骤。
 * 只翻译探测结果，不探测新的东西；探测不到 tgz 时退回占位命令。
 */
export function buildHostingGuide(env: HostingEnv, profile: string): PanelHostingGuide | null {
  if (env.reason === 'no-plugin') {
    const command = installCommand(env, profile)
    const steps = [
      '把 dsh-biz-bridge 装进服务 profile「' + profile + '」；只需执行一次，升级时重跑同一命令。',
      command === null
        ? '在命令行执行：dsh plugin --profile ' + profile + ' add <本插件的 tgz 绝对路径>'
        : '在部署包根目录（或任意命令行）执行下面的安装命令。',
      '装完回到本面板点「刷新」；状态变成「已停止」后即可点「启动」。',
      env.templatesDir !== null
        ? '便携包用户也可以直接运行 scripts\\init.cmd：安装插件、播种配置、写入管理员密码一次完成。'
        : '若装好仍不可启动，确认 DSH_HOME 与本面板一致（见 docs/config.md）。',
    ]
    return { reason: 'no-plugin', steps, command, tgzPath: env.tgzPath }
  }
  if (env.reason === 'no-package') {
    return {
      reason: 'no-package',
      steps: [
        '便携包不完整：runtime/program/packages 下没有 dsh-biz-bridge-*.tgz。',
        '重新解压完整的部署包；或在本机构建时重新执行 tools/bundle/bundle.mjs。',
        '补齐后点「刷新」，再点「启动」。',
      ],
      command: null,
      tgzPath: null,
    }
  }
  if (env.reason === 'no-cli') {
    return {
      reason: 'no-cli',
      steps: [
        '面板找不到可用的 dsh CLI，无法托管服务进程。',
        '请从便携包启动脚本（scripts\\start-dsh.cmd）打开 GUI；或在完整 dsh 运行时里打开本面板。',
      ],
      command: null,
      tgzPath: null,
    }
  }
  return null
}

/** 启动动作 → HTTP 响应体。 */
export async function runStart(): Promise<{ status: number; body: unknown }> {
  const outcome: StartOutcome = await withStore(store => startService({ store }))
  const view = await buildRuntimeView()
  if (outcome.ok) return { status: 200, body: { ok: true, status: outcome.status, runtime: view.runtime, state: view.state } }
  const code =
    outcome.status === 'already-running' || outcome.status === 'already-starting' || outcome.status === 'foreign-instance'
      ? 409
      : outcome.status === 'no-cli' || outcome.status === 'no-plugin' || outcome.status === 'no-package'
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
