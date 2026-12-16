/**
 * McpContextClient（src/http/mcp-context-client.ts + mcp-outbound.ts）单测。
 * 运行：node --test --test-isolation=none tests/mcp-context-client.test.ts
 *
 * 覆盖：
 * - 官方 SDK Server + 真实 SDK Client（Streamable HTTP / SSE 成功路径、五字段、无隐式凭证头、日志脱敏）；
 * - 结果分类（multi-text/empty/blank/isError/非 text 块/缺失 content/结构异常）、UTF-8 字节边界与跨块代理对；
 * - tools/list 发现、tool_not_found、discovery_failed、protocol_error、invalid_response、tool_error、too_large；
 * - 安全出站：URL/origin 预检、默认拒绝回环/私网/DNS 混合解析、allowPrivateAddresses 放行、pinned lookup、
 *   所有 3xx（含同源 307）不跟随、连接拒绝、不走代理环境变量、响应体硬上限；
 * - 总预算超时（跨阶段累计）与外部取消：及时返回、服务端连接关闭、只调用一次工具/不重试；
 * - outbound 纯函数：URL、同源、IP 分类边界。
 */

import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { McpContextClient, type McpContextClientOptions } from '../src/http/mcp-context-client.ts'
import {
  isAddressAllowedForContext,
  isPublicIpAddress,
  isSameOriginOrTrusted,
  OutboundDestinationBlockedError,
  OutboundRedirectError,
  validateContextServerUrl,
  type ContextDnsAddress,
} from '../src/http/mcp-outbound.ts'
import type {
  ContextClientCallRequest,
  ContextClientCallResult,
} from '../src/biz/context-contract.ts'

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const SILENT_LOG = { info: () => undefined, warn: () => undefined, error: () => undefined }

function baseInput(overrides: Record<string, unknown> = {}): ContextClientCallRequest['input'] {
  return {
    clientId: 'client-001',
    capability: { slug: 'order.lookup', name: '订单查询' },
    sessionId: 'biz-session-abc',
    bizId: 'biz-42',
    credentials: { token: 'secret-token-1' },
    ...overrides,
  } as ContextClientCallRequest['input']
}

function baseRequest(serverUrl: string, overrides: Partial<ContextClientCallRequest> = {}): ContextClientCallRequest {
  return {
    serverUrl,
    toolName: 'get_context',
    input: baseInput(),
    timeoutMs: 3000,
    maxBytes: 32 * 1024,
    authorizeUrl: serverUrl,
    allowPrivateAddresses: true,
    ...overrides,
  }
}

interface ListenHandle {
  server: http.Server
  port: number
  origin: string
  url: string
  close: () => Promise<void>
}

async function listen(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>, path = '/mcp'): Promise<ListenHandle> {
  const sockets = new Set<import('node:net').Socket>()
  const server = http.createServer((req, res) => {
    res.on('error', () => undefined)
    Promise.resolve(handler(req, res)).catch(() => {
      try {
        if (!res.headersSent) res.writeHead(500)
        if (!res.destroyed) res.end()
      } catch {
        // ignore
      }
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const port = (server.address() as AddressInfo).port
  const origin = `http://127.0.0.1:${port}`
  return {
    server,
    port,
    origin,
    url: `${origin}${path}`,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          server.closeAllConnections?.()
          resolve()
        }, 300)
        timer.unref?.()
        server.close(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
  }
}

// ---------------------------------------------------------------------------
// 可编程 raw Streamable HTTP MCP 服务（JSON-RPC over HTTP，供故障/边界路径使用）
// ---------------------------------------------------------------------------

interface RawRecordedRequest {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  rawBody: string
  body: any
}

interface Reply {
  status?: number
  headers?: Record<string, string>
  json?: unknown
  text?: string
  delayMs?: number
  hang?: boolean
  custom?: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>
}

interface RawOptions {
  tools?: unknown[]
  callResult?: unknown
  initDelayMs?: number
  listDelayMs?: number
  callDelayMs?: number
  onInitialize?: (body: any, req: http.IncomingMessage) => Reply | undefined | Promise<Reply | undefined>
  onList?: (body: any, req: http.IncomingMessage) => Reply | undefined | Promise<Reply | undefined>
  onCall?: (body: any, req: http.IncomingMessage, record: RawRecordedRequest) => Reply | undefined | Promise<Reply | undefined>
  onGet?: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>
}

function defaultTools(): unknown[] {
  return [
    {
      name: 'get_context',
      description: 'SECRET_TOOL_DESCRIPTION_SHOULD_NEVER_LEAK',
      inputSchema: { type: 'object', properties: {}, additionalProperties: true },
      annotations: { title: 'SECRET_TOOL_TITLE' },
    },
  ]
}

function defaultInitializeResult(params: any): unknown {
  return {
    protocolVersion: params?.protocolVersion ?? '2025-06-18',
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: 'raw-mcp-fixture', version: '1.0.0' },
  }
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const target = name.toLowerCase()
  return Object.keys(headers).some((key) => key.toLowerCase() === target)
}

async function sendReply(res: http.ServerResponse, reply: Reply): Promise<void> {
  const status = reply.status ?? 200
  const headers: Record<string, string> = { ...(reply.headers ?? {}) }
  let payload: string | undefined
  if (reply.json !== undefined) {
    payload = JSON.stringify(reply.json)
    if (!hasHeader(headers, 'content-type')) headers['content-type'] = 'application/json'
  } else if (reply.text !== undefined) {
    payload = reply.text
    if (!hasHeader(headers, 'content-type')) headers['content-type'] = 'text/plain; charset=utf-8'
  }
  if (payload !== undefined) headers['content-length'] = String(Buffer.byteLength(payload))
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, headers)
  if (payload !== undefined) res.end(payload)
  else res.end()
}

class RawMcpServer {
  options: RawOptions
  requests: RawRecordedRequest[] = []
  errors: unknown[] = []
  private readonly sockets = new Set<import('node:net').Socket>()
  private readonly pending = new Set<Promise<void>>()
  private handle: ListenHandle | undefined

  constructor(options: RawOptions = {}) {
    this.options = options
  }

  get url(): string {
    return this.handle?.url ?? ''
  }

  get origin(): string {
    return this.handle?.origin ?? ''
  }

  get port(): number {
    return this.handle?.port ?? 0
  }

  async start(): Promise<this> {
    const handle = await listen((req, res) => this.handleRequest(req, res))
    this.handle = handle
    handle.server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })
    return this
  }

  openSockets(): number {
    return this.sockets.size
  }

  postCount(method: string): number {
    return this.requests.filter((r) => r.method === 'POST' && r.body?.method === method).length
  }

  toolCalls(): RawRecordedRequest[] {
    return this.requests.filter((r) => r.method === 'POST' && r.body?.method === 'tools/call')
  }

  async waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const started = Date.now()
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
      await delay(5)
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks).toString('utf8')
    let body: any
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody)
      } catch {
        body = undefined
      }
    }
    const record: RawRecordedRequest = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, rawBody, body }
    this.requests.push(record)

    if (req.method === 'GET') {
      if (this.options.onGet !== undefined) {
        await this.options.onGet(req, res)
        return
      }
      res.writeHead(405, { 'content-type': 'text/plain' })
      res.end('Method Not Allowed')
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'text/plain' })
      res.end('Method Not Allowed')
      return
    }
    if (body === null || typeof body !== 'object' || typeof body.method !== 'string') {
      res.writeHead(400, { 'content-type': 'text/plain' })
      res.end('Bad Request')
      return
    }
    // JSON-RPC notification（无 id）：202 Accepted（initialize 之后的 initialized / cancelled 等）
    if (body.id === undefined) {
      res.writeHead(202)
      res.end()
      return
    }

    let reply: Reply | undefined
    if (body.method === 'initialize') {
      if (this.options.onInitialize !== undefined) reply = await this.options.onInitialize(body, req)
      if (reply === undefined) {
        reply = { delayMs: this.options.initDelayMs, json: { jsonrpc: '2.0', id: body.id, result: defaultInitializeResult(body.params) } }
      }
    } else if (body.method === 'tools/list') {
      if (this.options.onList !== undefined) reply = await this.options.onList(body, req)
      if (reply === undefined) {
        reply = { delayMs: this.options.listDelayMs, json: { jsonrpc: '2.0', id: body.id, result: { tools: this.options.tools ?? defaultTools() } } }
      }
    } else if (body.method === 'tools/call') {
      if (this.options.onCall !== undefined) reply = await this.options.onCall(body, req, record)
      if (reply === undefined) {
        reply = {
          delayMs: this.options.callDelayMs,
          json: {
            jsonrpc: '2.0',
            id: body.id,
            result: this.options.callResult ?? { content: [{ type: 'text', text: 'raw-context-default' }], isError: false },
          },
        }
      }
    } else {
      reply = { json: { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } } }
    }

    if (reply.custom !== undefined) {
      await reply.custom(req, res)
      return
    }
    if (reply.hang === true) return
    if (typeof reply.delayMs === 'number' && reply.delayMs > 0) await delay(reply.delayMs)
    await sendReply(res, reply)
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    if (this.handle !== undefined) await this.handle.close()
    await Promise.allSettled([...this.pending])
  }
}

