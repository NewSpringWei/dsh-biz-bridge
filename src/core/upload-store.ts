/**
 * 能力通道的直传附件暂存（方案 A：SDK 直连桥接上传，§6.4.4 扩展）。
 *
 * 业务系统不必再提供附件上传接口：SDK 把文件 POST 到
 * `/bizbridge/cap/<client>/<slug>/upload`，桥接按 client 归属暂存在内存；
 * 随后的 chat 请求只带 `{ type, id, name, mime }`，入站附件准备阶段按 id 读本地字节
 * ——不发起 HTTP 回拉，也就没有 SSRF 面，也不需要业务系统把内网地址放进白名单。
 *
 * 生命周期：短 TTL + 容量上限，过期条目在读写时惰性清理；chat 消费后不删除
 * （同一附件允许被用户重复发送），由 TTL 兜底回收。桥接重启后条目失效，SDK 会提示重新上传。
 */

import { createHash, randomUUID } from 'node:crypto'

/** 暂存条目的存活时间（毫秒）。 */
const DEFAULT_TTL_MS = 30 * 60 * 1000
/** 暂存条目数上限；超出先清过期，仍超出丢最旧的。 */
const DEFAULT_MAX_ENTRIES = 200

/** 一份已上传待消费的附件。 */
export interface UploadedBlob {
  /** 不可猜测的引用 id（chat 请求里的 `bridge-upload:<id>`）。 */
  id: string
  /** 上传者 client（读取时校验归属，防止跨 client 引用）。 */
  clientId: string
  /** 已净化的文件名。 */
  name: string
  /** 上传时声明的媒体类型（可为 null）。 */
  mime: string | null
  bytes: number
  sha256: string
  data: Uint8Array
  createdAt: number
}

export interface UploadStoreOptions {
  ttlMs?: number
  maxEntries?: number
  /** 测试可注入时钟。 */
  now?: () => number
}

/** 上传暂存区（进程内内存；POC 规模足够，重启即失效）。 */
export class BridgeUploadStore {
  private readonly entries = new Map<string, UploadedBlob>()
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly now: () => number

  constructor(options: UploadStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.now = options.now ?? Date.now
  }

  /** 存入一份字节，返回不可猜测的 id 与摘要。 */
  create(input: { clientId: string; name: string; mime: string | null; data: Uint8Array }): UploadedBlob {
    this.sweep()
    const blob: UploadedBlob = {
      id: randomUUID().replace(/-/g, ''),
      clientId: input.clientId,
      name: input.name,
      mime: input.mime,
      bytes: input.data.byteLength,
      sha256: createHash('sha256').update(input.data).digest('hex'),
      data: input.data,
      createdAt: this.now(),
    }
    this.entries.set(blob.id, blob)
    this.trim()
    return blob
  }

  /** 按 id 读取；归属不符（别的 client）与过期一律当作不存在。 */
  readForClient(clientId: string, id: string): UploadedBlob | null {
    const blob = this.entries.get(id)
    if (blob === undefined) return null
    if (this.now() - blob.createdAt > this.ttlMs) {
      this.entries.delete(id)
      return null
    }
    return blob.clientId === clientId ? blob : null
  }

  /** 删除过期条目，返回清理数。 */
  sweep(): number {
    const cutoff = this.now() - this.ttlMs
    let removed = 0
    for (const [id, blob] of this.entries) {
      if (blob.createdAt <= cutoff) {
        this.entries.delete(id)
        removed += 1
      }
    }
    return removed
  }

  private trim(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next()
      if (oldest.done === true) return
      this.entries.delete(oldest.value)
    }
  }

  /** 当前暂存条目数（健康检查/测试用）。 */
  get size(): number {
    return this.entries.size
  }
}
