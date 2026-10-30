/**
 * 服务实例凭据（esign）— 从「那行启动记录」推导出来的一次性凭证。
 *
 * 思路：不保存任何明文秘密。服务启动时生成 `uid` / `issuedAt` 写进
 * `service_instance_log` 的 `started` 行；停止方（panel）从库里读同一行、
 * 用同样的字段重算一遍 esign 拼进请求头；服务端用自己的值算一遍做比对。
 *
 * 两边都不存 esign，也不存盐——盐是编译进代码的常量。因此 esign 的语义是
 * 「证明调用者读到过这条启动记录」，而不是安全边界：本地库能读就能算。
 * 它拦的是错停与串号，不是入侵。
 *
 * 输入字段全部是公开事实（pid / 监听地址 / 版本 / uuid / 时间），
 * 没有任何一项需要保密；这也是它比「明文 token」更稳妥的原因。
 */

import { createHash } from 'node:crypto'

/** 盐：域名分隔用，改它等于让所有历史记录的 esign 失效（正常不需改）。 */
export const ESIGN_SALT = 'dsh-biz-bridge/esign/v1'

/** esign 的输入：与 started 行一一对应。 */
export interface EsignFields {
  /** 实例 UUID（每次启动新生成）。 */
  uid: string
  /** started 行的创建时间（ISO-8601 UTC）。 */
  issuedAt: string
  /** 服务进程 pid。 */
  pid: number
  /** 监听地址。 */
  host: string
  /** 监听端口。 */
  port: number
  /** 插件版本。 */
  version: string
}

/**
 * 计算 esign。
 * 字段顺序固定，用 `\n` 分隔（避免 `12` + `3` 与 `1` + `23` 这类拼接歧义）。
 */
export function computeEsign(fields: EsignFields): string {
  const payload = [
    fields.uid,
    fields.issuedAt,
    String(fields.pid),
    fields.host,
    String(fields.port),
    fields.version,
  ].join('\n')
  return createHash('sha256').update(`${ESIGN_SALT}\n${payload}`).digest('base64url')
}

/** 恒定时间比较，避免按字节提前返回泄露前缀。 */
export function esignEquals(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  if (a.length !== b.length) return false
  return createHash('sha256').update(a).update(b).digest().equals(
    createHash('sha256').update(b).update(a).digest(),
  )
}
