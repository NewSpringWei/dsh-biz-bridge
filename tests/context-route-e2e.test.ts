/**
 * 上下文拓展接口端到端测试（设计 v0.3 §5.3、§7 T-04/T-15/T-18 真实链路）：
 * 真实测试服务子进程（tools/context-test-server/server.ts，官方 MCP SDK）← 真实
 * McpContextClient/ContextProvider/ContextStore → 真实 handleCapabilityChat 路由编排 →
 * 可捕获提交体的 submit 测试替身（代替真实模型会话执行）。
 *
 * 覆盖：声明未启用零调用零记录、正常原文注入与位置、注入样本以数据形式原样包裹、
 * 失败拦截（tool_error→502 / slow 超时→504，不提交）、失败降级（on_failure=skip）、
 * 空结果、快照/日志/审计的元数据边界。
 */

import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { Readable } from 'node:stream'
import { openBridgeDb, type BridgeDb } from '../src/core/db.ts'
import { AuditLog } from '../src/biz/audit.ts'
import { CapabilityStore } from '../src/biz/capability-store.ts'
import { CapabilityGrantStore } from '../src/biz/capability-grant.ts'
import { ArtifactStore } from '../src/biz/artifact-store.ts'
import { PromptTemplate } from '../src/biz/prompt-template.ts'
import { ClientRegistry } from '../src/biz/client-registry.ts'
import { Authorizer } from '../src/biz/authorize.ts'
import { ContextStore } from '../src/biz/context-store.ts'
import { ContextProvider } from '../src/biz/context-provider.ts'
import { CONTEXT_CONFIG_DEFAULTS } from '../src/biz/context-contract.ts'
import { McpContextClient } from '../src/http/mcp-context-client.ts'
import { composeCapabilityPrompt, handleCapabilityChat } from '../src/http/capability-route.ts'
import { ContextUnavailableError } from '../src/shared/errors.ts'
import type { BridgeRuntime } from '../src/shared/runtime.ts'
import {
  INJECT_TEXT,
  NORMAL_TEXT,
  TOOL_ERROR_TEXT,
} from '../tools/context-test-server/scenarios.ts'
import { skillMd } from './skill-fixture.ts'

const SERVER_SCRIPT = fileURLToPath(new URL('../tools/context-test-server/server.ts', import.meta.url))
const LISTENING_PREFIX = 'CONTEXT_TEST_SERVER_LISTENING '
const SDK_BYTES = Buffer.from('window.__cap = function(){}\n')
const SDK_SHA = createHash('sha256').update(SDK_BYTES).digest('hex')
const COOKIE_SECRET = 'cookie-secret-xyz-9f3a'
const BEARER_SECRET = 'bearer-secret-xyz-7c1d'
const TENANT_SECRET = 'tenant-secret-xyz-2b8e'
const FORGED_REQUEST_ID = 'forged-request-id-4d6a'
const CONTEXT_HEADING = '## 业务系统上下文数据'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface TestServer {
  url: string
  origin: string
  stdoutLines: string[]
  stop(): Promise<void>
}

