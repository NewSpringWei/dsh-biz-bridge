/**
 * 能力域语音转文字入口（POST /bizbridge/cap/<client>/<slug>/speech）测试：
 * 能力准入（发布/分配/指纹/authorize）、转写成功与错误映射、与固定转写接口共用内核。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openBridgeDb } from '../src/core/db.ts'
import { AuditLog } from '../src/biz/audit.ts'
import { ClientRegistry } from '../src/biz/client-registry.ts'
import { CapabilityStore } from '../src/biz/capability-store.ts'
import { CapabilityGrantStore } from '../src/biz/capability-grant.ts'
import { ArtifactStore } from '../src/biz/artifact-store.ts'
import { PromptTemplate } from '../src/biz/prompt-template.ts'
import { Authorizer } from '../src/biz/authorize.ts'
import { SpeechTranscriber } from '../src/core/speech.ts'
import type { SpeechConfig } from '../src/config/config.ts'
import type { SpeechSpecLike, SpeechToTextLike, SpeechTranscript } from '../src/shared/speech.ts'
import { handleCapabilitySpeech, parseCapabilityPath } from '../src/http/capability-route.ts'
import {
  AuthorizeDeniedError, BffBodyInvalidError, ForbiddenError, InvalidRequestError,
  SdkFingerprintMismatchError, SpeechInvalidAudioError, SpeechUnavailableError,
} from '../src/shared/errors.ts'
import type { BridgeRuntime } from '../src/shared/runtime.ts'

const SDK_BYTES = Buffer.from('window.__cap = function(){}\n')
const SDK_SHA = createHash('sha256').update(SDK_BYTES).digest('hex')

function wavBytes(durationSeconds: number): Uint8Array {
  const dataBytes = Math.round(durationSeconds * 32_000)
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(buf.length - 8, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(16_000, 24)
  buf.writeUInt32LE(32_000, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  return new Uint8Array(buf)
}

function wavBase64(): string {
  return Buffer.from(wavBytes(0.01)).toString('base64')
}

function speechConfig(): SpeechConfig {
  return {
    enabled: true,
    maxAudioBytes: 2 * 1024 * 1024,
    maxDurationSeconds: 60,
    timeoutMs: 10_000,
    providerId: 'sensevoice-local',
    language: '',
  }
}

function makeFakeService(options: { transcribe?: () => Promise<SpeechTranscript> } = {}): {
  service: SpeechToTextLike
  calls: Array<Parameters<SpeechToTextLike['resolve']>[0]>
} {
  const calls: Array<Parameters<SpeechToTextLike['resolve']>[0]> = []
  const service: SpeechToTextLike = {
    resolve(request) {
      calls.push(request)
      return { provider: { info: { id: 'sensevoice-local' } } } as SpeechSpecLike
    },
    transcribe: async () => options.transcribe !== undefined
      ? options.transcribe()
      : { text: '请帮我查询上个月的差旅报销记录。', audioSeconds: 0.01, inferenceSeconds: 0.2 },
  }
  return { service, calls }
}

interface FakeResponse {
  status: number
  body: string
  headersSent: boolean
  writableEnded: boolean
  on(event: string, listener: () => void): void
  off(event: string, listener: () => void): void
  writeHead(status: number, headers?: Record<string, unknown>): void
  end(payload?: string | Buffer): void
}

function fakeResponse(): FakeResponse {
  const listeners = new Map<string, Set<() => void>>()
  return {
    status: 0,
    body: '',
    headersSent: false,
    writableEnded: false,
    on(event, listener) {
      let set = listeners.get(event)
      if (set === undefined) listeners.set(event, set = new Set())
      set.add(listener)
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener)
    },
    writeHead(status, headers) {
      this.status = status
      this.headersSent = true
      if (headers !== undefined) { /* headers not asserted */ }
    },
    end(payload) {
      this.body = payload === undefined ? '' : String(payload)
      this.writableEnded = true
    },
  }
}

