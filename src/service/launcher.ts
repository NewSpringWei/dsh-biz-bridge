/**
 * 服务启停（panel 侧）。
 *
 * 进程模型：桥接服务是**独立进程**，由 panel 用 `node:child_process` 以 detached
 * 方式拉起（不走 ctx.subprocess）；DSH GUI 退出后它继续存活。panel 只负责监控、
 * 控制与把状态翻译给界面，自己从不承载 /bizbridge。
 *
 * 运行时定位与安装形态解耦：tgz 是唯一核心交付物，「便携包」只是把同版本的 dsh
 * 一起打进来的分发壳。因此这里不判断「是不是便携包」，只定位三样东西：
 *
 *   1. DSH_HOME —— resolveDshHome()（DSH_HOME > 默认 ~/.dsh；便携包由启动脚本设置）
 *   2. node + dsh CLI —— 便携包 program/ 优先；否则用宿主进程自己的 node / CLI
 *   3. 插件是否已装进服务 profile —— 只看 profile/package.json，**不替用户安装**
 *
 * 安装是部署层的责任（`dsh plugin --profile bizbridge add <tgz 绝对路径>`），
 * panel 只检测并给出可执行提示。数据根固定为
 * `<DSH_HOME>/dsh-biz-bridge-home/runtime/`（见 service/paths.ts），由 profile 里的
 * runtime.path 表达式解析，GUI 与 bridge 两个进程共享同一份。
 *
 * 失败语义（StartOutcome.status 短码）：
 *   no-cli      找不到可用的 node / dsh CLI（宿主进程信息不完整）
 *   no-plugin   服务 profile 里没有本插件（部署层还没装）
 *   no-package  便携包 program/packages 里缺少插件 tgz（打包不完整）
 *   spawn-failed / timeout / already-running / already-starting 见下
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { computeEsign } from './esign.ts'
import { isProcessAlive, originOf, resolveDshHome } from './descriptor.ts'
import { probeService, type ServiceProbe } from './probe.ts'
import { ownVersion } from './runtime-endpoint.ts'
import { BRIDGE_RUNTIME_PATH_EXPRESSION, bridgeRuntimeDir } from './paths.ts'
import { renderProfilePatch } from './profile-template.ts'
import type { ServiceConfig, ServiceEventRow, ServiceStore } from './store.ts'
import { DEFAULT_SERVICE_PROFILE } from './store.ts'

/** 服务 profile 名（缺省值；实际以 service_config.profile 为准）。 */
export const SERVICE_PROFILE = DEFAULT_SERVICE_PROFILE

/** 启动后等健康的上限（首次运行要装插件，宽一点）。 */
export const START_TIMEOUT_MS = 90_000

/** 停止时等优雅退出的上限，超时即强杀。 */
export const STOP_GRACE_MS = 8_000

/**
 * 运行时定位结果（只读探测，不产生副作用）。
 *
 * available 的语义是「现在点启动能成功」：CLI 定位到了 **且** 服务 profile 已装插件。
 * 不满足时 reason 说明缺哪一样，hint 由 panel 层翻译给用户。
 */
export interface HostingEnv {
  /** 能否直接启动（CLI 与已安装插件都就位）。 */
  available: boolean
  /** 不可用原因短码：`no-cli` / `no-plugin` / `no-package`；可用时为 null。 */
  reason: string | null
  /** 启动服务用的 node 可执行文件（便携包 program/node 或宿主进程自身）。 */
  nodePath: string
  /** dsh CLI 入口（bin.js）；定位失败时为空串。 */
  cliPath: string
  /** 便携包包根（启动 cwd 用）；宿主模式为 null。 */
  bundleRoot: string | null
  /** 便携包 profile 模板目录（program/templates）；宿主模式为 null。 */
  templatesDir: string | null
  /** 便携包里的插件 tgz；宿主模式或打包不完整时为 null。 */
  tgzPath: string | null
  dshHome: string
  /** 服务 profile 目录（`<DSH_HOME>/profiles/<profile>`）。 */
  profileDir: string
}

/** CLI 定位结果。 */
interface DshCli {
  nodePath: string
  cliPath: string
  bundleRoot: string | null
}

