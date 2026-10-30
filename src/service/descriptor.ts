/**
 * 服务描述符（P3）：runtime 进程写、panel 进程读的跨进程发现契约。
 *
 * 为什么落在 `<DSH_HOME>/bizbridge/service.json` 而不是插件的 `runtime.path`：
 * panel 跑在 web profile，它并不知道 bizbridge profile 把 runtime 目录放在哪儿；
 * 两边唯一共同的事实是「同一个 DSH_HOME」。
 *
 * 生命周期：runtime 启动成功后**原子写**（先写 .tmp 再 rename），正常退出时删。
 * 进程被强杀时文件会残留 —— 读者必须用 `probeService()` 校验 pid/端口/健康，
 * 不能只信文件存在（见 probe 的 `stale` 判定）。
 *
 * 令牌：runtime 每次启动生成一枚一次性 token 写进描述符，只给本机 panel 用
 * （调用 `/bizbridge/shutdown`）。它不进任何对外响应、不落日志。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 结构版本。加字段不改它，改既有字段语义才升。 */
export const SERVICE_DESCRIPTOR_SCHEMA = 1

export interface ServiceDescriptor {
  schema: number
  /** runtime 进程 pid（用于存活探测与强杀兜底）。 */
  pid: number
  /** HTTP 监听地址（IPv4/IPv6 字面量）。 */
  host: string
  port: number
  /** ISO 时间；panel 用来算 uptime。 */
  startedAt: string
  /** 本机 panel → runtime 的鉴权令牌（shutdown）。 */
  token: string
  /** 插件版本（package.json version）。 */
  version: string
  /** 服务运行所在 profile 名；被嵌入运行时为 null。 */
  profile: string | null
  /** 运行根（= 插件配置 runtime.path 归一化后的绝对路径）。 */
  runtimeRoot: string
  /** 日志目录与当天日志文件名（panel 读日志尾部）。 */
  logsDir: string
  /** rtdb 文件（诊断展示）。 */
  dbFile: string
  dshHome: string
}

/** DSH_HOME：便携包启动器与 dsh 自身都会设；取不到退回 ~/.dsh。 */
export function resolveDshHome(): string {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv
  return join(homedir(), '.dsh')
}

/** 描述符目录（`<DSH_HOME>/bizbridge`）。 */
export function serviceDir(dshHome: string = resolveDshHome()): string {
  return join(dshHome, 'bizbridge')
}

/** 描述符文件绝对路径。 */
export function serviceFilePath(dshHome: string = resolveDshHome()): string {
  return join(serviceDir(dshHome), 'service.json')
}

/**
 * 读描述符。文件不存在 / JSON 损坏 / schema 不认识 → null（panel 据此判「没在跑」）。
 * 不会抛：探测路径上任何异常都不该让面板 500。
 */
export function readServiceDescriptor(path: string = serviceFilePath()): ServiceDescriptor | null {
  let raw: string
  try {
    if (!existsSync(path)) return null
    raw = readFileSync(path, 'utf8')
  } catch {
    return null
  }
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.schema !== SERVICE_DESCRIPTOR_SCHEMA) return null
  if (typeof record.pid !== 'number' || !Number.isSafeInteger(record.pid) || record.pid <= 0) return null
  if (typeof record.port !== 'number' || !Number.isSafeInteger(record.port) || record.port <= 0) return null
  if (typeof record.token !== 'string' || record.token === '') return null
  return {
    schema: SERVICE_DESCRIPTOR_SCHEMA,
    pid: record.pid,
    host: typeof record.host === 'string' ? record.host : '127.0.0.1',
    port: record.port,
    startedAt: typeof record.startedAt === 'string' ? record.startedAt : new Date().toISOString(),
    token: record.token,
    version: typeof record.version === 'string' ? record.version : 'unknown',
    profile: typeof record.profile === 'string' ? record.profile : null,
    runtimeRoot: typeof record.runtimeRoot === 'string' ? record.runtimeRoot : '',
    logsDir: typeof record.logsDir === 'string' ? record.logsDir : '',
    dbFile: typeof record.dbFile === 'string' ? record.dbFile : '',
    dshHome: typeof record.dshHome === 'string' ? record.dshHome : resolveDshHome(),
  }
}

/** 原子写：同目录 .tmp 写完 rename，读者永远看不到半截 JSON。 */
export function writeServiceDescriptor(descriptor: ServiceDescriptor, path: string = serviceFilePath()): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(descriptor, null, 2)}\n`, 'utf8')
  renameSync(tmp, path)
}

/** 删描述符（只删自己的：调用方应先比对 pid，避免误删别的实例的文件）。 */
export function removeServiceDescriptor(path: string = serviceFilePath()): void {
  try {
    rmSync(path, { force: true })
  } catch {
    // 删除失败不影响退出路径
  }
}

/** pid 是否存活。EPERM 说明进程存在但无权限（跨用户），按存活处理。 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return (error as { code?: string } | null)?.code === 'EPERM'
  }
}

/** 描述符里的 origin（拼接 host:port；IPv6 字面量补方括号）。 */
export function originOf(descriptor: Pick<ServiceDescriptor, 'host' | 'port'>): string {
  const host = descriptor.host.includes(':') && !descriptor.host.startsWith('[')
    ? `[${descriptor.host}]`
    : descriptor.host
  return `http://${host}:${descriptor.port}`
}
