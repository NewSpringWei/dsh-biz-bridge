/**
 * dsh-biz-bridge 业务系统上下文测试服务（MCP 协议测试用 Server，test-only）。
 *
 * - 真实 MCP 协议：官方 @modelcontextprotocol/sdk 1.32.2 低层 Server + 有状态 Streamable HTTP。
 * - 仅暴露一个工具 CONTEXT_TOOL_NAME（get_context）；工具名、inputSchema、入参校验均直接来自
 *   共享契约 src/biz/context-contract.ts。
 * - 仅监听回环地址（127.0.0.1 / ::1），仅测试用；不接真实业务系统、不写数据库、不持久化、
 *   不读取真实密钥；凭证值绝不打印/回显。
 * - 场景由 bizId 前缀选择，详见 ./scenarios.ts 与 ./README.md。
 *
 * 入口：node tools/context-test-server/server.ts [--port 0] [--host 127.0.0.1] ...
 * 也可作为库 import { startContextTestServer } 使用（测试内优雅关闭）。
 */
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  isInitializeRequest,
} from '@modelcontextprotocol/sdk/types.js'
import {
  CONTEXT_TOOL_INPUT_SCHEMA,
  CONTEXT_TOOL_NAME,
  validateContextToolInput,
} from '../../src/biz/context-contract.ts'
import {
  DEFAULT_SLOW_DELAY_MS,
  EMPTY_WHITESPACE_TEXT,
  INJECT_TEXT,
  MAX_SLOW_DELAY_MS,
  NORMAL_TEXT,
  TOOL_ERROR_TEXT,
  buildEchoPayload,
  buildLargeText,
  selectScenario,
} from './scenarios.ts'

export const SERVER_NAME = 'dsh-biz-bridge-context-test-server'
export const SERVER_VERSION = '0.2.2'
export const LOOPBACK_HOSTS = ['127.0.0.1', '::1'] as const
export type LoopbackHost = (typeof LOOPBACK_HOSTS)[number]
export const DEFAULT_MCP_PATH = '/mcp'
/** HTTP 异常模拟端点（固定路径，优先于 MCP 路径匹配；--path 不可与之冲突）。 */
export const HTTP_EXCEPTION_PATHS = ['/redirect', '/http500', '/close'] as const
export type HttpExceptionPath = (typeof HTTP_EXCEPTION_PATHS)[number]
/** /redirect 未带 ?to= 时的默认 Location 目标路径：无对应处理器，访问得到 404（故意不可用）。 */
export const DEFAULT_REDIRECT_TARGET_PATH = '/redirect-target'

/** 请求体上限与 SDK transport 默认值一致（4 MiB）；超过返回 HTTP 413 JSON-RPC 错误。 */
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024

export const REDIRECT_BODY_MARKER = 'CONTEXT_TEST_SERVER_REDIRECT'
export const HTTP_500_BODY = 'CONTEXT_TEST_SERVER_HTTP_500'

export const NOTICE_LINE =
  'CONTEXT_TEST_SERVER_NOTICE test-only loopback server; no real business system; ' +
  'scenarios: normal, empty-none, empty-text, empty-whitespace, tool_error, slow, large, inject, echo; ' +
  'credential values are never printed'

/** 启动参数（库调用全部可选；CLI 解析后映射到同一结构）。 */
export interface ContextTestServerOptions {
  port?: number
  host?: LoopbackHost
  path?: string
  slowDefaultMs?: number
  /** 覆盖 stdout 行输出（库测试捕获用）；缺省写 process.stdout。每条日志一行，带换行。 */
  writeLine?: (line: string) => void
  /** 覆盖 stderr 诊断输出；缺省写 process.stderr。 */
  writeStderr?: (line: string) => void
}

export interface RunningContextTestServer {
  /** 完整 MCP 端点 URL，例如 http://127.0.0.1:<port>/mcp */
  url: string
  /** scheme://host:port（受信 origins 配置用） */
  origin: string
  host: LoopbackHost
  port: number
  path: string
  /** 优雅关闭：取消慢调用定时器、关闭 sessions/transports、停止监听并等待端口释放。幂等。 */
  close(): Promise<void>
}

