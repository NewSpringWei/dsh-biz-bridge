/**
 * 停止服务的三条路径（P3 验收门第 7 条用例）：
 *
 *   1. 记录里的 pid 已经不在        → `not-running`，补一条 `killed`（pid already gone）
 *   2. 宽限期内进程自己退出          → `graceful`（没收到 shutdown ack）
 *   3. 宽限期到点进程还活着          → `killed`，用 taskkill /T /F（Windows）或 SIGKILL 强杀
 *   4. 服务接受 `/bizbridge/shutdown` → `stopped`（进程在宽限期内自行退出）
 *
 * 这里全部用真实的 `node` 子进程，避免把进程存活判断、HTTP 探测、强杀路径换成假实现——
 * 这三块正是线上最容易出错的地方。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { ServiceStore } from '../src/service/store.ts'
import { stopService } from '../src/service/launcher.ts'

/** 开一个内存库；每个用例独立，避免 started 行互相干扰。 */
function openStore(): ServiceStore {
  return new ServiceStore(':memory:')
}

/** 起一个常驻 node 子进程（不监听端口）。 */
async function spawnIdle(): Promise<{ pid: number; stop: () => Promise<void> }> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  await once(child, 'spawn')
  return {
    pid: child.pid!,
    stop: async () => {
      // 进程可能已经被 stopService 强杀掉了；exit 事件只在「还没退出」时才会再来。
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill()
      await once(child, 'exit').catch(() => undefined)
    },
  }
}

/** 等子进程自己的 stdout 里出现 `PORT=<n>`，返回端口。 */
async function waitForPort(child: import('node:child_process').ChildProcess): Promise<number> {
  const stdout = child.stdout
  if (stdout === null) throw new Error('child stdout 不可用')
  let buffer = ''
  for await (const chunk of stdout) {
    buffer += String(chunk)
    const matched = /PORT=(\d+)/.exec(buffer)
    if (matched !== null) return Number(matched[1])
  }
  throw new Error('子进程没有报告端口')
}

test('stopService: 记录里的 pid 已不存在 → not-running 并补一条 killed', async () => {
  const store = openStore()
  try {
    // 先起一个很快退出的子进程，拿一个「刚死掉」的 pid。
    const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    await once(dead, 'exit')

    store.appendEvent({
      event: 'started',
      uid: 'uid-dead',
      pid: dead.pid!,
      host: '127.0.0.1',
      port: 1,
      version: '0.2.0',
    })

    const result = await stopService({ store })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'not-running')

    const last = store.lastEvent()
    assert.equal(last?.event, 'killed')
    assert.match(last?.detail ?? '', /pid already gone when stopping/)
  } finally {
    store.close()
  }
})

test('stopService: 宽限期内进程自己退出 → graceful', async () => {
  const store = openStore()
  // 600ms 后自己退出；请求 shutdown 打给未监听的端口会立刻失败，所以走的是「无 ack 但自己退了」。
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 600)'], { stdio: 'ignore' })
  await once(child, 'spawn')
  try {
    store.appendEvent({
      event: 'started',
      uid: 'uid-graceful',
      pid: child.pid!,
      host: '127.0.0.1',
      port: 1,
      version: '0.2.0',
    })

    const result = await stopService({ store, graceMs: 5000 })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'graceful')
    // 没有强杀：流水里不应出现新的 killed 行。
    assert.equal(store.lastEvent()?.event, 'started')
  } finally {
    store.close()
  }
})

test('stopService: 宽限期到点仍存活 → killed（强杀）', async () => {
  const store = openStore()
  const idle = await spawnIdle()
  try {
    store.appendEvent({
      event: 'started',
      uid: 'uid-killed',
      pid: idle.pid,
      host: '127.0.0.1',
      port: 1,
      version: '0.2.0',
    })

    const result = await stopService({ store, graceMs: 300 })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'killed')

    const last = store.lastEvent()
    assert.equal(last?.event, 'killed')
    assert.match(last?.detail ?? '', /grace period elapsed; killed/)

    // 强杀必须真的生效：轮询等它消失（taskkill 是同步的，但进程退出到 pid 回收有极小延迟）。
    let alive = true
    for (let index = 0; index < 40 && alive; index += 1) {
      alive = isPidAlive(idle.pid)
      if (alive) await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
    }
    assert.equal(alive, false, '子进程应已被强杀')
  } finally {
    await idle.stop()
    store.close()
  }
})

test('stopService: 服务接受 shutdown 并在宽限期内退出 → stopped', async () => {
  const store = openStore()
  // 子进程自己起 HTTP server，回 200 后主动退出；端口通过 stdout 报给父进程。
  const script = `
    const http = require('node:http')
    const server = http.createServer((request, response) => {
      response.statusCode = 200
      response.end('ok')
      setTimeout(() => process.exit(0), 30)
    })
    server.listen(0, '127.0.0.1', () => console.log('PORT=' + server.address().port))
  `
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    const port = await waitForPort(child)
    store.appendEvent({
      event: 'started',
      uid: 'uid-stopped',
      pid: child.pid!,
      host: '127.0.0.1',
      port,
      version: '0.2.0',
    })

    const result = await stopService({ store, graceMs: 5000 })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'stopped')
    assert.equal(store.lastEvent()?.event, 'started')
  } finally {
    // 服务收到 shutdown 后已经自行退出；只有还活着时才需要补刀。
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await once(child, 'exit').catch(() => undefined)
    }
    store.close()
  }
})

/** 仅测试用：判断 pid 是否还活着。 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return (error as { code?: string } | null)?.code === 'EPERM'
  }
}
