/**
 * 语音转写测试：音频校验、DSH 语音服务适配（成功/取消/超时/失败映射）、
 * HTTP 端点（签名、scope、body 上限、错误结构与未启用语音服务）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { generateKeyPairSync, randomUUID, sign as rsaSign } from 'node:crypto'
import { SpeechTranscriber } from '../src/core/speech.ts'
import type { SpeechConfig } from '../src/config/config.ts'
import { buildSignString, NonceCache, SignatureVerifier } from '../src/core/auth.ts'
import { createBridgeHandler } from '../src/http/http-api.ts'
import { SPEECH_TRANSCRIBE_PATH } from '../src/http/speech.ts'
import {
  PayloadTooLargeError, SpeechFailedError, SpeechInvalidAudioError, SpeechRateLimitedError,
  SpeechTimeoutError, SpeechUnavailableError,
} from '../src/shared/errors.ts'
import {
  checkSpeechWav, decodeSpeechBase64, isSpeechFailureCode,
  type SpeechSpecLike, type SpeechToTextLike, type SpeechTranscript,
} from '../src/shared/speech.ts'
import type { BridgeRuntime } from '../src/shared/runtime.ts'
import type { AuthScope } from '../src/shared/types.ts'

/** 构造一段规范 WAV（16 kHz、单声道、PCM16）。 */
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

function wavBase64(durationSeconds = 0.01): string {
  return Buffer.from(wavBytes(durationSeconds)).toString('base64')
}

function speechConfig(overrides: Partial<SpeechConfig> = {}): SpeechConfig {
  return {
    enabled: true,
    maxAudioBytes: 2 * 1024 * 1024,
    maxDurationSeconds: 60,
    timeoutMs: 120_000,
    providerId: '',
    language: '',
    ...overrides,
  }
}

interface FakeSpeech {
  requests: Array<Parameters<SpeechToTextLike['resolve']>[0]>
  signals: AbortSignal[]
}

interface FakeSpeechOptions {
  resolve?: (request: Parameters<SpeechToTextLike['resolve']>[0]) => SpeechSpecLike
  transcribe?: (spec: SpeechSpecLike, signal: AbortSignal) => Promise<SpeechTranscript>
}

function makeFakeService(options: FakeSpeechOptions = {}): { service: SpeechToTextLike; fake: FakeSpeech } {
  const fake: FakeSpeech = { requests: [], signals: [] }
  const service: SpeechToTextLike = {
    resolve(request) {
      fake.requests.push(request)
      if (options.resolve !== undefined) return options.resolve(request)
      return { provider: { info: { id: 'sensevoice-local' } } }
    },
    async transcribe(spec, signal) {
      fake.signals.push(signal)
      if (options.transcribe !== undefined) return options.transcribe(spec, signal)
      return { text: '测试文本', audioSeconds: 0.01, inferenceSeconds: 0.2 }
    },
  }
  return { service, fake }
}

test('checkSpeechWav / decodeSpeechBase64：规范 WAV 与 base64 校验', () => {
  assert.deepEqual(checkSpeechWav(wavBytes(1), 60), { ok: true, durationSeconds: 1 })
  assert.equal(checkSpeechWav(wavBytes(2), 1).ok, false)
  assert.equal(checkSpeechWav(new Uint8Array(10), 60).ok, false)

  const badRate = Buffer.from(wavBytes(0.01))
  badRate.writeUInt32LE(44_100, 24)
  assert.deepEqual(checkSpeechWav(new Uint8Array(badRate), 60), { ok: false, reason: 'format' })

  const badChannels = Buffer.from(wavBytes(0.01))
  badChannels.writeUInt16LE(2, 22)
  assert.equal(checkSpeechWav(new Uint8Array(badChannels), 60).ok, false)

  const badLength = Buffer.from(wavBytes(0.01))
  badLength.writeUInt32LE(1000, 40)
  assert.equal(checkSpeechWav(new Uint8Array(badLength), 60).ok, false)

  const encoded = wavBase64()
  assert.deepEqual([...(decodeSpeechBase64(encoded) ?? [])], [...wavBytes(0.01)])
  assert.equal(decodeSpeechBase64(''), undefined)
  assert.equal(decodeSpeechBase64('***'), undefined)
  assert.equal(decodeSpeechBase64(`${encoded}\n`), undefined)
  assert.equal(decodeSpeechBase64(encoded.replace(/=+$/, '')), undefined)
  assert.equal(decodeSpeechBase64(`data:audio/wav;base64,${encoded}`), undefined)
})

