/**
 * dsh-biz-bridge 集成测试用「上下文录入台」MCP Server（test-only）。
 *
 * - 真实 MCP 协议：官方 @modelcontextprotocol/sdk 低层 Server + 有状态 Streamable HTTP，端点 /mcp；
 *   工具名、inputSchema 与入参校验直接复用共享契约 src/biz/context-contract.ts。
 * - 同一个回环 HTTP 端口同时提供录入台页面（GET /）与内存规则管理 API（/api/*）。
 * - 在这里维护的规则按 clientId / capabilitySlug / bizId / sessionId 匹配 get_context 调用，
 *   返回第一条命中规则的正文（纯文本）。只用于本机集成测试：不连接真实业务系统、不持久化、
 *   不读取或记录凭证值、不在日志里记录上下文正文。
 *
 * 入口：node tools/context-input-server/server.ts [--port 18083] [--host 127.0.0.1]
 * 也可作为库 import { startContextInputServer } 使用（测试内优雅关闭）。
 */
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest,
} from '@modelcontextprotocol/sdk/types.js'
import {
  CONTEXT_TOOL_INPUT_SCHEMA,
  CONTEXT_TOOL_NAME,
  validateContextToolInput,
} from '../../src/biz/context-contract.ts'

export const SERVER_NAME = 'dsh-biz-bridge-context-input-server'
export const SERVER_VERSION = '0.2.2'
/** 与 POC 部署包 cordis.patch.yml 中已声明的上下文来源 / trustedOrigins 对齐，默认直接可用。 */
export const DEFAULT_PORT = 18083
export const DEFAULT_HOST = '127.0.0.1'
export const MCP_PATH = '/mcp'
const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024
const MAX_API_BODY_BYTES = 512 * 1024
const MAX_CALLS = 100
const NAME_MAX = 80
const FILTER_MAX = 200
const TEXT_MAX_BYTES = 256 * 1024

export const NOTICE_LINE =
  'CONTEXT_INPUT_SERVER_NOTICE test-only loopback context entry server; ' +
  'rules are in-memory and reset on restart; credentials and context text are never logged'

// ---------------------------------------------------------------------------
// 内置样例（仅测试数据；与 POC 样例业务页面字段一致，便于观察真实回填）
// ---------------------------------------------------------------------------

const TRAVEL_TEXT = [
  '【业务系统上下文 · 差旅报销测试样例】',
  '当前业务对象：差旅报销单（集成测试）',
  '申请人：张明',
  '部门：市场部',
  '出差事由：参加哈尔滨客户交流会议',
  '出发地：北京',
  '目的地：哈尔滨',
  '开始日期：2026-12-20',
  '结束日期：2026-12-22',
  '交通费：1200',
  '住宿费：800',
  '其他费用：150',
  '备注说明：由业务系统上下文注入提供（CTX-INPUT-TRAVEL-001），供集成测试使用。',
].join('\n')

const APPROVAL_TEXT = [
  '【业务系统上下文 · 工程建设项目测试样例】',
  '当前业务对象：工程建设项目登记（集成测试）',
  '项目名称：群力××商业综合体项目',
  '建设单位：哈尔滨××建设开发有限公司',
  '统一社会信用代码：91230100MA1B2C3D4E',
  '建设地址：哈尔滨市道里区群力第五大道与丽江路交口',
  '建设性质：新建',
  '建筑类型：商业综合体',
  '用地面积：31000平方米',
  '建筑面积：126000平方米',
  '建筑高度：98.5米',
  '项目负责人：李××',
  '标识：CTX-INPUT-APPROVAL-001（由业务系统后端按 bizId / sessionId 查询返回的测试数据）',
].join('\n')

const GENERIC_TEXT = [
  '【业务系统上下文 · 通用测试兜底】',
  '当前业务对象：通用登记单',
  '业务状态：待审核',
  '标识：CTX-INPUT-DEFAULT-001',
].join('\n')

// ---------------------------------------------------------------------------
// 类型与存储
// ---------------------------------------------------------------------------

export interface ContextInputRule {
  id: string
  name: string
  clientId: string
  capabilitySlug: string
  bizId: string
  sessionId: string
  priority: number
  enabled: boolean
  text: string
  seed: boolean
  createdAt: string
  updatedAt: string
}