export interface ParsedCliArgs {
  help: boolean
  options?: ContextTestServerOptions
}

export const USAGE_TEXT = [
  `dsh-biz-bridge context test server ${SERVER_VERSION} (TEST-ONLY, loopback only)`,
  '',
  '用法:',
  '  node tools/context-test-server/server.ts [--port <n>] [--host <127.0.0.1|::1>] [--path </mcp>] [--slow-default-ms <n>]',
  '',
  '参数:',
  '  --port <n>              监听端口，0–65535，默认 0（随机空闲端口）',
  '  --host <h>              仅允许 127.0.0.1（默认）或 ::1；其他主机一律拒绝（退出码 2）',
  '  --path <p>              MCP 端点路径，默认 /mcp；不能为 / 或保留异常路径 /redirect、/http500、/close',
  `  --slow-default-ms <n>   bizId 仅为 slow 前缀且未编码 -<ms> 时的默认延迟，0–${MAX_SLOW_DELAY_MS}，默认 ${DEFAULT_SLOW_DELAY_MS}`,
  '  -h, --help              显示本帮助并退出（退出码 0）',
  '',
  '说明:',
  '  仅测试用、仅本机回环监听；不连接真实业务系统、不写数据库、不持久化、不读取真实密钥；',
  '  凭证值永不打印、永不回显（echo 只返回凭证键名与是否为空）。',
  '  协议：MCP Streamable HTTP（@modelcontextprotocol/sdk 1.32.2，有状态会话，支持 POST/GET/DELETE）。',
  '  就绪输出（stdout 第一行）：CONTEXT_TEST_SERVER_LISTENING http://127.0.0.1:<port>/mcp',
  '  场景由 bizId 前缀选择（不区分大小写）：normal、empty-none、empty-text、empty-whitespace、',
  '  tool_error、slow[-<ms>]、large[-<bytes>]、inject、echo；其他前缀按 normal 处理。',
  '  HTTP 异常端点：/redirect[?to=<url>]（302）、/http500（500）、/close（立即销毁连接）。',
  '  stdout 的工具调用日志前缀为 TOOL_CALL（单行 JSON）；HTTP 异常命中前缀为 HTTP_EXCEPTION。',
].join('\n')

export class ContextTestServerCliError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContextTestServerCliError'
  }
}

export function validateLoopbackHost(value: unknown): LoopbackHost {
  if (value === '127.0.0.1' || value === '::1') return value
  throw new ContextTestServerCliError(
    `refusing --host ${JSON.stringify(value)}: only loopback hosts 127.0.0.1 and ::1 are allowed`,
  )
}

export function validateMcpPath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    throw new ContextTestServerCliError('invalid --path: expected a non-empty string of at most 256 characters')
  }
  if (!value.startsWith('/')) throw new ContextTestServerCliError('invalid --path: must start with "/"')
  if (value === '/') throw new ContextTestServerCliError('invalid --path: "/" is not allowed')
  if (/[\s?#\r\n]/.test(value)) throw new ContextTestServerCliError('invalid --path: must not contain whitespace, "?", "#" or control characters')
  if ((HTTP_EXCEPTION_PATHS as readonly string[]).includes(value)) {
    throw new ContextTestServerCliError(
      `invalid --path: ${value} is reserved for HTTP exception simulation (${HTTP_EXCEPTION_PATHS.join(', ')})`,
    )
  }
  return value
}

export function validatePortNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 65535) {
    throw new ContextTestServerCliError('invalid --port: expected an integer between 0 and 65535')
  }
  return value
}

export function validateSlowDefaultMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_SLOW_DELAY_MS) {
    throw new ContextTestServerCliError(`invalid --slow-default-ms: expected an integer between 0 and ${MAX_SLOW_DELAY_MS}`)
  }
  return value
}

function parseNonNegativeIntegerText(name: string, text: string, max: number): number {
  if (!/^\d+$/.test(text)) throw new ContextTestServerCliError(`invalid ${name} ${JSON.stringify(text)}: expected a non-negative integer`)
  const parsed = Number(text)
  if (!Number.isSafeInteger(parsed) || parsed > max) {
    throw new ContextTestServerCliError(`invalid ${name} ${JSON.stringify(text)}: expected an integer between 0 and ${max}`)
  }
  return parsed
}

