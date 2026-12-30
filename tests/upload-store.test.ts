/**
 * 能力通道附件暂存：TTL / 归属之外的轻量资源保护。
 * per-client 与全局字节上限超限时拒绝新上传，不挤占其他 client。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BridgeUploadStore } from '../src/core/upload-store.ts'
import { PayloadTooLargeError } from '../src/shared/errors.ts'

function data(bytes: number): Uint8Array {
  return new Uint8Array(bytes)
}

test('上传暂存：单 client 超过字节上限时拒绝新上传，不影响其他 client', () => {
  const store = new BridgeUploadStore({ maxBytesPerClient: 10, maxTotalBytes: 100 })
  const first = store.create({ clientId: 'a', name: 'a1.txt', mime: 'text/plain', data: data(6) })
  assert.throws(
    () => store.create({ clientId: 'a', name: 'a2.txt', mime: 'text/plain', data: data(5) }),
    (error: unknown) => error instanceof PayloadTooLargeError,
  )
  // 第一次上传仍可读；被拒绝的上传没有进入暂存。
  assert.equal(store.readForClient('a', first.id)?.bytes, 6)
  assert.equal(store.size, 1)

  const other = store.create({ clientId: 'b', name: 'b1.txt', mime: 'text/plain', data: data(5) })
  assert.equal(store.readForClient('b', other.id)?.bytes, 5)
  assert.equal(store.readForClient('a', other.id), null, '读取按 client 归属校验')
})

test('上传暂存：全局字节上限包含所有 client；达到上限时拒绝新上传而非淘汰他人', () => {
  const store = new BridgeUploadStore({ maxBytesPerClient: 100, maxTotalBytes: 10 })
  const first = store.create({ clientId: 'a', name: 'a1.txt', mime: 'text/plain', data: data(6) })
  assert.throws(
    () => store.create({ clientId: 'b', name: 'b1.txt', mime: 'text/plain', data: data(5) }),
    (error: unknown) => error instanceof PayloadTooLargeError,
  )
  const second = store.create({ clientId: 'b', name: 'b2.txt', mime: 'text/plain', data: data(4) })
  assert.equal(store.size, 2)
  assert.equal(store.readForClient('a', first.id)?.bytes, 6)
  assert.equal(store.readForClient('b', second.id)?.bytes, 4)
})

test('上传暂存：过期条目先被清理，腾出的额度可再用；极端入参不合法时构造报错', () => {
  let now = 0
  const store = new BridgeUploadStore({ maxBytesPerClient: 5, maxTotalBytes: 5, ttlMs: 100, now: () => now })
  store.create({ clientId: 'a', name: 'a.txt', mime: 'text/plain', data: data(5) })
  assert.throws(
    () => store.create({ clientId: 'a', name: 'a2.txt', mime: 'text/plain', data: data(1) }),
    (error: unknown) => error instanceof PayloadTooLargeError,
  )
  now = 101
  const after = store.create({ clientId: 'a', name: 'a3.txt', mime: 'text/plain', data: data(5) })
  assert.equal(store.readForClient('a', after.id)?.bytes, 5)
  assert.throws(() => new BridgeUploadStore({ maxTotalBytes: 0 }), TypeError)
  assert.throws(() => new BridgeUploadStore({ maxBytesPerClient: 0 }), TypeError)
})
