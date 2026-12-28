/**
 * SDK 指纹拒绝路径（`exec-capability-core.md` §4.5）。
 *
 * 指纹是 BFF 的唯一入口凭证：格式不对、或与已发布制品不符，都在触达
 * 业务后端确认与 agent 之前拒绝（403），并且要留下审计。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openBridgeDb, type BridgeDb } from '../src/core/db.ts'
import { AuditLog } from '../src/biz/audit.ts'
import { CapabilityStore } from '../src/biz/capability-store.ts'
import { CapabilityGrantStore } from '../src/biz/capability-grant.ts'
import { ArtifactStore } from '../src/biz/artifact-store.ts'
import { PromptTemplate } from '../src/biz/prompt-template.ts'
import { ClientRegistry } from '../src/biz/client-registry.ts'
import { Authorizer } from '../src/biz/authorize.ts'
import { assertFingerprintFormat, assertFingerprintMatches } from '../src/biz/fingerprint.ts'
import { handleCapabilityChat, parseCapabilityPath } from '../src/http/capability-route.ts'
import {
  SdkFingerprintInvalidError,
  SdkFingerprintMismatchError,
} from '../src/shared/errors.ts'
import type { BridgeRuntime } from '../src/shared/runtime.ts'
import { skillMd } from './skill-fixture.ts'

const SDK_BYTES = Buffer.from('window.__cap = function(){}\n')
const SDK_SHA = createHash('sha256').update(SDK_BYTES).digest('hex')

function fakeResponse(): unknown {
  return {
    status: 0,
    headers: {} as Record<string, unknown>,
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
  authorizeCalls: number
}

function makeHarness(): Harness {
  const db = openBridgeDb({ path: ':memory:', journalMode: 'MEMORY', busyTimeout: 1000 })
  const auditLog = new AuditLog(db)
  const rootDir = mkdtempSync(join(tmpdir(), 'biz-fingerprint-'))
  const clientRegistry = new ClientRegistry(db)
  clientRegistry.upsert({
    clientId: 'acme',
    publicKey: 'pk',
    scope: ['stream'],
    authorizeUrl: 'https://biz.test/authorize',
  })
  const capabilityStore = new CapabilityStore(db, { audit: auditLog })
  const capabilityGrantStore = new CapabilityGrantStore(db, { audit: auditLog })
  const artifactStore = new ArtifactStore(db, { rootDir, audit: auditLog })
  const promptTemplate = new PromptTemplate(db, { audit: auditLog })
  const capability = capabilityStore.create({ slug: 'hello', name: '填表助手' })
  artifactStore.upload({ slug: 'hello', version: '1.0.0', fileName: 'sdk.js', bytes: SDK_BYTES })
  artifactStore.publish(capability.id, '1.0.0')
  promptTemplate.save(capability.id, { version: '1.0.0', skillMd: skillMd('hello', '测试 Skill', 'p'), userTemplate: '{{bizId}}' })
  promptTemplate.publish(capability.id, '1.0.0')
  capabilityGrantStore.grant({ capabilityId: capability.id, clientId: 'acme' })

  const state: Harness = { db, runtime: undefined as unknown as BridgeRuntime, rootDir, authorizeCalls: 0 }
  const authorizer = new Authorizer({
    clients: clientRegistry,
    audit: auditLog,
    fetchImpl: async () => {
      state.authorizeCalls += 1
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
  })
  state.runtime = {
    config: { biz: { artifactMaxBytes: 1024 * 1024 } },
    auditLog,
    clientRegistry,
    capabilityStore,
    capabilityGrantStore,
    artifactStore,
    promptTemplate,
    authorizer,
    quotaMeter: { record: () => undefined },
    fileLogger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as BridgeRuntime
  return state
}

function cleanup(harness: Harness): void {
  harness.db.close()
  rmSync(harness.rootDir, { recursive: true, force: true })
}

function chatRequest(body: unknown): unknown {
  const raw = Buffer.from(JSON.stringify(body))
  return {
    headers: { cookie: 'sid=abc' },
    socket: { remoteAddress: '127.0.0.1' },
    url: '/bizbridge/cap/hello/chat',
    async *[Symbol.asyncIterator]() {
      yield raw
    },
  }
}

test('指针格式：缺失与非 sha256 前缀都拒绝', () => {
  for (const bad of [undefined, null, '', 'sha256:', 'md5:abc', `sha256:${'A'.repeat(64)}`]) {
    assert.throws(
      () => assertFingerprintFormat(bad as never),
      (error: unknown) => error instanceof SdkFingerprintInvalidError,
      String(bad),
    )
  }
  const good = `sha256:${'a'.repeat(64)}`
  assert.equal(assertFingerprintFormat(good), good)
})

test('指针比对：未发布与不一致都拒绝，一致才通过', () => {
  assert.throws(
    () => assertFingerprintMatches(null, `sha256:${SDK_SHA}`),
    (error: unknown) => error instanceof SdkFingerprintMismatchError,
  )
  assert.throws(
    () => assertFingerprintMatches({ sha256: SDK_SHA } as never, `sha256:${'b'.repeat(64)}`),
    (error: unknown) => error instanceof SdkFingerprintMismatchError,
  )
  assert.doesNotThrow(() => assertFingerprintMatches({ sha256: SDK_SHA } as never, `sha256:${SDK_SHA}`))
})

test('BFF 指纹不符：403 且没有触达业务后端确认', async () => {
  const h = makeHarness()
  try {
    const target = parseCapabilityPath('/bizbridge/cap/hello/chat')!
    await assert.rejects(
      handleCapabilityChat(
        h.runtime,
        chatRequest({
          version: 'bff/req/1', clientId: 'acme', sessionId: 's', bizId: 'b', sdkFingerprint: `sha256:${'c'.repeat(64)}`, payload: {},
        }) as never,
        fakeResponse() as never,
        target,
      ),
      (error: unknown) => error instanceof SdkFingerprintMismatchError,
    )
    assert.equal(h.authorizeCalls, 0)

    await assert.rejects(
      handleCapabilityChat(
        h.runtime,
        chatRequest({ version: 'bff/req/1', clientId: 'acme', sessionId: 's', bizId: 'b', sdkFingerprint: 'not-a-fingerprint', payload: {} }) as never,
        fakeResponse() as never,
        target,
      ),
      (error: unknown) => error instanceof SdkFingerprintInvalidError,
    )
    assert.equal(h.authorizeCalls, 0)
  } finally {
    cleanup(h)
  }
})

test('BFF 指纹正确：放行到业务后端确认（对照组）', async () => {
  const h = makeHarness()
  try {
    const target = parseCapabilityPath('/bizbridge/cap/hello/chat')!
    await handleCapabilityChat(
      h.runtime,
      chatRequest({
        version: 'bff/req/1', clientId: 'acme', sessionId: 's', bizId: 'b', sdkFingerprint: `sha256:${SDK_SHA}`, payload: { a: 1 },
      }) as never,
      fakeResponse() as never,
      target,
    ).catch(() => {
      // 直调 stream 在本测试里没有完整 runtime，抛错无妨；只关心确认被调用过。
    })
    assert.equal(h.authorizeCalls, 1)
  } finally {
    cleanup(h)
  }
})