/** 解析 CLI 参数（与 main 分离以便库调用与测试）。未知参数、缺值、非回环主机等抛 ContextTestServerCliError。 */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true }
  let port = 0
  let host: LoopbackHost = '127.0.0.1'
  let mcpPath = DEFAULT_MCP_PATH
  let slowDefaultMs = DEFAULT_SLOW_DELAY_MS
  let index = 0
  while (index < argv.length) {
    const raw = argv[index] ?? ''
    let name = raw
    let inlineValue: string | undefined
    if (raw.startsWith('--') && raw.includes('=')) {
      const eq = raw.indexOf('=')
      name = raw.slice(0, eq)
      inlineValue = raw.slice(eq + 1)
    }
    if (name !== '--port' && name !== '--host' && name !== '--path' && name !== '--slow-default-ms') {
      throw new ContextTestServerCliError(`unknown argument: ${raw}`)
    }
    let value: string
    if (inlineValue !== undefined) {
      value = inlineValue
      index += 1
    } else {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) throw new ContextTestServerCliError(`missing value for ${name}`)
      value = next
      index += 2
    }
    if (name === '--port') port = parseNonNegativeIntegerText('--port', value, 65535)
    else if (name === '--host') host = validateLoopbackHost(value)
    else if (name === '--path') mcpPath = validateMcpPath(value)
    else slowDefaultMs = parseNonNegativeIntegerText('--slow-default-ms', value, MAX_SLOW_DELAY_MS)
  }
  return { help: false, options: { port, host, path: mcpPath, slowDefaultMs } }
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function truncateForLog(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return truncateForLog(error.message, 500)
  return truncateForLog(String(error), 500)
}

interface ConnectionEntry {
  controller: AbortController
  /** 工具 handler 是否已经开始执行（用于连接关闭时区分“handler 未运行”的清理）。 */
  started: boolean
}

interface SessionState {
  id: string
  server: Server
  transport: StreamableHTTPServerTransport
  /** 按 JSON-RPC 请求 id 关联的 HTTP 连接控制器（仅 tools/call 注册；仅内存）。 */
  connectionControllers: Map<string | number, ConnectionEntry>
}

interface ToolTextResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

interface ToolCallLikeRequest {
  params: {
    name: string
    arguments?: Record<string, unknown>
  }
}

interface ToolCallLikeExtra {
  signal: AbortSignal
  requestId: string | number
  sessionId?: string
}

function respondJson(res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders })
  res.end(JSON.stringify(payload))
}

function respondJsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  extraHeaders: Record<string, string> = {},
): void {
  respondJson(res, status, { jsonrpc: '2.0', error: { code, message }, id: null }, extraHeaders)
}

function respondText(
  res: ServerResponse,
  status: number,
  text: string,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders })
  res.end(text)
}

type ReadJsonResult = { ok: true; value: unknown } | { ok: false }

/** 读取并解析 POST 请求体（带 4 MiB 上限），失败时已写回 JSON-RPC 错误响应。 */
async function readJsonBody(req: IncomingMessage, res: ServerResponse): Promise<ReadJsonResult> {
  const declared = req.headers['content-length']
  if (typeof declared === 'string' && /^\d+$/.test(declared) && Number(declared) > MAX_REQUEST_BODY_BYTES) {
    respondJsonRpcError(res, 413, -32000, 'Request body too large')
    req.resume()
    return { ok: false }
  }
  const chunks: Buffer[] = []
  let total = 0
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
      total += buffer.length
      if (total > MAX_REQUEST_BODY_BYTES) {
        respondJsonRpcError(res, 413, -32000, 'Request body too large')
        req.destroy()
        return { ok: false }
      }
      chunks.push(buffer)
    }
  } catch {
    if (!res.headersSent && !res.destroyed) respondJsonRpcError(res, 400, -32700, 'Parse error: request body could not be read')
    return { ok: false }
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } catch {
    respondJsonRpcError(res, 400, -32700, 'Parse error: Invalid JSON')
    return { ok: false }
  }
}

