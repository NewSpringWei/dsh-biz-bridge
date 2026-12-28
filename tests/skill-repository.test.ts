/**
 * SkillRepository 只读客户端测试（biz 层，不访问真实 8080 服务）。
 * 用本地 http server 模拟对外契约：列表、详情、非法响应、非 2xx、超时、未配置、超限。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { InvalidRequestError, SkillRepositoryUnavailableError } from '../src/shared/errors.ts'
import { SkillRepositoryClient, type RemoteSkillDetail } from '../src/biz/skill-repository.ts'
import { SKILL_MD_MAX_BYTES } from '../src/shared/skill-doc.ts'
import { skillMd } from './skill-fixture.ts'

const SHA512 = 'a'.repeat(128)
const CONTENT = skillMd('form-mate', '远程技能说明', '# 远程标题\n\n## 步骤\n1. 做一件事。')

const ITEM = {
  name: 'form-mate',
  description: '远程技能说明',
  updatedAt: 1798271056512,
  version: 2,
  sha512: SHA512,
  downloadUrl: 'http://127.0.0.1:8080/api/app/v1/skills/form-mate/archive?version=2',
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void

async function withServer<T>(handler: Handler, run: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no server address')
  try {
    return await run(`http://127.0.0.1:${address.port}`)
  } finally {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

test('list / detail：按契约解析并归一化 baseUrl，详情返回完整 SKILL.md', async () => {
  const seen: string[] = []
  await withServer((req, res) => {
    seen.push(String(req.url))
    if (req.url === '/api/app/v1/skills') {
      json(res, 200, { schemaVersion: 1, generatedAt: 1, total: 1, data: [ITEM] })
      return
    }
    if (req.url === '/api/app/v1/skills/form-mate') {
      json(res, 200, { schemaVersion: 1, generatedAt: 1, data: { ...ITEM, content: CONTENT } })
      return
    }
    json(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } })
  }, async (url) => {
    const client = new SkillRepositoryClient({ baseUrl: `${url}/api/app/v1///` })
    assert.equal(client.baseUrl, `${url}/api/app/v1`)
    assert.equal(client.configured, true)
    const list = await client.list()
    assert.deepEqual(list, [ITEM])
    const detail: RemoteSkillDetail = await client.detail('form-mate')
    assert.equal(detail.content, CONTENT)
    assert.equal(detail.version, 2)
    assert.equal(detail.sha512, SHA512)
    assert.deepEqual(seen, ['/api/app/v1/skills', '/api/app/v1/skills/form-mate'])
  })
})

test('未配置：baseUrl 为空时 list 抛 InvalidRequestError，不发起任何请求', async () => {
  let called = 0
  const client = new SkillRepositoryClient({
    baseUrl: '   ',
    fetchImpl: (async () => { called++; throw new Error('should not fetch') }) as typeof fetch,
  })
  assert.equal(client.configured, false)
  await assert.rejects(() => client.list(), InvalidRequestError)
  await assert.rejects(() => client.detail('form-mate'), InvalidRequestError)
  assert.equal(called, 0)
})

test('非法名称 / 超长内容：在本地拒绝，不发请求', async () => {
  let called = 0
  const client = new SkillRepositoryClient({
    baseUrl: 'http://127.0.0.1:1/api/app/v1',
    fetchImpl: (async () => { called++; throw new Error('should not fetch') }) as typeof fetch,
  })
  await assert.rejects(() => client.detail('Bad Name'), InvalidRequestError)
  assert.equal(called, 0)

  await withServer((_req, res) => {
    json(res, 200, {
      schemaVersion: 1,
      generatedAt: 1,
      data: { ...ITEM, content: 'x'.repeat(SKILL_MD_MAX_BYTES + 1) },
    })
  }, async (url) => {
    const big = new SkillRepositoryClient({ baseUrl: `${url}/api/app/v1` })
    await assert.rejects(() => big.detail('form-mate'), InvalidRequestError)
  })
})

test('非 2xx / 非法 JSON / 非法结构：SkillRepositoryUnavailableError（不泄露上游正文）', async () => {
  let mode: 'http500' | 'badjson' | 'badshape' | 'badsha' = 'http500'
  await withServer((_req, res) => {
    if (mode === 'http500') {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end('secret upstream stack trace')
      return
    }
    if (mode === 'badjson') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{not json')
      return
    }
    if (mode === 'badshape') {
      json(res, 200, { schemaVersion: 2, data: [] })
      return
    }
    json(res, 200, { schemaVersion: 1, data: [{ ...ITEM, sha512: 'short' }] })
  }, async (url) => {
    const client = new SkillRepositoryClient({ baseUrl: `${url}/api/app/v1`, timeoutMs: 2000 })
    for (const [nextMode, label] of [
      ['http500', 'http_500'],
      ['badjson', 'bad_json'],
      ['badshape', 'bad_shape'],
      ['badsha', 'bad_sha'],
    ] as const) {
      mode = nextMode
      await assert.rejects(
        () => client.list(),
        (error: unknown) => {
          assert.ok(error instanceof SkillRepositoryUnavailableError, label)
          assert.equal(error.code, 'E_SKILL_REPOSITORY_UNAVAILABLE')
          assert.equal(error.message.includes('secret upstream'), false)
          return true
        },
      )
    }
  })
})

test('超时：超过 timeoutMs 抛 SkillRepositoryUnavailableError（reason=timeout）', async () => {
  await withServer((_req, _res) => {
    // 故意不响应；由客户端超时中止。
  }, async (url) => {
    const client = new SkillRepositoryClient({ baseUrl: `${url}/api/app/v1`, timeoutMs: 120 })
    await assert.rejects(
      () => client.list(),
      (error: unknown) => {
        assert.ok(error instanceof SkillRepositoryUnavailableError)
        assert.equal(error.message, 'skill repository request timed out')
        assert.equal(error.details.reason, 'timeout')
        return true
      },
    )
  })
})