async function withRaw<T>(options: RawOptions, fn: (server: RawMcpServer) => Promise<T>): Promise<T> {
  const server = await new RawMcpServer(options).start()
  try {
    return await fn(server)
  } finally {
    await server.close()
  }
}

function makeClient(options: McpContextClientOptions = {}): McpContextClient {
  return new McpContextClient({ log: SILENT_LOG, ...options })
}

function assertFailed(result: ContextClientCallResult, errorKind: string, label = ''): void {
  assert.equal(result.status, 'failed', `${label} expected failed, got ${JSON.stringify(result)}`)
  if (result.status === 'failed') {
    assert.equal(result.errorKind, errorKind, `${label} errorKind`)
    assert.equal(typeof result.durationMs, 'number', `${label} durationMs type`)
    assert.ok(Number.isInteger(result.durationMs), `${label} durationMs integer`)
    assert.ok(result.durationMs >= 0, `${label} durationMs >= 0`)
    assert.equal((result as unknown as Record<string, unknown>).text, undefined, `${label} failed result must not carry text`)
  }
}

function captureLogs(): { logs: string[]; log: { info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void } } {
  const logs: string[] = []
  return {
    logs,
    log: {
      info: (message: string) => { logs.push(message) },
      warn: (message: string) => { logs.push(message) },
      error: (message: string) => { logs.push(message) },
    },
  }
}

// ---------------------------------------------------------------------------
// 1. 真实官方 SDK Server / SDK Client 成功路径
// ---------------------------------------------------------------------------

describe('McpContextClient — 真实 SDK 成功路径', () => {
  test('官方 SDK Server：SSE 正常调用、五字段原样到达、无隐式凭证/代理泄漏、日志脱敏', async () => {
    const receivedCalls: any[] = []
    const seen: RawRecordedRequest[] = []
    let handle: ListenHandle | undefined

    const savedProxy = { HTTP_PROXY: process.env.HTTP_PROXY, HTTPS_PROXY: process.env.HTTPS_PROXY, ALL_PROXY: process.env.ALL_PROXY }
    process.env.HTTP_PROXY = 'http://127.0.0.1:1'
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1'
    process.env.ALL_PROXY = 'http://127.0.0.1:1'
    try {
      handle = await listen(async (req, res) => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        const rawBody = Buffer.concat(chunks).toString('utf8')
        let parsed: any
        try { parsed = rawBody.length > 0 ? JSON.parse(rawBody) : undefined } catch { parsed = undefined }
        seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, rawBody, body: parsed })

        if (req.method === 'GET' || req.method === 'DELETE') {
          res.writeHead(405, { 'content-type': 'text/plain' })
          res.end('Method Not Allowed')
          return
        }
        if (parsed === null || typeof parsed !== 'object') {
          res.writeHead(400)
          res.end()
          return
        }
        const mcpServer = new Server(
          { name: 'official-sdk-context-fixture', version: '1.0.0' },
          { capabilities: { tools: {} } },
        )
        mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [
            {
              name: 'get_context',
              description: 'SECRET_OFFICIAL_DESCRIPTION_DO_NOT_LEAK',
              inputSchema: { type: 'object', properties: {}, additionalProperties: true },
            },
          ],
        }))
        mcpServer.setRequestHandler(CallToolRequestSchema, async (request: any) => {
          receivedCalls.push(request.params)
          return {
            content: [
              { type: 'text', text: '第一段业务上下文' },
              { type: 'text', text: '\n第二段 😀' },
            ],
          }
        })
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
        res.on('close', () => {
          void transport.close()
          void mcpServer.close()
        })
        await mcpServer.connect(transport)
        await transport.handleRequest(req, res, parsed)
      })

      const { logs, log } = captureLogs()
      const client = new McpContextClient({ log })
      const input = baseInput({
        credentials: { 'X-Session-Key': 'tok-secret-1-★', cookie: 'sid=cookie-secret-2' },
      })
      const result = await client.call(baseRequest(handle.url, {
        authorizeUrl: `${handle.origin}/oauth/authorize`, // 同源不同路径 → 允许
        input,
      }))

      assert.equal(result.status, 'ok', JSON.stringify(result))
      if (result.status === 'ok') {
        assert.equal(result.text, '第一段业务上下文\n第二段 😀')
        assert.equal(result.bytes, Buffer.byteLength(result.text, 'utf8'))
        assert.ok(Number.isInteger(result.durationMs) && result.durationMs >= 0)
      }

      // 五字段原样到达工具，且没有 payload 全量/描述等额外字段
      assert.equal(receivedCalls.length, 1)
      assert.equal(receivedCalls[0].name, 'get_context')
      assert.deepEqual(receivedCalls[0].arguments, input)
      assert.deepEqual(Object.keys(receivedCalls[0].arguments).sort(), ['bizId', 'capability', 'clientId', 'credentials', 'sessionId'])
      assert.deepEqual(Object.keys(receivedCalls[0].arguments.capability).sort(), ['name', 'slug'])
      assert.equal(receivedCalls[0].arguments.clientId, 'client-001')
      assert.equal(receivedCalls[0].arguments.bizId, 'biz-42')
      assert.equal(receivedCalls[0].arguments.sessionId, 'biz-session-abc')

      // 只发 MCP 协议请求：initialize → initialized → tools/list → tools/call（+ 可选 GET SSE，被 405 忽略）
      const methods = seen.filter((r) => r.method === 'POST').map((r) => r.body?.method)
      assert.equal(methods.filter((m) => m === 'initialize').length, 1)
      assert.equal(methods.filter((m) => m === 'tools/list').length, 1)
      assert.equal(methods.filter((m) => m === 'tools/call').length, 1)
      assert.equal(methods.filter((m) => m === 'notifications/initialized').length, 1)
      assert.ok(methods.indexOf('initialize') < methods.indexOf('notifications/initialized'))
      assert.ok(methods.indexOf('notifications/initialized') < methods.indexOf('tools/list'))
      assert.ok(methods.indexOf('tools/list') < methods.indexOf('tools/call'))
      assert.equal(methods.includes('tools/list'), true)

      // 凭据只在 tools/call 入参里，不产生隐式 Authorization/Cookie/代理/自定义凭证头
      for (const record of seen) {
        assert.equal(record.headers.authorization, undefined, `authorization header on ${record.method}`)
        assert.equal(record.headers.cookie, undefined, `cookie header on ${record.method}`)
        assert.equal(record.headers['proxy-authorization'], undefined)
        assert.equal(record.headers['x-session-key'], undefined)
      }
      const callRecords = seen.filter((r) => r.method === 'POST' && r.body?.method === 'tools/call')
      assert.equal(callRecords.length, 1)
      assert.ok(callRecords[0].rawBody.includes('tok-secret-1-★'))
      assert.ok(!callRecords[0].rawBody.includes('SECRET_OFFICIAL_DESCRIPTION'))
      // 走直连安全出站：显式身份编码 + 关闭连接，无压缩协商
      assert.equal(callRecords[0].headers['accept-encoding'], 'identity')

      // 日志脱敏：不含 URL、凭证、业务原文、工具描述
      const joinedLogs = logs.join('\n')
      assert.ok(logs.length >= 1)
      assert.ok(joinedLogs.includes('status=ok'))
      assert.ok(joinedLogs.includes(`bytes=${Buffer.byteLength('第一段业务上下文\n第二段 😀', 'utf8')}`))
      assert.ok(/durationMs=\d+/.test(joinedLogs))
      for (const secret of ['tok-secret-1', 'cookie-secret-2', 'SECRET_OFFICIAL_DESCRIPTION', '第一段业务上下文', '127.0.0.1', '/oauth/authorize']) {
        assert.ok(!joinedLogs.includes(secret), `log leaked ${secret}`)
      }
    } finally {
      if (handle !== undefined) await handle.close()
      for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'] as const) {
        const original = savedProxy[key]
        if (original === undefined) delete process.env[key]
        else process.env[key] = original
      }
    }
  })

  test('raw JSON 服务器：ok 结果、单次调用、注入时钟 durationMs 取整', async () => {
    await withRaw({}, async (server) => {
      let tick = 1000
      const client = makeClient({ now: () => { tick += 6; return tick } })
      const result = await client.call(baseRequest(server.url))
      assert.equal(result.status, 'ok')
      if (result.status === 'ok') {
        assert.equal(result.text, 'raw-context-default')
        assert.equal(result.bytes, Buffer.byteLength('raw-context-default', 'utf8'))
        assert.equal(result.durationMs, 6)
      }
      assert.equal(server.postCount('tools/call'), 1)
      assert.equal(server.postCount('tools/list'), 1)
      // 不重试：等待后仍只有一次
      await delay(80)
      assert.equal(server.postCount('tools/call'), 1)
    })
  })

  test('toolName 指定与默认 get_context；额外入参字段被剔除，只保留五字段', async () => {
    const tools = [
      { name: 'get_context', description: 'SECRET_DESC', inputSchema: { type: 'object' } },
      { name: 'custom_tool', description: 'SECRET_DESC_2', inputSchema: { type: 'object' } },
    ]
    await withRaw({ tools, callResult: { content: [{ type: 'text', text: 'custom-ctx' }] } }, async (server) => {
      const client = makeClient()
      const dirtyInput = Object.assign(baseInput({ credentials: { 'x-api-key': 'key-☃', cookie: 'sid=raw-cookie' } }), {
        payload: { full: 'SHOULD_NOT_PASS' },
        description: 'SHOULD_NOT_PASS_DESC',
        annotations: { title: 'SHOULD_NOT_PASS' },
      }) as ContextClientCallRequest['input']
      const result = await client.call(baseRequest(server.url, { toolName: 'custom_tool', input: dirtyInput }))
      assert.equal(result.status, 'ok')
      assert.equal(server.postCount('tools/call'), 1)
      const call = server.toolCalls()[0]
      assert.deepEqual(Object.keys(call.body.params).sort(), ['arguments', 'name'])
      assert.equal(call.body.params.name, 'custom_tool')
      assert.deepEqual(call.body.params.arguments, baseInput({ credentials: { 'x-api-key': 'key-☃', cookie: 'sid=raw-cookie' } }))
      assert.deepEqual(Object.keys(call.body.params.arguments).sort(), ['bizId', 'capability', 'clientId', 'credentials', 'sessionId'])
      assert.equal(call.rawBody.includes('SHOULD_NOT_PASS'), false)
      assert.equal(call.headers['x-api-key'], undefined)
      assert.equal(call.headers.cookie, undefined)
      assert.equal(call.headers.authorization, undefined)

      // toolName 为空串时回退默认 get_context
      const result2 = await client.call(baseRequest(server.url, { toolName: '' }))
      assert.equal(result2.status, 'ok')
      assert.equal(server.toolCalls()[1].body.params.name, 'get_context')
    })
  })
})