function readArgString(args: unknown, key: string): string | null {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null
  const value = (args as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : null
}

function extractSessionHeader(req: IncomingMessage): string | undefined {
  const header = req.headers['mcp-session-id']
  if (typeof header === 'string') return header
  if (Array.isArray(header)) return header[0]
  return undefined
}

/**
 * 启动测试服务，返回监听地址与 close()。
 * 就绪后向 stdout/writeLine 输出两行：LISTENING 就绪标记（第一行）与 NOTICE 声明（第二行）。
 */
export async function startContextTestServer(rawOptions: ContextTestServerOptions = {}): Promise<RunningContextTestServer> {
  const listenPort = validatePortNumber(rawOptions.port ?? 0)
  const host = validateLoopbackHost(rawOptions.host ?? '127.0.0.1')
  const mcpPath = validateMcpPath(rawOptions.path ?? DEFAULT_MCP_PATH)
  const slowDefaultMs = validateSlowDefaultMs(rawOptions.slowDefaultMs ?? DEFAULT_SLOW_DELAY_MS)
  const writeLine = rawOptions.writeLine ?? ((line: string) => { process.stdout.write(`${line}\n`) })
  const writeStderr = rawOptions.writeStderr ?? ((line: string) => { process.stderr.write(`${line}\n`) })

  const sessions = new Map<string, SessionState>()
  const activeSlowCancels = new Set<() => void>()
  const inFlight = new Set<Promise<unknown>>()
  let closing = false
  let closePromise: Promise<void> | undefined

  const hostForUrl = host === '::1' ? '[::1]' : host
  let actualPort = 0
  let origin = `http://${hostForUrl}:0`
  let mcpUrl = `${origin}${mcpPath}`

  const logToolCall = (record: Record<string, unknown>): void => {
    writeLine(`TOOL_CALL ${JSON.stringify(record)}`)
  }

  const logHttpException = (route: HttpExceptionPath, method: string, status: number | null): void => {
    writeLine(`HTTP_EXCEPTION ${JSON.stringify({ time: new Date().toISOString(), route, method, status })}`)
  }

  /** 可被取消/关闭唤醒的延迟等待：timer=正常完成，cancelled=signal 中止，shutdown=服务关闭主动取消。 */
  function waitForDelay(delayMs: number, signal: AbortSignal): Promise<'timer' | 'cancelled' | 'shutdown'> {
    return new Promise((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        activeSlowCancels.delete(cancel)
      }
      const finish = (outcome: 'timer' | 'cancelled' | 'shutdown'): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(outcome)
      }
      const onAbort = (): void => finish('cancelled')
      const cancel = (): void => finish('shutdown')
      activeSlowCancels.add(cancel)
      timer = setTimeout(() => finish('timer'), Math.max(0, delayMs))
      // 定时器 unref：即使残留也不会单独拖住进程退出；cleanup 仍会 clearTimeout。
      if (typeof timer.unref === 'function') timer.unref()
      if (signal.aborted) {
        finish('cancelled')
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  async function handleToolCall(request: ToolCallLikeRequest, extra: ToolCallLikeExtra): Promise<ToolTextResult> {
    const startedAt = Date.now()
    const requestId = extra.requestId
    const toolName = typeof request?.params?.name === 'string' ? request.params.name : ''
    const rawArgs: unknown = request?.params?.arguments
    const session = typeof extra.sessionId === 'string' ? sessions.get(extra.sessionId) : undefined
    const connectionEntry = session?.connectionControllers.get(requestId)
    if (connectionEntry) connectionEntry.started = true
    const connectionSignal = connectionEntry?.controller.signal
    const safeToolNameForLog = truncateForLog(toolName, 128)

    try {
      // 仅暴露契约约定的唯一工具；其他名字按 MCP 协议错误（JSON-RPC InvalidParams）拒绝。
      if (toolName !== CONTEXT_TOOL_NAME) {
        logToolCall({
          time: new Date().toISOString(),
          method: 'tools/call',
          tool: safeToolNameForLog,
          bizId: readArgString(rawArgs, 'bizId'),
          sessionId: readArgString(rawArgs, 'sessionId'),
          scenario: 'unknown_tool',
          status: 'unknown_tool',
          isError: null,
          requestId,
          durationMs: Date.now() - startedAt,
        })
        throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${safeToolNameForLog}`)
      }

      // 契约校验：缺失/类型错误/多余字段 → 可预期的工具错误结果（isError:true），不进入场景选择。
      const validation = validateContextToolInput(rawArgs)
      if (!validation.ok) {
        const errorText = `INVALID_ARGUMENTS: ${validation.error}`
        logToolCall({
          time: new Date().toISOString(),
          method: 'tools/call',
          tool: safeToolNameForLog,
          bizId: readArgString(rawArgs, 'bizId'),
          sessionId: readArgString(rawArgs, 'sessionId'),
          scenario: 'invalid_arguments',
          status: 'invalid_arguments',
          isError: true,
          requestId,
          durationMs: Date.now() - startedAt,
          textBytes: byteLength(errorText),
        })
        return { content: [{ type: 'text', text: errorText }], isError: true }
      }

      const input = validation.value
      const selected = selectScenario(input.bizId, { slowDefaultMs })

      if (selected.scenario === 'slow') {
        // 同时响应 MCP notifications/cancelled（extra.signal）与 HTTP 连接断开（connectionSignal）。
        const combinedSignal = connectionSignal
          ? AbortSignal.any([extra.signal, connectionSignal])
          : extra.signal
        const waitOutcome = await waitForDelay(selected.delayMs, combinedSignal)
        if (waitOutcome !== 'timer') {
          let cancelSource: 'server_shutdown' | 'http_disconnect' | 'client_cancel'
          if (waitOutcome === 'shutdown') cancelSource = 'server_shutdown'
          else if (connectionSignal?.aborted && !extra.signal.aborted) cancelSource = 'http_disconnect'
          else if (closing) cancelSource = 'server_shutdown'
          else cancelSource = 'client_cancel'
          logToolCall({
            time: new Date().toISOString(),
            method: 'tools/call',
            tool: CONTEXT_TOOL_NAME,
            bizId: input.bizId,
            sessionId: input.sessionId,
            scenario: 'slow',
            status: 'cancelled',
            isError: null,
            requestId,
            durationMs: Date.now() - startedAt,
            delayMs: selected.delayMs,
            cancelSource,
          })
          // 客户端仅发取消通知而 HTTP POST 仍挂着时，主动结束该请求的 SSE 流，避免悬挂响应。
          if (cancelSource === 'client_cancel') {
            try {
              session?.transport.closeSSEStream(requestId)
            } catch {
              // transport 可能已经关闭，忽略。
            }
          }
          return { content: [{ type: 'text', text: 'CONTEXT_TEST_SLOW_CANCELLED' }], isError: true }
        }
        const slowText = NORMAL_TEXT
        logToolCall({
          time: new Date().toISOString(),
          method: 'tools/call',
          tool: CONTEXT_TOOL_NAME,
          bizId: input.bizId,
          sessionId: input.sessionId,
          scenario: 'slow',
          status: 'ok',
          isError: false,
          requestId,
          durationMs: Date.now() - startedAt,
          delayMs: selected.delayMs,
          textBytes: byteLength(slowText),
        })
        return { content: [{ type: 'text', text: slowText }] }
      }

      let result: ToolTextResult
      let textForLog: string | undefined
      switch (selected.scenario) {
        case 'normal': {
          textForLog = NORMAL_TEXT
          result = { content: [{ type: 'text', text: NORMAL_TEXT }] }
          break
        }
        case 'empty-none': {
          result = { content: [] }
          break
        }
        case 'empty-text': {
          textForLog = ''
          result = { content: [{ type: 'text', text: '' }] }
          break
        }
        case 'empty-whitespace': {
          textForLog = EMPTY_WHITESPACE_TEXT
          result = { content: [{ type: 'text', text: EMPTY_WHITESPACE_TEXT }] }
          break
        }
        case 'tool_error': {
          textForLog = TOOL_ERROR_TEXT
          result = { content: [{ type: 'text', text: TOOL_ERROR_TEXT }], isError: true }
          break
        }
        case 'large': {
          textForLog = buildLargeText(selected.bytes)
          result = { content: [{ type: 'text', text: textForLog }] }
          break
        }
        case 'inject': {
          textForLog = INJECT_TEXT
          result = { content: [{ type: 'text', text: INJECT_TEXT }] }
          break
        }
        case 'echo': {
          // 值只进入 JSON.stringify(buildEchoPayload(input))（仅键名与 empty 布尔，不含凭证值）。
          textForLog = JSON.stringify(buildEchoPayload(input), null, 2)
          result = { content: [{ type: 'text', text: textForLog }] }
          break
        }
        default: {
          // selectScenario 的返回值穷尽了全部场景；此分支仅作防御。
          textForLog = NORMAL_TEXT
          result = { content: [{ type: 'text', text: NORMAL_TEXT }] }
          break
        }
      }

      const isToolError = selected.scenario === 'tool_error'
      logToolCall({
        time: new Date().toISOString(),
        method: 'tools/call',
        tool: CONTEXT_TOOL_NAME,
        bizId: input.bizId,
        sessionId: input.sessionId,
        scenario: selected.scenario,
        status: isToolError ? 'tool_error' : 'ok',
        isError: isToolError,
        requestId,
        durationMs: Date.now() - startedAt,
        textBytes: textForLog !== undefined ? byteLength(textForLog) : 0,
      })
      return result
    } finally {
      if (session && connectionEntry && session.connectionControllers.get(requestId) === connectionEntry) {
        session.connectionControllers.delete(requestId)
      }
    }
  }

  function createMcpServer(): Server {
    const server = new Server(
      { name: SERVER_NAME, version: SERVER_VERSION },
      { capabilities: { tools: {} } },
    )

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: CONTEXT_TOOL_NAME,
          title: '业务系统上下文（测试服务，仅测试用）',
          description:
            '仅用于 dsh-biz-bridge 测试的上下文工具：按 bizId 前缀返回固定场景文本。工具标题与描述只是元数据，不参与场景选择，也不影响返回值。',
          inputSchema: CONTEXT_TOOL_INPUT_SCHEMA,
        },
      ],
    }))

    server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
      const pending = handleToolCall(request as unknown as ToolCallLikeRequest, extra as unknown as ToolCallLikeExtra)
      inFlight.add(pending)
      const remove = (): void => { inFlight.delete(pending) }
      // 同时处理成功/失败两种结算，避免派生未处理的 rejected promise；真实错误仍交给 Protocol 回复。
      pending.then(remove, remove)
      return pending
    })

    return server
  }

  /**
   * 为一条工具调用 POST 注册 HTTP 断开检测：
   * 请求带 tools/call 且 id 为 string|number 时，把该请求 id 关联到 AbortController；响应连接提前关闭
   * （!res.writableFinished）即 abort，handler 通过 AbortSignal.any 立即感知并清理 slow 定时器。
   */
  function attachConnectionTracking(
    res: ServerResponse,
    session: SessionState,
    parsedBody: unknown,
  ): void {
    const messages: unknown[] = Array.isArray(parsedBody) ? parsedBody : [parsedBody]
    const entries: Array<{ id: string | number; entry: ConnectionEntry }> = []
    for (const message of messages) {
      if (message === null || typeof message !== 'object') continue
      const record = message as Record<string, unknown>
      if (record.method !== 'tools/call') continue
      const id = record.id
      if (typeof id !== 'string' && typeof id !== 'number') continue
      const entry: ConnectionEntry = { controller: new AbortController(), started: false }
      const previous = session.connectionControllers.get(id)
      if (previous && previous !== entry) {
        // 同一会话复用仍在途的 JSON-RPC id 属于异常调用方；让旧 entry 失效但不抛错。
        session.connectionControllers.delete(id)
      }
      session.connectionControllers.set(id, entry)
      entries.push({ id, entry })
    }
    if (entries.length === 0) return
    res.once('close', () => {
      const disconnected = !res.writableFinished
      for (const { id, entry } of entries) {
        if (disconnected && !entry.controller.signal.aborted) {
          entry.controller.abort(new Error('http_disconnect'))
        }
        if (entry.started) {
          // handler 的 finally 会删除；这里只兜底（正常情况下已被删除）。
          if (session.connectionControllers.get(id) === entry && entry.controller.signal.aborted && res.writableFinished) {
            session.connectionControllers.delete(id)
          }
        } else {
          // handler 在 Protocol 的微任务中启动；若到 setImmediate 仍未启动，说明该请求被 SDK 在协议层
          // 拒绝或不会进入工具 handler，清理映射避免常驻内存。
          setImmediate(() => {
            if (!entry.started && session.connectionControllers.get(id) === entry) {
              session.connectionControllers.delete(id)
            }
          })
        }
      }
    })
  }

  async function handleMcpPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const read = await readJsonBody(req, res)
    if (!read.ok) return
    const parsedBody = read.value
    const sessionId = extractSessionHeader(req)

    if (typeof sessionId === 'string' && sessionId.length > 0) {
      const session = sessions.get(sessionId)
      if (!session) {
        respondJsonRpcError(res, 404, -32001, 'Session not found')
        return
      }
      attachConnectionTracking(res, session, parsedBody)
      await session.transport.handleRequest(req, res, parsedBody)
      return
    }

    if (isInitializeRequest(parsedBody)) {
      let transport: StreamableHTTPServerTransport | undefined
      let server: Server | undefined
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId) => {
          if (!transport || !server) return
          const state: SessionState = {
            id: newSessionId,
            server,
            transport,
            connectionControllers: new Map(),
          }
          sessions.set(newSessionId, state)
        },
        onsessionclosed: (closedSessionId) => {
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
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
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

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET'
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      respondText(res, 400, 'CONTEXT_TEST_SERVER_BAD_URL')
      return
    }
    const pathname = url.pathname

    // ---- HTTP 异常模拟端点（不经过 MCP transport；无需 initialize/session；任何方法均可） ----
    if (pathname === '/redirect') {
      // 默认指向不可用目标（/redirect-target 未实现，访问得到 404）；?to=<url> 可覆盖为 /mcp 等任意地址。
      let location = `${origin}${DEFAULT_REDIRECT_TARGET_PATH}`
      const to = url.searchParams.get('to')
      if (to && to.length > 0 && !/[\r\n]/.test(to)) {
        try {
          location = new URL(to, origin).href
        } catch {
          location = `${origin}${DEFAULT_REDIRECT_TARGET_PATH}`
        }
      }
      logHttpException('/redirect', method, 302)
      respondText(res, 302, `${REDIRECT_BODY_MARKER} location=${location}\n`, { location })
      return
    }
    if (pathname === '/http500') {
      logHttpException('/http500', method, 500)
      respondText(res, 500, HTTP_500_BODY)
      return
    }
    if (pathname === '/close') {
      logHttpException('/close', method, null)
      // 立即销毁底层 socket，不写任何 HTTP 响应；客户端将看到 ECONNRESET / UND_ERR_SOCKET / fetch failed。
      req.socket.destroy()
      return
    }

    if (pathname !== mcpPath) {
      respondText(res, 404, 'CONTEXT_TEST_SERVER_NOT_FOUND', { 'cache-control': 'no-store' })
      return
    }

    if (closing) {
      respondJsonRpcError(res, 503, -32000, 'Test server is shutting down')
      return
    }

    if (method === 'POST') {
      await handleMcpPost(req, res)
      return
    }
    if (method === 'GET' || method === 'DELETE') {
      // GET：建立/恢复独立 SSE 流；DELETE：结束当前 MCP 会话（由 SDK transport 校验并触发 onsessionclosed/close）。
      await handleMcpWithSession(req, res)
      return
    }
    respondJsonRpcError(res, 405, -32000, 'Method not allowed.', { allow: 'GET, POST, DELETE' })
  }

  const httpServer = http.createServer((req, res) => {
    handleHttp(req, res).catch((error) => {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        try {
          respondJsonRpcError(res, 500, -32603, 'Internal test server error')
        } catch {
          // ignore
        }
      } else if (!res.destroyed) {
        res.destroy()
      }
      if (!closing) writeStderr(`CONTEXT_TEST_SERVER_HTTP_ERROR ${errorMessageOf(error)}`)
    })
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      httpServer.off('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      httpServer.off('error', onError)
      const address = httpServer.address()
      if (!address || typeof address === 'string') {
        reject(new Error('test server did not obtain a TCP listening address'))
        return
      }
      actualPort = address.port
      origin = `http://${hostForUrl}:${actualPort}`
      mcpUrl = `${origin}${mcpPath}`
      resolve()
    }
    httpServer.once('error', onError)
    httpServer.once('listening', onListening)
    httpServer.listen(listenPort, host)
  })
  httpServer.on('error', (error) => {
    if (!closing) writeStderr(`CONTEXT_TEST_SERVER_HTTP_ERROR ${errorMessageOf(error)}`)
  })

  // stdout 就绪标记必须保持第一行且立即写出（测试逐行读取它解析端口）。
  writeLine(`CONTEXT_TEST_SERVER_LISTENING ${mcpUrl}`)
  writeLine(NOTICE_LINE)

  const close = (): Promise<void> => {
    if (closePromise) return closePromise
    closePromise = (async () => {
      closing = true
      // 1) 停止接受新连接（回调在既有连接也关闭后触发）。
      const httpClosed = new Promise<void>((resolve) => {
        try {
          httpServer.close(() => resolve())
        } catch {
          resolve()
        }
      })
      // 2) 取消所有慢调用等待（解析为 server_shutdown，日志在下面等 in-flight 完成前写出）。
      for (const cancel of [...activeSlowCancels]) cancel()
      // 3) 关闭所有 MCP 会话/transport（会 abort 在途 handler 并关闭 SSE 流）。
      const openSessions = [...sessions.values()]
      sessions.clear()
      await Promise.allSettled(openSessions.map(async (session) => {
        try { await session.server.close() } catch { /* ignore */ }
        try { await session.transport.close() } catch { /* ignore */ }
      }))
      // 4) 等待在途工具调用协程收尾（它们已取消，正常立即结算；最多等 1s 防异常挂起）。
      if (inFlight.size > 0) {
        await Promise.race([
          Promise.allSettled([...inFlight]),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 1000)
            if (typeof timer.unref === 'function') timer.unref()
          }),
        ])
      }
      for (const cancel of [...activeSlowCancels]) cancel()
      // 5) 强制关闭残余连接并等待监听端口释放。
      httpServer.closeAllConnections?.()
      httpServer.closeIdleConnections?.()
      await httpClosed
    })()
    return closePromise
  }

  return { url: mcpUrl, origin, host, port: actualPort, path: mcpPath, close }
}

