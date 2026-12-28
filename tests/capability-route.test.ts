/**
 * 浏览器能力路由测试（v3：能力池 + 分配）。
 *
 * 覆盖：路径解析（新两段 / 旧三段兼容）、SDK 下发（指纹三态）、
 * BFF 前置拒绝（client/分配/指纹/模板/authMode）、直调 stream 的提交体组装与模型锁定。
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
import { CapabilityGrantStore } from '../src/biz/capability-grant.ts'
import { ArtifactStore } from '../src/biz/artifact-store.ts'
import { PromptTemplate } from '../src/biz/prompt-template.ts'
import { ClientRegistry } from '../src/biz/client-registry.ts'
import { Authorizer } from '../src/biz/authorize.ts'
import {
  buildBffStreamBody,
  clientModelLock,
  handleCapabilityChat,
  handleCapabilitySdk,
  handleCapabilityUpload,
  parseCapabilityPath,
} from '../src/http/capability-route.ts'
import {
  AuthModeMismatchError,
  BffBodyInvalidError,
  CapabilityNotFoundError,
  ForbiddenError,
  SdkFingerprintInvalidError,
  SdkFingerprintMismatchError,
} from '../src/shared/errors.ts'
import type { BridgeRuntime } from '../src/shared/runtime.ts'
import { skillMd } from './skill-fixture.ts'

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
  const capabilityGrantStore = new CapabilityGrantStore(db, { audit: auditLog })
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
    capabilityGrantStore,
    artifactStore,
    promptTemplate,
    authorizer,
    fileLogger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as BridgeRuntime

  const capability = capabilityStore.create({ slug: 'hello', name: '填表助手' })
  artifactStore.upload({ slug: 'hello', version: '1.0.0', fileName: 'sdk.js', bytes: SDK_BYTES })
  capabilityGrantStore.grant({ capabilityId: capability.id, clientId: 'acme' })
  if (options.published !== false) {
    artifactStore.publish(capability.id, '1.0.0')
    promptTemplate.save(capability.id, {
      version: '1.0.0',
      skillMd: skillMd('hello', '测试 Skill', 'policy'),
      userTemplate: 'biz={{bizId}}',
    })
    promptTemplate.publish(capability.id, '1.0.0')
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
    url: '/bizbridge/cap/hello/chat',
    async *[Symbol.asyncIterator]() {
      yield raw
    },
  }
}

const CHAT_BASE = {
  version: 'bff/req/1',
  clientId: 'acme',
  sessionId: 's',
  bizId: 'b',
  sdkFingerprint: `sha256:${SDK_SHA}`,
  payload: {},
}

test('parseCapabilityPath：新两段与旧三段兼容，其它返回 null', () => {
  assert.deepEqual(parseCapabilityPath('/bizbridge/cap/hello/sdk.js'), { slug: 'hello', action: 'sdk.js' })
  assert.deepEqual(parseCapabilityPath('/bizbridge/cap/hello/chat'), { slug: 'hello', action: 'chat' })
  assert.deepEqual(parseCapabilityPath('/bizbridge/cap/acme/hello/chat'), {
    slug: 'hello', action: 'chat', legacyClientId: 'acme',
  })
  assert.equal(parseCapabilityPath('/bizbridge/cap/hello'), null)
  assert.equal(parseCapabilityPath('/bizbridge/cap/hello/other'), null)
  assert.equal(parseCapabilityPath('/bizbridge/api/v1/stream'), null)
})

test('SDK 下发：无 fp 时注入当前指纹；格式错拒绝；旧指纹自愈；未发布拒绝', () => {
  const h = makeHarness()
  try {
    const target = parseCapabilityPath('/bizbridge/cap/hello/sdk.js')!
    // 业务页面不再传 fp：桥接下发时把当前制品指纹注入 SDK。
    const fresh = fakeResponse()
    handleCapabilitySdk(h.runtime, { url: '/bizbridge/cap/hello/sdk.js' } as never, fresh as never, target)
    assert.equal(fresh.status, 200)
    assert.equal(fresh.headers['content-type'], 'application/javascript; charset=utf-8')
    assert.equal(fresh.headers['x-sdk-fingerprint'], `sha256:${h.artifactSha}`)
    assert.equal(fresh.body, SDK_BYTES.toString())

    // 旧页面仍带 ?fp= 且与当前制品一致：照旧下发。
    const compat = fakeResponse()
    handleCapabilitySdk(h.runtime, { url: `/bizbridge/cap/hello/sdk.js?fp=sha256:${h.artifactSha}` } as never, compat as never, target)
    assert.equal(compat.status, 200)
    assert.equal(compat.body, SDK_BYTES.toString())

    // 显式传了非法 fp 仍拒绝（不静默吞掉垃圾参数）。
    assert.throws(
      () => handleCapabilitySdk(h.runtime, { url: '/bizbridge/cap/hello/sdk.js?fp=not-a-fingerprint' } as never, fakeResponse() as never, target),
      (error: unknown) => error instanceof SdkFingerprintInvalidError,
    )
    // 旧指纹不再把 403 直接暴露给业务页面：回 200 自愈脚本，页面刷新后重新取当前指纹。
    const stale = fakeResponse()
    handleCapabilitySdk(
      h.runtime,
      { url: `/bizbridge/cap/hello/sdk.js?fp=sha256:${'b'.repeat(64)}` } as never,
      stale as never,
      target,
    )
    assert.equal(stale.status, 200)
    assert.equal(stale.headers['content-type'], 'application/javascript; charset=utf-8')
    assert.equal(stale.headers['x-sdk-stale'], '1')
    assert.ok(stale.body.includes('location.reload()'))

    const unpub = makeHarness({ published: false })
    try {
      assert.throws(
        () => handleCapabilitySdk(
          unpub.runtime,
          { url: `/bizbridge/cap/hello/sdk.js?fp=sha256:${unpub.artifactSha}` } as never,
          fakeResponse() as never,
          target,
        ),
        (error: unknown) => error instanceof CapabilityNotFoundError && error.message.includes('no published artifact'),
      )
    } finally {
      cleanup(unpub)
    }
  } finally {
    cleanup(h)
  }
})

test('SDK 下发：占位符被替换为当前制品指纹', () => {
  const h = makeHarness()
  try {
    const placeholderBytes = Buffer.from('window.__cap = function(){}; var FP = "__BFF_SDK_FINGERPRINT__";\n')
    const sha = createHash('sha256').update(placeholderBytes).digest('hex')
    h.runtime.artifactStore.upload({ slug: 'hello', version: '1.0.1', fileName: 'sdk.js', bytes: placeholderBytes })
    h.runtime.artifactStore.publish(h.capabilityId, '1.0.1')
    const target = parseCapabilityPath('/bizbridge/cap/hello/sdk.js')!
    const res = fakeResponse()
    handleCapabilitySdk(h.runtime, { url: '/bizbridge/cap/hello/sdk.js' } as never, res as never, target)
    assert.equal(res.status, 200)
    assert.equal(res.headers['x-sdk-fingerprint'], `sha256:${sha}`)
    assert.ok(res.body.includes(`sha256:${sha}`))
    assert.ok(!res.body.includes('__BFF_SDK_FINGERPRINT__'))
  } finally {
    cleanup(h)
  }
})

test('BFF：外层版本/字段非法 → BffBodyInvalidError；指纹不符 → 拒绝且不触达 authorize', async () => {
  const h = makeHarness()
  try {
    const target = parseCapabilityPath('/bizbridge/cap/hello/chat')!
    await assert.rejects(
      handleCapabilityChat(h.runtime, chatRequest({ sessionId: 's', bizId: 'b' }) as never, fakeResponse() as never, target),
      (error: unknown) => error instanceof BffBodyInvalidError,
    )
    await assert.rejects(
      handleCapabilityChat(
        h.runtime,
        chatRequest({ ...CHAT_BASE, sdkFingerprint: `sha256:${'c'.repeat(64)}` }) as never,
        fakeResponse() as never,
        target,
      ),
      (error: unknown) => error instanceof SdkFingerprintMismatchError,
    )
    assert.equal(h.runtime.auditLog.tail(20).filter((row) => row.action.startsWith('authorize.')).length, 0)
  } finally {
    cleanup(h)
  }
})

test('BFF：client 不存在 / 已停用 / 未分配能力 → 403', async () => {
  const h = makeHarness()
  const isForbidden = (error: unknown) => error instanceof ForbiddenError
  try {
    const target = parseCapabilityPath('/bizbridge/cap/hello/chat')!
    await assert.rejects(
      handleCapabilityChat(h.runtime, chatRequest({ ...CHAT_BASE, clientId: 'nobody' }) as never, fakeResponse() as never, target),
      isForbidden,
    )
    h.runtime.clientRegistry.setStatus('acme', 'disabled')
    await assert.rejects(
      handleCapabilityChat(h.runtime, chatRequest(CHAT_BASE) as never, fakeResponse() as never, target),
      isForbidden,
    )
    h.runtime.clientRegistry.setStatus('acme', 'active')
    h.runtime.capabilityGrantStore.revoke(h.capabilityId, 'acme')
    await assert.rejects(
      handleCapabilityChat(h.runtime, chatRequest(CHAT_BASE) as never, fakeResponse() as never, target),
      (error: unknown) => error instanceof ForbiddenError && error.message.includes('not granted'),
    )
  } finally {
    cleanup(h)
  }
})

test('BFF：能力未发布 → no published artifact；authMode rsa → AuthModeMismatchError', async () => {
  const h = makeHarness({ published: false })
  try {
    const target = parseCapabilityPath('/bizbridge/cap/hello/chat')!
    await assert.rejects(
      handleCapabilityChat(h.runtime, chatRequest(CHAT_BASE) as never, fakeResponse() as never, target),
      (error: unknown) => error instanceof CapabilityNotFoundError && error.message.includes('no published artifact'),
    )
  } finally {
    cleanup(h)
  }

  const h2 = makeHarness()
  try {
    const target = parseCapabilityPath('/bizbridge/cap/hello/chat')!
    const capability = h2.runtime.capabilityStore.byId(h2.capabilityId)!
    h2.runtime.capabilityStore.update(capability.id, { authMode: 'rsa' })
    await assert.rejects(
      handleCapabilityChat(h2.runtime, chatRequest(CHAT_BASE) as never, fakeResponse() as never, target),
      (error: unknown) => error instanceof AuthModeMismatchError,
    )
  } finally {
    cleanup(h2)
  }
})

test('buildBffStreamBody：会话隔离命名与 capability 标记', () => {
  const target = { slug: 'hello', action: 'chat' as const }
  const body = buildBffStreamBody(target, 'acme', { sessionId: 'biz-s', bizId: 'B-1' }, 'hi')
  assert.equal(body.session_id, 'cap-hello-biz-s')
  // 同一页面多轮：sessionId 不变、bizId 每轮不同 → 会话键不变，上下文连续
  const round2 = buildBffStreamBody(target, 'acme', { sessionId: 'biz-s', bizId: 'B-2' }, 'hi')
  assert.equal(round2.session_id, body.session_id)
  // 刷新页面：sessionId 换了 → 会话键跟着换
  const refreshed = buildBffStreamBody(target, 'acme', { sessionId: 'biz-s2', bizId: 'B-3' }, 'hi')
  assert.notEqual(refreshed.session_id, body.session_id)
  assert.match(String(body.session_id), /^[A-Za-z0-9_-]{1,128}$/)
  assert.equal(body.biz_id, 'B-1')
  assert.equal(body.prompt, 'hi')
  assert.deepEqual((body.params as { capability: unknown }).capability, {
    clientId: 'acme', slug: 'hello', bizId: 'B-1', sessionId: 'biz-s',
  })

  const long = buildBffStreamBody(target, 'acme', { sessionId: 's'.repeat(200), bizId: 'x'.repeat(120) }, 'hi')
  assert.ok(String(long.session_id).length <= 128, 'session_id 超长要截断')
  // 业务系统给的 sessionId 可能带任意字符，归一化后仍要合法
  const dirty = buildBffStreamBody(target, 'acme', { sessionId: 'a b:c/中文', bizId: 'B-4' }, 'hi')
  assert.match(String(dirty.session_id), /^[A-Za-z0-9_-]{1,128}$/)
})

test('buildBffStreamBody：client 锁定的模型覆盖请求 options，未锁定字段照旧', () => {
  const target = { slug: 'hello', action: 'chat' as const }
  const locked = buildBffStreamBody(
    target,
    'acme',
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
    target,
    'acme',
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


test('能力调用审计：upload 成功后写入 capability.upload', async () => {
  const h = makeHarness()
  try {
    const runtime = h.runtime as unknown as Record<string, unknown>
    runtime.config = { biz: { artifactMaxBytes: 1024 * 1024 }, attachments: { enabled: true, maxFileBytes: 1024 * 1024 } }
    runtime.uploadStore = {
      create: (input: { clientId: string; name: string; mime: string | undefined; data: Buffer }) => ({
        id: 'up-1', name: input.name, mime: input.mime, bytes: input.data.byteLength, sha256: 'f'.repeat(64),
      }),
    }
    const req = {
      headers: { 'content-type': 'image/png', 'x-sdk-fingerprint': 'sha256:' + h.artifactSha },
      url: '/bizbridge/cap/hello/upload?name=shot.png&clientId=acme',
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('png-bytes')
      },
    }
    const res = fakeResponse()
    await handleCapabilityUpload(h.runtime, req as never, res as never, { slug: 'hello', action: 'upload' })
    assert.equal(res.status, 200)
    const rows = h.runtime.auditLog.tail(20).filter((row) => row.action === 'capability.upload')
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.actor, 'acme')
    assert.equal(rows[0]!.target, 'hello')
    const detail = rows[0]!.detail as Record<string, unknown>
    assert.equal(detail.uploadId, 'up-1')
    assert.equal(detail.name, 'shot.png')
    assert.equal(detail.bytes, 9)
    assert.equal(detail.version, '1.0.0')
  } finally {
    cleanup(h)
  }
})

test('能力调用审计：chat 受理后写入 capability.chat（先于 stream 执行）', async () => {
  const h = makeHarness()
  try {
    const runtime = h.runtime as unknown as Record<string, unknown>
    runtime.config = { biz: { artifactMaxBytes: 1024 * 1024 }, attachments: { enabled: true, maxItems: 4, allowedHosts: [], denyInternalHosts: true, allowInternalCallbackHosts: false } }
    // harness 没有 db/hub：stream 后续必然失败，但审计应先于 stream 写入。
    await handleCapabilityChat(h.runtime, chatRequest(CHAT_BASE) as never, fakeResponse() as never, { slug: 'hello', action: 'chat' }).catch(() => {})
    const rows = h.runtime.auditLog.tail(20).filter((row) => row.action === 'capability.chat')
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.actor, 'acme')
    assert.equal(rows[0]!.target, 'hello')
    assert.equal(rows[0]!.result, 'ok')
    const detail = rows[0]!.detail as Record<string, unknown>
    assert.equal(detail.bizId, 'b')
    assert.equal(detail.sessionId, 's')
    assert.equal(detail.version, '1.0.0')
    assert.equal(detail.attachmentCount, 0)
  } finally {
    cleanup(h)
  }
})

test('能力调用审计：写失败只告警、不阻断能力调用', async () => {
  const h = makeHarness()
  try {
    const runtime = h.runtime as unknown as Record<string, unknown>
    runtime.config = { biz: { artifactMaxBytes: 1024 * 1024 }, attachments: { enabled: true, maxItems: 4, allowedHosts: [], denyInternalHosts: true, allowInternalCallbackHosts: false } }
    const warns: string[] = []
    ;(h.runtime.fileLogger as unknown as Record<string, unknown>).warn = (...args: unknown[]) => { warns.push(String(args[1])) }
    const original = h.runtime.auditLog.write.bind(h.runtime.auditLog)
    ;(h.runtime.auditLog as unknown as Record<string, unknown>).write = (input: { action: string }) => {
      if (input.action === 'capability.chat') throw new Error('audit disk full')
      return original(input as never)
    }
    await handleCapabilityChat(h.runtime, chatRequest(CHAT_BASE) as never, fakeResponse() as never, { slug: 'hello', action: 'chat' }).catch(() => {})
    assert.equal(warns.some((line) => line.includes('audit write failed')), true)
    assert.equal(h.runtime.auditLog.tail(20).filter((row) => row.action === 'capability.chat').length, 0)
  } finally {
    cleanup(h)
  }
})
