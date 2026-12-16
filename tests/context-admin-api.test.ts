/**
 * 上下文来源管理 API（T-12）：
 * - 仅 admin 可读写；get / set / clear 与只读 snapshots 摘要；
 * - 校验 URL / toolName / enabled / onFailure 与同源/trustedOrigins 规则；
 * - grant 生命周期（active 才可保存，revoked 可读/清除，重新开放沿用来源）；
 * - 保存/清除由 ContextStore 统一写审计，审计、错误与快照摘要不泄露 query/凭证/原文。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openBridgeDb, type BridgeDb } from '../src/core/db.ts'
import { AuditLog } from '../src/biz/audit.ts'
import { CapabilityStore } from '../src/biz/capability-store.ts'
import { CapabilityGrantStore } from '../src/biz/capability-grant.ts'
import { ClientRegistry } from '../src/biz/client-registry.ts'
import { ContextStore, type ContextSourceRow } from '../src/biz/context-store.ts'
import { CONTEXT_MAX_SERVER_URL_LENGTH } from '../src/biz/context-contract.ts'
import {
  ADMIN_CONTEXT_SOURCE_PATH,
  handleAdminDispatch,
} from '../src/http/admin-api.ts'
import {
  CapabilityNotFoundError,
  ForbiddenError,
  InvalidRequestError,
} from '../src/shared/errors.ts'
import type { BridgeRuntime } from '../src/shared/runtime.ts'

interface FakeResponse {
  status: number
  headers: Record<string, unknown>
  body: string
  headersSent: boolean
  writableEnded: boolean
  setHeader(name: string, value: unknown): void
  writeHead(status: number, headers?: Record<string, unknown>): void
  end(payload?: string): void
  json(): Record<string, unknown>
}

function fakeResponse(): FakeResponse {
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
    end(payload?: string) {
      this.body = payload ?? ''
      this.writableEnded = true
    },
    json() {
      return JSON.parse(this.body) as Record<string, unknown>
    },
  }
}

const ADMIN: { clientId: string; scope: Array<string> } = { clientId: 'admin', scope: ['admin'] }
const CUSTOMER: { clientId: string; scope: Array<string> } = { clientId: 'acme', scope: ['stream'] }
const DEFAULT_AUTHORIZE_URL = 'https://acme.example/authorize'

interface HarnessOptions {
  authorizeUrl?: string | null
  trustedOrigins?: string[]
  omitContextConfig?: boolean
}

interface Harness {
  db: BridgeDb
  runtime: BridgeRuntime
  auditLog: AuditLog
  capabilityId: number
  capabilityStore: CapabilityStore
  clientRegistry: ClientRegistry
  capabilityGrantStore: CapabilityGrantStore
  contextStore: ContextStore
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const db = openBridgeDb({ path: ':memory:', journalMode: 'MEMORY', busyTimeout: 1000 })
  const auditLog = new AuditLog(db)
  const capabilityStore = new CapabilityStore(db, { audit: auditLog })
  const clientRegistry = new ClientRegistry(db)
  const capabilityGrantStore = new CapabilityGrantStore(db, { audit: auditLog })
  const contextStore = new ContextStore(db, auditLog)
  const capability = capabilityStore.create({ slug: 'approval', name: '审批助手' }, { actor: 'admin' })
  clientRegistry.upsert({
    clientId: 'acme',
    publicKey: 'pk-acme',
    scope: ['stream'],
    authorizeUrl: 'authorizeUrl' in options ? options.authorizeUrl : DEFAULT_AUTHORIZE_URL,
  })
  clientRegistry.upsert({
    clientId: 'other',
    publicKey: 'pk-other',
    scope: ['stream'],
    authorizeUrl: 'https://other.example/authorize',
  })
  capabilityGrantStore.grant({ capabilityId: capability.id, clientId: 'acme', actor: 'admin' })
  const config = options.omitContextConfig === true
    ? { biz: {} }
    : { biz: { context: { trustedOrigins: options.trustedOrigins ?? [] } } }
  const runtime = {
    db,
    config,
    auditLog,
    capabilityStore,
    clientRegistry,
    capabilityGrantStore,
    contextStore,
    fileLogger: { info: () => {}, warn: () => {}, error: () => {} },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as BridgeRuntime
  return { db, runtime, auditLog, capabilityId: capability.id, capabilityStore, clientRegistry, capabilityGrantStore, contextStore }
}

function closeHarness(h: Harness): void {
  h.db.close()
}

async function dispatch(
  h: Harness,
  body: Record<string, unknown>,
  caller: { clientId: string; scope: Array<string> } = ADMIN,
): Promise<FakeResponse> {
  const res = fakeResponse()
  await handleAdminDispatch(h.runtime, caller, ADMIN_CONTEXT_SOURCE_PATH, body, res as never)
  return res
}

async function expectInvalid(
  h: Harness,
  body: Record<string, unknown>,
  pattern?: RegExp,
): Promise<InvalidRequestError> {
  let captured: unknown
  try {
    await dispatch(h, body)
  } catch (error) {
    captured = error
  }
  assert.ok(captured instanceof InvalidRequestError, `expected InvalidRequestError, got ${String(captured)}`)
  if (pattern !== undefined) assert.match(captured.message, pattern)
  return captured
}

function auditDetails(h: Harness, action: string): string[] {
  const rows = h.db.prepare('SELECT detail FROM biz_audit WHERE action = ? ORDER BY id').all(action) as Array<{ detail: string | null }>
  return rows.map((row) => row.detail ?? '')
}

test('仅 admin 可访问上下文来源动作；缺少 contextStore 时明确报错；未知动作被拒绝', async () => {
  const h = makeHarness()
  try {
    const validBodies: Array<Record<string, unknown>> = [
      { action: 'get', capabilityId: h.capabilityId, clientId: 'acme' },
      { action: 'set', capabilityId: h.capabilityId, clientId: 'acme', serverUrl: 'https://acme.example/mcp' },
      { action: 'clear', capabilityId: h.capabilityId, clientId: 'acme' },
      { action: 'snapshots', clientId: 'acme', limit: 10 },
    ]
    for (const body of validBodies) {
      await assert.rejects(
        () => dispatch(h, body, CUSTOMER),
        (error: unknown) => error instanceof ForbiddenError && error.code === 'FORBIDDEN',
      )
    }
    assert.equal(h.contextStore.getSource(h.capabilityId, 'acme'), null)
    assert.deepEqual(auditDetails(h, 'context.source.saved'), [])
    assert.deepEqual(auditDetails(h, 'context.source.cleared'), [])

    await expectInvalid(h, { action: 'delete', capabilityId: h.capabilityId, clientId: 'acme' }, /unknown context source action/)
    await expectInvalid(h, { capabilityId: h.capabilityId, clientId: 'acme' }, /unknown context source action/)

    const noStore = { ...h.runtime, contextStore: undefined } as unknown as BridgeRuntime
    for (const action of ['get', 'set', 'clear', 'snapshots']) {
      await assert.rejects(
        () => handleAdminDispatch(
          noStore,
          ADMIN,
          ADMIN_CONTEXT_SOURCE_PATH,
          { action, capabilityId: h.capabilityId, clientId: 'acme', serverUrl: 'https://acme.example/mcp' },
          fakeResponse() as never,
        ),
        /contextStore service is not available/,
      )
    }
  } finally {
    closeHarness(h)
  }
})

test('get 参数校验、capability/client 存在性；无来源返回 null', async () => {
  const h = makeHarness()
  try {
    const initial = await dispatch(h, { action: 'get', capabilityId: h.capabilityId, clientId: 'acme' })
    assert.equal(initial.status, 200)
    assert.deepEqual(initial.json(), { source: null })

    for (const capabilityId of [undefined, 0, -1, 1.5, '1', null]) {
      await expectInvalid(h, { action: 'get', capabilityId, clientId: 'acme' }, /capabilityId/)
    }
    for (const clientId of [undefined, '', '   ', 1, null]) {
      await expectInvalid(h, { action: 'get', capabilityId: h.capabilityId, clientId }, /clientId must be a non-empty string/)
    }
    await assert.rejects(
      () => dispatch(h, { action: 'get', capabilityId: 99999, clientId: 'acme' }),
      (error: unknown) => error instanceof CapabilityNotFoundError && error.code === 'E_CAPABILITY_NOT_FOUND',
    )
    await expectInvalid(h, { action: 'get', capabilityId: h.capabilityId, clientId: 'ghost' }, /client "ghost" does not exist/)
    // 没有任何 grant 行的已存在 client 也可读取到 null（兼容尚未分配/历史无记录）。
    const noGrant = await dispatch(h, { action: 'get', capabilityId: h.capabilityId, clientId: 'other' })
    assert.equal(noGrant.status, 200)
    assert.deepEqual(noGrant.json(), { source: null })
  } finally {
    closeHarness(h)
  }
})

test('set 默认值、显式更新、省略字段沿用旧值；get 回读；clear 幂等；审计仅摘要且不含 query', async () => {
  const h = makeHarness()
  try {
    const firstUrl = 'https://acme.example/mcp?token=AUDIT_SECRET_123'
    const createdRes = await dispatch(h, {
      action: 'set',
      capabilityId: h.capabilityId,
      clientId: 'acme',
      serverUrl: `  ${firstUrl}  `,
      ignoredTopLevel: { arbitrary: true },
    })
    assert.equal(createdRes.status, 200)
    const created = createdRes.json().source as ContextSourceRow
    assert.equal(created.server_url, firstUrl)
    assert.equal(created.tool_name, 'get_context')
    assert.equal(created.enabled, false)
    assert.equal(created.on_failure, 'block')
    assert.equal(created.created_by, 'admin')
    assert.equal(created.updated_by, 'admin')
    assert.ok(created.id > 0)
    assert.equal(Number.isFinite(Date.parse(created.created_at)), true)
    assert.equal(Number.isFinite(Date.parse(created.updated_at)), true)
    assert.deepEqual(h.contextStore.getSource(h.capabilityId, 'acme'), created)

    const got = await dispatch(h, { action: 'get', capabilityId: h.capabilityId, clientId: 'acme' })
    assert.deepEqual(got.json(), { source: created })

    const savedDetails = auditDetails(h, 'context.source.saved')
    assert.equal(savedDetails.length, 1)
    assert.equal(savedDetails[0]!.includes('AUDIT_SECRET_123'), false)
    assert.equal(savedDetails[0]!.includes(firstUrl), false)
    const savedDetail = JSON.parse(savedDetails[0]!) as Record<string, unknown>
    assert.equal(savedDetail.sourceOrigin, 'https://acme.example')
    assert.equal(savedDetail.actor, undefined)
    const savedAudit = h.auditLog.tail(20).find((row) => row.action === 'context.source.saved')
    assert.equal(savedAudit?.actor, 'admin')
    assert.equal(savedAudit?.result, 'ok')
    assert.equal(savedAudit?.target, `${h.capabilityId}:acme`)

    const updatedRes = await dispatch(h, {
      action: 'set',
      capabilityId: h.capabilityId,
      clientId: 'acme',
      serverUrl: 'https://acme.example/v2/mcp?token=SECOND_SECRET',
      toolName: 'fetch.context-1',
      enabled: true,
      onFailure: 'skip',
      junk: 'ignored',
    })
    const updated = updatedRes.json().source as ContextSourceRow
    assert.equal(updated.id, created.id)
    assert.equal(updated.server_url, 'https://acme.example/v2/mcp?token=SECOND_SECRET')
    assert.equal(updated.tool_name, 'fetch.context-1')
    assert.equal(updated.enabled, true)
    assert.equal(updated.on_failure, 'skip')
    assert.equal(updated.created_by, 'admin')
    assert.equal(updated.created_at, created.created_at)

    // 只给必填字段：toolName/enabled/onFailure 沿用旧值，不重置为默认。
    const carriedRes = await dispatch(h, {
      action: 'set',
      capabilityId: h.capabilityId,
      clientId: 'acme',
      serverUrl: 'https://acme.example/v3/mcp?token=THIRD_SECRET',
    })
    const carried = carriedRes.json().source as ContextSourceRow
    assert.equal(carried.id, created.id)
    assert.equal(carried.server_url, 'https://acme.example/v3/mcp?token=THIRD_SECRET')
    assert.equal(carried.tool_name, 'fetch.context-1')
    assert.equal(carried.enabled, true)
    assert.equal(carried.on_failure, 'skip')
    assert.deepEqual(h.contextStore.getSource(h.capabilityId, 'acme'), carried)

    const savedAfterUpdates = auditDetails(h, 'context.source.saved')
    assert.equal(savedAfterUpdates.length, 3)
    for (const detail of savedAfterUpdates) {
      assert.equal(detail.includes('AUDIT_SECRET_123'), false)
      assert.equal(detail.includes('SECOND_SECRET'), false)
      assert.equal(detail.includes('THIRD_SECRET'), false)
      assert.equal(detail.includes('/v3/mcp'), false)
    }

    const clearedRes = await dispatch(h, { action: 'clear', capabilityId: h.capabilityId, clientId: 'acme' })
    assert.equal(clearedRes.status, 200)
    assert.deepEqual(clearedRes.json(), { cleared: true })
    assert.equal(h.contextStore.getSource(h.capabilityId, 'acme'), null)
    const gotAfterClear = await dispatch(h, { action: 'get', capabilityId: h.capabilityId, clientId: 'acme' })
    assert.deepEqual(gotAfterClear.json(), { source: null })

    const clearedAgain = await dispatch(h, { action: 'clear', capabilityId: h.capabilityId, clientId: 'acme' })
    assert.equal(clearedAgain.status, 200)
    assert.deepEqual(clearedAgain.json(), { cleared: false })

    const clearedDetails = auditDetails(h, 'context.source.cleared')
    assert.equal(clearedDetails.length, 1)
    assert.equal(clearedDetails[0]!.includes('THIRD_SECRET'), false)
    assert.equal(clearedDetails[0]!.includes('/v3/mcp'), false)
    const clearedDetail = JSON.parse(clearedDetails[0]!) as Record<string, unknown>
    assert.equal(clearedDetail.sourceOrigin, 'https://acme.example')
    assert.equal(clearedDetail.toolName, 'fetch.context-1')
  } finally {
    closeHarness(h)
  }
})

test('serverUrl 严格校验：类型/空/长度/协议/URL 语法/userinfo/fragment/空白与控制字符', async () => {
  const h = makeHarness()
  const base = { action: 'set', capabilityId: h.capabilityId, clientId: 'acme' }
  try {
    await expectInvalid(h, { ...base }, /serverUrl must be a string/)
    await expectInvalid(h, { ...base, serverUrl: 42 }, /serverUrl must be a string/)
    await expectInvalid(h, { ...base, serverUrl: null }, /serverUrl must be a string/)
    await expectInvalid(h, { ...base, serverUrl: '' }, /non-empty/)
    await expectInvalid(h, { ...base, serverUrl: '   \t\n ' }, /non-empty/)
    await expectInvalid(h, { ...base, serverUrl: 'not-a-url' }, /valid URL/)
    await expectInvalid(h, { ...base, serverUrl: 'http://[::1' }, /valid URL/)

    for (const serverUrl of [
      'ftp://acme.example/mcp',
      'ws://acme.example/mcp',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/plain,hello',
    ]) {
      await expectInvalid(h, { ...base, serverUrl }, /must use http or https/)
    }

    for (const serverUrl of [
      'https://acme.example/mcp path',
      'https://acme.example/mcp\nnext',
      'https://acme.example/mcp\tnext',
      'https://acme.example/mcp\u0000',
      'https://acme.example/mcp\u007f',
    ]) {
      await expectInvalid(h, { ...base, serverUrl }, /whitespace or control characters/)
    }

    const userInfoError = await expectInvalid(
      h,
      { ...base, serverUrl: 'https://user:s3cretPass@acme.example/mcp?token=leakMe' },
      /userinfo/,
    )
    assert.equal(userInfoError.message.includes('s3cretPass'), false)
    assert.equal(userInfoError.message.includes('leakMe'), false)
    for (const serverUrl of [
      'https://user@acme.example/mcp',
      'https://:pass@acme.example/mcp',
    ]) {
      await expectInvalid(h, { ...base, serverUrl }, /userinfo/)
    }

    const fragmentError = await expectInvalid(
      h,
      { ...base, serverUrl: 'https://acme.example/mcp#frag-secret' },
      /fragment/,
    )
    assert.equal(fragmentError.message.includes('frag-secret'), false)

    const prefix = 'https://acme.example/'
    const overlong = prefix + 'a'.repeat(CONTEXT_MAX_SERVER_URL_LENGTH + 1 - prefix.length)
    await expectInvalid(h, { ...base, serverUrl: overlong }, /at most 2048/)

    assert.equal(h.contextStore.getSource(h.capabilityId, 'acme'), null)
    assert.deepEqual(auditDetails(h, 'context.source.saved'), [])

    // 上限是包含边界：trim 后恰好 2048 字符允许保存。
    const exact = prefix + 'a'.repeat(CONTEXT_MAX_SERVER_URL_LENGTH - prefix.length)
    assert.equal(exact.length, CONTEXT_MAX_SERVER_URL_LENGTH)
    const okRes = await dispatch(h, { ...base, serverUrl: exact })
    assert.equal(okRes.status, 200)
    assert.equal((okRes.json().source as ContextSourceRow).server_url, exact)
  } finally {
    closeHarness(h)
  }
})

test('toolName / enabled / onFailure 严格类型与范围校验；未知字段忽略；合法边界可保存', async () => {
  const h = makeHarness()
  const base = {
    action: 'set',
    capabilityId: h.capabilityId,
    clientId: 'acme',
    serverUrl: 'https://acme.example/mcp',
  }
  try {
    for (const toolName of ['', ' ', ' get_context', 'get_context ', 'get context', 'bad/name', 'a'.repeat(65), 1, null, true, {}]) {
      await expectInvalid(h, { ...base, toolName }, /toolName must match/)
    }
    for (const enabled of ['true', 1, 0, null, {}, []]) {
      await expectInvalid(h, { ...base, enabled }, /enabled must be a boolean/)
    }
    for (const onFailure of ['deny', 'BLOCK', 'skip ', '', 'blocked', null, 1, true]) {
      await expectInvalid(h, { ...base, onFailure }, /onFailure must be 'block' or 'skip/)
    }
    assert.equal(h.contextStore.getSource(h.capabilityId, 'acme'), null)
    assert.deepEqual(auditDetails(h, 'context.source.saved'), [])

    const boundaryName = 'a'.repeat(64)
    const okRes = await dispatch(h, {
      ...base,
      toolName: boundaryName,
      enabled: true,
      onFailure: 'skip',
      unknownField: 'ignored',
    })
    assert.equal(okRes.status, 200)
    const source = okRes.json().source as ContextSourceRow
    assert.equal(source.tool_name, boundaryName)
    assert.equal(source.enabled, true)
    assert.equal(source.on_failure, 'skip')
    assert.equal('unknownField' in source, false)

    const punctuation = await dispatch(h, { ...base, toolName: 'A0_.-z', enabled: false, onFailure: 'block' })
    const updated = punctuation.json().source as ContextSourceRow
    assert.equal(updated.tool_name, 'A0_.-z')
    assert.equal(updated.enabled, false)
    assert.equal(updated.on_failure, 'block')
  } finally {
    closeHarness(h)
  }
})

test('同源与 trustedOrigins：authorize_url 同源通过、异 scheme/host/port 拒绝、受信异源通过', async () => {
  const h = makeHarness({ trustedOrigins: ['https://mcp.trusted.example', 'https://acme.example:8443'] })
  const base = { action: 'set', capabilityId: h.capabilityId, clientId: 'acme' }
  try {
    // 与 authorize_url 同源（path/query 不参与 origin 比较；默认端口规范化）。
    const first = await dispatch(h, { ...base, serverUrl: 'https://acme.example:443/mcp/v1?tenant=1' })
    assert.equal(first.status, 200)
    assert.equal((first.json().source as ContextSourceRow).enabled, false)

    const trusted = await dispatch(h, { ...base, serverUrl: 'https://mcp.trusted.example/context/mcp?x=1' })
    assert.equal(trusted.status, 200)
    assert.equal((trusted.json().source as ContextSourceRow).server_url, 'https://mcp.trusted.example/context/mcp?x=1')

    const trustedPort = await dispatch(h, { ...base, serverUrl: 'https://acme.example:8443/other' })
    assert.equal(trustedPort.status, 200)
    const beforeRejected = h.contextStore.getSource(h.capabilityId, 'acme')

    for (const serverUrl of [
      'http://acme.example/mcp',
      'https://acme.example:444/mcp',
      'https://sub.acme.example/mcp',
      'https://acme.example.evil.test/mcp',
      'https://not-trusted.example/mcp',
    ]) {
      await expectInvalid(h, { ...base, serverUrl }, /same-origin with client authorize_url or in trustedOrigins/)
    }
    const crossOriginError = await expectInvalid(
      h,
      { ...base, serverUrl: 'https://evil.example/mcp?token=CROSS_SECRET' },
      /same-origin/,
    )
    assert.equal(crossOriginError.message.includes('evil.example'), false)
    assert.equal(crossOriginError.message.includes('CROSS_SECRET'), false)
    // 被拒绝的保存不改变既有配置，新增审计条数不增加。
    assert.deepEqual(h.contextStore.getSource(h.capabilityId, 'acme'), beforeRejected)
    assert.equal(auditDetails(h, 'context.source.saved').length, 3)
  } finally {
    closeHarness(h)
  }
})

test('authorize_url 为空/非 http(s) 时仅受信 origins 可通过；biz.context 缺失按空名单处理', async () => {
  const h = makeHarness({ authorizeUrl: null, trustedOrigins: ['https://mcp.trusted.example'] })
  const base = { action: 'set', capabilityId: h.capabilityId, clientId: 'acme' }
  try {
    await expectInvalid(h, { ...base, serverUrl: 'https://acme.example/mcp' }, /same-origin/)
    assert.equal(h.contextStore.getSource(h.capabilityId, 'acme'), null)
    const allowed = await dispatch(h, { ...base, serverUrl: 'https://mcp.trusted.example/mcp' })
    assert.equal(allowed.status, 200)
    assert.equal((allowed.json().source as ContextSourceRow).server_url, 'https://mcp.trusted.example/mcp')
  } finally {
    closeHarness(h)
  }

  const emptyConfig = makeHarness({ authorizeUrl: null, trustedOrigins: ['https://mcp.trusted.example'] })
  try {
    const config = emptyConfig.runtime.config as unknown as { biz: { context?: unknown } }
    delete config.biz.context
    await expectInvalid(
      emptyConfig,
      { action: 'set', capabilityId: emptyConfig.capabilityId, clientId: 'acme', serverUrl: 'https://mcp.trusted.example/mcp' },
      /same-origin/,
    )
    assert.equal(emptyConfig.contextStore.getSource(emptyConfig.capabilityId, 'acme'), null)
  } finally {
    closeHarness(emptyConfig)
  }

  const badScheme = makeHarness({ authorizeUrl: 'ftp://acme.example/authorize', trustedOrigins: [] })
  try {
    await expectInvalid(
      badScheme,
      { action: 'set', capabilityId: badScheme.capabilityId, clientId: 'acme', serverUrl: 'https://acme.example/mcp' },
      /same-origin/,
    )
  } finally {
    closeHarness(badScheme)
  }
})

test('grant 生命周期：无 grant/已撤销不可保存；撤销后仍可 get；重新开放沿用来源并可更新；可清除', async () => {
  const h = makeHarness()
  const base = { action: 'set', capabilityId: h.capabilityId }
  try {
    // other 存在但没有 grant → 不可保存，也没有任何来源记录。
    await expectInvalid(
      h,
      { ...base, clientId: 'other', serverUrl: 'https://other.example/mcp' },
      /not actively granted/,
    )
    assert.equal(h.contextStore.getSource(h.capabilityId, 'other'), null)
    assert.deepEqual(auditDetails(h, 'context.source.saved'), [])

    const saved = await dispatch(h, {
      ...base,
      clientId: 'acme',
      serverUrl: 'https://acme.example/mcp',
      toolName: 'lookup_ctx',
      enabled: true,
      onFailure: 'block',
    })
    assert.equal(saved.status, 200)
    const original = saved.json().source as ContextSourceRow

    const revoked = h.capabilityGrantStore.revoke(h.capabilityId, 'acme', 'admin')
    assert.equal(revoked.status, 'revoked')

    // 撤销后仍可读；保存被拒且不改动已有来源；无新审计。
    const got = await dispatch(h, { action: 'get', capabilityId: h.capabilityId, clientId: 'acme' })
    assert.deepEqual(got.json(), { source: original })
    await expectInvalid(
      h,
      { ...base, clientId: 'acme', serverUrl: 'https://acme.example/other', enabled: false },
      /not actively granted/,
    )
    assert.deepEqual(h.contextStore.getSource(h.capabilityId, 'acme'), original)
    assert.equal(auditDetails(h, 'context.source.saved').length, 1)

    // 重新开放 grant 沿用既有来源声明。
    h.capabilityGrantStore.grant({ capabilityId: h.capabilityId, clientId: 'acme', actor: 'admin' })
    const afterReopen = await dispatch(h, { action: 'get', capabilityId: h.capabilityId, clientId: 'acme' })
    assert.deepEqual(afterReopen.json(), { source: original })
    const updatedRes = await dispatch(h, { ...base, clientId: 'acme', serverUrl: 'https://acme.example/v2', onFailure: 'skip' })
    const updated = updatedRes.json().source as ContextSourceRow
    assert.equal(updated.id, original.id)
    assert.equal(updated.tool_name, 'lookup_ctx')
    assert.equal(updated.enabled, true)
    assert.equal(updated.on_failure, 'skip')
    assert.equal(updated.server_url, 'https://acme.example/v2')

    // 再次撤销后可清除来源；清除后 get 返回 null。
    h.capabilityGrantStore.revoke(h.capabilityId, 'acme', 'admin')
    const cleared = await dispatch(h, { action: 'clear', capabilityId: h.capabilityId, clientId: 'acme' })
    assert.deepEqual(cleared.json(), { cleared: true })
    const gotAfter = await dispatch(h, { action: 'get', capabilityId: h.capabilityId, clientId: 'acme' })
    assert.deepEqual(gotAfter.json(), { source: null })
    const clearedAgain = await dispatch(h, { action: 'clear', capabilityId: h.capabilityId, clientId: 'acme' })
    assert.deepEqual(clearedAgain.json(), { cleared: false })
    assert.equal(auditDetails(h, 'context.source.saved').length, 2)
    assert.equal(auditDetails(h, 'context.source.cleared').length, 1)
  } finally {
    closeHarness(h)
  }
})

test('snapshots 只读摘要：支持过滤与 limit；不含 context_text；参数/权限受限', async () => {
  const h = makeHarness()
  try {
    h.contextStore.writeSnapshot({
      requestId: 'req-ok-1',
      clientId: 'acme',
      capabilityId: h.capabilityId,
      capabilitySlug: 'approval',
      sessionId: 'sess-1',
      bizId: 'biz-1',
      outcome: 'ok',
      durationMs: 12,
      contextBytes: 0,
      contextText: 'TOP_SECRET_CONTEXT_TEXT',
      now: '2026-12-16T01:00:00.000Z',
    })
    h.contextStore.writeSnapshot({
      requestId: 'req-blocked-2',
      clientId: 'acme',
      capabilityId: h.capabilityId,
      capabilitySlug: 'approval',
      sessionId: 'sess-2',
      bizId: 'biz-2',
      outcome: 'blocked',
      errorKind: 'timeout',
      httpStatus: 504,
      durationMs: 3000,
      contextBytes: 0,
      now: '2026-12-16T01:01:00.000Z',
    })

    const all = await dispatch(h, { action: 'snapshots', clientId: 'acme' })
    assert.equal(all.status, 200)
    const items = all.json().items as Array<Record<string, unknown>>
    assert.equal(items.length, 2)
    assert.equal(all.body.includes('TOP_SECRET_CONTEXT_TEXT'), false)
    for (const item of items) {
      assert.equal(Object.hasOwn(item, 'context_text'), false)
      assert.equal(typeof item.request_id, 'string')
      assert.equal(typeof item.outcome, 'string')
      assert.equal(typeof item.duration_ms, 'number')
    }
    const blocked = items.find((item) => item.request_id === 'req-blocked-2')
    assert.equal(blocked?.outcome, 'blocked')
    assert.equal(blocked?.error_kind, 'timeout')
    assert.equal(blocked?.http_status, 504)
    const ok = items.find((item) => item.request_id === 'req-ok-1')
    assert.equal(ok?.outcome, 'ok')
    assert.equal(ok?.context_bytes, Buffer.byteLength('TOP_SECRET_CONTEXT_TEXT'))
    assert.equal(ok?.error_kind, null)
    assert.equal(ok?.http_status, null)

    const bySession = await dispatch(h, { action: 'snapshots', sessionId: 'sess-1' })
    assert.deepEqual((bySession.json().items as Array<Record<string, unknown>>).map((item) => item.request_id), ['req-ok-1'])
    const byBiz = await dispatch(h, { action: 'snapshots', clientId: 'acme', bizId: 'biz-2' })
    assert.deepEqual((byBiz.json().items as Array<Record<string, unknown>>).map((item) => item.request_id), ['req-blocked-2'])
    const limited = await dispatch(h, { action: 'snapshots', clientId: 'acme', limit: 1 })
    assert.deepEqual((limited.json().items as Array<Record<string, unknown>>).map((item) => item.request_id), ['req-blocked-2'])
    const otherClient = await dispatch(h, { action: 'snapshots', clientId: 'other' })
    assert.deepEqual(otherClient.json(), { items: [] })

    for (const limit of [0, -1, 1.5, '10', null, 1001]) {
      await expectInvalid(h, { action: 'snapshots', limit }, /limit must be an integer between 1 and 1000/)
    }
    for (const field of ['clientId', 'bizId', 'sessionId']) {
      await expectInvalid(h, { action: 'snapshots', [field]: '' }, new RegExp(`${field} must be a non-empty string`))
      await expectInvalid(h, { action: 'snapshots', [field]: 7 }, new RegExp(`${field} must be a non-empty string`))
    }
  } finally {
    closeHarness(h)
  }
})