// ---------------------------------------------------------------------------
// 2. 结果分类与字节限额
// ---------------------------------------------------------------------------

describe('McpContextClient — 工具结果分类', () => {
  test('多 text 块原样拼接 / empty / isError / 非 text / 结构异常 / structuredContent 忽略', async () => {
    const cases: Array<{ name: string; result: unknown; expected: string; text?: string }> = [
      { name: '多 text 块原样拼接（含空白块）', result: { content: [{ type: 'text', text: 'A' }, { type: 'text', text: '  ' }, { type: 'text', text: 'B' }] }, expected: 'ok', text: 'A  B' },
      { name: '不 trim 前后空白', result: { content: [{ type: 'text', text: '  keep\n' }] }, expected: 'ok', text: '  keep\n' },
      { name: '空 content 数组 → empty', result: { content: [] }, expected: 'empty' },
      { name: '空字符串 text → empty', result: { content: [{ type: 'text', text: '' }, { type: 'text', text: '' }] }, expected: 'empty' },
      { name: '仅空白 → empty', result: { content: [{ type: 'text', text: ' \n\t ' }] }, expected: 'empty' },
      { name: 'isError true 即使有文本 → tool_error', result: { content: [{ type: 'text', text: 'upstream failure detail' }], isError: true }, expected: 'tool_error' },
      { name: 'isError true 且非 text 块 → 仍先判 tool_error', result: { content: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }], isError: true }, expected: 'tool_error' },
      { name: 'isError true 且 content 畸形 → 仍优先 tool_error', result: { content: 'broken', isError: true }, expected: 'tool_error' },
      { name: 'isError true 且未知块 → 仍优先 tool_error', result: { isError: true, content: [{ type: 'mystery', foo: 1 }] }, expected: 'tool_error' },
      { name: '缺失 content（不能被 SDK 默认 [] 掩盖）→ invalid_response', result: { isError: false }, expected: 'invalid_response' },
      { name: '空结果对象 → invalid_response', result: {}, expected: 'invalid_response' },
      { name: 'content 非数组 → invalid_response', result: { content: 'abc' }, expected: 'invalid_response' },
      { name: 'isError 非布尔 → invalid_response', result: { content: [{ type: 'text', text: 'x' }], isError: 'yes' }, expected: 'invalid_response' },
      { name: 'isError 为 null → invalid_response', result: { content: [{ type: 'text', text: 'x' }], isError: null }, expected: 'invalid_response' },
      { name: 'null 块 → invalid_response', result: { content: [{ type: 'text', text: 'ok' }, null] }, expected: 'invalid_response' },
      { name: 'image 块混入 → invalid_response', result: { content: [{ type: 'text', text: 'ok' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }] }, expected: 'invalid_response' },
      { name: 'resource_link 块 → invalid_response', result: { content: [{ type: 'resource_link', uri: 'https://example.com/x', name: 'x' }] }, expected: 'invalid_response' },
      { name: 'text 非 string → invalid_response', result: { content: [{ type: 'text', text: 123 }] }, expected: 'invalid_response' },
      { name: 'structuredContent 不消费，只取 text', result: { content: [{ type: 'text', text: 'plain-text' }], structuredContent: { secret: 'SHOULD_NOT_LEAK' } }, expected: 'ok', text: 'plain-text' },
      { name: 'structuredContent 畸形也不消费（不参与判定）', result: { content: [{ type: 'text', text: 'still-ok' }], structuredContent: 'not-a-record' }, expected: 'ok', text: 'still-ok' },
    ]
    await withRaw({}, async (server) => {
      const client = makeClient()
      for (const item of cases) {
        server.options.callResult = item.result
        const beforeCalls = server.postCount('tools/call')
        const result = await client.call(baseRequest(server.url))
        assert.equal(server.postCount('tools/call'), beforeCalls + 1, `${item.name}: 每次 call 只调一次工具`)
        if (item.expected === 'ok') {
          assert.equal(result.status, 'ok', `${item.name}: ${JSON.stringify(result)}`)
          if (result.status === 'ok') {
            assert.equal(result.text, item.text, item.name)
            assert.equal(result.bytes, Buffer.byteLength(item.text ?? '', 'utf8'), item.name)
            assert.equal(result.text.includes('SHOULD_NOT_LEAK'), false, item.name)
          }
        } else if (item.expected === 'empty') {
          assert.equal(result.status, 'empty', `${item.name}: ${JSON.stringify(result)}`)
          if (result.status === 'empty') {
            assert.ok(Number.isInteger(result.durationMs) && result.durationMs >= 0)
            assert.equal((result as unknown as Record<string, unknown>).text, undefined)
          }
        } else {
          assertFailed(result, item.expected, item.name)
          const serialized = JSON.stringify(result)
          assert.equal(serialized.includes('upstream failure detail'), false, item.name)
          assert.equal(serialized.includes('SHOULD_NOT_LEAK'), false, item.name)
        }
      }
    })
  })

  test('UTF-8 字节限额：恰好等于上限通过、超 1 字节 too_large、不截断、多字节与跨块代理对', async () => {
    await withRaw({}, async (server) => {
      const client = makeClient()
      // 中文 3 字节/字
      server.options.callResult = { content: [{ type: 'text', text: '你好' }] }
      let result = await client.call(baseRequest(server.url, { maxBytes: 5 }))
      assertFailed(result, 'too_large', '你好 max=5')
      assert.equal((result as unknown as Record<string, unknown>).text, undefined)
      assert.equal(JSON.stringify(result).includes('你'), false)
      result = await client.call(baseRequest(server.url, { maxBytes: 6 }))
      assert.equal(result.status, 'ok')
      if (result.status === 'ok') {
        assert.equal(result.text, '你好')
        assert.equal(result.bytes, 6)
      }

      // 多块合计恰好等于上限
      server.options.callResult = { content: [{ type: 'text', text: 'abc' }, { type: 'text', text: 'de' }] }
      result = await client.call(baseRequest(server.url, { maxBytes: 4 }))
      assertFailed(result, 'too_large', 'abcde max=4')
      result = await client.call(baseRequest(server.url, { maxBytes: 5 }))
      assert.equal(result.status, 'ok')
      if (result.status === 'ok') {
        assert.equal(result.text, 'abcde')
        assert.equal(result.bytes, 5)
      }

      // 同一块内 emoji（4 字节）
      server.options.callResult = { content: [{ type: 'text', text: '😀' }] }
      result = await client.call(baseRequest(server.url, { maxBytes: 3 }))
      assertFailed(result, 'too_large', 'emoji max=3')
      result = await client.call(baseRequest(server.url, { maxBytes: 4 }))
      assert.equal(result.status, 'ok')
      if (result.status === 'ok') {
        assert.equal(result.text, '😀')
        assert.equal(result.bytes, 4)
      }

      // 跨两个 text 块拆开的代理对：单独编码各 3 字节，拼接后是一个 4 字节码点
      server.options.callResult = { content: [{ type: 'text', text: '\uD83D' }, { type: 'text', text: '\uDE00' }] }
      result = await client.call(baseRequest(server.url, { maxBytes: 3 }))
      assertFailed(result, 'too_large', 'split surrogate max=3')
      result = await client.call(baseRequest(server.url, { maxBytes: 4 }))
      assert.equal(result.status, 'ok', JSON.stringify(result))
      if (result.status === 'ok') {
        assert.equal(result.text, '😀')
        assert.equal(result.bytes, 4)
      }

      // 空块不隔断代理对
      server.options.callResult = { content: [{ type: 'text', text: '\uD83D' }, { type: 'text', text: '' }, { type: 'text', text: '\uDE00' }] }
      result = await client.call(baseRequest(server.url, { maxBytes: 4 }))
      assert.equal(result.status, 'ok', JSON.stringify(result))
      if (result.status === 'ok') {
        assert.equal(result.text, '😀')
        assert.equal(result.bytes, 4)
      }

      // 仅空白但超过字节上限：先判限额 → too_large（不因 trim 后为空而放行超大载荷）
      server.options.callResult = { content: [{ type: 'text', text: '    ' }] }
      result = await client.call(baseRequest(server.url, { maxBytes: 2 }))
      assertFailed(result, 'too_large', 'whitespace over limit')
      result = await client.call(baseRequest(server.url, { maxBytes: 4 }))
      assert.equal(result.status, 'empty')
    })
  })
})