function fakeRequest(body: unknown, headers: Record<string, string> = {}): unknown {
  const raw = Buffer.from(JSON.stringify(body))
  return {
    headers: { host: '127.0.0.1:42731', cookie: 'sid=abc', 'x-tenant': 't1', ...headers },
    socket: { remoteAddress: '127.0.0.1' },
    url: '/bizbridge/cap/acme/form-mate/speech',
    async *[Symbol.asyncIterator]() {
      yield raw
    },
  }
}

interface Harness {
  runtime: BridgeRuntime
  db: ReturnType<typeof openBridgeDb>
  rootDir: string
  capabilityId: number
  authorizeCalls: unknown[]
  speechCalls: Array<Parameters<SpeechToTextLike['resolve']>[0]>
}

function makeHarness(options: { authorizeOk?: boolean; service?: SpeechToTextLike } = {}): Harness {
  const db = openBridgeDb({ path: ':memory:', journalMode: 'MEMORY', busyTimeout: 1000 })
  const auditLog = new AuditLog(db)
  const rootDir = mkdtempSync(join(tmpdir(), 'biz-cap-speech-'))
  const clientRegistry = new ClientRegistry(db)
  clientRegistry.upsert({
    clientId: 'acme', publicKey: 'pk', scope: ['stream'], authorizeUrl: 'https://biz.test/authorize',
  })
  const capabilityStore = new CapabilityStore(db, { audit: auditLog })
  const capabilityGrantStore = new CapabilityGrantStore(db, { audit: auditLog })
  const artifactStore = new ArtifactStore(db, { rootDir, audit: auditLog })
  const promptTemplate = new PromptTemplate(db, { audit: auditLog })
  const authorizeCalls: unknown[] = []
  const authorizer = new Authorizer({
    clients: clientRegistry,
    fetchImpl: async (_url, init) => {
      authorizeCalls.push(JSON.parse(String((init as { body?: unknown }).body ?? '{}')))
      return new Response(JSON.stringify({ ok: options.authorizeOk !== false }), { status: 200 })
    },
    audit: auditLog,
  })
  const fake = options.service !== undefined ? { service: options.service } : makeFakeService()
  const speechCalls = options.service !== undefined ? [] : (fake as { calls: Harness['speechCalls'] }).calls
  const transcriber = new SpeechTranscriber(() => fake.service, speechConfig())
  const runtime = {
    config: { biz: { speech: speechConfig(), artifactMaxBytes: 1024 * 1024 } },
    auditLog,
    clientRegistry,
    capabilityStore,
    capabilityGrantStore,
    artifactStore,
    promptTemplate,
    authorizer,
    speech: transcriber,
    fileLogger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as BridgeRuntime

  const capability = capabilityStore.create({ slug: 'form-mate', name: '填表助手' })
  artifactStore.upload({ slug: 'form-mate', version: '1.0.0', fileName: 'sdk.js', bytes: SDK_BYTES })
  capabilityGrantStore.grant({ capabilityId: capability.id, clientId: 'acme' })
  artifactStore.publish(capability.id, '1.0.0')
  return {
    runtime, db, rootDir, capabilityId: capability.id, authorizeCalls, speechCalls,
  }
}

function cleanup(harness: Harness): void {
  harness.db.close()
  rmSync(harness.rootDir, { recursive: true, force: true })
}

const BASE_BODY = {
  version: 'bff/req/1',
  clientId: 'acme',
  sessionId: 's1',
  bizId: 'b1',
  sdkFingerprint: `sha256:${SDK_SHA}`,
  audio: wavBase64(),
}

async function callSpeech(
  harness: Harness,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = fakeResponse()
  await handleCapabilitySpeech(
    harness.runtime, fakeRequest(body, headers) as never, res as never,
    { slug: 'form-mate', action: 'speech', legacyClientId: 'acme' },
  )
  return { status: res.status, body: res.body === '' ? {} : JSON.parse(res.body) as Record<string, unknown> }
}

test('parseCapabilityPath：识别 speech 新两段与旧三段路径', () => {
  assert.deepEqual(parseCapabilityPath('/bizbridge/cap/form-mate/speech'), {
    slug: 'form-mate', action: 'speech',
  })
  assert.deepEqual(parseCapabilityPath('/bizbridge/cap/acme/form-mate/speech'), {
    slug: 'form-mate', action: 'speech', legacyClientId: 'acme',
  })
})

test('POST /cap/.../speech：指纹 + 分配 + authorize 通过后转写并返回文本', async () => {
  const h = makeHarness()
  try {
    const { status, body } = await callSpeech(h, BASE_BODY)
    assert.equal(status, 200)
    assert.deepEqual(body, {
      text: '请帮我查询上个月的差旅报销记录。',
      audioSeconds: 0.01,
      inferenceSeconds: 0.2,
      provider: 'sensevoice-local',
    })
    assert.equal(h.speechCalls.length, 1)
    assert.equal(h.speechCalls[0]!.providerId, 'sensevoice-local')
    assert.equal(h.speechCalls[0]!.language, undefined)
    assert.deepEqual([...(h.speechCalls[0]!.audio)], [...wavBytes(0.01)])
    assert.equal(h.authorizeCalls.length, 1)
    const authorizeBody = h.authorizeCalls[0] as Record<string, unknown>
    assert.equal(authorizeBody.clientId, 'acme')
    assert.equal(authorizeBody.sessionId, 's1')
    assert.equal(authorizeBody.bizId, 'b1')
    assert.deepEqual(authorizeBody.capability, { slug: 'form-mate', name: '填表助手' })
  } finally {
    cleanup(h)
  }
})

test('POST /cap/.../speech：authorize 拒绝 → E_AUTHORIZE_DENIED，且不调用识别', async () => {
  const h = makeHarness({ authorizeOk: false })
  try {
    await assert.rejects(callSpeech(h, BASE_BODY), AuthorizeDeniedError)
    assert.equal(h.speechCalls.length, 0)
  } finally {
    cleanup(h)
  }
})

test('POST /cap/.../speech：指纹不符、未分配、缺 audio、非法音频各按对应错误拒绝', async () => {
  const h = makeHarness()
  try {
    await assert.rejects(
      callSpeech(h, { ...BASE_BODY, sdkFingerprint: `sha256:${'0'.repeat(64)}` }),
      SdkFingerprintMismatchError,
    )
    h.runtime.capabilityGrantStore.revoke(h.capabilityId, 'acme')
    await assert.rejects(callSpeech(h, BASE_BODY), ForbiddenError)
    // 恢复分配后验证 body 校验
    h.runtime.capabilityGrantStore.grant({ capabilityId: h.capabilityId, clientId: 'acme' })
    await assert.rejects(callSpeech(h, { ...BASE_BODY, audio: undefined }), InvalidRequestError)
    await assert.rejects(callSpeech(h, { ...BASE_BODY, audio: 'not-base64' }), SpeechInvalidAudioError)
    await assert.rejects(callSpeech(h, { ...BASE_BODY, version: 'bff/req/0' }), BffBodyInvalidError)
    assert.equal(h.speechCalls.length, 0)
  } finally {
    cleanup(h)
  }
})

test('POST /cap/.../speech：语音服务未配置/关闭 → E_SPEECH_UNAVAILABLE', async () => {
  const h = makeHarness()
  try {
    h.runtime.speech = undefined
    await assert.rejects(callSpeech(h, BASE_BODY), SpeechUnavailableError)
  } finally {
    cleanup(h)
  }
})

test('POST /cap/.../speech：识别失败按 SpeechFailureCode 映射（invalid-audio → 400 类错误）', async () => {
  const service: SpeechToTextLike = {
    resolve: () => ({ provider: { info: { id: 'sensevoice-local' } } }),
    transcribe: async () => {
      const error = new Error('secret host diagnostic')
      error.name = 'SpeechTranscriptionError'
      Object.assign(error, { code: 'invalid-audio' })
      throw error
    },
  }
  const h = makeHarness({ service })
  try {
    await assert.rejects(
      callSpeech(h, BASE_BODY),
      (error: unknown) => error instanceof SpeechInvalidAudioError && !error.message.includes('secret host diagnostic'),
    )
  } finally {
    cleanup(h)
  }
})
