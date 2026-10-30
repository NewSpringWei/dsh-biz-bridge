/**
 * 服务启停（P3，panel 侧）。
 *
 * 「托管环境」= 便携包形态：DSH_HOME 的兄弟目录里有 `program/`，其中带
 * node、dsh CLI、插件 tgz 与 profile 模板。web 面与桥接服务共用这一份
 * runtime，也共用同一份 node/CLI —— panel 进程内的 `process.execPath` 与
 * `process.argv[1]` 天然就是它们（便携包用 program/node/node.exe 起 dsh）。
 *
 * 普通 DSH 安装（~/.dsh）没有 program/ 目录：start 会明确返回 `no-bundle`，
 * 页面提示改用 `dsh-biz-bridge.cmd` / `dsh plugin add` 手工部署。托管环境的
 * 探测是**只读**的，任何缺失都不会让面板报错。
 *
 * 进程模型（红线 6）：detached 用 `node:child_process`，不走 `ctx.subprocess`。
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { computeEsign } from './esign.ts'
import { isProcessAlive, originOf, resolveDshHome } from './descriptor.ts'
import { probeService, type ServiceProbe } from './probe.ts'
import { ownVersion } from './runtime-endpoint.ts'
import type { ServiceConfig, ServiceEventRow, ServiceStore } from './store.ts'
import { DEFAULT_SERVICE_PROFILE } from './store.ts'

/** 服务 profile 名（缺省值；实际以 service_config.profile 为准）。 */
export const SERVICE_PROFILE = DEFAULT_SERVICE_PROFILE

/** 启动后等健康的上限（首次运行要装插件，宽一点）。 */
export const START_TIMEOUT_MS = 90_000

/** 停止时等优雅退出的上限，超时即强杀。 */
export const STOP_GRACE_MS = 8_000

/** 托管环境事实（只读探测结果）。 */
export interface HostingEnv {
  /** 能否托管（找到便携包 program/ 结构）。 */
  available: boolean
  /** 不可用原因短码：`no-bundle`（普通安装）/ `no-cli` / `no-package`。 */
  reason: string | null
  /** node 可执行文件。 */
  nodePath: string
  /** dsh CLI 入口（bin.js）。 */
  cliPath: string
  /** 便携包包根；不可用时 null。 */
  bundleRoot: string | null
  /** profile 模板目录（program/templates）。 */
  templatesDir: string | null
  /** 随包插件 tgz。 */
  tgzPath: string | null
  dshHome: string
  /** bizbridge profile 目录。 */
  profileDir: string
}

/** 探测托管环境。找不到时返回 available=false 与原因，不抛。 */
export function detectHostingEnv(profileName: string = SERVICE_PROFILE): HostingEnv {
  const dshHome = resolveDshHome()
  const profileDir = join(dshHome, 'profiles', profileName)
  const nodePath = process.execPath
  const argv1 = process.argv[1]
  const cliPath = typeof argv1 === 'string' && argv1 !== '' ? argv1 : ''
  const bundleRoot = resolve(dshHome, '..')
  const templatesDir = join(bundleRoot, 'program', 'templates')
  const packagesDir = join(bundleRoot, 'program', 'packages')
  let tgzPath: string | null = null
  try {
    if (existsSync(packagesDir)) {
      for (const entry of requireDir(packagesDir)) {
        if (entry.startsWith('dsh-biz-bridge-') && entry.endsWith('.tgz')) {
          tgzPath = join(packagesDir, entry)
          break
        }
      }
    }
  } catch {
    tgzPath = null
  }
  const hasTemplates = existsSync(join(templatesDir, 'cordis.patch.yml'))
  if (!hasTemplates || cliPath === '') {
    return {
      available: false,
      reason: cliPath === '' ? 'no-cli' : 'no-bundle',
      nodePath,
      cliPath,
      bundleRoot: null,
      templatesDir: null,
      tgzPath: null,
      dshHome,
      profileDir,
    }
  }
  if (tgzPath === null) {
    return {
      available: false,
      reason: 'no-package',
      nodePath,
      cliPath,
      bundleRoot,
      templatesDir,
      tgzPath: null,
      dshHome,
      profileDir,
    }
  }
  return { available: true, reason: null, nodePath, cliPath, bundleRoot, templatesDir, tgzPath, dshHome, profileDir }
}

/** readdir 的小包装（避免在模块顶层 import 一堆 fs 函数）。 */
function requireDir(dir: string): string[] {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = process.getBuiltinModule('node:fs') as typeof import('node:fs')
  return fs.readdirSync(dir)
}