// ---------------------------------------------------------------------------
// 3. 失败语义：发现失败 / 工具缺失 / 协议错误 / HTTP 状态 / 网络错误
// ---------------------------------------------------------------------------

describe('McpContextClient — 失败语义', () => {
  test('工具缺失 → tool_not_found，不发起 tools/call', async () => {
    await withRaw({ tools: [{ name: 'other_tool', description: 'SECRET_OTHER_DESC', inputSchema: { type: 'object' } }] }, async (server) => {
      const { logs, log } = captureLogs()
      const client = makeClient({ log })
      const result = await client.call(baseRequest(server.url))
      assertFailed(result, 'tool_not_found')
      assert.equal(server.postCount('tools/list'), 1)
      assert.equal(server.postCount('tools/call'), 0)
      const joined = logs.join('\n')
      assert.ok(joined.includes('errorKind=tool_not_found'))
      assert.ok(!joined.includes('SECRET_OTHER_DESC'))
      assert.ok(!joined.includes(server.url))
    })
    await withRaw({ tools: [] }, async (server) => {
      const client = makeClient()
      const result = await client.call(baseRequest(server.url))
      assertFailed(result, 'tool_not_found')
      assert.equal(server.postCount('tools/call'), 0)
    })
  })

  test('tools/list 失败（JSON-RPC error / HTTP 500 / 结果结构异常）→ discovery_failed', async () => {
    // JSON-RPC error
    await withRaw({
      onList: (body) => ({ json: { jsonrpc: '2.0', id: body.id, error: { code: -32603, message: 'SECRET_LIST_ERROR' } } }),
    }, async (server) => {
      const result = await makeClient().call(baseRequest(server.url))
      assertFailed(result, 'discovery_failed')
      assert.equal(server.postCount('tools/call'), 0)
      assert.equal(JSON.stringify(result).includes('SECRET_LIST_ERROR'), false)
    })
    // HTTP 500
    await withRaw({ onList: () => ({ status: 500, json: { error: 'internal SECRET_500' } }) }, async (server) => {
      const result = await makeClient().call(baseRequest(server.url))
      assertFailed(result, 'discovery_failed')
      assert.equal(server.postCount('tools/call'), 0)
    })
    // 结构异常（缺 tools）
    await withRaw({ onList: (body) => ({ json: { jsonrpc: '2.0', id: body.id, result: {} } }) }, async (server) => {
      const result = await makeClient().call(baseRequest(server.url))
      assertFailed(result, 'discovery_failed')
      assert.equal(server.postCount('tools/call'), 0)
    })
    // initialize JSON-RPC error
    await withRaw({
      onInitialize: (body) => ({ json: { jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'SECRET_INIT_ERROR' } } }),
    }, async (server) => {
      const result = await makeClient().call(baseRequest(server.url))
      assertFailed(result, 'discovery_failed')
      assert.equal(server.postCount('tools/list'), 0)
      assert.equal(server.postCount('tools/call'), 0)
      assert.equal(JSON.stringify(result).includes('SECRET_INIT_ERROR'), false)
    })
  })

  test('tools/call 失败（JSON-RPC error / HTTP 500 / unexpected content-type）→ protocol_error；结果不带上游原文', async () => {
    await withRaw({
      onCall: (body) => ({ json: { jsonrpc: '2.0', id: body.id, error: { code: -32603, message: 'SECRET_TOOL_RPC_ERROR' } } }),
    }, async (server) => {
      const { logs, log } = captureLogs()
      const result = await makeClient({ log }).call(baseRequest(server.url))
      assertFailed(result, 'protocol_error')
      assert.equal(JSON.stringify(result).includes('SECRET_TOOL_RPC_ERROR'), false)
      const joined = logs.join('\n')
      assert.ok(joined.includes('errorKind=protocol_error'))
      assert.ok(!joined.includes('SECRET_TOOL_RPC_ERROR'))
      assert.ok(!joined.includes('secret-token-1'))
    })
    await withRaw({ onCall: () => ({ status: 500, json: { error: 'SECRET_CALL_HTTP_500' } }) }, async (server) => {
      const result = await makeClient().call(baseRequest(server.url))
      assertFailed(result, 'protocol_error')
      assert.equal(server.postCount('tools/call'), 1)
      assert.equal(JSON.stringify(result).includes('SECRET_CALL_HTTP_500'), false)
    })
    await withRaw({ onCall: () => ({ status: 200, headers: { 'content-type': 'text/html' }, text: '<html>SECRET_HTML</html>' }) }, async (server) => {
      const result = await makeClient().call(baseRequest(server.url))
      assertFailed(result, 'protocol_error')
      assert.equal(JSON.stringify(result).includes('SECRET_HTML'), false)
    })
    // 200 JSON 但 content-type 为 application/problem+json 等非 MCP 期望类型 → protocol_error
    await withRaw({ onCall: () => ({ status: 200, headers: { 'content-type': 'application/problem+json' }, text: '{"title":"SECRET_PROBLEM"}' }) }, async (server) => {
      const result = await makeClient().call(baseRequest(server.url))
      assertFailed(result, 'protocol_error')
    })
    // 200 JSON 但 JSON-RPC result 不是对象（违反 MCP JSON-RPC 响应信封，SDK JSONRPCMessageSchema 拒绝）→ protocol_error
    await withRaw({ callResult: 'oops' }, async (server) => {
      const result = await makeClient().call(baseRequest(server.url))
      assertFailed(result, 'protocol_error')
    })
  })
})