export type ContextInputCallStatus = 'ok' | 'empty' | 'invalid_arguments'

export interface ContextInputCall {
  id: string
  time: string
  toolName: string
  clientId: string
  capabilitySlug: string
  bizId: string
  sessionId: string
  ruleId: string | null
  ruleName: string | null
  status: ContextInputCallStatus
  bytes: number
  durationMs: number
}

interface RuleDraft {
  name: string
  clientId: string
  capabilitySlug: string
  bizId: string
  sessionId: string
  priority: number
  enabled: boolean
  text: string
}

export interface ContextInputServerOptions {
  port?: number
  host?: string
  /** 覆盖 stdout 行输出（库测试捕获用）；缺省写 process.stdout。每条日志一行，带换行。 */
  writeLine?: (line: string) => void
  /** 覆盖 stderr 诊断输出；缺省写 process.stderr。 */
  writeStderr?: (line: string) => void
}

export interface RunningContextInputServer {
  /** 完整 MCP 端点 URL，例如 http://127.0.0.1:18083/mcp */
  url: string
  /** 录入台页面地址，例如 http://127.0.0.1:18083/ */
  uiUrl: string
  origin: string
  host: string
  port: number
  /** 优雅关闭：关闭 MCP 会话、停止监听并等待端口释放。幂等。 */
  close(): Promise<void>
}

function seedRules(now: string): ContextInputRule[] {
  const make = (
    id: string,
    name: string,
    clientId: string,
    priority: number,
    text: string,
  ): ContextInputRule => ({
    id,
    name,
    clientId,
    capabilitySlug: clientId ? 'form-mate' : '',
    bizId: '',
    sessionId: '',
    priority,
    enabled: true,
    text,
    seed: true,
    createdAt: now,
    updatedAt: now,
  })
  return [
    make('seed-travel', 'hc-travel 差旅报销样例', 'hc-travel', 10, TRAVEL_TEXT),
    make('seed-approval', 'hc-approval 工程建设项目样例', 'hc-approval', 10, APPROVAL_TEXT),
    make('seed-generic', '通用兜底样例（不限身份）', '', 0, GENERIC_TEXT),
  ]
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ---------------------------------------------------------------------------
// 规则匹配（纯函数，可单测）
// ---------------------------------------------------------------------------

export interface ContextMatchQuery {
  clientId: string
  capabilitySlug: string
  bizId: string
  sessionId: string
}

function matchesFilter(value: string, filter: string): boolean {
  if (filter === '') return true
  if (filter.endsWith('*')) return value.startsWith(filter.slice(0, -1))
  return value === filter
}

export function ruleMatches(rule: ContextInputRule, query: ContextMatchQuery): boolean {
  if (!rule.enabled) return false
  return (
    matchesFilter(query.clientId, rule.clientId) &&
    matchesFilter(query.capabilitySlug, rule.capabilitySlug) &&
    matchesFilter(query.bizId, rule.bizId) &&
    matchesFilter(query.sessionId, rule.sessionId)
  )
}

function specificityOf(rule: ContextInputRule): number {
  return [rule.clientId, rule.capabilitySlug, rule.bizId, rule.sessionId].filter((v) => v !== '').length
}

/** 优先级（大者优先）→ 非空匹配条件个数（多者优先）→ 最近更新时间（新者优先）。 */
export function sortRules(rules: readonly ContextInputRule[]): ContextInputRule[] {
  return [...rules].sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority
    const sa = specificityOf(a)
    const sb = specificityOf(b)
    if (sa !== sb) return sb - sa
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1
    return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)
  })
}

export function selectRule(rules: readonly ContextInputRule[], query: ContextMatchQuery): ContextInputRule | undefined {
  return sortRules(rules).find((rule) => ruleMatches(rule, query))
}

