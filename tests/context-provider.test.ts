/**
 * 上下文取数内核单测（设计 v0.3 §5.2–§5.4、§4.4）。
 * 使用假 store/client：无来源零调用；ok/empty/failed 分类；UTF-8 字节重算与限额；
 * 客户端异常隔离；requestId 与耗时回退。真实 MCP 协议测试由独立客户端/集成用例覆盖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CONTEXT_CONFIG_DEFAULTS,
  CONTEXT_ERROR_KINDS,
  CONTEXT_TOOL_NAME,
  type ContextClientCallRequest,
  type ContextClientCallResult,
  type ContextMcpClient,
} from '../src/biz/context-contract.ts'
import {
  ContextProvider,
  type ContextProviderOptions,
  type ContextProviderRequest,
  type ContextProviderSource,
  type ContextProviderStore,
} from '../src/biz/context-provider.ts'

const SERVER_URL = 'https://context.example.test/mcp?endpoint=private-query'

function makeRequest(overrides: Partial<ContextProviderRequest> = {}): ContextProviderRequest {
  return {
    capability: { id: 42, slug: 'analysis', name: 'Data analysis' },
    clientId: 'crm-web',
    sessionId: 'biz-session-original-01',
    bizId: 'B-20261216-001',
    credentials: {
      cookie: 'sid=raw-cookie-value',
      authorization: 'Bearer raw-token-value',
      'x-trace-id': 'trace-value',
    },
    authorizeUrl: 'https://auth.example.test/authorize',
    ...overrides,
  }
}

function enabledSource(overrides: Partial<ContextProviderSource> = {}): ContextProviderSource {
  return {
    enabled: 1,
    server_url: SERVER_URL,
    tool_name: 'custom_get_context',
    ...overrides,
  }
}

function fakeClient(
  handler: (request: ContextClientCallRequest) => Promise<ContextClientCallResult>,
): { client: ContextMcpClient; calls: ContextClientCallRequest[] } {
  const calls: ContextClientCallRequest[] = []
  return {
    calls,
    client: {
      async call(request: ContextClientCallRequest): Promise<ContextClientCallResult> {
        calls.push(request)
        return handler(request)
      },
    },
  }
}

function fakeStore(source: ContextProviderSource | null): {
  store: ContextProviderStore
  asks: Array<{ capabilityId: number; clientId: string }>
} {
  const asks: Array<{ capabilityId: number; clientId: string }> = []
  return {
    asks,
    store: {
      getSource(capabilityId: number, clientId: string): ContextProviderSource | null {
        asks.push({ capabilityId, clientId })
        return source
      },
    },
  }
}

function makeProvider(options: {
  source?: ContextProviderSource | null
  store?: ContextProviderStore
  client?: ContextMcpClient
  config?: ContextProviderOptions['config']
  now?: () => number
  generateRequestId?: () => string
}): {
  provider: ContextProvider
  calls: ContextClientCallRequest[]
  asks: Array<{ capabilityId: number; clientId: string }>
} {
  const defaultFake = fakeClient(async () => ({ status: 'empty', durationMs: 1 }))
  let store = options.store
  let asks: Array<{ capabilityId: number; clientId: string }> = []
  if (store === undefined) {
    const made = fakeStore(options.source === undefined ? enabledSource() : options.source)
    store = made.store
    asks = made.asks
  }
  const client = options.client ?? defaultFake.client
  const calls = options.client === undefined ? defaultFake.calls : []
  const provider = new ContextProvider({
    store,
    client,
    config: options.config,
    now: options.now,
    generateRequestId: options.generateRequestId,
  })
  return { provider, calls, asks }
}

test('none：无 store、无声明或 enabled=false/0 时不调 client、不生成 requestId', async () => {
  let generated = 0
  const generateRequestId = (): string => {
    generated += 1
    return `generated-${generated}`
  }
  const noStoreClient = fakeClient(async () => ({ status: 'empty', durationMs: 1 }))
  const withoutStore = new ContextProvider({ client: noStoreClient.client, generateRequestId })

  const nullFake = fakeStore(null)
  const nullClient = fakeClient(async () => ({ status: 'empty', durationMs: 1 }))
  const withNull = new ContextProvider({ store: nullFake.store, client: nullClient.client, generateRequestId })

  const falseFake = fakeStore(enabledSource({ enabled: false }))
  const falseClient = fakeClient(async () => ({ status: 'empty', durationMs: 1 }))
  const withFalse = new ContextProvider({ store: falseFake.store, client: falseClient.client, generateRequestId })

  const zeroFake = fakeStore(enabledSource({ enabled: 0 }))
  const zeroClient = fakeClient(async () => ({ status: 'empty', durationMs: 1 }))
  const withZero = new ContextProvider({ store: zeroFake.store, client: zeroClient.client, generateRequestId })

  assert.deepEqual(await withoutStore.resolve(makeRequest()), { status: 'none' })
  assert.deepEqual(await withNull.resolve(makeRequest()), { status: 'none' })
  assert.deepEqual(await withFalse.resolve(makeRequest()), { status: 'none' })
  assert.deepEqual(await withZero.resolve(makeRequest()), { status: 'none' })
  assert.deepEqual(await withZero.resolve(makeRequest({ requestId: 'incoming-is-not-trusted' })), { status: 'none' })
  assert.equal(noStoreClient.calls.length, 0)
  assert.equal(nullClient.calls.length, 0)
  assert.equal(falseClient.calls.length, 0)
  assert.equal(zeroClient.calls.length, 0)
  assert.equal(generated, 0)
  assert.deepEqual(nullFake.asks, [{ capabilityId: 42, clientId: 'crm-web' }])
  assert.deepEqual(falseFake.asks, [{ capabilityId: 42, clientId: 'crm-web' }])
  assert.deepEqual(zeroFake.asks, [{ capabilityId: 42, clientId: 'crm-web' }, { capabilityId: 42, clientId: 'crm-web' }])
})

test('ok：请求携带原始五字段与生效配置，重新计 UTF-8 字节并优先客户端 durationMs', async () => {
  const raw = '  第一行\n第二行 {{bizId}}  \n'
  const controller = new AbortController()
  const fake = fakeClient(async () => ({
    status: 'ok',
    text: raw,
    bytes: 999999,
    durationMs: 12,
  }))
  const made = fakeStore(enabledSource())
  let generated = 0
  // 故意让生成器计数在“沿用传入 requestId”时保持为 0。
  let clockCalls = 0
  const provider = new ContextProvider({
    store: made.store,
    client: fake.client,
    config: {
      timeoutMs: 1234,
      maxBytes: 4096,
      trustedOrigins: ['https://trusted.example.test'],
      allowPrivateAddresses: true,
    },
    now: () => {
      clockCalls += 1
      return 100
    },
    generateRequestId: () => {
      generated += 1
      return 'should-not-be-generated'
    },
  })
  const request = makeRequest({ requestId: 'req-passed-through', signal: controller.signal })
  const result = await provider.resolve(request)

  assert.deepEqual(result, {
    status: 'ok',
    text: raw,
    bytes: Buffer.byteLength(raw, 'utf8'),
    durationMs: 12,
    requestId: 'req-passed-through',
  })
  assert.equal(result.status === 'ok' ? result.text : '', raw)
  assert.deepEqual(made.asks, [{ capabilityId: 42, clientId: 'crm-web' }])
  assert.equal(generated, 0)
  assert.equal(clockCalls, 1)
  assert.equal(fake.calls.length, 1)
  const call = fake.calls[0]
  assert.ok(call !== undefined)
  assert.deepEqual(Object.keys(call.input).sort(), ['bizId', 'capability', 'clientId', 'credentials', 'sessionId'])
  assert.deepEqual(call.input, {
    clientId: 'crm-web',
    capability: { slug: 'analysis', name: 'Data analysis' },
    sessionId: 'biz-session-original-01',
    bizId: 'B-20261216-001',
    credentials: request.credentials,
  })
  assert.equal(call.serverUrl, SERVER_URL)
  assert.equal(call.toolName, 'custom_get_context')
  assert.equal(call.timeoutMs, 1234)
  assert.equal(call.maxBytes, 4096)
  assert.equal(call.authorizeUrl, 'https://auth.example.test/authorize')
  assert.deepEqual(call.trustedOrigins, ['https://trusted.example.test'])
  assert.equal(call.allowPrivateAddresses, true)
  assert.equal(call.signal, controller.signal)
  assert.ok(!('requestId' in call))
  assert.ok(!('requestId' in call.input))
  assert.ok(JSON.stringify(call.input).includes('sid=raw-cookie-value'))
  assert.ok(JSON.stringify(call.input).includes('Bearer raw-token-value'))
})

test('默认工具名与半截/越界配置回退契约默认值', async () => {
  const fake = fakeClient(async () => ({
    status: 'ok',
    text: 'ok',
    bytes: 2,
    durationMs: 3,
  }))
  const made = fakeStore(enabledSource({ enabled: true, tool_name: null }))
  const provider = new ContextProvider({
    store: made.store,
    client: fake.client,
    config: { timeoutMs: 1, maxBytes: 64 * 1024 + 1 },
    generateRequestId: () => 'req-config',
  })
  const result = await provider.resolve(makeRequest({ authorizeUrl: null }))
  assert.deepEqual(result, { status: 'ok', text: 'ok', bytes: 2, durationMs: 3, requestId: 'req-config' })
  const call = fake.calls[0]
  assert.ok(call !== undefined)
  assert.equal(call.toolName, CONTEXT_TOOL_NAME)
  assert.equal(call.timeoutMs, CONTEXT_CONFIG_DEFAULTS.timeoutMs)
  assert.equal(call.maxBytes, CONTEXT_CONFIG_DEFAULTS.maxBytes)
  assert.equal(call.authorizeUrl, null)
  assert.deepEqual(call.trustedOrigins, CONTEXT_CONFIG_DEFAULTS.trustedOrigins)
  assert.equal(call.allowPrivateAddresses, CONTEXT_CONFIG_DEFAULTS.allowPrivateAddresses)
})

test('requestId：未传入时使用生成器；默认生成器为 UUID', async () => {
  const fake = fakeClient(async () => ({ status: 'empty', durationMs: 5 }))
  const { store } = fakeStore(enabledSource())
  let generated = 0
  const custom = new ContextProvider({
    store,
    client: fake.client,
    generateRequestId: () => {
      generated += 1
      return `req-generated-${generated}`
    },
  })
  assert.deepEqual(await custom.resolve(makeRequest()), {
    status: 'empty',
    durationMs: 5,
    requestId: 'req-generated-1',
  })
  assert.equal(generated, 1)
  const builtin = new ContextProvider({ store, client: fake.client })
  const result = await builtin.resolve(makeRequest())
  assert.equal(result.status, 'empty')
  assert.match(result.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  assert.equal(fake.calls.length, 2)
})

test('empty：成功返回空串/纯空白文本或客户端 empty 均不产生数据内容', async () => {
  for (const text of ['', ' \n\t\r\n', '\u3000\u00a0']) {
    const fake = fakeClient(async () => ({ status: 'ok', text, bytes: 999, durationMs: 4 }))
    const { store } = fakeStore(enabledSource())
    const provider = new ContextProvider({ store, client: fake.client })
    const result = await provider.resolve(makeRequest({ requestId: 'req-empty' }))
    assert.deepEqual(result, { status: 'empty', durationMs: 4, requestId: 'req-empty' })
    assert.deepEqual(Object.keys(result).sort(), ['durationMs', 'requestId', 'status'])
    assert.equal(fake.calls.length, 1)
  }
  const direct = fakeClient(async () => ({ status: 'empty', durationMs: 9 }))
  const { store } = fakeStore(enabledSource())
  const provider = new ContextProvider({ store, client: direct.client })
  assert.deepEqual(await provider.resolve(makeRequest({ requestId: 'req-empty' })), {
    status: 'empty',
    durationMs: 9,
    requestId: 'req-empty',
  })
})

test('too_large：以实际 UTF-8 字节重算，超限即 failed 不截断，恰好上限通过', async () => {
  for (const sample of [
    { label: '单字节超限', text: 'abcdef', reportedBytes: 1, maxBytes: 5 },
    { label: '多字节中文超限', text: '中文', reportedBytes: 1, maxBytes: 5 },
  ]) {
    const fake = fakeClient(async () => ({
      status: 'ok',
      text: sample.text,
      bytes: sample.reportedBytes,
      durationMs: 7,
    }))
    const { store } = fakeStore(enabledSource())
    const provider = new ContextProvider({ store, client: fake.client, config: { maxBytes: sample.maxBytes } })
    const result = await provider.resolve(makeRequest({ requestId: 'req-large' }))
    assert.deepEqual(result, {
      status: 'failed',
      errorKind: 'too_large',
      durationMs: 7,
      requestId: 'req-large',
    }, sample.label)
    assert.deepEqual(Object.keys(result).sort(), ['durationMs', 'errorKind', 'requestId', 'status'])
    assert.ok(!('text' in result))
    assert.ok(!('bytes' in result))
  }
  assert.equal(Buffer.byteLength('中文', 'utf8'), 6)
  const exact = fakeClient(async () => ({ status: 'ok', text: 'abcde', bytes: 999, durationMs: 2 }))
  const { store } = fakeStore(enabledSource())
  const provider = new ContextProvider({ store, client: exact.client, config: { maxBytes: 5 } })
  assert.deepEqual(await provider.resolve(makeRequest({ requestId: 'req-exact' })), {
    status: 'ok',
    text: 'abcde',
    bytes: 5,
    durationMs: 2,
    requestId: 'req-exact',
  })
  const unicodeAtLimit = fakeClient(async () => ({ status: 'ok', text: '中文', bytes: 0, durationMs: 2 }))
  const { store: store2 } = fakeStore(enabledSource())
  const provider2 = new ContextProvider({ store: store2, client: unicodeAtLimit.client, config: { maxBytes: 6 } })
  assert.deepEqual(await provider2.resolve(makeRequest({ requestId: 'req-unicode' })), {
    status: 'ok',
    text: '中文',
    bytes: 6,
    durationMs: 2,
    requestId: 'req-unicode',
  })
})

test('failed：白名单 errorKind 原样透传；非法原因或未知状态归为 invalid_response', async () => {
  let next: ContextClientCallResult = { status: 'failed', errorKind: 'timeout', durationMs: 3 }
  const fake = fakeClient(async () => next)
  const { store } = fakeStore(enabledSource())
  const provider = new ContextProvider({ store, client: fake.client })
  for (const errorKind of CONTEXT_ERROR_KINDS) {
    next = { status: 'failed', errorKind, durationMs: 3 }
    assert.deepEqual(await provider.resolve(makeRequest({ requestId: 'req-fail' })), {
      status: 'failed',
      errorKind,
      durationMs: 3,
      requestId: 'req-fail',
    })
  }
  assert.equal(fake.calls.length, CONTEXT_ERROR_KINDS.length)
  next = { status: 'failed', errorKind: 'upstream_raw_error_text' as never, durationMs: 3 }
  assert.deepEqual(await provider.resolve(makeRequest({ requestId: 'req-invalid' })), {
    status: 'failed',
    errorKind: 'invalid_response',
    durationMs: 3,
    requestId: 'req-invalid',
  })
  next = { status: 'failed', durationMs: 3 } as never
  assert.deepEqual(await provider.resolve(makeRequest({ requestId: 'req-missing' })), {
    status: 'failed',
    errorKind: 'invalid_response',
    durationMs: 3,
    requestId: 'req-missing',
  })
  next = { status: 'unexpected', durationMs: 3 } as never
  assert.deepEqual(await provider.resolve(makeRequest({ requestId: 'req-unknown' })), {
    status: 'failed',
    errorKind: 'invalid_response',
    durationMs: 3,
    requestId: 'req-unknown',
  })
  next = null as never
  assert.deepEqual(await provider.resolve(makeRequest({ requestId: 'req-null' })), {
    status: 'failed',
    errorKind: 'invalid_response',
    durationMs: 0,
    requestId: 'req-null',
  })
})

test('client 抛异常：归为 network_error，仅调用一次且结果不携带异常原文或凭证', async () => {
  let clock = 100
  let caughtCalls = 0
  const fake = fakeClient(async () => {
    clock = 137
    throw new Error('upstream echo: Authorization: Bearer raw-token-value; raw-context-secret')
  })
  const { store } = fakeStore(enabledSource())
  const provider = new ContextProvider({
    store,
    client: {
      async call(request: ContextClientCallRequest): Promise<ContextClientCallResult> {
        caughtCalls += 1
        return fake.client.call(request)
      },
    },
    now: () => clock,
  })
  const result = await provider.resolve(makeRequest({ requestId: 'req-threw' }))
  assert.deepEqual(result, {
    status: 'failed',
    errorKind: 'network_error',
    durationMs: 37,
    requestId: 'req-threw',
  })
  assert.equal(caughtCalls, 1)
  const serialized = JSON.stringify(result)
  assert.ok(!serialized.includes('raw-token-value'))
  assert.ok(!serialized.includes('raw-context-secret'))
  assert.ok(!serialized.includes('upstream echo'))
  assert.deepEqual(Object.keys(result).sort(), ['durationMs', 'errorKind', 'requestId', 'status'])
})

test('耗时：合法客户端 durationMs（含 0/小数）优先；缺失或非法值回退注入时钟', async () => {
  for (const duration of [0, 12.5, 3000]) {
    let clockCalls = 0
    const fake = fakeClient(async () => ({ status: 'empty', durationMs: duration }))
    const { store } = fakeStore(enabledSource())
    const provider = new ContextProvider({
      store,
      client: fake.client,
      now: () => {
        clockCalls += 1
        return 100 + clockCalls * 10
      },
    })
    assert.deepEqual(await provider.resolve(makeRequest({ requestId: 'req-duration' })), {
      status: 'empty',
      durationMs: duration,
      requestId: 'req-duration',
    })
    assert.equal(clockCalls, 1)
  }
  for (const badDuration of [undefined, null, -1, Number.NaN, Number.POSITIVE_INFINITY, '12']) {
    let clock = 100
    let clockCalls = 0
    const { store } = fakeStore(enabledSource())
    const provider = new ContextProvider({
      store,
      client: {
        async call(): Promise<ContextClientCallResult> {
          clock = 137
          return { status: 'empty', durationMs: badDuration } as never
        },
      },
      now: () => {
        clockCalls += 1
        return clock
      },
    })
    assert.deepEqual(await provider.resolve(makeRequest({ requestId: 'req-duration' })), {
      status: 'empty',
      durationMs: 37,
      requestId: 'req-duration',
    })
    assert.equal(clockCalls, 2)
  }
})

test('依赖缺失或声明读取异常：fail-closed 返回带 requestId 的 failed，不抛异常不调 client', async () => {
  const enabledFake = fakeStore(enabledSource())
  const noClient = new ContextProvider({
    store: enabledFake.store,
    generateRequestId: () => 'req-no-client',
  })
  assert.deepEqual(await noClient.resolve(makeRequest()), {
    status: 'failed',
    errorKind: 'network_error',
    durationMs: 0,
    requestId: 'req-no-client',
  })
  const fake = fakeClient(async () => ({ status: 'empty', durationMs: 1 }))
  const throwingStore: ContextProviderStore = {
    getSource(): ContextProviderSource | null {
      throw new Error('database unavailable: raw-secret-dsn')
    },
  }
  let generated = 0
  const broken = new ContextProvider({
    store: throwingStore,
    client: fake.client,
    generateRequestId: () => {
      generated += 1
      return `req-store-${generated}`
    },
  })
  const result = await broken.resolve(makeRequest())
  assert.deepEqual(result, {
    status: 'failed',
    errorKind: 'network_error',
    durationMs: 0,
    requestId: 'req-store-1',
  })
  assert.ok(!JSON.stringify(result).includes('raw-secret-dsn'))
  assert.equal(generated, 1)
  assert.equal(fake.calls.length, 0)
  const explicit = await broken.resolve(makeRequest({ requestId: 'req-explicit' }))
  assert.deepEqual(explicit, {
    status: 'failed',
    errorKind: 'network_error',
    durationMs: 0,
    requestId: 'req-explicit',
  })
  assert.equal(generated, 1)
  assert.equal(fake.calls.length, 0)
})