// ---------------------------------------------------------------------------
// 4. 安全出站：重定向 / 私网 / DNS pinning / URL 与同源
// ---------------------------------------------------------------------------

describe('McpContextClient — 安全出站', () => {
  test('任何 3xx（含同源 Location）都不跟随 → redirect，目标路径零命中', async () => {
    const statuses = [301, 302, 303, 307, 308]
    const hits: Array<{ url: string; status?: number }> = []
    let targetHits = 0
    const redirectServer = await listen((req, res) => {
      const url = req.url ?? ''
      if (url === '/target' || url.startsWith('/target')) {
        targetHits += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"jsonrpc":"2.0","id":1,"result":{}}')
        return
      }
      const match = /^\/r\/(\d{3})\/mcp$/.exec(url)
      if (match !== null) {
        const status = Number(match[1])
        hits.push({ url, status })
        req.resume()
        // 一半同源相对 Location，一半跨源 Location，均不得跟随
        const location = status % 2 === 1 ? '/target' : 'http://example.invalid/target'
        res.writeHead(status, { Location: location, 'content-type': 'text/plain' })
        res.end('redirect body SECRET_REDIRECT_BODY')
        return
      }
      hits.push({ url })
      res.writeHead(404)
      res.end()
    })
    try {
      for (const status of statuses) {
        const serverUrl = `${redirectServer.origin}/r/${status}/mcp`
        const result = await makeClient().call(baseRequest(serverUrl, { authorizeUrl: serverUrl }))
        assertFailed(result, 'redirect', `status ${status}`)
        assert.equal(JSON.stringify(result).includes('SECRET_REDIRECT_BODY'), false)
      }
      assert.equal(targetHits, 0, '不得请求 Location 指向的路径')
      assert.equal(hits.length, statuses.length)
      assert.deepEqual(hits.map((h) => h.status), statuses)
      assert.ok(hits.every((h) => h.url.startsWith('/r/')))
    } finally {
      await redirectServer.close()
    }
  })

  test('默认拒绝回环/私网（零 HTTP 请求）；allowPrivateAddresses:true 放行', async () => {
    await withRaw({}, async (server) => {
      const client = makeClient()
      // 默认省略 allowPrivateAddresses
      const reqDefault = baseRequest(server.url)
      delete (reqDefault as { allowPrivateAddresses?: boolean }).allowPrivateAddresses
      let result = await client.call(reqDefault)
      assertFailed(result, 'network_error', 'default loopback')
      assert.equal(server.requests.length, 0)
      // 显式 false
      result = await client.call(baseRequest(server.url, { allowPrivateAddresses: false }))
      assertFailed(result, 'network_error', 'explicit false loopback')
      assert.equal(server.requests.length, 0)
      // 显式 true 才放行
      result = await client.call(baseRequest(server.url, { allowPrivateAddresses: true }))
      assert.equal(result.status, 'ok', JSON.stringify(result))
      assert.ok(server.requests.length > 0)
    })
  })

  test('同源/受信 origins：异源默认拒绝（零请求），trustedOrigins 或同源 authorizeUrl 放行', async () => {
    await withRaw({}, async (server) => {
      const client = makeClient()
      let result = await client.call(baseRequest(server.url, { authorizeUrl: 'http://127.0.0.1:9/oauth/authorize' }))
      assertFailed(result, 'network_error', 'cross origin authorizeUrl')
      assert.equal(server.requests.length, 0)
      result = await client.call(baseRequest(server.url, { authorizeUrl: 'https://127.0.0.1:' + server.port + '/oauth/authorize' }))
      assertFailed(result, 'network_error', 'scheme mismatch')
      assert.equal(server.requests.length, 0)
      // authorizeUrl 缺失/非法 + 无 trustedOrigins → 拒绝
      result = await client.call(baseRequest(server.url, { authorizeUrl: null }))
      assertFailed(result, 'network_error', 'no authorizeUrl no trust')
      assert.equal(server.requests.length, 0)
      result = await client.call(baseRequest(server.url, { authorizeUrl: 'not a url', trustedOrigins: ['also bad', 'ftp://127.0.0.1'] }))
      assertFailed(result, 'network_error', 'invalid trusted entries ignored')
      assert.equal(server.requests.length, 0)
      // trustedOrigins 命中（规范化后）放行；authorizeUrl 可为 null
      result = await client.call(baseRequest(server.url, { authorizeUrl: null, trustedOrigins: ['bad entry', server.origin] }))
      assert.equal(result.status, 'ok', JSON.stringify(result))
      // 同源 authorizeUrl（不同路径）放行
      result = await client.call(baseRequest(server.url, { authorizeUrl: `${server.origin}/some/other/path?x=1` }))
      assert.equal(result.status, 'ok', JSON.stringify(result))
      // trustedOrigins 中另一个 origin 不匹配 → 拒绝
      result = await client.call(baseRequest(server.url, { authorizeUrl: null, trustedOrigins: ['https://trusted.example'] }))
      assertFailed(result, 'network_error', 'unmatched trust')
    })
  })

  test('URL 非法形状（userinfo/fragment/空白/控制字符/非 http(s)/超长）在发请求前拒绝', async () => {
    await withRaw({}, async (server) => {
      const client = makeClient()
      const origin = server.origin
      const badUrls = [
        `${origin.replace('http://', 'http://user:pass@')}/mcp`,
        `http://user@127.0.0.1:${server.port}/mcp`,
        `http://@127.0.0.1:${server.port}/mcp`,
        `${server.url}#fragment`,
        `${server.url}?q=1#frag`,
        ` ${server.url}`,
        `${server.url} `,
        `${server.url}\n`,
        `${server.url}\t`,
        `http://127.0.0.1:${server.port}/m\\cp`,
        `ftp://127.0.0.1:${server.port}/mcp`,
        `javascript:alert(1)`,
        `file:///etc/passwd`,
        '',
        `http://127.0.0.1:${server.port}/${'a'.repeat(2100)}`,
        `http:///mcp`,
        `not a url`,
      ]
      for (const bad of badUrls) {
        const result = await client.call(baseRequest(bad, { authorizeUrl: server.url, trustedOrigins: [origin] }))
        assertFailed(result, 'network_error', `bad url: ${JSON.stringify(bad.slice(0, 60))}`)
      }
      assert.equal(server.requests.length, 0, '非法 URL 不得发出任何网络请求')
    })
  })

  test('连接被拒（端口关闭）→ network_error', async () => {
    const temporary = await listen((_req, res) => { res.writeHead(200); res.end() })
    const deadOrigin = temporary.origin
    await temporary.close()
    const result = await makeClient().call(baseRequest(`${deadOrigin}/mcp`, { authorizeUrl: `${deadOrigin}/mcp`, allowPrivateAddresses: true }))
    assertFailed(result, 'network_error')
  })

  test('DNS 解析 + 全量校验 + pinned lookup：私网/混合解析拒绝，显式放行时用解析结果建连，字面量 IP 不查 DNS', async () => {
    await withRaw({}, async (server) => {
      // 1) 非字面量主机名：通过注入 dnsLookup 固定到 127.0.0.1；allowPrivateAddresses:true 时成功并实际连到本地服务器
      const lookupCalls: Array<{ hostname: string; options: unknown }> = []
      const privateLookup = async (hostname: string, options: { all: true; verbatim: true }): Promise<ContextDnsAddress[]> => {
        lookupCalls.push({ hostname, options })
        return [{ address: '127.0.0.1', family: 4 }]
      }
      const hostUrl = `http://mcp.fixture.test:${server.port}/mcp`
      let result = await makeClient({ dnsLookup: privateLookup }).call(baseRequest(hostUrl, { authorizeUrl: hostUrl, allowPrivateAddresses: true }))
      assert.equal(result.status, 'ok', JSON.stringify(result))
      // 每次 HTTP 请求（initialize / initialized 通知 / tools/list / tools/call，可能还有 GET SSE）都重新解析并固定
      assert.ok(lookupCalls.length >= 4, `expected per-request DNS resolution, got ${lookupCalls.length}`)
      for (const entry of lookupCalls) {
        assert.equal(entry.hostname, 'mcp.fixture.test')
        assert.deepEqual(entry.options, { all: true, verbatim: true })
      }
      const requestsAfterSuccess = server.requests.length
      assert.ok(requestsAfterSuccess > 0)

      // 2) 同一私网解析结果，allowPrivateAddresses 缺省 false → 拒绝，不发 HTTP 请求
      result = await makeClient({ dnsLookup: privateLookup }).call(baseRequest(hostUrl, { authorizeUrl: hostUrl, allowPrivateAddresses: false }))
      assertFailed(result, 'network_error', 'dns private blocked')
      assert.equal(server.requests.length, requestsAfterSuccess, '被拒的解析结果不得发起 HTTP 请求')

      // 3) 混合解析（公网 + 私网）：默认策略下整体拒绝（任一地址不合策略）
      const mixedLookup = async (): Promise<ContextDnsAddress[]> => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]
      result = await makeClient({ dnsLookup: mixedLookup }).call(baseRequest(hostUrl, { authorizeUrl: hostUrl, allowPrivateAddresses: false }))
      assertFailed(result, 'network_error', 'mixed dns blocked')
      assert.equal(server.requests.length, requestsAfterSuccess)

      // 4) 纯私网解析（10.x）默认拒绝，无 HTTP 请求
      const tenLookup = async (): Promise<ContextDnsAddress[]> => [{ address: '10.0.0.5', family: 4 }]
      result = await makeClient({ dnsLookup: tenLookup }).call(baseRequest(hostUrl, { authorizeUrl: hostUrl, allowPrivateAddresses: false }))
      assertFailed(result, 'network_error', '10.x dns blocked')
      assert.equal(server.requests.length, requestsAfterSuccess)

      // 5) 解析失败 → network_error
      const failingLookup = async (): Promise<ContextDnsAddress[]> => {
        const error = new Error('dns fail') as NodeJS.ErrnoException
        error.code = 'ENOTFOUND'
        throw error
      }
      result = await makeClient({ dnsLookup: failingLookup }).call(baseRequest(hostUrl, { authorizeUrl: hostUrl, allowPrivateAddresses: true }))
      assertFailed(result, 'network_error', 'dns failure')

      // 6) 字面量 IP 不调用 dnsLookup
      let literalLookupCalls = 0
      const spyLookup = async (): Promise<ContextDnsAddress[]> => {
        literalLookupCalls += 1
        return [{ address: '127.0.0.1', family: 4 }]
      }
      result = await makeClient({ dnsLookup: spyLookup }).call(baseRequest(server.url, { authorizeUrl: server.url, allowPrivateAddresses: true }))
      assert.equal(result.status, 'ok', JSON.stringify(result))
      assert.equal(literalLookupCalls, 0)
    })
  })

  test('响应体硬上限：调用阶段超大非文本载荷 → too_large；发现阶段超大响应 → discovery_failed', async () => {
    // 工具文本很小（在语义限额内），但 structuredContent 携带 400 KiB：命中调用阶段硬上限（maxBytes=16 → 256 KiB）
    await withRaw({
      callResult: { content: [{ type: 'text', text: 'ok' }], structuredContent: { blob: 'x'.repeat(400 * 1024) } },
    }, async (server) => {
      const result = await makeClient().call(baseRequest(server.url, { maxBytes: 16 }))
      assertFailed(result, 'too_large', 'oversized call payload')
    })
    // 发现阶段响应超过 discoveryMaxResponseBytes → discovery_failed，且不进入 tools/call
    const hugeTools = [
      { name: 'get_context', description: 'y'.repeat(8 * 1024), inputSchema: { type: 'object' } },
    ]
    await withRaw({ tools: hugeTools }, async (server) => {
      const result = await makeClient({ discoveryMaxResponseBytes: 512 }).call(baseRequest(server.url))
      assertFailed(result, 'discovery_failed', 'oversized discovery payload')
      assert.equal(server.postCount('tools/call'), 0)
    })
  })
})

