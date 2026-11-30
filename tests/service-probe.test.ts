/**
 * 服务探测（probe.ts）的状态判定。
 *
 * 覆盖 5 个分支与 1 条安全判定：
 *   - 无实例记录、端口没人听        → stopped
 *   - 有 started 行、pid 已死       → stale
 *   - pid 在、health 应答 ok        → running
 *   - health 自报 pid 与记录不一致  → unreachable（pid 复用防护）
 *   - 本 home 无实例、配置端口有应答 → external（别的 DSH_HOME 的实例）
 *   - 外部实例消失                  → 回到 stopped
 *
 * 用真实 HTTP server 与真实子进程，而不是 mock fetch / process.kill：
 * 探测的核心就是「pid 存活 + health 自证」这两个外部事实。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { ServiceStore } from '../src/service/store.ts'
import { probeService } from '../src/service/probe.ts'

interface FakeBridge {
  host: string
  port: number
  close: () => Promise<void>
}

/** 起一个只回答 /bizbridge/health 的假桥接；pid=undefined 表示 health 不带 pid。 */
async function startFakeBridge(options: { pid: number | undefined; version?: string }): Promise<FakeBridge> {
  const server: Server = createServer((req, res) => {
    if (req.url === '/bizbridge/health') {
      const body: Record<string, unknown> = { ok: true, uptimeMs: 1234, version: options.version ?? '0.2.0' }
      if (options.pid !== undefined) body.pid = options.pid
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"not found"}')
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fake bridge address unavailable')
  return {
    host: '127.0.0.1',
    port: address.port,
    close: () => new Promise<void>(resolve => { server.close(() => { resolve() }) }),
  }
}

/** 起一个常驻 node 子进程（只用来提供「活着的 pid」）。 */
async function spawnIdle(): Promise<{ child: ChildProcess; pid: number }> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  await once(child, 'spawn')
  return { child, pid: child.pid! }
}

/** 拿一个「刚死掉」的 pid。 */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  const pid = child.pid!
  await once(child, 'exit')
  return pid
}

test('probe: 无实例记录、端口没人听 → stopped', async () => {
  const store = new ServiceStore(':memory:')
  try {
    store.writeConfig({ port: 1 })
    const probe = await probeService({ store, timeoutMs: 300 })
    assert.equal(probe.state, 'stopped')
    assert.equal(probe.row, null)
    assert.equal(probe.external, null)
  } finally {
    store.close()
  }
})

test('probe: 有 started 行、pid 已死 → stale', async () => {
  const store = new ServiceStore(':memory:')
  try {
    store.writeConfig({ port: 1 })
    store.appendEvent({ event: 'started', uid: 'u1', pid: await deadPid(), host: '127.0.0.1', port: 1, version: '0.2.0' })
    const probe = await probeService({ store, timeoutMs: 300 })
    assert.equal(probe.state, 'stale')
    assert.equal(probe.external, null)
  } finally {
    store.close()
  }
})

test('probe: pid 在、health 应答 ok → running（health 不带 pid 也认）', async () => {
  const store = new ServiceStore(':memory:')
  const idle = await spawnIdle()
  const fake = await startFakeBridge({ pid: undefined })
  try {
    store.appendEvent({
      event: 'started', uid: 'u2', pid: idle.pid,
      host: fake.host, port: fake.port, version: '0.2.0',
    })
    const probe = await probeService({ store, timeoutMs: 500 })
    assert.equal(probe.state, 'running')
    assert.equal(probe.external, null)
    assert.equal(probe.uptimeMs, 1234)
  } finally {
    idle.child.kill()
    await fake.close()
    store.close()
  }
})

test('probe: health 自报 pid 与记录不一致 → unreachable（pid 复用防护）', async () => {
  const store = new ServiceStore(':memory:')
  const idle = await spawnIdle()
  const fake = await startFakeBridge({ pid: process.pid })
  try {
    store.appendEvent({
      event: 'started', uid: 'u3', pid: idle.pid,
      host: fake.host, port: fake.port, version: '0.2.0',
    })
    const probe = await probeService({ store, timeoutMs: 500 })
    assert.equal(probe.state, 'unreachable')
    assert.equal(probe.external, null)
  } finally {
    idle.child.kill()
    await fake.close()
    store.close()
  }
})

test('probe: 本 home 无实例、配置端口有外部实例 → external', async () => {
  const store = new ServiceStore(':memory:')
  const fake = await startFakeBridge({ pid: 4321, version: '9.9.9' })
  try {
    store.writeConfig({ port: fake.port })
    const probe = await probeService({ store, timeoutMs: 500 })
    assert.equal(probe.state, 'external')
    assert.deepEqual(probe.external, { pid: 4321, version: '9.9.9' })
  } finally {
    await fake.close()
    store.close()
  }
})

test('probe: 外部实例消失后回到 stopped', async () => {
  const store = new ServiceStore(':memory:')
  const fake = await startFakeBridge({ pid: 4321 })
  try {
    store.writeConfig({ port: fake.port })
    assert.equal((await probeService({ store, timeoutMs: 500 })).state, 'external')
    await fake.close()
    assert.equal((await probeService({ store, timeoutMs: 300 })).state, 'stopped')
  } finally {
    store.close()
  }
})
