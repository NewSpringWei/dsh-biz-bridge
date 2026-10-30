/**
 * 宿主环境与进程判定的最小工具集（P3）。
 *
 * 历史上这里放过「服务描述符」`<DSH_HOME>/bizbridge/service.json`（runtime 写、
 * panel 读的跨进程发现文件）。P3 改造后这套契约整体收进 SQLite 的
 * `service_instance_log`（见 `store.ts`），跨进程发现不再依赖任何文件：
 *
 *   - 句柄来源 = 流水里最后一条 `started` 行
 *   - 存活判定 = pid 仍在 + `GET /bizbridge/health` 自证（见 `probe.ts`）
 *
 * 只留下三个仍然通用的工具：DSH_HOME 解析、pid 存活判定、origin 拼接。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

/** DSH_HOME：便携包启动器与 dsh 自身都会设；取不到退回 ~/.dsh。 */
export function resolveDshHome(): string {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv
  return join(homedir(), '.dsh')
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

/** 由 host/port 拼 origin（IPv6 字面量补方括号）。 */
export function originOf(target: { host: string; port: number }): string {
  const host = target.host.includes(':') && !target.host.startsWith('[')
    ? `[${target.host}]`
    : target.host
  return `http://${host}:${target.port}`
}