/** 校验 API 传入的规则字段；成功时返回规范化后的草稿（id 另行处理）。 */
export function validateRuleDraft(raw: unknown): { ok: true; value: RuleDraft } | { ok: false; error: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'request body must be a JSON object' }
  const record = raw as Record<string, unknown>
  const fail = (error: string): { ok: false; error: string } => ({ ok: false, error })

  if (typeof record.name !== 'string') return fail('name must be a string')
  const name = record.name.trim()
  if (name.length === 0) return fail('name must not be empty')
  if (name.length > NAME_MAX) return fail(`name must be at most ${NAME_MAX} characters`)

  const filters: Record<'clientId' | 'capabilitySlug' | 'bizId' | 'sessionId', string> = {
    clientId: '',
    capabilitySlug: '',
    bizId: '',
    sessionId: '',
  }
  for (const key of ['clientId', 'capabilitySlug', 'bizId', 'sessionId'] as const) {
    const value = record[key]
    if (value === undefined || value === null) continue
    if (typeof value !== 'string') return fail(`${key} must be a string`)
    const trimmed = value.trim()
    if (trimmed.length > FILTER_MAX) return fail(`${key} must be at most ${FILTER_MAX} characters`)
    if ([...trimmed].some((ch) => { const code = ch.codePointAt(0) ?? 0; return code < 0x20 || code === 0x7f })) return fail(`${key} must not contain control characters`)
    const star = trimmed.indexOf('*')
    if (star !== -1 && star !== trimmed.length - 1) return fail(`${key}: '*' is only allowed as a trailing prefix wildcard`)
    filters[key] = trimmed
  }

  const priorityRaw = record.priority === undefined ? 100 : record.priority
  if (typeof priorityRaw !== 'number' || !Number.isInteger(priorityRaw) || priorityRaw < -10000 || priorityRaw > 10000) {
    return fail('priority must be an integer between -10000 and 10000')
  }

  const enabledRaw = record.enabled === undefined ? true : record.enabled
  if (typeof enabledRaw !== 'boolean') return fail('enabled must be a boolean')

  if (typeof record.text !== 'string') return fail('text must be a string')
  if (record.text.trim().length === 0) return fail('text must not be empty')
  const bytes = byteLength(record.text)
  if (bytes > TEXT_MAX_BYTES) return fail(`text must be at most ${TEXT_MAX_BYTES} bytes (got ${bytes})`)

  return {
    ok: true,
    value: {
      name,
      clientId: filters.clientId,
      capabilitySlug: filters.capabilitySlug,
      bizId: filters.bizId,
      sessionId: filters.sessionId,
      priority: priorityRaw,
      enabled: enabledRaw,
      text: record.text,
    },
  }
}

// ---------------------------------------------------------------------------
// HTTP 辅助
// ---------------------------------------------------------------------------

interface JsonReadResult {
  ok: boolean
  value?: unknown
  status?: number
  message?: string
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<JsonReadResult> {
  return new Promise((resolve) => {
    let settled = false
    let size = 0
    let exceeded = false
    const chunks: Buffer[] = []
    const done = (result: JsonReadResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) {
        exceeded = true
        chunks.length = 0
        return
      }
      if (!exceeded) chunks.push(chunk)
    })
    req.on('end', () => {
      if (exceeded) {
        done({ ok: false, status: 413, message: `request body exceeds ${maxBytes} bytes` })
        return
      }
      if (size === 0) {
        done({ ok: false, status: 400, message: 'request body is empty' })
        return
      }
      try {
        done({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      } catch {
        done({ ok: false, status: 400, message: 'request body is not valid JSON' })
      }
    })
    req.on('error', () => done({ ok: false, status: 400, message: 'request stream error' }))
    req.on('aborted', () => done({ ok: false, status: 400, message: 'request aborted' }))
  })
}

function setCommonHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
}

function respondJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    try { res.end() } catch { /* ignore */ }
    return
  }
  const payload = JSON.stringify(body)
  setCommonHeaders(res)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) })
  res.end(payload)
}

function respondJsonRpcError(res: ServerResponse, status: number, code: number, message: string): void {
  respondJson(res, status, { jsonrpc: '2.0', error: { code, message }, id: null })
}

function respondHtml(res: ServerResponse, html: string): void {
  setCommonHeaders(res)
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  )
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) })
  res.end(html)
}

function extractSessionHeader(req: IncomingMessage): string | undefined {
  const raw = req.headers['mcp-session-id']
  if (typeof raw === 'string' && raw.length > 0) return raw
  if (Array.isArray(raw) && typeof raw[0] === 'string' && raw[0].length > 0) return raw[0]
  return undefined
}