/**
 * 探测运行时定位（只读，不建目录、不起进程、不改 profile）。
 *
 * @param profileName 服务 profile 名（默认 bizbridge）
 */
export function detectHostingEnv(profileName: string = SERVICE_PROFILE): HostingEnv {
  const dshHome = resolveDshHome()
  const profileDir = join(dshHome, 'profiles', profileName)
  const cli = detectDshCli(dshHome)
  const bundleTemplatesDir = cli?.bundleRoot === null || cli?.bundleRoot === undefined
    ? null
    : join(cli.bundleRoot, 'program', 'templates')
  const templatesDir = bundleTemplatesDir !== null && existsSync(join(bundleTemplatesDir, 'cordis.patch.yml'))
    ? bundleTemplatesDir
    : null
  const tgzPath = cli?.bundleRoot ? findBundleTgz(cli.bundleRoot) : null
  const base = {
    nodePath: cli?.nodePath ?? process.execPath,
    cliPath: cli?.cliPath ?? '',
    bundleRoot: cli?.bundleRoot ?? null,
    templatesDir,
    tgzPath,
    dshHome,
    profileDir,
  }
  if (cli === null) return { ...base, available: false, reason: 'no-cli' }
  if (!profileHasPlugin(profileDir)) return { ...base, available: false, reason: 'no-plugin' }
  // 便携包形态下模板与 tgz 必须成对出现：缺 tgz 说明包不完整。
  if (cli.bundleRoot !== null && templatesDir !== null && tgzPath === null) {
    return { ...base, available: false, reason: 'no-package' }
  }
  return { ...base, available: true, reason: null }
}

/**
 * 优先使用便携包自带的运行时；否则用宿主进程正在跑的这一份。
 *
 * 桌面应用里 process.execPath 是 Electron 可执行文件、process.argv[1] 指向
 * app.asar 里的某个模块，因此还要按 argv1 / execPath 向上找 dsh CLI。
 */