// ---------------------------------------------------------------------------
// 5. 超时预算、取消、连接释放、不重试
// ---------------------------------------------------------------------------

describe('McpContextClient — 总预算超时与取消', () => {
  test('慢工具调用：timeout 按时返回、中止 HTTP、服务端连接关闭、不重试', async () => {
    await withRaw({
      onCall: () => ({ hang: true }),
    }, async (server) => {
      const client = makeClient()
      const started = Date.now()
      const result = await client.call(baseRequest(server.url, { timeoutMs: 120 }))
      const elapsed = Date.now() - started
      assertFailed(result, 'timeout')
      assert.ok(elapsed >= 90, `timeout too early: ${elapsed}ms`)
      assert.ok(elapsed < 1500, `timeout too late: ${elapsed}ms`)
      if (result.status === 'failed') assert.ok(result.durationMs >= 80, `durationMs=${result.durationMs}`)
      assert.equal(server.postCount('tools/call'), 1)
      // 传输层被中止 → 服务端 socket 关闭
      await server.waitFor(() => server.openSockets() === 0, 2000)
      await delay(150)
      assert.equal(server.postCount('tools/call'), 1, '超时后不得重试')
      assert.equal(server.postCount('tools/list'), 1)
    })
  })

  test('总预算跨阶段累计：初始化/发现/调用各阶段单独未超时，但合计超过总预算 → timeout', async () => {
    await withRaw({ initDelayMs: 70, listDelayMs: 70, callDelayMs: 70 }, async (server) => {
      const client = makeClient()
      const started = Date.now()
      const result = await client.call(baseRequest(server.url, { timeoutMs: 160 }))
      const elapsed = Date.now() - started
      assertFailed(result, 'timeout', 'total budget')
      assert.ok(elapsed >= 130, `too early: ${elapsed}ms`)
      assert.ok(elapsed < 900, `too late: ${elapsed}ms`)
      const callsAtTimeout = server.postCount('tools/call')
      assert.ok(callsAtTimeout <= 1)
      await server.waitFor(() => server.openSockets() === 0, 2000)
      await delay(150)
      assert.equal(server.postCount('tools/call'), callsAtTimeout, '不得重试')
      assert.ok(server.postCount('initialize') === 1)
    })
    // 对照：同一服务器，预算足够（700ms）时可完成全部阶段
    await withRaw({ initDelayMs: 40, listDelayMs: 40, callDelayMs: 40 }, async (server) => {
      const result = await makeClient().call(baseRequest(server.url, { timeoutMs: 1500 }))
      assert.equal(result.status, 'ok', JSON.stringify(result))
      assert.equal(server.postCount('tools/call'), 1)
    })
  })

  test('外部 AbortSignal：调用中取消 → canceled、连接关闭；初始化中取消 → canceled 且不进入 tools/list；已中止信号 → 零请求', async () => {
    // 调用中取消
    await withRaw({ onCall: () => ({ hang: true }) }, async (server) => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 60)
      try {
        const started = Date.now()
        const result = await makeClient().call(baseRequest(server.url, { timeoutMs: 5000, signal: controller.signal }))
        const elapsed = Date.now() - started
        assertFailed(result, 'canceled')
        assert.ok(elapsed < 1500, `cancel too slow: ${elapsed}ms`)
        assert.equal(server.postCount('tools/call'), 1)
        await server.waitFor(() => server.openSockets() === 0, 2000)
        await delay(120)
        assert.equal(server.postCount('tools/call'), 1, '取消后不得重试')
      } finally {
        clearTimeout(timer)
      }
    })
    // 初始化中取消
    await withRaw({ onInitialize: () => ({ hang: true }) }, async (server) => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 50)
      try {
        const result = await makeClient().call(baseRequest(server.url, { timeoutMs: 5000, signal: controller.signal }))
        assertFailed(result, 'canceled', 'abort during initialize')
        assert.equal(server.postCount('tools/list'), 0)
        assert.equal(server.postCount('tools/call'), 0)
        await server.waitFor(() => server.openSockets() === 0, 2000)
      } finally {
        clearTimeout(timer)
      }
    })
    // 已中止信号：零请求，不创建网络活动
    await withRaw({}, async (server) => {
      const controller = new AbortController()
      controller.abort()
      const result = await makeClient().call(baseRequest(server.url, { signal: controller.signal }))
      assertFailed(result, 'canceled', 'pre-aborted')
      await delay(30)
      assert.equal(server.requests.length, 0)
    })
  })

  test('非正超时 → 立即 timeout，零请求', async () => {
    await withRaw({}, async (server) => {
      const result = await makeClient().call(baseRequest(server.url, { timeoutMs: 0 }))
      assertFailed(result, 'timeout', 'timeout 0')
      assert.equal(server.requests.length, 0)
    })
  })
})