test('SpeechTranscriber：成功路径与显式 Provider/语言', async () => {
  const { service, fake } = makeFakeService()
  const transcriber = new SpeechTranscriber(
    () => service,
    speechConfig({ providerId: 'sensevoice-local', language: 'zh' }),
  )
  const signal = new AbortController().signal
  const result = await transcriber.transcribe(wavBase64(), signal)
  assert.deepEqual(result, {
    text: '测试文本', audioSeconds: 0.01, inferenceSeconds: 0.2, provider: 'sensevoice-local',
  })
  assert.equal(fake.requests.length, 1)
  assert.deepEqual([...(fake.requests[0]!.audio)], [...wavBytes(0.01)])
  assert.equal(fake.requests[0]!.providerId, 'sensevoice-local')
  assert.equal(fake.requests[0]!.language, 'zh')
  assert.equal(fake.signals[0]!.aborted, false)
})

test('SpeechTranscriber：providerId / language 为空时不传，沿用 DSH 语音输入当前选择', async () => {
  const { service, fake } = makeFakeService()
  const transcriber = new SpeechTranscriber(() => service, speechConfig())
  await transcriber.transcribe(wavBase64(), new AbortController().signal)
  assert.equal('providerId' in fake.requests[0]!, false)
  assert.equal('language' in fake.requests[0]!, false)
})

test('SpeechTranscriber：关闭、服务未启用、resolve 失败均为 E_SPEECH_UNAVAILABLE', async () => {
  const audio = wavBase64()
  await assert.rejects(
    new SpeechTranscriber(() => undefined, speechConfig({ enabled: false })).transcribe(audio, new AbortController().signal),
    SpeechUnavailableError,
  )
  await assert.rejects(
    new SpeechTranscriber(() => undefined, speechConfig()).transcribe(audio, new AbortController().signal),
    SpeechUnavailableError,
  )
  const { service } = makeFakeService({ resolve: () => { throw new Error('provider is unavailable: xyz') } })
  await assert.rejects(
    new SpeechTranscriber(() => service, speechConfig({ providerId: 'xyz' })).transcribe(audio, new AbortController().signal),
    (error: unknown) => error instanceof SpeechUnavailableError && !error.message.includes('xyz'),
  )
})

test('SpeechTranscriber：base64 / 格式 / 时长 / 字节上限校验', async () => {
  const { service, fake } = makeFakeService()
  const transcriber = new SpeechTranscriber(() => service, speechConfig({ maxAudioBytes: 400, maxDurationSeconds: 0.02 }))
  const signal = new AbortController().signal

  await assert.rejects(transcriber.transcribe('***', signal), SpeechInvalidAudioError)
  await assert.rejects(transcriber.transcribe(Buffer.from('not a wav').toString('base64'), signal), SpeechInvalidAudioError)
  // 0.01 秒 → 320 字节数据 + 44 字节头 = 364 字节 < 400 字节上限；0.02 秒 → 684 字节 > 400 字节上限 → 413
  await assert.rejects(transcriber.transcribe(wavBase64(0.02), signal), PayloadTooLargeError)

  const longConfig = new SpeechTranscriber(() => service, speechConfig({ maxDurationSeconds: 0.005 }))
  await assert.rejects(longConfig.transcribe(wavBase64(0.01), signal), (error: unknown) =>
    error instanceof SpeechInvalidAudioError && error.message.includes('exceeds'))
  assert.equal(fake.requests.length, 0, '校验失败不得调用识别服务')
})