/** spawn 结果的统一形状。 */
export interface StartOutcome {
  ok: boolean
  /** 短码：`started` / `already-running` / `no-bundle` / `spawn-failed` / `timeout`。 */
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

/** 确保 bizbridge profile 里有当前版本的插件，并把模板播进 profile（仅缺失时）。 */
async function ensureProfile(env: HostingEnv, config: ServiceConfig): Promise<{ ok: boolean; message?: string }> {
  const profilePackage = join(env.profileDir, 'package.json')
  const tgzName = basename(env.tgzPath ?? '')
  let needAdd = true
  if (existsSync(profilePackage)) {
    try {
      needAdd = !readFileSync(profilePackage, 'utf8').includes(tgzName)
    } catch {
      needAdd = true
    }
  }
  if (needAdd) {
    if (existsSync(profilePackage)) {
      await runCli(env, ['plugin', '--profile', config.profile, 'remove', 'dsh-biz-bridge'])
    }
    const add = await runCli(env, ['plugin', '--profile', config.profile, 'add', env.tgzPath ?? ''])
    if (!add.ok) return { ok: false, message: `plugin add failed: ${trim(add.stderr) || trim(add.stdout)}` }
  }
  ensureProfilePatch(env, config)
  return { ok: true }
}

/** patch 里必须有这行：runtime 子路径入口。缺了说明 profile 加载的是面板而不是服务。 */
const RUNTIME_ENTRY_MARKER = 'dsh-biz-bridge/runtime'

/** 用户自写 patch 时追加的受管块（不覆盖原有内容）。 */
const MANAGED_PATCH_BLOCK = `
# ── 由业务桥接服务的 web 面板托管器追加（P3）─────────────────────────
# 桥接 profile 必须显式挂 runtime 子路径入口，并把随包 patch 的 GUI 面板行禁用；
# 否则 profile 里跑的是面板（包根 "." 出口），服务永远等不到 health。
- insert:
    - id: dsh-biz-bridge
      name: dsh-biz-bridge/runtime
      config:
        runtime:
          path: ./runtime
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
 * 把 service_config 里的端口同步到**已存在**的 profile patch（不播种、不建目录）。
 * 保存配置时用；服务没装过就什么也不做。
 */
export function syncStoredPatchPort(config: ServiceConfig): boolean {
  const env = detectHostingEnv(config.profile)
  if (!env.available) return false
  return syncPatchPort(join(env.profileDir, 'cordis.patch.yml'), config.port)
}

/**
 * 播种/修复 bizbridge profile 的 cordis.patch.yml。
 *
 * `dsh plugin add` 会给新 profile 生成一个空数组 `[]`，bundles 里的
 * `dsh-biz-bridge` 于是按随包 patch 加载 —— 那是 panel 入口。这里保证 patch 里
 * 有模板全文（首次）或至少追加 runtime 入口行 + 禁用面板行（用户自写过时）。
 * 两种情况最后都把 webserver 端口对齐到 service_config。
 */
function ensureProfilePatch(env: HostingEnv, config: ServiceConfig): void {
  const patch = join(env.profileDir, 'cordis.patch.yml')
  const template = join(env.templatesDir ?? '', 'cordis.patch.yml')
  mkdirSync(env.profileDir, { recursive: true })
  let text = ''
  try {
    text = existsSync(patch) ? readFileSync(patch, 'utf8') : ''
  } catch {
    text = ''
  }
  if (text.includes(RUNTIME_ENTRY_MARKER)) {
    // 已有受管 patch：只把端口对齐到配置（改端口要重启生效，调用方已把关）。
    syncPatchPort(patch, config.port)
    return
  }
  const meaningful = text
    .split('\n')
    .filter(line => line.trim() !== '' && !line.trim().startsWith('#'))
    .join('\n')
    .trim()
  if (meaningful === '' || meaningful === '[]') {
    copyFileSync(template, patch)
  } else {
    appendFileSync(patch, MANAGED_PATCH_BLOCK, 'utf8')
  }
  syncPatchPort(patch, config.port)
}

/** 跑一次 CLI（同步等待，但不阻塞事件循环之外的其它工作；命令本身是子进程）。 */
function runCli(env: HostingEnv, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    const child = spawn(env.nodePath, [env.cliPath, ...args], {
      cwd: env.bundleRoot ?? env.dshHome,
      env: { ...process.env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', chunk => { stdout += String(chunk) })
    child.stderr?.on('data', chunk => { stderr += String(chunk) })
    child.on('error', error => resolvePromise({ ok: false, stdout, stderr: `${stderr}${String(error)}` }))
    child.on('close', (code) => resolvePromise({ ok: code === 0, stdout, stderr }))
  })
}

function trim(value: string): string {
  return value.trim().split('\n').slice(-3).join(' | ')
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

/** 启动服务本体：探测已有实例 → 确保 profile → detached spawn → 等健康。 */
async function startServiceInner(options: { store: ServiceStore; env?: HostingEnv; startTimeoutMs?: number }): Promise<StartOutcome> {
  const { store } = options
  // 配置是启动的唯一真相：profile / 端口都先读表，再据此探测托管环境。
  const config = store.readConfig()
  const env = options.env ?? detectHostingEnv(config.profile)
  const existing = await probeService({ store, readLogs: false })
  if (existing.state === 'running') {
    return { ok: false, status: 'already-running', runtime: existing, message: `service already running (pid ${existing.row?.pid})` }
  }
  // pid 已不在：补一条 killed，把「自己关掉」与「被别人关掉」在流水里分开。
  if (existing.state === 'stale' && existing.row !== null) {
    appendKilled(store, existing.row, 'pid no longer alive before start')
  }
  if (!env.available) {
    return { ok: false, status: env.reason ?? 'no-bundle', runtime: existing, message: 'not a portable bundle; provision the profile manually' }
  }
  const prepared = await ensureProfile(env, config)
  if (!prepared.ok) return { ok: false, status: 'spawn-failed', runtime: existing, message: prepared.message }

  const child = spawn(env.nodePath, [env.cliPath, '--profile', config.profile], {
    cwd: env.bundleRoot ?? env.dshHome,
    env: { ...process.env },
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  })
  child.unref()
  const timeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS
  if (child.pid === undefined) {
    recordFailed(store, config.host, config.port, null, 'spawn did not return a pid')
    return { ok: false, status: 'spawn-failed', runtime: existing, message: 'spawn did not return a pid' }
  }
  const probe = await waitForRunning(store, timeoutMs)
  if (probe.state === 'running') return { ok: true, status: 'started', runtime: probe }
  const detail = `started pid ${child.pid} but health did not answer within ${Math.round(timeoutMs / 1000)}s`
  recordFailed(store, config.host, config.port, child.pid, detail)
  return { ok: false, status: 'timeout', runtime: probe, message: detail }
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