// ---------------------------------------------------------------------------
// 服务启动
// ---------------------------------------------------------------------------

export async function startContextInputServer(options: ContextInputServerOptions = {}): Promise<RunningContextInputServer> {
  const requestedPort = options.port === undefined ? DEFAULT_PORT : options.port
  if (typeof requestedPort !== 'number' || !Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`invalid port: ${String(requestedPort)} (expected integer 0-65535)`)
  }
  const host = options.host === undefined ? DEFAULT_HOST : options.host
  if (host !== DEFAULT_HOST) {
    throw new Error(`unsupported host: ${String(host)} (this test-only server only listens on ${DEFAULT_HOST})`)
  }
  const writeLine = options.writeLine ?? ((line: string) => { process.stdout.write(`${line}\n`) })
  const writeStderr = options.writeStderr ?? ((line: string) => { process.stderr.write(`${line}\n`) })

  let uiTemplate: string
  try {
    uiTemplate = readFileSync(new URL('./ui.html', import.meta.url), 'utf8')
  } catch (error) {
    throw new Error(`failed to load ui.html: ${errorMessageOf(error)}`)
  }

  // ---- 内存状态 ----
  let rules: ContextInputRule[] = seedRules(new Date().toISOString())
  const calls: ContextInputCall[] = []

  function recordCall(entry: Omit<ContextInputCall, 'id' | 'time'>): void {
    const call: ContextInputCall = { id: randomUUID(), time: new Date().toISOString(), ...entry }
    calls.unshift(call)
    if (calls.length > MAX_CALLS) calls.length = MAX_CALLS
    // 只记元数据：字段均经白名单挑选，不含 credentials / 上下文正文。
    writeLine(`CONTEXT_INPUT_CALL ${JSON.stringify({
      time: call.time,
      toolName: call.toolName,
      clientId: call.clientId,
      capabilitySlug: call.capabilitySlug,
      bizId: call.bizId,
      sessionId: call.sessionId,
      ruleId: call.ruleId,
      ruleName: call.ruleName,
      status: call.status,
      bytes: call.bytes,
      durationMs: call.durationMs,
    })}`)
  }

  function safeArg(value: unknown): string {
    return typeof value === 'string' ? value.slice(0, 256) : ''
  }

  function handleToolCall(params: { name: string; arguments?: Record<string, unknown> }): {
    content: Array<{ type: 'text'; text: string }>
    isError?: boolean
  } {
    const startedAt = Date.now()
    if (params.name !== CONTEXT_TOOL_NAME) {
      return { content: [{ type: 'text', text: `UNKNOWN_TOOL: only ${CONTEXT_TOOL_NAME} is provided` }], isError: true }
    }
    const validation = validateContextToolInput(params.arguments)
    if (!validation.ok) {
      const raw = (params.arguments ?? {}) as Record<string, unknown>
      const capability = raw.capability !== null && typeof raw.capability === 'object'
        ? (raw.capability as Record<string, unknown>)
        : {}
      recordCall({
        toolName: CONTEXT_TOOL_NAME,
        clientId: safeArg(raw.clientId),
        capabilitySlug: safeArg(capability.slug),
        bizId: safeArg(raw.bizId),
        sessionId: safeArg(raw.sessionId),
        ruleId: null,
        ruleName: null,
        status: 'invalid_arguments',
        bytes: 0,
        durationMs: Math.max(0, Date.now() - startedAt),
      })
      return { content: [{ type: 'text', text: `INVALID_ARGUMENTS: ${validation.error}` }], isError: true }
    }
    const input = validation.value
    const rule = selectRule(rules, {
      clientId: input.clientId,
      capabilitySlug: input.capability.slug,
      bizId: input.bizId,
      sessionId: input.sessionId,
    })
    const durationMs = Math.max(0, Date.now() - startedAt)
    if (!rule || rule.text.length === 0) {
      recordCall({
        toolName: CONTEXT_TOOL_NAME,
        clientId: input.clientId,
        capabilitySlug: input.capability.slug,
        bizId: input.bizId,
        sessionId: input.sessionId,
        ruleId: null,
        ruleName: null,
        status: 'empty',
        bytes: 0,
        durationMs,
      })
      return { content: [] }
    }
    recordCall({
      toolName: CONTEXT_TOOL_NAME,
      clientId: input.clientId,
      capabilitySlug: input.capability.slug,
      bizId: input.bizId,
      sessionId: input.sessionId,
      ruleId: rule.id,
      ruleName: rule.name,
      status: 'ok',
      bytes: byteLength(rule.text),
      durationMs,
    })
    return { content: [{ type: 'text', text: rule.text }] }
  }

  function createMcpServer(): Server {
    const server = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: CONTEXT_TOOL_NAME,
          title: '测试用上下文录入台（集成测试，仅本机）',
          description:
            '集成测试用上下文工具：按录入台（本服务 / 页面）保存的规则匹配 clientId / capabilitySlug / bizId / sessionId，返回第一条命中规则的正文；无命中返回空结果。',
          inputSchema: CONTEXT_TOOL_INPUT_SCHEMA,
        },
      ],
    }))
    server.setRequestHandler(CallToolRequestSchema, async (request) => handleToolCall(request.params as unknown as { name: string; arguments?: Record<string, unknown> }))
    return server
  }

  const sessions = new Map<string, { server: Server; transport: StreamableHTTPServerTransport }>()

  async function handleMcpPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const read = await readJsonBody(req, MAX_MCP_BODY_BYTES)
    if (!read.ok) {
      respondJsonRpcError(res, read.status ?? 400, -32000, read.message ?? 'Bad Request')
      return
    }
    const parsedBody = read.value
    const sessionId = extractSessionHeader(req)
    if (sessionId !== undefined) {
      const session = sessions.get(sessionId)
      if (!session) {
        respondJsonRpcError(res, 404, -32001, 'Session not found')
        return
      }
      await session.transport.handleRequest(req, res, parsedBody)
      return
    }
    if (isInitializeRequest(parsedBody)) {
      let transport: StreamableHTTPServerTransport | undefined
      let server: Server | undefined
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId: string) => {
          if (!transport || !server) return
          sessions.set(newSessionId, { server, transport })
        },
        onsessionclosed: (closedSessionId: string) => {
          sessions.delete(closedSessionId)
        },
      })
      transport.onclose = () => {
        const closedSessionId = transport?.sessionId
        if (closedSessionId) {
          const current = sessions.get(closedSessionId)
          if (current?.transport === transport) sessions.delete(closedSessionId)
        }
      }
      server = createMcpServer()
      await server.connect(transport)
      try {
        await transport.handleRequest(req, res, parsedBody)
      } catch (error) {
        try { await transport.close() } catch { /* ignore */ }
        throw error
      }
      return
    }
    respondJsonRpcError(res, 400, -32000, 'Bad Request: Mcp-Session-Id header is required')
  }

  async function handleMcpWithSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sessionId = extractSessionHeader(req)
    if (sessionId === undefined) {
      respondJsonRpcError(res, 400, -32000, 'Bad Request: Mcp-Session-Id header is required')
      return
    }
    const session = sessions.get(sessionId)
    if (!session) {
      respondJsonRpcError(res, 404, -32001, 'Session not found')
      return
    }
    await session.transport.handleRequest(req, res)
  }

  function sortedRulesForUi(): ContextInputRule[] {
    return sortRules(rules)
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, method: string, pathname: string): Promise<void> {
    if (pathname === '/api/state' && method === 'GET') {
      respondJson(res, 200, {
        server: { name: SERVER_NAME, version: SERVER_VERSION },
        toolName: CONTEXT_TOOL_NAME,
        rules: sortedRulesForUi(),
        calls,
      })
      return
    }
    if (pathname === '/api/entries' && method === 'POST') {
      const read = await readJsonBody(req, MAX_API_BODY_BYTES)
      if (!read.ok) {
        respondJson(res, read.status ?? 400, { error: read.message ?? 'Bad Request' })
        return
      }
      const validation = validateRuleDraft(read.value)
      if (!validation.ok) {
        respondJson(res, 400, { error: validation.error })
        return
      }
      const rawId = read.value !== null && typeof read.value === 'object' ? (read.value as Record<string, unknown>).id : undefined
      if (rawId !== undefined && (typeof rawId !== 'string' || rawId.trim().length === 0)) {
        respondJson(res, 400, { error: 'id must be a non-empty string when provided' })
        return
      }
      const now = new Date().toISOString()
      if (typeof rawId === 'string') {
        const index = rules.findIndex((rule) => rule.id === rawId)
        if (index === -1) {
          respondJson(res, 404, { error: 'rule not found' })
          return
        }
        const existing = rules[index]!
        const updated: ContextInputRule = { ...existing, ...validation.value, updatedAt: now }
        rules[index] = updated
        respondJson(res, 200, { entry: updated, created: false })
        return
      }
      const created: ContextInputRule = {
        id: `rule-${randomUUID()}`,
        ...validation.value,
        seed: false,
        createdAt: now,
        updatedAt: now,
      }
      rules.push(created)
      respondJson(res, 201, { entry: created, created: true })
      return
    }
    if (pathname.startsWith('/api/entries/') && method === 'DELETE') {
      let id: string
      try {
        id = decodeURIComponent(pathname.slice('/api/entries/'.length))
      } catch {
        respondJson(res, 400, { error: 'invalid rule id encoding' })
        return
      }
      const index = rules.findIndex((rule) => rule.id === id)
      if (index === -1) {
        respondJson(res, 404, { error: 'rule not found' })
        return
      }
      const [removed] = rules.splice(index, 1)
      respondJson(res, 200, { ok: true, deleted: removed!.id })
      return
    }
    if (pathname === '/api/reset' && method === 'POST') {
      // 丢弃请求体并恢复三条内置样例（调用记录保留，便于对照）。
      req.resume()
      rules = seedRules(new Date().toISOString())
      respondJson(res, 200, { ok: true, rules: sortedRulesForUi() })
      return
    }
    respondJson(res, 404, { error: 'not found' })
  }

  let uiHtml = ''
  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET'
    const origin = `http://127.0.0.1:${actualPort}`
    let pathname: string
    try {
      pathname = new URL(req.url ?? '/', origin).pathname
    } catch {
      respondJson(res, 400, { error: 'bad request URL' })
      return
    }
    if (pathname === '/' && method === 'GET') {
      respondHtml(res, uiHtml)
      return
    }
    if (pathname === MCP_PATH) {
      if (method === 'POST') {
        await handleMcpPost(req, res)
        return
      }
      if (method === 'GET' || method === 'DELETE') {
        await handleMcpWithSession(req, res)
        return
      }
      respondJsonRpcError(res, 405, -32000, 'Method not allowed')
      return
    }
    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, method, pathname)
      return
    }
    respondJson(res, 404, { error: 'not found' })
  }

  let actualPort = requestedPort
  let closePromise: Promise<void> | undefined
  let closing = false

  const httpServer = http.createServer((req, res) => {
    handleHttp(req, res).catch((error) => {
      if (!closing) writeStderr(`CONTEXT_INPUT_SERVER_REQUEST_ERROR ${errorMessageOf(error)}`)
      if (!res.headersSent) respondJson(res, 500, { error: 'internal error' })
      else {
        try { res.end() } catch { /* ignore */ }
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      httpServer.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      httpServer.removeListener('error', onError)
      resolve()
    }
    httpServer.once('error', onError)
    httpServer.once('listening', onListening)
    httpServer.listen(requestedPort, host)
  })
  httpServer.on('error', (error) => {
    if (!closing) writeStderr(`CONTEXT_INPUT_SERVER_HTTP_ERROR ${errorMessageOf(error)}`)
  })

  const address = httpServer.address()
  if (address === null || typeof address === 'string') {
    httpServer.close()
    throw new Error('failed to determine listening port')
  }
  actualPort = address.port
  const origin = `http://127.0.0.1:${actualPort}`
  const mcpUrl = `${origin}${MCP_PATH}`
  const uiUrl = `${origin}/`
  uiHtml = uiTemplate.replaceAll('__MCP_URL__', mcpUrl)

  writeLine(`CONTEXT_INPUT_SERVER_LISTENING ${mcpUrl}`)
  writeLine(`CONTEXT_INPUT_SERVER_UI ${uiUrl}`)
  writeLine(NOTICE_LINE)

  const close = (): Promise<void> => {
    if (closePromise) return closePromise
    closePromise = (async () => {
      closing = true
      const httpClosed = new Promise<void>((resolve) => {
        try { httpServer.close(() => resolve()) } catch { resolve() }
      })
      const openSessions = [...sessions.values()]
      sessions.clear()
      await Promise.allSettled(openSessions.map(async (session) => {
        try { await session.server.close() } catch { /* ignore */ }
        try { await session.transport.close() } catch { /* ignore */ }
      }))
      httpServer.closeAllConnections?.()
      httpServer.closeIdleConnections?.()
      await httpClosed
    })()
    return closePromise
  }

  return { url: mcpUrl, uiUrl, origin, host, port: actualPort, close }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE_TEXT = [
  '用法: node tools/context-input-server/server.ts [选项]',
  '',
  'dsh-biz-bridge 集成测试用「上下文录入台」MCP Server（仅本机、仅测试用、内存存储）。',
  '启动后：',
  '  录入台页面      http://127.0.0.1:<port>/',
  '  MCP 端点        http://127.0.0.1:<port>/mcp    （工具 get_context）',
  '  状态 / 规则 API http://127.0.0.1:<port>/api/state、/api/entries、/api/reset',
  '',
  '选项:',
  `  --port <n>    监听端口（默认 ${DEFAULT_PORT}，0 表示随机空闲端口）`,
  `  --host <h>    仅支持 ${DEFAULT_HOST}（默认 ${DEFAULT_HOST}）`,
  '  --help, -h    显示本帮助',
  '',
  '规则匹配：enabled 且非空过滤字段全部匹配（留空=不限，末尾 * 为前缀匹配）；',
  '多条命中按 priority 大者优先 → 非空过滤个数多者优先 → 最近更新优先；无命中返回空结果。',
].join('\n')

interface ParsedCliArgs {
  help: boolean
  options: ContextInputServerOptions
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const options: ContextInputServerOptions = {}
  let help = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (arg === '--help' || arg === '-h') {
      help = true
      continue
    }
    if (arg === '--port') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error('--port requires a value')
      index += 1
      if (value.length === 0 || ![...value].every((ch) => ch >= '0' && ch <= '9')) throw new Error(`invalid --port value: ${value} (expected integer 0-65535)`)
      const port = Number(value)
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid --port value: ${value} (expected integer 0-65535)`)
      options.port = port
      continue
    }
    if (arg === '--host') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error('--host requires a value')
      index += 1
      if (value !== DEFAULT_HOST) throw new Error(`unsupported --host value: ${value} (only ${DEFAULT_HOST} is allowed)`)
      options.host = value
      continue
    }
    throw new Error(`unknown option: ${arg}`)
  }
  return { help, options }
}

async function main(): Promise<void> {
  let parsed: ParsedCliArgs
  try {
    parsed = parseCliArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`CONTEXT_INPUT_SERVER_CLI_ERROR ${errorMessageOf(error)}\n`)
    process.stderr.write('Run with --help for usage.\n')
    process.exitCode = 2
    return
  }
  if (parsed.help) {
    process.stdout.write(`${USAGE_TEXT}\n`)
    return
  }
  let running: RunningContextInputServer
  try {
    running = await startContextInputServer(parsed.options)
  } catch (error) {
    process.stderr.write(`CONTEXT_INPUT_SERVER_FATAL ${errorMessageOf(error)}\n`)
    process.exitCode = 1
    return
  }
  let stopping = false
  const stop = (): void => {
    if (stopping) return
    stopping = true
    running.close().then(
      () => {
        process.exitCode = 0
        const force = setTimeout(() => process.exit(0), 1500)
        if (typeof force.unref === 'function') force.unref()
      },
      (error) => {
        process.stderr.write(`CONTEXT_INPUT_SERVER_SHUTDOWN_ERROR ${errorMessageOf(error)}\n`)
        process.exitCode = 1
        const force = setTimeout(() => process.exit(1), 500)
        if (typeof force.unref === 'function') force.unref()
      },
    )
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  process.stdout.write('按 Ctrl+C 停止服务（规则仅保存在内存中，重启后恢复内置样例）。\n')
}

function isMainModule(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url
  } catch {
    return false
  }
}

if (isMainModule()) {
  void main()
}