test('SpeechTranscriber：SpeechFailureCode → bridge 错误码映射（不泄露 Host 诊断）', async () => {
  const cases: Array<[string, new (...args: never[]) => Error]> = [
    ['invalid-audio', SpeechInvalidAudioError],
    ['rate-limited', SpeechRateLimitedError],
    ['quota-exceeded', SpeechRateLimitedError],
    ['timeout', SpeechTimeoutError],
    ['sign-in-required', SpeechUnavailableError],
    ['api-key-invalid', SpeechUnavailableError],
    ['service-unavailable', SpeechUnavailableError],
    ['service-error', SpeechFailedError],
  ]
  for (const [code, expected] of cases) {
    assert.equal(isSpeechFailureCode(code), true)
    const { service } = makeFakeService({
      transcribe: async () => {
        const error = new Error(`secret host diagnostic ${code}`)
        error.name = 'SpeechTranscriptionError'
        Object.assign(error, { code })
        throw error
      },
    })
    const transcriber = new SpeechTranscriber(() => service, speechConfig())
    await assert.rejects(
      transcriber.transcribe(wavBase64(), new AbortController().signal),
      (error: unknown) => error instanceof expected && !error.message.includes('secret host diagnostic'),
    )
  }
  assert.equal(isSpeechFailureCode('something-else'), false)

  const { service } = makeFakeService({
    transcribe: async () => { throw new Error('provider crashed with secret detail') },
  })
  await assert.rejects(
    new SpeechTranscriber(() => service, speechConfig()).transcribe(wavBase64(), new AbortController().signal),
    (error: unknown) => error instanceof SpeechFailedError && !error.message.includes('secret detail'),
  )

  const { service: badResult } = makeFakeService({
    transcribe: async () => ({ text: undefined as unknown as string, audioSeconds: 1, inferenceSeconds: 1 }),
  })
  await assert.rejects(
    new SpeechTranscriber(() => badResult, speechConfig()).transcribe(wavBase64(), new AbortController().signal),
    SpeechFailedError,
  )
})

test('SpeechTranscriber：超时取消识别并映射为 E_SPEECH_TIMEOUT', async () => {
  let observedSignal: AbortSignal | undefined
  const { service } = makeFakeService({
    transcribe: async (_spec, signal) => {
      observedSignal = signal
      return await new Promise<SpeechTranscript>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
  })
  const transcriber = new SpeechTranscriber(() => service, speechConfig({ timeoutMs: 25 }))
  await assert.rejects(transcriber.transcribe(wavBase64(), new AbortController().signal), SpeechTimeoutError)
  assert.equal(observedSignal?.aborted, true)
})

test('SpeechTranscriber：客户端取消会取消识别，不映射为识别失败', async () => {
  let observedSignal: AbortSignal | undefined
  const { service } = makeFakeService({
    transcribe: async (_spec, signal) => {
      observedSignal = signal
      return await new Promise<SpeechTranscript>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('client-gone')), { once: true })
      })
    },
  })
  const transcriber = new SpeechTranscriber(() => service, speechConfig())
  const controller = new AbortController()
  const pending = transcriber.transcribe(wavBase64(), controller.signal)
  controller.abort()
  await assert.rejects(pending, (error: unknown) =>
    !(error instanceof SpeechTimeoutError) && !(error instanceof SpeechFailedError))
  assert.equal(observedSignal?.aborted, true)

  const preAborted = new AbortController()
  preAborted.abort()
  await assert.rejects(transcriber.transcribe(wavBase64(), preAborted.signal))
})

// ── HTTP 端点 ───────────────────────────────────────────────────────────────

interface FakeResponse {
  status: number
  body: string
  headers: Record<string, unknown>
  headersSent: boolean
  writableEnded: boolean
  on(event: string, listener: () => void): void
  off(event: string, listener: () => void): void
  setHeader(name: string, value: unknown): void
  writeHead(status: number, headers?: Record<string, unknown>): void
  end(payload?: string | Buffer): void
}

function fakeResponse(): FakeResponse {
  const listeners = new Map<string, Set<() => void>>()
  return {
    status: 0,
    body: '',
    headers: {},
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
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value
    },
    writeHead(status, headers) {
      this.status = status
      this.headersSent = true
      if (headers !== undefined) Object.assign(this.headers, headers)
    },
    end(payload) {
      this.body = payload === undefined ? '' : String(payload)
      this.writableEnded = true
    },
  }
}

function signedHeaders(privateKeyPem: string, path: string, body: Buffer): Record<string, string> {
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const nonce = randomUUID()
  const signString = buildSignString('POST', path, timestamp, nonce, body)
  const signature = rsaSign('sha256', Buffer.from(signString), privateKeyPem).toString('base64')
  return {
    'content-type': 'application/json',
    'x-client-id': 'biz-a',
    'x-timestamp': timestamp,
    'x-nonce': nonce,
    'x-signature': signature,
  }
}

function fakeRequest(body: Buffer, headers: Record<string, string>): Readable {
  const req = Readable.from([body]) as unknown as Record<string, unknown>
  req.method = 'POST'
  req.url = SPEECH_TRANSCRIBE_PATH
  req.headers = { host: '127.0.0.1:42731', ...headers }
  req.socket = { remoteAddress: '127.0.0.1' }
  return req as never
}