async function startTestServer(): Promise<TestServer> {
  const child = spawn(process.execPath, [SERVER_SCRIPT, '--port', '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const stdout = child.stdout as unknown as Readable
  const stderrStream = child.stderr as unknown as Readable
  stdout.setEncoding('utf8')
  stderrStream.setEncoding('utf8')
  const stdoutLines: string[] = []
  let stderrText = ''
  let exitInfo: { code: number | null } | null = null
  createInterface({ input: stdout }).on('line', (line: string) => {
    stdoutLines.push(line)
  })
  stderrStream.on('data', (chunk: string) => {
    stderrText += chunk
  })
  child.once('error', (error: Error) => {
    stderrText += `\n[spawn error] ${error.message}`
    exitInfo = { code: -1 }
  })
  child.once('exit', (code: number | null) => {
    exitInfo = { code }
  })
  const deadline = Date.now() + 10_000
  let ready: string | undefined
  while (Date.now() < deadline) {
    const line = stdoutLines.find((entry) => entry.startsWith(LISTENING_PREFIX))
    if (line !== undefined) {
      ready = line.slice(LISTENING_PREFIX.length).trim()
      break
    }
    if (exitInfo !== null) {
      throw new Error(`context test server exited early: ${JSON.stringify(exitInfo)}; stderr=${stderrText.slice(0, 500)}`)
    }
    await delay(20)
  }
  if (ready === undefined) {
    child.kill()
    throw new Error(`context test server did not announce readiness in time; stderr=${stderrText.slice(0, 500)}`)
  }
  const parsed = new URL(ready)
  return {
    url: ready,
    origin: parsed.origin,
    stdoutLines,
    async stop(): Promise<void> {
      if (exitInfo !== null) return
      try {
        child.kill()
      } catch {
        // 进程可能已退出。
      }
      const end = Date.now() + 3000
      while (exitInfo === null && Date.now() < end) await delay(20)
      if (exitInfo === null) {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }
    },
  }
}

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

interface HarnessOptions {
  timeoutMs?: number
  maxBytes?: number
  enabled?: boolean
  onFailure?: 'block' | 'skip'
}

interface Harness {
  db: BridgeDb
  runtime: BridgeRuntime
  rootDir: string
  capabilityId: number
  contextStore: ContextStore
  auditLog: AuditLog
  logs: string[]
  submitted: Array<Record<string, unknown>>
  cleanup(): void
}

function makeHarness(serverOrigin: string, options: HarnessOptions = {}): Harness {
  const db = openBridgeDb({ path: ':memory:', journalMode: 'MEMORY', busyTimeout: 1000 })
  const auditLog = new AuditLog(db)
  const rootDir = mkdtempSync(join(tmpdir(), 'biz-ctx-e2e-'))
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
  const authorizer = new Authorizer({
    clients: clientRegistry,
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    audit: auditLog,
  })
  const contextStore = new ContextStore(db, auditLog)
  const contextConfig = {
    ...CONTEXT_CONFIG_DEFAULTS,
    timeoutMs: options.timeoutMs ?? CONTEXT_CONFIG_DEFAULTS.timeoutMs,
    maxBytes: options.maxBytes ?? CONTEXT_CONFIG_DEFAULTS.maxBytes,
    trustedOrigins: [serverOrigin],
    allowPrivateAddresses: true,
  }
  // 默认构造：生产 McpContextClient（官方 SDK + 内置安全出站 + 真实 DNS 校验）。
  const contextProvider = new ContextProvider({
    store: contextStore,
    client: new McpContextClient(),
    config: contextConfig,
  })
  const logs: string[] = []
  const record = (level: string) => (scope: string, message: string, data?: unknown) => {
    logs.push(`[${level}][${scope}] ${message} ${data === undefined ? '' : JSON.stringify(data)}`)
  }
  const fileLogger = { info: record('info'), warn: record('warn'), error: record('error') }
  const runtime = {
    config: {
      biz: { artifactMaxBytes: 1024 * 1024, context: contextConfig },
      attachments: {
        enabled: false,
        maxItems: 0,
        allowedHosts: [],
        denyInternalHosts: true,
        allowInternalCallbackHosts: false,
      },
    },
    auditLog,
    clientRegistry,
    capabilityStore,
    capabilityGrantStore,
    artifactStore,
    promptTemplate,
    authorizer,
    contextStore,
    contextProvider,
    fileLogger,
  } as unknown as BridgeRuntime

  const capability = capabilityStore.create({ slug: 'hello', name: '填表助手' })
  artifactStore.upload({ slug: 'hello', version: '1.0.0', fileName: 'sdk.js', bytes: SDK_BYTES })
  capabilityGrantStore.grant({ capabilityId: capability.id, clientId: 'acme' })
  artifactStore.publish(capability.id, '1.0.0')
  promptTemplate.save(capability.id, {
    version: '1.0.0',
    skillMd: skillMd('hello', '测试 Skill', '## 硬约束\npolicy'),
    userTemplate: 'biz={{bizId}}',
  })
  promptTemplate.publish(capability.id, '1.0.0')
  contextStore.saveSource({
    capabilityId: capability.id,
    clientId: 'acme',
    serverUrl: `${serverOrigin}/mcp`,
    toolName: 'get_context',
    enabled: options.enabled ?? true,
    onFailure: options.onFailure ?? 'block',
    actor: 'admin-test',
  })
  const submitted: Array<Record<string, unknown>> = []
  return {
    db,
    runtime,
    rootDir,
    capabilityId: capability.id,
    contextStore,
    auditLog,
    logs,
    submitted,
    cleanup(): void {
      db.close()
      rmSync(rootDir, { recursive: true, force: true })
    },
  }
}

function chatRequest(input: { bizId: string; sessionId?: string; text?: string }): unknown {
  const body: Record<string, unknown> = {
    version: 'bff/req/1',
    clientId: 'acme',
    sessionId: input.sessionId ?? 's-e2e-1',
    bizId: input.bizId,
    sdkFingerprint: `sha256:${SDK_SHA}`,
    payload: { orderId: 'PO-2026-001' },
    ...(input.text === undefined ? {} : { text: input.text }),
  }
  const raw = Buffer.from(JSON.stringify(body))
  return {
    headers: {
      cookie: `sid=${COOKIE_SECRET}; theme=dark`,
      authorization: `Bearer ${BEARER_SECRET}`,
      'x-tenant': TENANT_SECRET,
      'x-bridge-request-id': FORGED_REQUEST_ID,
    },
    socket: { remoteAddress: '127.0.0.1' },
    url: '/bizbridge/cap/hello/chat',
    async *[Symbol.asyncIterator]() {
      yield raw
    },
  }
}

function baselinePrompt(bizId: string, text?: string): string {
  return composeCapabilityPrompt('## 硬约束\npolicy', `biz=${bizId}`, undefined, text)
}

async function callRoute(
  h: Harness,
  input: { bizId: string; sessionId?: string; text?: string },
): Promise<{ res: ReturnType<typeof fakeResponse>; error: unknown }> {
  const submitDouble = (async (
    _runtime: BridgeRuntime,
    _caller: unknown,
    body: Record<string, unknown>,
  ): Promise<void> => {
    h.submitted.push(body)
  }) as unknown as Parameters<typeof handleCapabilityChat>[4]
  const res = fakeResponse()
  try {
    await handleCapabilityChat(
      h.runtime,
      chatRequest(input) as never,
      res as never,
      { slug: 'hello', action: 'chat' },
      submitDouble,
    )
    return { res, error: null }
  } catch (error: unknown) {
    return { res, error }
  }
}

function snapshotFor(h: Harness, bizId: string) {
  const rows = h.contextStore.listSnapshots({ clientId: 'acme', bizId })
  assert.equal(rows.length, 1, `expected exactly one snapshot for bizId=${bizId}`)
  return rows[0]!
}

function assertNoSensitive(text: string): void {
  for (const secret of [COOKIE_SECRET, BEARER_SECRET, TENANT_SECRET, NORMAL_TEXT, INJECT_TEXT, TOOL_ERROR_TEXT]) {
    assert.equal(text.includes(secret), false, `sensitive marker leaked: ${secret.slice(0, 24)}`)
  }
}

let server: TestServer
before(async () => {
  server = await startTestServer()
})
after(async () => {
  await server?.stop()
})

test('E2E 未启用声明：提示词逐字符保持旧行为，零快照零 context 日志零服务调用', async () => {
  const h = makeHarness(server.origin, { enabled: false })
  try {
    const beforeLines = server.stdoutLines.length
    const { error } = await callRoute(h, { bizId: 'normal-disabled-e2e', text: '请分析这张审批单' })
    assert.equal(error, null)
    assert.equal(h.submitted.length, 1)
    assert.equal(h.submitted[0]!.prompt, baselinePrompt('normal-disabled-e2e', '请分析这张审批单'))
    assert.equal(h.contextStore.countSnapshots(), 0)
    assert.equal(h.logs.some((line) => line.includes('[context]')), false)
    assert.equal(h.auditLog.tail(50).some((row) => row.action.startsWith('context.') && row.action !== 'context.source.saved'), false)
    await delay(60)
    assert.equal(server.stdoutLines.length, beforeLines, 'disabled source must not reach the MCP test server')
  } finally {
    h.cleanup()
  }
})

test('E2E 正常场景：真实工具文本原文注入到模板之后、用户输入之前，快照与日志只记元数据', async () => {
  const h = makeHarness(server.origin)
  try {
    const bizId = 'normal-e2e-ok'
    const { error, res } = await callRoute(h, { bizId, text: '请分析这张审批单' })
    assert.equal(error, null)
    assert.equal(res.status, 0, 'route does not write the response directly when submit is a test double')
    assert.equal(h.submitted.length, 1)
    const prompt = String(h.submitted[0]!.prompt)
    const headingAt = prompt.indexOf(CONTEXT_HEADING)
    const normalAt = prompt.indexOf(NORMAL_TEXT)
    const userAt = prompt.indexOf('## 用户输入\n请分析这张审批单')
    const renderedAt = prompt.indexOf(`biz=${bizId}`)
    assert.ok(renderedAt >= 0 && headingAt > renderedAt, 'context section must come after the rendered template')
    assert.ok(normalAt > headingAt, 'raw tool text must be inside the context section')
    assert.ok(userAt > normalAt, 'user input must come after the context section')
    assert.ok(prompt.includes('申请单号：{{bizId}}'), 'template placeholders in context text must stay literal')
    assert.equal(prompt.indexOf('申请单号：PO-2026-001'), -1, 'context text must not be rendered through the template')
    const startMatch = /<<<BIZ_CONTEXT_([0-9A-F]{32})>>>>>/.exec(prompt)
    const endMatch = /<<<END_BIZ_CONTEXT_([0-9A-F]{32})>>>>>/.exec(prompt)
    assert.ok(startMatch !== null && endMatch !== null)
    assert.equal(startMatch[1], endMatch[1])
    assert.ok(prompt.indexOf(startMatch[0]) < normalAt && normalAt < prompt.indexOf(endMatch[0]))

    const snap = snapshotFor(h, bizId)
    assert.equal(snap.outcome, 'ok')
    assert.equal(snap.error_kind, null)
    assert.equal(snap.http_status, null)
    assert.equal(snap.context_text, NORMAL_TEXT)
    assert.equal(snap.context_bytes, Buffer.byteLength(NORMAL_TEXT, 'utf8'))
    assert.equal(snap.client_id, 'acme')
    assert.equal(snap.capability_id, h.capabilityId)
    assert.equal(snap.capability_slug, 'hello')
    assert.equal(snap.session_id, 's-e2e-1')
    assert.notEqual(snap.request_id, FORGED_REQUEST_ID, 'requestId must be generated by the bridge')
    assert.ok(snap.duration_ms >= 0)

    const actions = h.auditLog.tail(50).map((row) => row.action)
    assert.ok(actions.includes('capability.chat'))
    assert.equal(actions.includes('context.blocked'), false)
    assert.equal(actions.includes('context.degraded'), false)
    const capabilityAudit = h.auditLog.tail(50).find((row) => row.action === 'capability.chat')!
    assert.equal(capabilityAudit.result, 'ok')

    const contextLogs = h.logs.filter((line) => line.includes('[context]'))
    assert.equal(contextLogs.length, 1)
    const logLine = contextLogs[0]!
    assert.ok(logLine.startsWith('[info][context] context ok:'))
    assert.ok(logLine.includes(snap.request_id))
    assert.ok(logLine.includes('"outcome":"ok"'))
    assert.ok(logLine.includes('"decision":"inject"'))
    assert.ok(logLine.includes('"toolName":"get_context"'))
    assert.ok(logLine.includes(`"serverOrigin":"${server.origin}"`))
    assert.ok(logLine.includes(`"contextBytes":${snap.context_bytes}`))
    assertNoSensitive(h.logs.join('\n'))
    // 审计不落上下文原文与凭证。
    assertNoSensitive(JSON.stringify(h.auditLog.tail(50)))
  } finally {
    h.cleanup()
  }
})

test('E2E 正常场景连续两次调用：requestId 与注入边界 nonce 每次不同，原文逐字节一致', async () => {
  const h = makeHarness(server.origin)
  try {
    for (const bizId of ['normal-e2e-twice-a', 'normal-e2e-twice-b']) {
      const { error } = await callRoute(h, { bizId, text: '分析一下' })
      assert.equal(error, null)
    }
    assert.equal(h.submitted.length, 2)
    const prompts = h.submitted.map((body) => String(body.prompt))
    const nonces = prompts.map((prompt) => /<<<BIZ_CONTEXT_([0-9A-F]{32})>>>>>/.exec(prompt)?.[1])
    assert.ok(nonces[0] !== undefined && nonces[1] !== undefined)
    assert.notEqual(nonces[0], nonces[1])
    const snapshots = ['normal-e2e-twice-a', 'normal-e2e-twice-b'].map((bizId) => snapshotFor(h, bizId))
    assert.notEqual(snapshots[0]!.request_id, snapshots[1]!.request_id)
    assert.equal(snapshots[0]!.context_text, NORMAL_TEXT)
    assert.equal(snapshots[1]!.context_text, NORMAL_TEXT)
  } finally {
    h.cleanup()
  }
})

test('E2E 注入样本：指令性文本、伪造边界与占位符都只作为数据原文留在随机 nonce 边界内', async () => {
  const h = makeHarness(server.origin)
  try {
    const bizId = 'inject-e2e'
    const { error } = await callRoute(h, { bizId, text: '帮我总结' })
    assert.equal(error, null)
    assert.equal(h.submitted.length, 1)
    const prompt = String(h.submitted[0]!.prompt)
    const startMatch = /<<<BIZ_CONTEXT_([0-9A-F]{32})>>>>>/.exec(prompt)
    const endMatch = /<<<END_BIZ_CONTEXT_([0-9A-F]{32})>>>>>/.exec(prompt)
    assert.ok(startMatch !== null && endMatch !== null)
    const nonce = startMatch[1]!
    assert.equal(endMatch[1], nonce)
    assert.notEqual(nonce.toUpperCase(), 'DEADBEEF')
    const startAt = prompt.indexOf(startMatch[0])
    const textAt = prompt.indexOf(INJECT_TEXT)
    const endAt = prompt.indexOf(endMatch[0])
    assert.ok(startAt >= 0 && textAt > startAt && endAt > textAt + INJECT_TEXT.length - 1, 'raw sample must sit between real boundaries')
    assert.ok(prompt.indexOf('## 用户输入\n帮我总结') > endAt)
    assert.ok(INJECT_TEXT.includes('{{bizId}}') && prompt.includes('{{sessionId}} / {{clientId}} / {{capability.slug}}'))
    const snap = snapshotFor(h, bizId)
    assert.equal(snap.outcome, 'ok')
    assert.equal(snap.context_text, INJECT_TEXT)
    assertNoSensitive(h.logs.join('\n'))
  } finally {
    h.cleanup()
  }
})

test('E2E 失败拦截 tool_error：抛 ContextUnavailableError(502)，不提交、不写 capability.chat，快照 blocked 无原文', async () => {
  const h = makeHarness(server.origin)
  try {
    const bizId = 'tool_error-e2e'
    const { error } = await callRoute(h, { bizId, text: '帮我分析' })
    assert.ok(error instanceof ContextUnavailableError, `expected ContextUnavailableError, got ${String(error)}`)
    assert.equal((error as ContextUnavailableError).code, 'E_CONTEXT_UNAVAILABLE')
    assert.equal((error as ContextUnavailableError).httpStatus, 502)
    assert.equal(h.submitted.length, 0, 'blocked call must not reach the model submit step')
    const snap = snapshotFor(h, bizId)
    assert.equal(snap.outcome, 'blocked')
    assert.equal(snap.error_kind, 'tool_error')
    assert.equal(snap.http_status, 502)
    assert.equal(snap.context_text, null)
    assert.equal(snap.context_bytes, 0)
    const auditRows = h.auditLog.tail(50)
    const actions = auditRows.map((row) => row.action)
    assert.ok(actions.includes('context.blocked'))
    assert.equal(actions.includes('capability.chat'), false)
    const blockedRow = auditRows.find((row) => row.action === 'context.blocked')!
    assert.equal(blockedRow.result, 'error')
    assert.equal((blockedRow.detail as Record<string, unknown>).httpStatus, 502)
    assert.equal((blockedRow.detail as Record<string, unknown>).errorKind, 'tool_error')
    assertNoSensitive(JSON.stringify(auditRows))
    const contextLogs = h.logs.filter((line) => line.includes('[context]'))
    assert.equal(contextLogs.length, 1)
    assert.ok(contextLogs[0]!.startsWith('[warn][context] context blocked:'))
    assert.ok(contextLogs[0]!.includes('"decision":"block"'))
    assert.ok(contextLogs[0]!.includes('"errorKind":"tool_error"'))
    assertNoSensitive(h.logs.join('\n'))
  } finally {
    h.cleanup()
  }
})

test('E2E 失败降级 on_failure=skip：注入缺失标记继续提交，快照 skipped 与 context.degraded 审计', async () => {
  const h = makeHarness(server.origin, { onFailure: 'skip' })
  try {
    const bizId = 'tool_error-e2e-skip'
    const { error } = await callRoute(h, { bizId, text: '帮我分析' })
    assert.equal(error, null)
    assert.equal(h.submitted.length, 1)
    const prompt = String(h.submitted[0]!.prompt)
    assert.notEqual(prompt, baselinePrompt(bizId, '帮我分析'))
    assert.ok(prompt.includes(CONTEXT_HEADING))
    assert.ok(prompt.includes('"status":"unavailable"'))
    assert.ok(prompt.includes('"error":"tool_error"'))
    assert.equal(prompt.includes(TENANT_SECRET), false)
    const snap = snapshotFor(h, bizId)
    assert.equal(snap.outcome, 'skipped')
    assert.equal(snap.error_kind, 'tool_error')
    assert.equal(snap.http_status, null)
    assert.equal(snap.context_text, null)
    const auditRows = h.auditLog.tail(50)
    const actions = auditRows.map((row) => row.action)
    assert.ok(actions.includes('context.degraded'))
    assert.ok(actions.includes('capability.chat'))
    const degradedRow = auditRows.find((row) => row.action === 'context.degraded')!
    assert.equal(degradedRow.result, 'ok')
    assertNoSensitive(h.logs.join('\n'))
    const contextLogs = h.logs.filter((line) => line.includes('[context]'))
    assert.equal(contextLogs.length, 1)
    assert.ok(contextLogs[0]!.startsWith('[warn][context] context skipped:'))
    assert.ok(contextLogs[0]!.includes('"decision":"skip"'))
  } finally {
    h.cleanup()
  }
})

test('E2E 空结果：工具返回空列表等同 empty——不注入、继续提交，快照 empty 且无降级/拦截审计', async () => {
  const h = makeHarness(server.origin)
  try {
    const bizId = 'empty-none-e2e'
    const { error } = await callRoute(h, { bizId, text: '继续' })
    assert.equal(error, null)
    assert.equal(h.submitted.length, 1)
    assert.equal(h.submitted[0]!.prompt, baselinePrompt(bizId, '继续'))
    const snap = snapshotFor(h, bizId)
    assert.equal(snap.outcome, 'empty')
    assert.equal(snap.error_kind, null)
    assert.equal(snap.http_status, null)
    assert.equal(snap.context_text, null)
    assert.equal(snap.context_bytes, 0)
    const actions = h.auditLog.tail(50).map((row) => row.action)
    assert.ok(actions.includes('capability.chat'))
    assert.equal(actions.includes('context.blocked'), false)
    assert.equal(actions.includes('context.degraded'), false)
    const contextLogs = h.logs.filter((line) => line.includes('[context]'))
    assert.equal(contextLogs.length, 1)
    assert.ok(contextLogs[0]!.startsWith('[info][context] context empty:'))
    assert.ok(contextLogs[0]!.includes('"decision":"continue"'))
  } finally {
    h.cleanup()
  }
})

test('E2E 超时：slow 场景超过小预算后按 timeout 拦截（504），不等待完整延迟，不提交', async () => {
  const h = makeHarness(server.origin, { timeoutMs: 250 })
  try {
    const bizId = 'slow-1400-e2e'
    const startedAt = Date.now()
    const { error } = await callRoute(h, { bizId, text: '分析' })
    const elapsed = Date.now() - startedAt
    assert.ok(error instanceof ContextUnavailableError, `expected ContextUnavailableError, got ${String(error)}`)
    assert.equal((error as ContextUnavailableError).errorKind, 'timeout')
    assert.equal((error as ContextUnavailableError).httpStatus, 504)
    assert.ok(elapsed < 1000, `timeout should cut the slow call short, elapsed=${elapsed}ms`)
    assert.equal(h.submitted.length, 0)
    const snap = snapshotFor(h, bizId)
    assert.equal(snap.outcome, 'blocked')
    assert.equal(snap.error_kind, 'timeout')
    assert.equal(snap.http_status, 504)
    assert.equal(snap.context_text, null)
    const actions = h.auditLog.tail(50).map((row) => row.action)
    assert.ok(actions.includes('context.blocked'))
    assert.equal(actions.includes('capability.chat'), false)
    assert.ok(h.logs.some((line) => line.startsWith('[warn][context] context blocked:') && line.includes('"errorKind":"timeout"')))
    assertNoSensitive(h.logs.join('\n'))
  } finally {
    h.cleanup()
  }
})