// ---------------------------------------------------------------------------
// 6. SSE / 流中断等传输层边界
// ---------------------------------------------------------------------------

describe('McpContextClient — SSE 与流中断边界', () => {
  test('tools/call 的 SSE 流中途断开 → network_error（不重试、不悬挂）', async () => {
    await withRaw({
      onCall: () => ({
        custom: (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          res.write(': connected\n\n')
          setTimeout(() => {
            if (!res.destroyed && !res.writableEnded) res.destroy()
          }, 30)
        },
      }),
    }, async (server) => {
      const started = Date.now()
      const result = await makeClient().call(baseRequest(server.url, { timeoutMs: 4000 }))
      const elapsed = Date.now() - started
      assertFailed(result, 'network_error', 'SSE disconnect')
      assert.ok(elapsed < 2000, `SSE disconnect should not wait for whole timeout: ${elapsed}ms`)
      assert.equal(server.postCount('tools/call'), 1)
      await delay(120)
      assert.equal(server.postCount('tools/call'), 1, 'SSE 断流后不重试')
      await server.waitFor(() => server.openSockets() === 0, 2000)
    })
  })

  test('tools/call 的 SSE 事件 JSON 损坏 → protocol_error（快速收敛，不等满超时）', async () => {
    await withRaw({
      onCall: () => ({
        custom: (_req, res) => {
          let fallback: ReturnType<typeof setTimeout> | undefined
          res.on('close', () => { if (fallback !== undefined) clearTimeout(fallback) })
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          res.write('event: message\ndata: {not-json}\n\n')
          fallback = setTimeout(() => {
            if (!res.destroyed && !res.writableEnded) res.destroy()
          }, 1500)
        },
      }),
    }, async (server) => {
      const started = Date.now()
      const result = await makeClient().call(baseRequest(server.url, { timeoutMs: 4000 }))
      const elapsed = Date.now() - started
      assertFailed(result, 'protocol_error', 'SSE malformed event')
      assert.ok(elapsed < 1200, `malformed SSE should stop immediately: ${elapsed}ms`)
      await server.waitFor(() => server.openSockets() === 0, 2000)
    })
  })

  test('JSON 响应头已到但响应体被中途重置 → network_error', async () => {
    await withRaw({
      onCall: () => ({
        custom: (_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' })
          res.write('{"jsonrpc":"2.0","id":')
          setTimeout(() => {
            if (!res.destroyed) res.destroy()
          }, 20)
        },
      }),
    }, async (server) => {
      const result = await makeClient().call(baseRequest(server.url, { timeoutMs: 3000 }))
      assertFailed(result, 'network_error', 'body reset')
      await server.waitFor(() => server.openSockets() === 0, 2000)
    })
  })

  test('服务端接受请求后未发任何响应头即断开 → network_error', async () => {
    await withRaw({
      onInitialize: () => ({
        custom: (_req, res) => {
          setTimeout(() => { res.destroy() }, 20)
        },
      }),
    }, async (server) => {
      const result = await makeClient().call(baseRequest(server.url, { timeoutMs: 3000 }))
      assertFailed(result, 'network_error', 'closed before headers')
      await server.waitFor(() => server.openSockets() === 0, 2000)
    })
  })
})

// ---------------------------------------------------------------------------
// 7. outbound 纯函数与边界（URL / origin / IP）
// ---------------------------------------------------------------------------

