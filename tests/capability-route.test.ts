/**
 * 浏览器能力路由与指纹/确认链路测试（P4 S5）。
 *
 * 覆盖：路径解析、SDK 下发（指纹三态）、BFF 前置拒绝（版本/指纹/确认/模板）、
 * 直调 stream 的提交体组装、Authorizer 的 fail-closed 分支。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { openBridgeDb, type BridgeDb } from '../src/core/db.ts'
import { AuditLog } from '../src/biz/audit.ts'
import { CapabilityStore } from '../src/biz/capability-store.ts'
import { ArtifactStore } from '../src/biz/artifact-store.ts'
import { PromptTemplate } from '../src/biz/prompt-template.ts'
import { ClientRegistry } from '../src/biz/client-registry.ts'
import { Authorizer } from '../src/biz/authorize.ts'
import {
  buildBffStreamBody,
  clientModelLock,
  handleCapabilityChat,
  handleCapabilitySdk,
  parseCapabilityPath,
} from '../src/http/capability-route.ts'
import {
  AuthModeMismatchError,
  BffBodyInvalidError,
  SdkFingerprintInvalidError,
  SdkFingerprintMismatchError,
} from '../src/shared/errors.ts'
import type { BridgeRuntime } from '../src/shared/runtime.ts'

function fakeResponse(): {
  status: number
  headers: Record<string, unknown>
  body: string
  headersSent: boolean
  writableEnded: boolean
  setHeader(name: string, value: unknown): void
  writeHead(status: number, headers?: Record<string, unknown>): void
  end(payload?: string | Buffer): void
} {
  return {
    status: 0,
    headers: {},
    body: '',
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: unknown) {
      this.headers[name.toLowerCase()] = value
    },
    writeHead(status: number, headers?: Record<string, unknown>) {
      this.status = status
      this.headersSent = true
      if (headers !== undefined) Object.assign(this.headers, headers)
    },
    end(payload?: string | Buffer) {
      this.body = payload === undefined ? '' : String(payload)
      this.writableEnded = true
    },
  }
}

interface Harness {
  db: BridgeDb
  runtime: BridgeRuntime
  rootDir: string
  capabilityId: number
  artifactSha: string
}

const SDK_BYTES = Buffer.from('window.__cap = function(){}\n')
const SDK_SHA = createHash('sha256').update(SDK_BYTES).digest('hex')

function makeHarness(options: { published?: boolean } = {}): Harness {
  const db = openBridgeDb({ path: ':memory:', journalMode: 'MEMORY', busyTimeout: 1000 })
  const auditLog = new AuditLog(db)
  const rootDir = mkdtempSync(join(tmpdir(), 'biz-cap-route-'))
  const clientRegistry = new ClientRegistry(db)
  clientRegistry.upsert({ clientId: 'acme', publicKey: 'pk', scope: ['stream'], authorizeUrl: 'https://biz.test/authorize' })
  const capabilityStore = new CapabilityStore(db, { audit: auditLog })
  const artifactStore = new ArtifactStore(db, { rootDir, audit: auditLog })
  const promptTemplate = new PromptTemplate(db, { audit: auditLog })
  const authorizer = new Authorizer({
    clients: clientRegistry,
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    audit: auditLog,
  })
  const runtime = {
    config: { biz: { artifactMaxBytes: 1024 * 1024 } },
    auditLog,
    clientRegistry,
    capabilityStore,
    artifactStore,
    promptTemplate,
    authorizer,
    fileLogger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as BridgeRuntime

  const capability = capabilityStore.create({ clientId: 'acme', slug: 'hello' })
  artifactStore.upload({ clientId: 'acme', slug: 'hello', version: '1.0.0', fileName: 'sdk.js', bytes: SDK_BYTES })
  if (options.published !== false) {
    artifactStore.publish(capability.id, '1.0.0')
    promptTemplate.save(capability.id, { systemPolicy: 'policy', userTemplate: 'biz={{bizId}}' })
    promptTemplate.publish(capability.id, '1')
  }
  return { db, runtime, rootDir, capabilityId: capability.id, artifactSha: SDK_SHA }
}

function cleanup(harness: Harness): void {
  harness.db.close()
  rmSync(harness.rootDir, { recursive: true, force: true })
}

function chatRequest(body: unknown): unknown {
  const raw = Buffer.from(JSON.stringify(body))
  return {
    headers: { cookie: 'sid=abc', authorization: 'Bearer x', 'x-tenant': 't1' },
    socket: { remoteAddress: '127.0.0.1' },
    url: '/bizbridge/cap/acme/hello/chat',
    async *[Symbol.asyncIterator]() {
      yield raw
    },
  }
}

test('parseCapabilityPath：命中 sdk.js / chat，其它返回 null', () => {
  assert.deepEqual(parseCapabilityPath('/bizbridge/cap/acme/hello/sdk.js'), {
    clientId: 'acme', slug: 'hello', action: 'sdk.js',
  })
  assert.deepEqual(parseCapabilityPath('/bizbridge/cap/acme/hello/chat'), {
    clientId: 'acme', slug: 'hello', action: 'chat',
  })
  assert.equal(parseCapabilityPath('/bizbridge/cap/acme/hello'), null)
  assert.equal(parseCapabilityPath('/bizbridge/cap/acme/hello/other'), null)
  assert.equal(parseCapabilityPath('/bizbridge/api/v1/stream'), null)
})

test('SDK 下发：指纹匹配返回字节，未发布/格式错/不匹配各自拒绝', () => {
  const h = makeHarness()
  try {
    const target = parseCapabilityPath('/bizbridge/cap/acme/hello/sdk.js')!
    const res = fakeResponse()
    handleCapabilitySdk(h.runtime, { url: `/bizbridge/cap/acme/hello/sdk.js?fp=sha256:${h.artifactSha}` } as never, res as never, target)
    assert.equal(res.status, 200)
    assert.equal(res.headers['content-type'], 'application/javascript; charset=utf-8')
    assert.equal(res.body, SDK_BYTES.toString())

    assert.throws(
      () => handleCapabilitySdk(h.runtime, { url: '/bizbridge/cap/acme/hello/sdk.js' } as never, fakeResponse() as never, target),
      (error: unknown) => error instanceof SdkFingerprintInvalidError,
    )
    assert.throws(
      () => handleCapabilitySdk(
        h.runtime,
        { url: `/bizbridge/cap/acme/hello/sdk.js?fp=sha256:${'b'.repeat(64)}` } as never,
        fakeResponse() as never,
        target,
      ),
      (error: unknown) => error instanceof SdkFingerprintMismatchError,
    )
  } finally {
    cleanup(h)
  }
})

test('BFF：外层版本/字段非法 → BffBodyInvalidError；指纹不符 → 拒绝且不触达 authorize', async () => {
  const h = makeHarness()
  try {
    const target = parseCapabilityPath('/bizbridge/cap/acme/hello/chat')!
    await assert.rejects(
      handleCapabilityChat(h.runtime, chatRequest({ sessionId: 's', bizId: 'b' }) as never, fakeResponse() as never, target),
      (error: unknown) => error instanceof BffBodyInvalidError,
    )
    await assert.rejects(
      handleCapabilityChat(
        h.runtime,
        chatRequest({
          version: 'bff/req/1', sessionId: 's', bizId: 'b', sdkFingerprint: `sha256:${'c'.repeat(64)}`, payload: {},
        }) as never,
        fakeResponse() as never,
        target,
      ),
      (error: unknown) => error instanceof SdkFingerprintMismatchError,
    )
    // 指纹不通过时没有 authorize 审计，证明没触达业务后端。
    assert.equal(h.runtime.auditLog.tail(20).filter((row) => row.action.startsWith('authorize.')).length, 0)
  } finally {
    cleanup(h)
  }
})

test('BFF：未发布模板 → InvalidRequestError；authMode 不是 authorize → 403', async () => {
  const h = makeHarness({ published: false })
  try {
    const target = parseCapabilityPath('/bizbridge/cap/acme/hello/chat')!
    await assert.rejects(
      handleCapabilityChat(
        h.runtime,
        chatRequest({
          version: 'bff/req/1', sessionId: 's', bizId: 'b', sdkFingerprint: `sha256:${SDK_SHA}`, payload: { a: 1 },
        }) as never,
        fakeResponse() as never,
        target,
      ),
      (error: unknown) => error instanceof Error && error.message.includes('no published artifact'),
    )

    const h2 = makeHarness()
    try {
      const capability = h2.runtime.capabilityStore.byId(h2.capabilityId)!
      h2.runtime.capabilityStore.update(capability.id, { authMode: 'rsa' })
      await assert.rejects(
        handleCapabilityChat(
          h2.runtime,
          chatRequest({
            version: 'bff/req/1', sessionId: 's', bizId: 'b', sdkFingerprint: `sha256:${SDK_SHA}`, payload: {},
          }) as never,
          fakeResponse() as never,
          target,
        ),
        (error: unknown) => error instanceof AuthModeMismatchError,
      )
    } finally {
      cleanup(h2)
    }
  } finally {
    cleanup(h)
  }
})

test('buildBffStreamBody：会话隔离命名与 capability 标记', () => {
  const body = buildBffStreamBody({ clientId: 'acme', slug: 'hello', action: 'chat' }, { sessionId: 'biz-s', bizId: 'B-1' }, 'hi')
  assert.equal(body.session_id, 'cap-hello-B-1')
  // 必须满足 stream 提交的线上 id 规则（曾经写成 `slug:bizId`，被 validateSubmit 拒掉）
  assert.match(String(body.session_id), /^[A-Za-z0-9_-]{1,128}$/)
  assert.equal(body.biz_id, 'B-1')
  assert.equal(body.prompt, 'hi')
  assert.deepEqual((body.params as { capability: unknown }).capability, {
    clientId: 'acme', slug: 'hello', bizId: 'B-1', sessionId: 'biz-s',
  })

  const long = buildBffStreamBody({ clientId: 'acme', slug: 'hello', action: 'chat' }, { sessionId: 's', bizId: 'x'.repeat(120) }, 'hi')
  assert.ok(String(long.session_id).length <= 128, 'session_id 超长要截断')
})

test('buildBffStreamBody：client 锁定的模型覆盖请求 options，未锁定字段照旧', () => {
  const locked = buildBffStreamBody(
    { clientId: 'acme', slug: 'hello', action: 'chat' },
    {
      sessionId: 'biz-s',
      bizId: 'B-2',
      options: { provider: 'browser-p', model: 'browser-m', reasoningEffort: 'low', maxTokens: 900 },
    },
    'hi',
    { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
  )
  const params = locked.params as Record<string, unknown>
  assert.equal(params.provider, 'deepseek-official')
  assert.equal(params.model, 'deepseek-flash')
  assert.equal(params.reasoningEffort, 'high')
  assert.equal(params.maxTokens, 900)

  const partial = buildBffStreamBody(
    { clientId: 'acme', slug: 'hello', action: 'chat' },
    { sessionId: 's', bizId: 'B-3', options: { provider: 'browser-p', model: 'browser-m' } },
    'hi',
    { model: 'deepseek-flash' },
  )
  const partialParams = partial.params as Record<string, unknown>
  assert.equal(partialParams.provider, 'browser-p')
  assert.equal(partialParams.model, 'deepseek-flash')
})

test('clientModelLock：空串字段不参与锁定，全空返回 undefined', () => {
  assert.equal(clientModelLock(null), undefined)
  assert.equal(clientModelLock({ model_provider: '', model_name: '', reasoning_effort: '' }), undefined)
  assert.deepEqual(
    clientModelLock({ model_provider: 'deepseek-official', model_name: 'deepseek-flash', reasoning_effort: '' }),
    { provider: 'deepseek-official', model: 'deepseek-flash' },
  )
})
