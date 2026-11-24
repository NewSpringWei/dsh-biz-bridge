/**
 * 「打开日志文件夹」的行为测试：
 *  - 目录不存在时先补建（用户没启动过服务也能打开）；
 *  - 目录创建失败 / 路径不是目录 / 文件管理器拉不起来，都回可展示的失败原因；
 *  - 成功只回 200，不做额外判断（explorer 退出码不可信）。
 *
 * `reveal` 默认会真的拉起系统文件管理器，所以测试统一注入 fake 实现。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { runOpenLogs } from '../src/panel/open-logs.ts'

const DIR = join('E:', 'workspace', 'runtime', 'logs')

test('open-logs: 目录已存在且 reveal 成功 → 200', async () => {
  let revealed: string | null = null
  const result = await runOpenLogs({
    resolveDir: () => DIR,
    ensureDir: () => ({ ok: true }),
    reveal: async dir => { revealed = dir; return { ok: true } },
  })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body, { ok: true, dir: DIR, reason: 'opened' })
  assert.equal(revealed, DIR)
})

test('open-logs: 目录不存在时先补建，再 reveal', async () => {
  const calls: string[] = []
  const result = await runOpenLogs({
    resolveDir: () => DIR,
    ensureDir: dir => { calls.push(`ensure:${dir}`); return { ok: true } },
    reveal: async dir => { calls.push(`reveal:${dir}`); return { ok: true } },
  })
  assert.equal(result.status, 200)
  assert.deepEqual(calls, [`ensure:${DIR}`, `reveal:${DIR}`])
})

test('open-logs: 目录创建失败 → 500 mkdir-failed，并带原因', async () => {
  const result = await runOpenLogs({
    resolveDir: () => DIR,
    ensureDir: () => ({ ok: false, message: 'EACCES: permission denied' }),
    reveal: async () => { throw new Error('reveal 不应被调用') },
  })
  assert.equal(result.status, 500)
  assert.equal(result.body.ok, false)
  assert.equal(result.body.reason, 'mkdir-failed')
  assert.equal(result.body.dir, DIR)
  assert.match(String(result.body.message), /无法创建日志目录/)
  assert.match(String(result.body.message), /EACCES: permission denied/)
})

test('open-logs: 文件管理器拉不起来 → 500 reveal-failed，message 透传', async () => {
  const result = await runOpenLogs({
    resolveDir: () => DIR,
    ensureDir: () => ({ ok: true }),
    reveal: async () => ({ ok: false, message: 'explorer.exe 启动失败：spawn explorer.exe ENOENT' }),
  })
  assert.equal(result.status, 500)
  assert.equal(result.body.reason, 'reveal-failed')
  assert.match(String(result.body.message), /ENOENT/)
})

test('open-logs: reveal 没有给 message → 有兜底文案', async () => {
  const result = await runOpenLogs({
    resolveDir: () => DIR,
    ensureDir: () => ({ ok: true }),
    reveal: async () => ({ ok: false }),
  })
  assert.equal(result.status, 500)
  assert.equal(result.body.reason, 'reveal-failed')
  assert.equal(result.body.message, '系统文件管理器没有接受打开请求')
})