interface Harness {
  runtime: BridgeRuntime
  handler: ReturnType<typeof createBridgeHandler>
  privateKey: string
}

function makeHarness(options: {
  speech?: SpeechTranscriber
  scopes?: AuthScope[]
  speechConfig?: Partial<SpeechConfig>
} = {}): Harness {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const verifier = new SignatureVerifier([{
    clientId: 'biz-a',
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    scope: options.scopes ?? ['stream'],
  }], 300)
  const noop = (): void => {}
  const runtime = {
    config: {
      biz: {
        speech: speechConfig(options.speechConfig),
        artifactMaxBytes: 1024 * 1024,
      },
    },
    verifier,
    nonceSeen: new NonceCache(100, 300),
    fileLogger: { info: noop, warn: noop, error: noop },
    speech: options.speech,
    staticFiles: {},
  } as unknown as BridgeRuntime
  return {
    runtime,
    handler: createBridgeHandler(runtime),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

async function callSpeech(
  harness: Harness,
  body: unknown,
  options: { sign?: boolean; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const raw = Buffer.from(JSON.stringify(body))
  const headers = options.sign === false ? { 'content-type': 'application/json' } : signedHeaders(harness.privateKey, SPEECH_TRANSCRIBE_PATH, raw)
  const res = fakeResponse()
  await harness.handler(fakeRequest(raw, { ...headers, ...options.headers }), res as never)
  return { status: res.status, json: JSON.parse(res.body) as Record<string, unknown> }
}

test('HTTP /speech/transcribe：签名 + stream scope 成功转写并返回文本', async () => {
  const { service, fake } = makeFakeService()
  const transcriber = new SpeechTranscriber(() => service, speechConfig())
  const harness = makeHarness({ speech: transcriber })
  const response = await callSpeech(harness, { audio: wavBase64() })
  assert.equal(response.status, 200)
  assert.deepEqual(response.json, {
    text: '测试文本', audioSeconds: 0.01, inferenceSeconds: 0.2, provider: 'sensevoice-local',
  })
  assert.equal(fake.requests.length, 1)
})

test('HTTP /speech/transcribe：未签名 401；缺 stream scope 403；audio 缺失 400', async () => {
  const { service } = makeFakeService()
  const transcriber = new SpeechTranscriber(() => service, speechConfig())

  const unsigned = await callSpeech(makeHarness({ speech: transcriber }), { audio: wavBase64() }, { sign: false })
  assert.equal(unsigned.status, 401)
  assert.equal((unsigned.json.error as Record<string, unknown>).code, 'UNAUTHORIZED')

  const forbidden = await callSpeech(makeHarness({ speech: transcriber, scopes: ['callback'] }), { audio: wavBase64() })
  assert.equal(forbidden.status, 403)
  assert.equal((forbidden.json.error as Record<string, unknown>).code, 'FORBIDDEN')

  const missing = await callSpeech(makeHarness({ speech: transcriber }), {})
  assert.equal(missing.status, 400)
  assert.equal((missing.json.error as Record<string, unknown>).code, 'INVALID_REQUEST')
})

test('HTTP /speech/transcribe：语音服务未启用/关闭 503；无效音频 400；超字节上限 413', async () => {
  const noSpeech = await callSpeech(makeHarness({ speech: undefined }), { audio: wavBase64() })
  assert.equal(noSpeech.status, 503)
  assert.equal((noSpeech.json.error as Record<string, unknown>).code, 'E_SPEECH_UNAVAILABLE')

  const { service } = makeFakeService()
  const badAudio = await callSpeech(
    makeHarness({ speech: new SpeechTranscriber(() => service, speechConfig()) }),
    { audio: 'not-base64' },
  )
  assert.equal(badAudio.status, 400)
  assert.equal((badAudio.json.error as Record<string, unknown>).code, 'E_SPEECH_INVALID_AUDIO')

  // 解码后 364 字节 > maxAudioBytes=46（但 base64 请求体远小于该端点的 base64 上限）
  const tooLarge = await callSpeech(
    makeHarness({
      speech: new SpeechTranscriber(() => service, speechConfig({ maxAudioBytes: 46 })),
      speechConfig: { maxAudioBytes: 46 },
    }),
    { audio: wavBase64() },
  )
  assert.equal(tooLarge.status, 413)
  assert.equal((tooLarge.json.error as Record<string, unknown>).code, 'PAYLOAD_TOO_LARGE')
})