describe('mcp-outbound 纯函数', () => {
  test('validateContextServerUrl：合法形状与拒绝原因', () => {
    const good = validateContextServerUrl('https://mcp.example.com:8443/v1/mcp?tenant=a')
    assert.equal(good.ok, true)
    if (good.ok) {
      assert.equal(good.url.origin, 'https://mcp.example.com:8443')
      assert.equal(good.url.pathname, '/v1/mcp')
    }
    assert.equal(validateContextServerUrl('http://127.0.0.1:3000/mcp').ok, true)
    assert.equal(validateContextServerUrl('HTTP://Example.COM/mcp').ok, true)
    // 长度边界：恰好 2048 通过，2049 拒绝
    const prefix = 'http://example.com/'
    const exact = prefix + 'a'.repeat(2048 - prefix.length)
    assert.equal(exact.length, 2048)
    assert.equal(validateContextServerUrl(exact).ok, true)
    assert.equal(validateContextServerUrl(exact + 'a').ok, false)
    const bads: unknown[] = [
      undefined, null, 123, '', 'not a url', 'ftp://example.com/mcp', 'file:///x', 'javascript:alert(1)',
      'https://user:pass@example.com/mcp', 'https://user@example.com/mcp', 'https://example.com/mcp#frag',
      'https://example.com/mcp ', ' https://example.com/mcp', 'https://example.com/m\ncp', 'https://example.com/m\\cp',
      'https://example.com/mcp\r', 'http:///mcp', 'https://:443/mcp', 'https://example.com:99999/mcp',
      '//example.com/mcp', 'example.com/mcp',
    ]
    for (const bad of bads) {
      const checked = validateContextServerUrl(bad)
      assert.equal(checked.ok, false, `should reject ${JSON.stringify(bad)}`)
    }
    // 不允许的 scheme 给出 not_http
    const ftp = validateContextServerUrl('ftp://example.com/mcp')
    assert.equal(ftp.ok, false)
    if (!ftp.ok) assert.equal(ftp.reason, 'not_http')
  })

  test('isSameOriginOrTrusted：scheme/host/port 精确匹配、默认端口归一、trusted 规范化与非法项忽略', () => {
    const u = (raw: string): URL => {
      const checked = validateContextServerUrl(raw)
      assert.equal(checked.ok, true, raw)
      return checked.ok ? checked.url : new URL('http://invalid/')
    }
    const target = u('https://a.example/mcp')
    assert.equal(isSameOriginOrTrusted(target, 'https://a.example/oauth/authorize', []), true)
    assert.equal(isSameOriginOrTrusted(target, 'https://a.example:443/other', []), true)
    assert.equal(isSameOriginOrTrusted(target, 'http://a.example/oauth', []), false)
    assert.equal(isSameOriginOrTrusted(target, 'https://a.example:444/oauth', []), false)
    assert.equal(isSameOriginOrTrusted(target, 'https://b.example/oauth', []), false)
    assert.equal(isSameOriginOrTrusted(target, 'https://a.example.evil/oauth', []), false)
    assert.equal(isSameOriginOrTrusted(target, 'ftp://a.example/oauth', []), false)
    assert.equal(isSameOriginOrTrusted(target, 'not a url', []), false)
    assert.equal(isSameOriginOrTrusted(target, '', []), false)
    assert.equal(isSameOriginOrTrusted(target, null, []), false)
    assert.equal(isSameOriginOrTrusted(target, undefined, []), false)
    // 只有 trustedOrigins 命中才放行（authorizeUrl 缺失/异源/非法）
    assert.equal(isSameOriginOrTrusted(target, null, ['https://b.example']), false)
    assert.equal(isSameOriginOrTrusted(target, null, ['https://a.example']), true)
    assert.equal(isSameOriginOrTrusted(target, 'https://c.example', ['bad', '', 'https://a.example/ignored/path']), true)
    assert.equal(isSameOriginOrTrusted(target, null, undefined), false)
    // 带端口的 origin
    const portTarget = u('http://127.0.0.1:8080/mcp')
    assert.equal(isSameOriginOrTrusted(portTarget, null, ['http://127.0.0.1:8080']), true)
    assert.equal(isSameOriginOrTrusted(portTarget, null, ['http://127.0.0.1:8081']), false)
    assert.equal(isSameOriginOrTrusted(portTarget, 'http://127.0.0.1:80/oauth', []), false)
  })

  test('IP 分类：公网单播判定与 allowPrivateAddresses 放行/底线', () => {
    const publicV4 = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.32.0.1', '11.0.0.1', '100.128.0.1', '198.20.0.1', '223.255.255.254']
    for (const ip of publicV4) {
      assert.equal(isPublicIpAddress(ip), true, `${ip} should be public`)
      assert.equal(isAddressAllowedForContext(ip, false), true, `${ip} public allowed=false`)
      assert.equal(isAddressAllowedForContext(ip, true), true, `${ip} public allowed=true`)
    }
    const nonPublicV4 = ['0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.254', '127.0.0.1', '127.255.255.254', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.1', '192.0.2.1', '192.88.99.1', '192.168.1.1', '198.18.0.1', '198.19.255.254', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255']
    for (const ip of nonPublicV4) {
      assert.equal(isPublicIpAddress(ip), false, `${ip} should not be public`)
      assert.equal(isAddressAllowedForContext(ip, false), false, `${ip} blocked default`)
    }
    assert.equal(isAddressAllowedForContext('127.0.0.1', true), true)
    assert.equal(isAddressAllowedForContext('10.0.0.1', true), true)
    assert.equal(isAddressAllowedForContext('192.168.1.1', true), true)
    assert.equal(isAddressAllowedForContext('169.254.169.254', true), true)
    // 底线：即使 allowPrivateAddresses=true 也拒绝未指定/组播/保留广播
    assert.equal(isAddressAllowedForContext('0.0.0.0', true), false)
    assert.equal(isAddressAllowedForContext('224.0.0.1', true), false)
    assert.equal(isAddressAllowedForContext('255.255.255.255', true), false)

    const publicV6 = ['2606:4700:4700::1111', '2001:4860:4860::8888', '2400:cb00::1', '2a00:1450:4001:80b::200e']
    for (const ip of publicV6) {
      assert.equal(isPublicIpAddress(ip), true, `${ip} should be public`)
      assert.equal(isAddressAllowedForContext(ip, false), true)
    }
    const nonPublicV6 = ['::', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:192.168.1.1', 'fc00::1', 'fd12:3456:789a::1', 'fe80::1', 'fec0::1', 'ff02::1', '2001:db8::1', '2001::1', '2002:c0a8:0101::1', '3fff::1', '100::1']
    for (const ip of nonPublicV6) {
      assert.equal(isPublicIpAddress(ip), false, `${ip} should not be public`)
      assert.equal(isAddressAllowedForContext(ip, false), false, `${ip} blocked default`)
    }
    // 显式放行私网时的 IPv6
    assert.equal(isAddressAllowedForContext('::1', true), true)
    assert.equal(isAddressAllowedForContext('fe80::1', true), true)
    assert.equal(isAddressAllowedForContext('fc00::1', true), true)
    assert.equal(isAddressAllowedForContext('::ffff:127.0.0.1', true), true)
    assert.equal(isAddressAllowedForContext('::', true), false)
    assert.equal(isAddressAllowedForContext('::ffff:0.0.0.0', true), false)
    assert.equal(isAddressAllowedForContext('ff02::1', true), false)
    // 非 IP 字符串一律拒绝
    for (const junk of ['', 'example.com', '127.0.0.1.evil', '999.1.1.1', '127.1', 'not-an-ip']) {
      assert.equal(isPublicIpAddress(junk), false, junk)
      assert.equal(isAddressAllowedForContext(junk, true), false, junk)
    }
  })

  test('outbound 错误类型可区分（供客户端映射）', () => {
    const redirect = new OutboundRedirectError(307)
    assert.equal(redirect.name, 'OutboundRedirectError')
    assert.equal(redirect.status, 307)
    assert.ok(redirect instanceof Error)
    const blocked = new OutboundDestinationBlockedError()
    assert.equal(blocked.name, 'OutboundDestinationBlockedError')
    assert.equal(JSON.stringify(blocked.message).includes('127.0.0.1'), false)
  })
})
