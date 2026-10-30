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
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import {
  isProcessAlive,
  originOf,
  readServiceDescriptor,
  removeServiceDescriptor,
  resolveDshHome,
  serviceFilePath,
  type ServiceDescriptor,
} from './descriptor.ts'
import { probeService, type ServiceProbe } from './probe.ts'

/** 服务 profile 名（与随包 cordis.patch.yml / 模板约定一致）。 */
export const SERVICE_PROFILE = 'bizbridge'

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
export function detectHostingEnv(): HostingEnv {
  const dshHome = resolveDshHome()
  const profileDir = join(dshHome, 'profiles', SERVICE_PROFILE)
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
async function ensureProfile(env: HostingEnv): Promise<{ ok: boolean; message?: string }> {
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
      await runCli(env, ['plugin', '--profile', SERVICE_PROFILE, 'remove', 'dsh-biz-bridge'])
    }
    const add = await runCli(env, ['plugin', '--profile', SERVICE_PROFILE, 'add', env.tgzPath ?? ''])
    if (!add.ok) return { ok: false, message: `plugin add failed: ${trim(add.stderr) || trim(add.stdout)}` }
  }
  ensureProfilePatch(env)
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
 * 播种/修复 bizbridge profile 的 cordis.patch.yml。
 *
 * `dsh plugin add` 会给新 profile 生成一个空数组 `[]`，bundles 里的
 * `dsh-biz-bridge` 于是按随包 patch 加载 —— 那是 panel 入口。这里保证 patch 里
 * 有模板全文（首次）或至少追加 runtime 入口行 + 禁用面板行（用户自写过时）。
 */
function ensureProfilePatch(env: HostingEnv): void {
  const patch = join(env.profileDir, 'cordis.patch.yml')
  const template = join(env.templatesDir ?? '', 'cordis.patch.yml')
  mkdirSync(env.profileDir, { recursive: true })
  let text = ''
  try {
    text = existsSync(patch) ? readFileSync(patch, 'utf8') : ''
  } catch {
    text = ''
  }
  if (text.includes(RUNTIME_ENTRY_MARKER)) return
  const meaningful = text
    .split('\n')
    .filter(line => line.trim() !== '' && !line.trim().startsWith('#'))
    .join('\n')
    .trim()
  if (meaningful === '' || meaningful === '[]') {
    copyFileSync(template, patch)
    return
  }
  appendFileSync(patch, MANAGED_PATCH_BLOCK, 'utf8')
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

/**
 * 启动服务（对外）：同进程内只允许一个 start 在飞，第二个立即返回
 * `already-starting` —— 双宿主/双击按钮并发时不会重复 spawn 子进程。
 * 跨进程（两个 dsh 实例各点一次）靠端口冲突兜底：后起的那个会一直等不到
 * health，最终 timeout，不会真的起出第二个服务。
 */
export async function startService(options: { env?: HostingEnv; startTimeoutMs?: number } = {}): Promise<StartOutcome> {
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

/** 同进程内的启动互斥状态。 */
let inFlightStart: Promise<StartOutcome> | null = null

/** 启动服务本体：探测已有实例 → 确保 profile → detached spawn → 等健康。 */
async function startServiceInner(options: { env?: HostingEnv; startTimeoutMs?: number } = {}): Promise<StartOutcome> {
  const env = options.env ?? detectHostingEnv()
  const existing = await probeService({ readLogs: false })
  if (existing.state === 'running') {
    return { ok: false, status: 'already-running', runtime: existing, message: `service already running (pid ${existing.descriptor?.pid})` }
  }
  if (!env.available) {
    return { ok: false, status: env.reason ?? 'no-bundle', runtime: existing, message: 'not a portable bundle; provision the profile manually' }
  }
  // 残留描述符：进程已死但文件还在，先清掉再启动
  if (existing.state === 'stale') removeServiceDescriptor()
  const prepared = await ensureProfile(env)
  if (!prepared.ok) return { ok: false, status: 'spawn-failed', runtime: existing, message: prepared.message }

  const child = spawn(env.nodePath, [env.cliPath, '--profile', SERVICE_PROFILE], {
    cwd: env.bundleRoot ?? env.dshHome,
    env: { ...process.env },
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  })
  child.unref()
  if (child.pid === undefined) {
    return { ok: false, status: 'spawn-failed', runtime: existing, message: 'spawn did not return a pid' }
  }
  const probe = await waitForRunning(options.startTimeoutMs ?? START_TIMEOUT_MS)
  if (probe.state === 'running') return { ok: true, status: 'started', runtime: probe }
  return {
    ok: false,
    status: 'timeout',
    runtime: probe,
    message: `service did not become healthy within ${Math.round((options.startTimeoutMs ?? START_TIMEOUT_MS) / 1000)}s`,
  }
}

/** 轮询直到 state=running 或超时。 */
export async function waitForRunning(timeoutMs: number, intervalMs = 700): Promise<ServiceProbe> {
  const deadline = Date.now() + timeoutMs
  let last = await probeService({ readLogs: false })
  while (probeIsUp(last) === false && Date.now() < deadline) {
    await new Promise(resolvePromise => setTimeout(resolvePromise, intervalMs))
    last = await probeService({ readLogs: false })
  }
  return last
}

function probeIsUp(probe: ServiceProbe): boolean {
  return probe.state === 'running'
}

/**
 * 停止服务：先请求 `/bizbridge/shutdown`（带描述符 token），等进程退出；
 * 超过宽限期就强杀（Windows 用 taskkill /T 连带子进程树）。
 */
export async function stopService(options: { graceMs?: number } = {}): Promise<StopOutcome> {
  const descriptor = readServiceDescriptor()
  if (descriptor === null) {
    const probe = await probeService({ readLogs: false })
    if (probe.state === 'stopped') return { ok: true, status: 'not-running' }
    if (probe.descriptor !== null) return killDescriptor(probe.descriptor, options.graceMs ?? STOP_GRACE_MS, 'killed')
    return { ok: true, status: 'not-running' }
  }
  if (!isProcessAlive(descriptor.pid)) {
    removeServiceDescriptor()
    return { ok: true, status: 'not-running', message: 'recorded process was already gone' }
  }
  const requested = await requestShutdown(descriptor)
  const graceMs = options.graceMs ?? STOP_GRACE_MS
  const exited = await waitForExit(descriptor.pid, graceMs)
  if (exited) {
    removeServiceDescriptor()
    return { ok: true, status: requested ? 'stopped' : 'graceful', message: requested ? 'shutdown accepted' : 'process exited' }
  }
  const killed = killDescriptor(descriptor, 0, 'killed')
  return killed
}

async function requestShutdown(descriptor: ServiceDescriptor): Promise<boolean> {
  try {
    const response = await fetch(`${originOf(descriptor)}/bizbridge/shutdown`, {
      method: 'POST',
      headers: { 'x-bizbridge-token': descriptor.token },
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
function killDescriptor(descriptor: ServiceDescriptor, _graceMs: number, status: string): StopOutcome {
  const pid = descriptor.pid
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      process.kill(pid, 'SIGKILL')
    }
  } catch {
    // 进程已消失
  }
  removeServiceDescriptor()
  return { ok: true, status, message: `killed pid ${pid}` }
}

/** 让子进程类型在 esbuild 侧被保留（仅类型用途，运行时不需要）。 */
export type { ChildProcess }