async function main(): Promise<void> {
  let parsed: ParsedCliArgs
  try {
    parsed = parseCliArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`CONTEXT_TEST_SERVER_CLI_ERROR ${errorMessageOf(error)}\n`)
    process.stderr.write('Run with --help for usage.\n')
    process.exitCode = 2
    return
  }
  if (parsed.help) {
    process.stdout.write(`${USAGE_TEXT}\n`)
    process.exitCode = 0
    return
  }
  let running: RunningContextTestServer
  try {
    running = await startContextTestServer(parsed.options ?? {})
  } catch (error) {
    process.stderr.write(`CONTEXT_TEST_SERVER_FATAL ${errorMessageOf(error)}\n`)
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
        // 兜底：极少数残留 handle 不应让服务无法退出；正常情况下事件循环自然清空、计时器不触发。
        const force = setTimeout(() => process.exit(0), 1500)
        if (typeof force.unref === 'function') force.unref()
      },
      (error) => {
        process.stderr.write(`CONTEXT_TEST_SERVER_SHUTDOWN_ERROR ${errorMessageOf(error)}\n`)
        process.exitCode = 1
        const force = setTimeout(() => process.exit(1), 500)
        if (typeof force.unref === 'function') force.unref()
      },
    )
  }
  // POSIX 上 SIGINT/SIGTERM 走优雅关闭；Windows 控制台 Ctrl-C 触发 SIGINT，而 child.kill('SIGTERM')
  // 由 Node/OS 直接终止进程（端口仍随进程退出释放，属于平台限制，README 已说明）。
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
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
