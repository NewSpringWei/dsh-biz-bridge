/**
 * 接入测试·能力接口：SDK 读取视图、参数口径（snake_case/camelCase）与分发。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { openBridgeDb, type BridgeDb } from '../src/core/db.ts'
import { AuditLog } from '../src/biz/audit.ts'
import { CapabilityStore } from '../src/biz/capability-store.ts'
import { CapabilityGrantStore } from '../src/biz/capability-grant.ts'
import { ArtifactStore } from '../src/biz/artifact-store.ts'
import { PromptTemplate } from '../src/biz/prompt-template.ts'
import { ClientRegistry } from '../src/biz/client-registry.ts'
import {
  INTEGRATION_CAPABILITY_CHAT_PATH,
  INTEGRATION_CAPABILITY_SDK_PATH,
  handleIntegrationCapabilityChat,
  handleIntegrationCapabilitySdk,
  handleIntegrationDispatch,
} from '../src/http/integration.ts'
import {
  CapabilityNotFoundError,
  ForbiddenError,
  InvalidRequestError,
  NotFoundError,
} from '../src/shared/errors.ts'
import type { BridgeRuntime } from '../src/shared/runtime.ts'
import { skillMd } from './skill-fixture.ts'

const SDK_BYTES = Buffer.from('window.__cap = function(){}\n')
const SDK_SHA = createHash('sha256').update(SDK_BYTES).digest('hex')

interface FakeRes {
  status: number
  body: string
  headers: Record<string, unknown>
  setHeader(name: string, value: unknown): void
  writeHead(status: number, headers?: Record<string, unknown>): void
  write(chunk: string): boolean
  end(payload?: string | Buffer): void
}

function fakeRes(): FakeRes {
  const res: FakeRes = {
    status: 0,
    body: '',
    headers: {},
    setHeader(name, value) { res.headers[name.toLowerCase()] = value },
    writeHead(status, headers) {
      res.status = status
      if (headers !== undefined) Object.assign(res.headers, headers)
    },
    write(chunk) { res.body += chunk; return true },
    end(payload) { if (payload !== undefined) res.body += String(payload) },
  }
  return res
}

interface Harness {
  db: BridgeDb
  runtime: BridgeRuntime
  rootDir: string
  capabilityId: number
}

function makeHarness(): Harness {
  const db = openBridgeDb({ path: ':memory:', journalMode: 'MEMORY', busyTimeout: 1000 })
  const auditLog = new AuditLog(db)
  const rootDir = mkdtempSync(join(tmpdir(), 'biz-int-cap-'))
  const clientRegistry = new ClientRegistry(db)
  clientRegistry.upsert({ clientId: 'acme', publicKey: 'pk', scope: ['stream'] })
  const capabilityStore = new CapabilityStore(db, { audit: auditLog })
  const capabilityGrantStore = new CapabilityGrantStore(db, { audit: auditLog })
  const artifactStore = new ArtifactStore(db, { rootDir, audit: auditLog })
  const promptTemplate = new PromptTemplate(db, { audit: auditLog })
  const runtime = {
    config: { biz: { artifactMaxBytes: 1024 * 1024 } },
    auditLog,
    clientRegistry,
    capabilityStore,
    capabilityGrantStore,
    artifactStore,
    promptTemplate,
    quotaMeter: {
      record: () => ({
        client_id: 'acme',
        capability_id: 0,
        day: '2026-01-01',
        calls: 0,
        tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
      }),
    },
    fileLogger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as BridgeRuntime
  const capability = capabilityStore.create({ slug: 'hello', name: '填表助手' })
  artifactStore.upload({ slug: 'hello', version: '1.0.0', fileName: 'sdk.js', bytes: SDK_BYTES })
  artifactStore.publish(capability.id, '1.0.0')
  promptTemplate.save(capability.id, { version: '1.0.0', skillMd: skillMd('hello', '测试 Skill', 'policy'), userTemplate: 'biz={{bizId}}' })
  promptTemplate.publish(capability.id, '1.0.0')
  capabilityGrantStore.grant({ capabilityId: capability.id, clientId: 'acme' })
  return { db, runtime, rootDir, capabilityId: capability.id }
}

function cleanup(harness: Harness): void {
  harness.db.close()
  rmSync(harness.rootDir, { recursive: true, force: true })
}

test('能力接口测试常量：SDK 与 chat 路径挂在管理面 integration 下', () => {
  assert.equal(INTEGRATION_CAPABILITY_SDK_PATH, '/bizbridge/api/v1/admin/integration/capability/sdk')
  assert.equal(INTEGRATION_CAPABILITY_CHAT_PATH, '/bizbridge/api/v1/admin/integration/capability/chat')
})

test('能力接口测试·SDK：返回生效制品、指纹与直传/对话 URL', () => {
  const harness = makeHarness()
  const view = handleIntegrationCapabilitySdk(harness.runtime, { clientId: 'acme', slug: 'hello' }) as Record<string, any>
  assert.deepEqual(view.capability, { id: harness.capabilityId, slug: 'hello', name: '填表助手' })
  assert.equal(view.clientId, 'acme')
  assert.equal(view.artifact.version, '1.0.0')
  assert.equal(view.artifact.sha256, SDK_SHA)
  assert.equal(view.artifact.size, SDK_BYTES.byteLength)
  assert.equal(view.artifact.fingerprint, `sha256:${SDK_SHA}`)
  assert.equal(view.prompt.version, '1.0.0')
  assert.equal(view.content, SDK_BYTES.toString('utf8'))
  assert.equal(view.uploadUrl, '/bizbridge/cap/acme/hello/upload')
  assert.equal(view.chatUrl, '/bizbridge/cap/acme/hello/chat')
  cleanup(harness)
})

test('能力接口测试·SDK：未知 client / 停用 client / 未授权 / 未知能力各自报错', () => {
  const harness = makeHarness()
  harness.runtime.clientRegistry.upsert({ clientId: 'off', publicKey: 'pk', scope: [] })
  harness.runtime.clientRegistry.setStatus('off', 'disabled')
  harness.runtime.clientRegistry.upsert({ clientId: 'other', publicKey: 'pk', scope: [] })
  assert.throws(() => handleIntegrationCapabilitySdk(harness.runtime, { clientId: 'nobody', slug: 'hello' }), NotFoundError)
  assert.throws(() => handleIntegrationCapabilitySdk(harness.runtime, { clientId: 'off', slug: 'hello' }), InvalidRequestError)
  assert.throws(() => handleIntegrationCapabilitySdk(harness.runtime, { clientId: 'other', slug: 'hello' }), ForbiddenError)
  assert.throws(() => handleIntegrationCapabilitySdk(harness.runtime, { clientId: 'acme', slug: 'missing' }), CapabilityNotFoundError)
  cleanup(harness)
})

test('能力接口测试·SDK：分发路由同步返回 JSON', async () => {
  const harness = makeHarness()
  const res = fakeRes()
  const handled = await handleIntegrationDispatch(harness.runtime, INTEGRATION_CAPABILITY_SDK_PATH, { clientId: 'acme', slug: 'hello' }, res as unknown as ServerResponse)
  assert.equal(handled, true)
  const parsed = JSON.parse(res.body) as Record<string, any>
  assert.equal(parsed.artifact.sha256, SDK_SHA)
  assert.equal(parsed.artifact.fingerprint, `sha256:${SDK_SHA}`)
  cleanup(harness)
})

test('能力接口测试·SDK：promptVersion 可指定草稿用于发布前预览；缺省走运行时生效版本', () => {
  const harness = makeHarness()
  try {
    harness.runtime.promptTemplate.save(harness.capabilityId, {
      version: '1.0.1',
      skillMd: skillMd('hello', '测试 Skill', 'draft-policy'),
      userTemplate: 'draft',
    })
    const draft = handleIntegrationCapabilitySdk(harness.runtime, {
      clientId: 'acme',
      slug: 'hello',
      promptVersion: '1.0.1',
    }) as Record<string, any>
    assert.equal(draft.prompt.version, '1.0.1')
    const effective = handleIntegrationCapabilitySdk(harness.runtime, { clientId: 'acme', slug: 'hello' }) as Record<string, any>
    assert.equal(effective.prompt.version, '1.0.0')
    assert.throws(
      () => handleIntegrationCapabilitySdk(harness.runtime, { clientId: 'acme', slug: 'hello', promptVersion: '9.9.9' }),
      InvalidRequestError,
    )
  } finally {
    cleanup(harness)
  }
})

test('能力接口测试·chat：session_id/biz_id 与 sessionId/bizId 两种口径都能进入解析', async () => {
  const harness = makeHarness()
  const res = fakeRes() as unknown as ServerResponse
  await assert.rejects(
    handleIntegrationCapabilityChat(harness.runtime, { clientId: 'nobody', slug: 'hello', session_id: 's', biz_id: 'b', prompt: 'hi' }, res),
    NotFoundError,
  )
  await assert.rejects(
    handleIntegrationCapabilityChat(harness.runtime, { clientId: 'nobody', slug: 'hello', sessionId: 's', bizId: 'b' }, res),
    NotFoundError,
  )
  cleanup(harness)
})

test('能力接口测试·chat：缺失必填字段报 400', async () => {
  const harness = makeHarness()
  const res = fakeRes() as unknown as ServerResponse
  const message = async (body: Record<string, unknown>): Promise<string> => {
    try {
      await handleIntegrationCapabilityChat(harness.runtime, body, res)
      return 'no error'
    } catch (error) {
      assert.ok(error instanceof InvalidRequestError)
      return error.message
    }
  }
  assert.equal(await message({ slug: 'hello', session_id: 's', biz_id: 'b' }), 'clientId is required')
  assert.equal(await message({ clientId: 'acme', session_id: 's', biz_id: 'b' }), 'slug is required')
  assert.equal(await message({ clientId: 'acme', slug: 'hello', biz_id: 'b' }), 'sessionId is required')
  assert.equal(await message({ clientId: 'acme', slug: 'hello', session_id: 's' }), 'bizId is required')
  cleanup(harness)
})