function detectDshCli(dshHome: string): DshCli | null {
  const bundleRoot = resolve(dshHome, '..')
  const bundleNode = process.platform === 'win32'
    ? join(bundleRoot, 'program', 'node', 'node.exe')
    : join(bundleRoot, 'program', 'node', 'bin', 'node')
  const bundleCli = join(bundleRoot, 'program', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  if (existsSync(bundleNode) && existsSync(bundleCli)) {
    return { nodePath: bundleNode, cliPath: bundleCli, bundleRoot }
  }
  const argv1 = typeof process.argv[1] === 'string' ? process.argv[1] : ''
  if (argv1 !== '' && isDshCliEntry(argv1)) {
    return { nodePath: process.execPath, cliPath: argv1, bundleRoot: null }
  }
  const nearArgv = findDshCliNear(argv1)
  if (nearArgv !== null) return { nodePath: process.execPath, cliPath: nearArgv, bundleRoot: null }
  const nearExe = findDshCliNear(process.execPath)
  if (nearExe !== null) return { nodePath: process.execPath, cliPath: nearExe, bundleRoot: null }
  // 桌面应用：<安装目录>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js
  const exeDir = dirname(process.execPath)
  for (const rel of [join('resources', 'app.asar', 'dsh'), join('resources', 'app', 'dsh')]) {
    const cli = join(exeDir, rel, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    if (existsSync(cli)) return { nodePath: process.execPath, cliPath: cli, bundleRoot: null }
  }
  return null
}

/** 候选路径本身是不是 dsh CLI 入口。 */
function isDshCliEntry(candidate: string): boolean {
  const normalized = candidate.replace(/\\/g, '/')
  return normalized.includes('/@deepseek-ai/dsh/lib/bin.js') || normalized.includes('/@deepseek-ai/dsh/bin.js')
}

/** 从入口（或任意模块）向上找 dsh CLI（最多 8 层）。 */
function findDshCliNear(entry: string): string | null {
  if (entry === '') return null
  let dir = dirname(resolve(entry))
  for (let depth = 0; depth < 8; depth += 1) {
    const candidates = [
      join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
      join(dir, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
      join(dir, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    ]
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/** 便携包 program/packages 里的插件 tgz（只用于诊断/提示，不用于安装）。 */
function findBundleTgz(bundleRoot: string): string | null {
  const packagesDir = join(bundleRoot, 'program', 'packages')
  try {
    for (const entry of readdirSync(packagesDir)) {
      if (entry.startsWith('dsh-biz-bridge-') && entry.endsWith('.tgz')) return join(packagesDir, entry)
    }
  } catch {
    return null
  }
  return null
}

/** profile 的插件是否已安装（只看 package.json 的 dependencies 键，不推断版本）。 */
function profileHasPlugin(profileDir: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, unknown>
    }
    return typeof manifest.dependencies === 'object'
      && manifest.dependencies !== null
      && typeof manifest.dependencies['dsh-biz-bridge'] === 'string'
  } catch {
    return false
  }
}

/** spawn 结果的统一形状。 */
export interface StartOutcome {
  ok: boolean
  /** 短码：`started` / `already-running` / `already-starting` / `foreign-instance` / `no-cli` / `no-plugin` / `no-package` / `spawn-failed` / `timeout`。 */
  status: string
  runtime: ServiceProbe | null
  /** 面向人的补充说明。 */
  message?: string
}

export interface StopOutcome {
  ok: boolean
  /** 短码：`stopped` / `not-running` / `graceful` / `killed`。 */
  status: string
  message?: string
}

/** patch 里必须有这行：runtime 子路径入口。缺了说明 profile 加载的是面板而不是服务。 */
const RUNTIME_ENTRY_MARKER = 'dsh-biz-bridge/runtime'

/** 用户自写 patch 时追加的受管块（不覆盖原有内容）。 */
const MANAGED_PATCH_BLOCK = `
# ── 由业务桥接服务的 GUI 面板托管器追加 ─────────────────────────────
# 服务 profile 必须显式挂 runtime 子路径入口，并把随包 patch 的 GUI 面板行禁用；
# 否则 profile 里跑的是面板（包根 "." 出口），服务永远等不到 health。
# 数据根由 dshHomePath 推到 <DSH_HOME>/dsh-biz-bridge-home/runtime/。
- insert:
    - id: dsh-biz-bridge
      name: dsh-biz-bridge/runtime
      config:
        runtime:
          path: !!js "${BRIDGE_RUNTIME_PATH_EXPRESSION}"
        models:
          syncFromProfile: web
- id: bizbridge-panel
  disabled: true
`

/**
 * 把 profile patch 里 webserver 的端口改成期望值。
 *
 * 端口的唯一真相在 `service_config.port`；模板只是初值。改端口要重启生效，
 * 所以调用方必须保证服务当前没在跑（control 层把关）。
 * 只动 `- id: webserver` 块内的 `port:`，用户自写的其它 port 不受影响。
 *
 * @returns 是否真的改动了文件
 */
const WEBSERVER_PORT_RE = /(id:\s*webserver[\s\S]{0,600}?\n[ \t]*port:\s*)(\d+)/

export function syncPatchPort(patchPath: string, port: number): boolean {
  let text = ''
  try {
    if (!existsSync(patchPath)) return false
    text = readFileSync(patchPath, 'utf8')
  } catch {
    return false
  }
  const next = text.replace(WEBSERVER_PORT_RE, (_whole, head: string) => `${head}${String(port)}`)
  if (next === text) return false
  try {
    writeFileSync(patchPath, next, 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 旧 profile 的 runtime.path 归一化：把 `./runtime` 之类改写成
 * `!!js "dshHomePath('dsh-biz-bridge-home', 'runtime')"`。
 *
 * 只用于「已存在的 profile patch」（比如从旧便携包模板播种出来的），让数据根
 * 一次性迁到 DSH_HOME 下；找不到匹配就什么都不做。
 */
const RUNTIME_PATH_VALUE_RE = /(runtime:[ \t]*\n(?:[ \t]*#[^\n]*\n)*[ \t]*path:[ \t]*)([^\n]+)/

function ensureRuntimePathExpression(patchPath: string): boolean {
  let text = ''
  try {
    if (!existsSync(patchPath)) return false
    text = readFileSync(patchPath, 'utf8')
  } catch {
    return false
  }
  const wanted = `!!js "${BRIDGE_RUNTIME_PATH_EXPRESSION}"`
  const next = text.replace(RUNTIME_PATH_VALUE_RE, (_whole, head: string) => `${head}${wanted}`)
  if (next === text) return false
  try {
    writeFileSync(patchPath, next, 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 把 service_config 里的端口同步到**已存在**的 profile patch（不播种、不建目录），
 * 顺带归一化 runtime.path。保存配置时用；服务没装过就什么也不做。
 */
export function syncStoredPatchPort(config: ServiceConfig): boolean {
  const patch = join(resolveDshHome(), 'profiles', config.profile, 'cordis.patch.yml')
  const portChanged = syncPatchPort(patch, config.port)
  const pathChanged = ensureRuntimePathExpression(patch)
  return portChanged || pathChanged
}

/**
 * 播种/修复服务 profile 的 cordis.patch.yml。
 *
 * `dsh plugin add` 会给新 profile 生成一个空数组 `[]`，bundles 里的
 * `dsh-biz-bridge` 于是按随包 patch 加载 —— 那是 panel 入口。这里保证 patch 里
 * 有模板全文（首次）或至少追加 runtime 入口行 + 禁用面板行（用户自写过时）。
 * 便携包优先用随包模板（多 Office 技能两行）；宿主模式用内置模板。
 * 两种情况最后都把 webserver 端口与 runtime.path 对齐。
 */
function ensureProfilePatch(env: HostingEnv, config: ServiceConfig): void {
  const patch = join(env.profileDir, 'cordis.patch.yml')
  mkdirSync(env.profileDir, { recursive: true })
  let text = ''
  try {
    text = existsSync(patch) ? readFileSync(patch, 'utf8') : ''
  } catch {
    text = ''
  }
  if (text.includes(RUNTIME_ENTRY_MARKER)) {
    // 已有受管 patch：只把端口/runtime.path 对齐到当前配置（调用方已把关「没在跑」）。
    syncPatchPort(patch, config.port)
    ensureRuntimePathExpression(patch)
    return
  }
  const meaningful = text
    .split('\n')
    .filter(line => line.trim() !== '' && !line.trim().startsWith('#'))
    .join('\n')
    .trim()
  if (meaningful === '' || meaningful === '[]') {
    const bundleTemplate = env.templatesDir === null ? null : join(env.templatesDir, 'cordis.patch.yml')
    if (bundleTemplate !== null && existsSync(bundleTemplate)) {
      copyFileSync(bundleTemplate, patch)
    } else {
      writeFileSync(patch, renderProfilePatch(config.port), 'utf8')
    }
  } else {
    appendFileSync(patch, MANAGED_PATCH_BLOCK, 'utf8')
  }
  syncPatchPort(patch, config.port)
  ensureRuntimePathExpression(patch)
}

/** 子进程环境：桌面宿主用 Electron 可执行文件当 node，必须显式按纯 Node 运行。 */
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  if (process.versions.electron !== undefined) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

/** 同进程内的启动互斥状态。 */
let inFlightStart: Promise<StartOutcome> | null = null

/**
 * 启动服务（对外）：同进程内只允许一个 start 在飞，第二个立即返回
 * `already-starting` —— 双宿主/双击按钮并发时不会重复 spawn 子进程。
 * 跨进程（两个 dsh 实例各点一次）靠端口冲突兜底：后起的那个会一直等不到
 * health，最终 timeout，不会真的起出第二个服务。
 */
export async function startService(options: { store: ServiceStore; env?: HostingEnv; startTimeoutMs?: number }): Promise<StartOutcome> {
  if (inFlightStart !== null) {
    return {
      ok: false,
      status: 'already-starting',
      runtime: null,
      message: 'another start is already in flight',
    }
  }
  const pending = startServiceInner(options)
  inFlightStart = pending
  try {
    return await pending
  } finally {
    inFlightStart = null
  }
}

/** 启动服务本体：探测已有实例 → 检查运行时/profile → detached spawn → 等健康。 */
async function startServiceInner(options: { store: ServiceStore; env?: HostingEnv; startTimeoutMs?: number }): Promise<StartOutcome> {
  const { store } = options
  // 配置是启动的唯一真相：profile / 端口都先读表，再据此探测运行时。
  const config = store.readConfig()
  const env = options.env ?? detectHostingEnv(config.profile)
  const existing = await probeService({ store, readLogs: false })
  if (existing.state === 'running') {
    return { ok: false, status: 'already-running', runtime: existing, message: `service already running (pid ${existing.row?.pid})` }
  }
  // 端口被别的 DSH_HOME 的实例占着：本 home 没有它的句柄，spawn 只会撞端口等超时。
  if (existing.state === 'external') {
    return {
      ok: false,
      status: 'foreign-instance',
      runtime: existing,
      message: `port ${config.port} is held by an instance from another DSH_HOME${existing.external?.pid !== null && existing.external?.pid !== undefined ? ` (pid ${existing.external.pid})` : ''}; stop it first or change the service port`,
    }
  }
  // pid 已不在：补一条 killed，把「自己关掉」与「被别人关掉」在流水里分开。
  if (existing.state === 'stale' && existing.row !== null) {
    appendKilled(store, existing.row, 'pid no longer alive before start')
  }
  if (!env.available) {
    const reason = env.reason ?? 'no-cli'
    // 前置检查失败也落一条 failed（复盘 P2-4）：事后能从流水区分「没装」与「没启动」。
    recordFailed(store, config.host, config.port, null, `unavailable: ${reason}: ${unavailableMessage(env, config)}`)
    return { ok: false, status: reason, runtime: existing, message: unavailableMessage(env, config) }
  }
  ensureProfilePatch(env, config)

  // 子进程 stdio 落到 panel-spawn.log（复盘 P2-1）：秒退时面板与流水能看到原因，
  // 而不是只有 90 秒后的一条 timeout。日志不可写时退回 ignore，不阻止启动。
  const spawnLogPath = join(bridgeRuntimeDir(env.dshHome), 'logs', 'panel-spawn.log')
  let spawnLogFd: number | null = null
  try {
    mkdirSync(dirname(spawnLogPath), { recursive: true })
    spawnLogFd = openSync(spawnLogPath, 'a')
  } catch {
    spawnLogFd = null
  }
  const child = spawn(env.nodePath, [env.cliPath, '--profile', config.profile], {
    cwd: env.bundleRoot ?? env.dshHome,
    env: childEnv(),
    detached: true,
    windowsHide: true,
    stdio: spawnLogFd === null ? 'ignore' : ['ignore', spawnLogFd, spawnLogFd],
  })
  if (spawnLogFd !== null) {
    // 子进程继承了这个 fd，父进程关闭自己的副本即可。
    try { closeSync(spawnLogFd) } catch { /* ignore */ }
  }
  child.unref()
  const timeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS
  if (child.pid === undefined) {
    recordFailed(store, config.host, config.port, null, 'spawn did not return a pid')
    return { ok: false, status: 'spawn-failed', runtime: existing, message: 'spawn did not return a pid' }
  }
  const probe = await waitForRunning(store, timeoutMs)
  if (probe.state === 'running') return { ok: true, status: 'started', runtime: probe }
  const tail = spawnLogTail(spawnLogPath, 20)
  const detail = `started pid ${child.pid} but health did not answer within ${Math.round(timeoutMs / 1000)}s`
    + (tail === '' ? '' : `; spawn log tail:\n${tail}`)
  recordFailed(store, config.host, config.port, child.pid, detail)
  return { ok: false, status: 'timeout', runtime: probe, message: detail }
}

/** 不可启动时给用户看的可执行提示。 */
function unavailableMessage(env: HostingEnv, config: ServiceConfig): string {
  if (env.reason === 'no-plugin') {
    return `profile "${config.profile}" has no dsh-biz-bridge plugin; install it with: dsh plugin --profile ${config.profile} add <path-to-tgz>`
  }
  if (env.reason === 'no-package') {
    return 'portable bundle is incomplete: program/packages has no dsh-biz-bridge-*.tgz'
  }
  return 'cannot locate a usable dsh CLI from this host; start the panel from a dsh runtime or a portable bundle'
}

/** 读 spawn 日志末尾若干行，附在失败原因里（复盘 P2-1）；读不到返回空串。 */
function spawnLogTail(file: string, lines: number): string {
  try {
    const text = readFileSync(file, 'utf8').trimEnd()
    if (text === '') return ''
    return text.split(/\r?\n/).slice(-lines).join('\n').slice(-4000)
  } catch {
    return ''
  }
}

/** 追加一条 failed（写失败不影响主流程）。 */
function recordFailed(store: ServiceStore, host: string, port: number, pid: number | null, detail: string): void {
  try {
    store.appendEvent({ event: 'failed', host, port, version: ownVersion(), detail, ...(pid === null ? {} : { pid }) })
  } catch {
    // 记录失败不阻塞
  }
}

/** 追加一条 killed（写失败不影响主流程）。 */
function appendKilled(store: ServiceStore, row: ServiceEventRow, detail: string): void {
  try {
    store.appendEvent({
      event: 'killed',
      issuedAt: new Date().toISOString(),
      detail,
      ...(row.uid === null ? {} : { uid: row.uid }),
      ...(row.pid === null ? {} : { pid: row.pid }),
      ...(row.host === null ? {} : { host: row.host }),
      ...(row.port === null ? {} : { port: row.port }),
      ...(row.version === null ? {} : { version: row.version }),
    })
  } catch {
    // 记录失败不阻塞
  }
}

/** 轮询直到 state=running 或超时。 */
export async function waitForRunning(store: ServiceStore, timeoutMs: number, intervalMs = 700): Promise<ServiceProbe> {
  const deadline = Date.now() + timeoutMs
  let last = await probeService({ store, readLogs: false })
  while (probeIsUp(last) === false && Date.now() < deadline) {
    await new Promise(resolvePromise => setTimeout(resolvePromise, intervalMs))
    last = await probeService({ store, readLogs: false })
  }
  return last
}

function probeIsUp(probe: ServiceProbe): boolean {
  return probe.state === 'running'
}

/**
 * 停止服务：从实例流水取最后一条 `started`（句柄候选）→ 用它的字段现算 esign
 * → POST `/bizbridge/shutdown` 让服务自己退出 → 等进程消失；超过宽限期强杀。
 * 管理面不存任何秘密：esign 是「读过那行启动记录」的证明，现算现用。
 */
export async function stopService(options: { store: ServiceStore; graceMs?: number }): Promise<StopOutcome> {
  const { store } = options
  const probe = await probeService({ store, readLogs: false })
  const row = probe.row
  if (row === null || row.pid === null) {
    return { ok: true, status: 'not-running' }
  }
  if (!isProcessAlive(row.pid)) {
    appendKilled(store, row, 'pid already gone when stopping')
    return { ok: true, status: 'not-running', message: 'recorded process was already gone' }
  }
  const requested = await requestShutdown(row)
  const graceMs = options.graceMs ?? STOP_GRACE_MS
  const exited = await waitForExit(row.pid, graceMs)
  if (exited) {
    return {
      ok: true,
      status: requested ? 'stopped' : 'graceful',
      message: requested ? 'shutdown accepted' : 'process exited without shutdown ack',
    }
  }
  killTarget(row.pid)
  appendKilled(store, row, 'grace period elapsed; killed')
  return { ok: true, status: 'killed', message: `killed pid ${row.pid}` }
}

/** 用流水行的字段现算 esign，请求运行中的服务优雅退出。 */
async function requestShutdown(row: ServiceEventRow): Promise<boolean> {
  if (row.uid === null || row.pid === null || row.host === null || row.port === null || row.version === null) return false
  try {
    const esign = computeEsign({
      uid: row.uid,
      issuedAt: row.issuedAt,
      pid: row.pid,
      host: row.host,
      port: row.port,
      version: row.version,
    })
    const response = await fetch(`${originOf({ host: row.host, port: row.port })}/bizbridge/shutdown`, {
      method: 'POST',
      headers: { 'x-bizbridge-esign': esign },
      signal: AbortSignal.timeout(2000),
    })
    return response.ok
  } catch {
    return false
  }
}

async function waitForExit(pid: number, timeoutMs: number, intervalMs = 250): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true
    await new Promise(resolvePromise => setTimeout(resolvePromise, intervalMs))
  }
  return !isProcessAlive(pid)
}

/** 强杀：Windows 用 taskkill /T 连子进程树；其它平台 SIGKILL。 */
function killTarget(pid: number): void {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      process.kill(pid, 'SIGKILL')
    }
  } catch {
    // 进程已消失
  }
}

/** 让子进程类型在 esbuild 侧被保留（仅类型用途，运行时不需要）。 */
export type { ChildProcess }
