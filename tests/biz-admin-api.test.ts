/**
 * 管理面 HTTP 路由器测试（P4 S4）。
 *
 * 用真实 BridgeDb（`:memory:`）+ 真实 store 组装最小 runtime，只 fake 请求/响应对象；
 * 覆盖：cookie 会话认证、登录节流、能力 CRUD、制品上传、client 状态、审计与用量查询、
 * 非 admin 拒绝、未知路由留痕。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { openBridgeDb, type BridgeDb } from '../src/core/db.ts'
import { AuditLog } from '../src/biz/audit.ts'
import { CapabilityStore } from '../src/biz/capability-store.ts'
import { ArtifactStore } from '../src/biz/artifact-store.ts'
import { PromptTemplate } from '../src/biz/prompt-template.ts'
import { QuotaMeter } from '../src/biz/quota.ts'
import { AdminAuth, hashAdminPassword } from '../src/biz/admin-auth.ts'
import { ClientRegistry } from '../src/biz/client-registry.ts'
import {
  ADMIN_ARTIFACT_PATH,
  adminCallerFromRequest,
  adminTokenFromCookie,
  handleAdminDispatch,
  handleAdminLogin,
  handleAdminLogout,
  handleArtifactUpload,
} from '../src/http/admin-api.ts'
import {
  ArtifactTooLargeError,
  ForbiddenError,
  InvalidRequestError,
  SkillRepositoryUnavailableError,
} from '../src/shared/errors.ts'
import { SkillRepositoryClient } from '../src/biz/skill-repository.ts'
import { SkillRepositorySettingsStore } from '../src/biz/skill-repository-settings.ts'
import type { BridgeRuntime } from '../src/shared/runtime.ts'
import { skillMd } from './skill-fixture.ts'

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

function fakeRequest(cookie?: string): { headers: Record<string, string>; socket: { remoteAddress: string }; url: string } {
  const headers: Record<string, string> = {}
  if (cookie !== undefined) headers.cookie = cookie
  return { headers, socket: { remoteAddress: '127.0.0.1' }, url: '/' }
}

const ADMIN: { clientId: string; scope: Array<string> } = { clientId: 'admin', scope: ['admin'] }
const CUSTOMER: { clientId: string; scope: Array<string> } = { clientId: 'acme', scope: ['stream'] }

interface Harness {
  db: BridgeDb
  runtime: BridgeRuntime
  rootDir: string
}

function makeHarness(password = 'correct horse'): Harness {
  const db = openBridgeDb({ path: ':memory:', journalMode: 'MEMORY', busyTimeout: 1000 })
  const auditLog = new AuditLog(db)
  const rootDir = mkdtempSync(join(tmpdir(), 'biz-admin-api-'))
  const adminAuth = new AdminAuth(db, { passwordHash: hashAdminPassword(password) })
  const clientRegistry = new ClientRegistry(db)
  const runtime = {
    db,
    config: { biz: { artifactMaxBytes: 1024 * 1024, sessionTtlMs: 60_000 } },
    adminAuth,
    clientRegistry,
    capabilityStore: new CapabilityStore(db, { audit: auditLog }),
    artifactStore: new ArtifactStore(db, { rootDir, audit: auditLog }),
    promptTemplate: new PromptTemplate(db, { audit: auditLog }),
    quotaMeter: new QuotaMeter(db),
    auditLog,
    fileLogger: { info: () => {}, warn: () => {}, error: () => {} },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    hub: { cancel: () => false, reserve: () => true, release: () => {}, runTurn: async () => {} },
  } as unknown as BridgeRuntime
  return { db, runtime, rootDir }
}

function cleanup(harness: Harness): void {
  harness.db.close()
  rmSync(harness.rootDir, { recursive: true, force: true })
}

test('cookie 解析：命中、缺失、空值', async () => {
  assert.equal(adminTokenFromCookie(undefined), null)
  assert.equal(adminTokenFromCookie('a=b; bizbridge_admin=deadbeef; c=d'), 'deadbeef')
  assert.equal(adminTokenFromCookie('bizbridge_admin='), null)
  assert.equal(adminTokenFromCookie('other=1'), null)
})

test('登录成功下发 cookie，DB 只存哈希；错误密码抛 AdminUnauthorizedError', async () => {
  const h = makeHarness()
  try {
    const res = fakeResponse()
    handleAdminLogin(h.runtime, fakeRequest() as never, { password: 'correct horse' }, res as never)
    assert.equal(res.status, 200)
    const cookie = String(res.headers['set-cookie'])
    assert.match(cookie, /^bizbridge_admin=[0-9a-f]{64}; Path=\/bizbridge; HttpOnly; SameSite=Lax; Max-Age=60$/)
    const token = cookie.slice('bizbridge_admin='.length).split(';')[0] ?? ''
    const stored = h.runtime.adminAuth.authenticate(token)
    assert.ok(stored !== null)
    const row = h.db.prepare('SELECT token_hash FROM biz_admin_session').get() as { token_hash: string }
    assert.equal(row.token_hash, createHash('sha256').update(token).digest('hex'))

    const bad = fakeResponse()
    assert.throws(
      () => handleAdminLogin(h.runtime, fakeRequest() as never, { password: 'wrong' }, bad as never),
      /invalid administrator password/,
    )
    assert.equal(row.token_hash.includes(token), false)
  } finally {
    cleanup(h)
  }
})

test('cookie 会话识别 + 登出使 token 失效', async () => {
  const h = makeHarness()
  try {
    const loginRes = fakeResponse()
    handleAdminLogin(h.runtime, fakeRequest() as never, { password: 'correct horse' }, loginRes as never)
    const token = String(loginRes.headers['set-cookie']).slice('bizbridge_admin='.length).split(';')[0] ?? ''
    const req = fakeRequest(`bizbridge_admin=${token}`)
    const caller = adminCallerFromRequest(h.runtime, req as never)
    assert.deepEqual(caller, { clientId: 'admin', scope: ['admin'] })

    const logoutRes = fakeResponse()
    handleAdminLogout(h.runtime, req as never, logoutRes as never)
    assert.equal(logoutRes.status, 200)
    assert.match(String(logoutRes.headers['set-cookie']), /Max-Age=0/)
    assert.equal(adminCallerFromRequest(h.runtime, req as never), null)
  } finally {
    cleanup(h)
  }
})

test('能力 CRUD：create → list → update → publish → disable，审计四动作', async () => {
  const h = makeHarness()
  try {
    const res = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities', {
      action: 'create', slug: 'hello', name: '填表助手',
    }, res as never)
    const created = res.json() as { capability: { id: number; route: string; auth_mode: string; enabled: boolean } }
    assert.equal(res.status, 200)
    assert.equal(created.capability.route, '/bizbridge/cap/hello/')
    assert.equal(created.capability.name, '填表助手')
    assert.equal(created.capability.auth_mode, 'authorize')

    const listRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities', {
      action: 'list', keyword: '填表', pageSize: 10,
    }, listRes as never)
    const page = listRes.json() as { total: number; items: Array<{ slug: string }> }
    assert.equal(page.total, 1)
    assert.equal(page.items[0]?.slug, 'hello')

    const updateRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities', {
      action: 'update', id: created.capability.id, authMode: 'rsa',
    }, updateRes as never)
    assert.equal((updateRes.json() as { capability: { auth_mode: string } }).capability.auth_mode, 'rsa')

    const publishRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities', {
      action: 'publish', id: created.capability.id, version: '1.0.0',
    }, publishRes as never)
    assert.equal((publishRes.json() as { capability: { current_version: string } }).capability.current_version, '1.0.0')

    const disableRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities', {
      action: 'disable', id: created.capability.id,
    }, disableRes as never)
    assert.equal((disableRes.json() as { capability: { enabled: boolean } }).capability.enabled, false)

    const auditTail = h.runtime.auditLog.tail(20)
    const actions = auditTail.map((row) => row.action)
    // create 只落草稿（不再直接激活），发布/激活是后续独立动作。
    assert.deepEqual(actions.slice(0, 5).sort(), ['capability.create', 'capability.disable', 'capability.publish', 'capability.update', 'prompt.save'])
  } finally {
    cleanup(h)
  }
})

test('非 admin caller 调管理路由 → ForbiddenError', async () => {
  const h = makeHarness()
  try {
    await assert.rejects(
      async () => handleAdminDispatch(h.runtime, CUSTOMER, '/bizbridge/api/v1/admin/capabilities', { action: 'list' }, fakeResponse() as never),
      (error: unknown) => error instanceof ForbiddenError,
    )
  } finally {
    cleanup(h)
  }
})

test('提示词模板 API：新模型 skillMd + userTemplate 的保存、校验、发布、激活', async () => {
  const h = makeHarness()
  try {
    const createRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities', {
      action: 'create', slug: 'hello', name: '填表助手',
    }, createRes as never)
    const created = createRes.json() as {
      capability: { id: number }
      prompt: { version: string; skill_md: string; skill_name: string; published: boolean }
    }
    assert.equal(created.prompt.version, '1.0.0')
    assert.equal(created.prompt.skill_name, 'hello')
    assert.equal(created.prompt.published, false)
    assert.match(created.prompt.skill_md, /^---\nname: "hello"\ndescription: /)

    const saveRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'save',
      capabilityId: created.capability.id,
      version: '1.1.0',
      skillMd: skillMd('hello', '测试 Skill', '# 你好'),
      userTemplate: 'biz={{bizId}}',
    }, saveRes as never)
    const saved = (saveRes.json() as {
      prompt: { skill_md: string; skill_name: string; skill_description: string; user_template: string; published: boolean }
    }).prompt
    assert.equal(saved.skill_name, 'hello')
    assert.equal(saved.skill_description, '测试 Skill')
    assert.equal(saved.user_template, 'biz={{bizId}}')
    assert.equal(saved.published, false)

    await assert.rejects(
      () => handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
        action: 'update',
        capabilityId: created.capability.id,
        version: '1.1.0',
        skillMd: 'no frontmatter',
        userTemplate: '',
      }, fakeResponse() as never),
      InvalidRequestError,
    )

    const publishRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'publish', capabilityId: created.capability.id, version: '1.1.0',
    }, publishRes as never)
    assert.equal((publishRes.json() as { prompt: { published: boolean } }).prompt.published, true)

    const activateRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'activate', capabilityId: created.capability.id, version: '1.1.0',
    }, activateRes as never)
    assert.equal((activateRes.json() as { prompt: { version: string } }).prompt.version, '1.1.0')
  } finally {
    cleanup(h)
  }
})

test('提示词模板 API：技能仓库远程列表/详情/导入草稿（保留 user_template、不自动发布、记录来源）', async () => {
  const h = makeHarness()
  const content = skillMd('form-mate', '远程 Skill 描述', '# 远程标题\n\n## 步骤\n- 第一步')
  const sha512 = 'b'.repeat(128)
  const updatedAt = 1798271056512
  let failList = false
  const remoteItem = {
    name: 'form-mate',
    description: '远程 Skill 描述',
    updatedAt,
    version: 2,
    sha512,
    downloadUrl: 'http://127.0.0.1:8080/api/app/v1/skills/form-mate/archive?version=2',
  }
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown): void => {
      const text = JSON.stringify(body)
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
      res.end(text)
    }
    if (req.url === '/api/app/v1/skills') {
      if (failList) {
        send(500, { error: { code: 'INTERNAL', message: 'boom' } })
        return
      }
      send(200, { schemaVersion: 1, generatedAt: 1, total: 1, data: [remoteItem] })
      return
    }
    if (req.url === '/api/app/v1/skills/form-mate') {
      send(200, { schemaVersion: 1, generatedAt: 1, data: { ...remoteItem, content } })
      return
    }
    if (req.url === '/api/app/v1/skills/bad-skill') {
      send(200, { schemaVersion: 1, generatedAt: 1, data: { ...remoteItem, name: 'bad-skill', content: 'no frontmatter' } })
      return
    }
    send(500, { error: { code: 'INTERNAL', message: 'boom' } })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}/api/app/v1`
  h.runtime.skillRepository = new SkillRepositoryClient({ baseUrl, timeoutMs: 2000 })
  try {
    const createRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities', {
      action: 'create', slug: 'hello', name: '填表助手',
    }, createRes as never)
    const capabilityId = (createRes.json() as { capability: { id: number } }).capability.id

    // 先发布并激活一个带 user_template 的版本：导入草稿应沿用该 user_template，且不影响生效指针。
    const ownRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'save', capabilityId, version: '1.0.1',
      skillMd: skillMd('hello', '本地版本', '# 本地'), userTemplate: 'biz={{bizId}}',
    }, ownRes as never)
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'publish', capabilityId, version: '1.0.1',
    }, fakeResponse() as never)
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'activate', capabilityId, version: '1.0.1',
    }, fakeResponse() as never)

    const listRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-list',
    }, listRes as never)
    const listPayload = listRes.json() as { configured: boolean; baseUrl: string; items: typeof remoteItem[] }
    assert.equal(listPayload.configured, true)
    assert.equal(listPayload.baseUrl, baseUrl)
    assert.deepEqual(listPayload.items, [remoteItem])

    const detailRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-detail', name: 'form-mate',
    }, detailRes as never)
    const detailPayload = detailRes.json() as { item: typeof remoteItem & { content: string } }
    assert.equal(detailPayload.item.content, content)
    assert.equal(detailPayload.item.version, 2)

    const importRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-import', capabilityId, name: 'form-mate', version: '2.0.0',
    }, importRes as never)
    const imported = (importRes.json() as {
      prompt: {
        version: string
        published: boolean
        skill_md: string
        user_template: string
        skill_name: string
        source_kind: string
        source_name: string
        source_version: number
        source_sha512: string
        source_updated_at: string
        source_synced_at: string
        source_content_hash: string
        source_modified: boolean
      }
    }).prompt
    assert.equal(imported.version, '2.0.0')
    assert.equal(imported.published, false)
    assert.equal(imported.skill_md, content)
    assert.equal(imported.skill_name, 'form-mate')
    assert.equal(imported.user_template, 'biz={{bizId}}')
    assert.equal(imported.source_kind, 'skill-repository')
    assert.equal(imported.source_name, 'form-mate')
    assert.equal(imported.source_version, 2)
    assert.equal(imported.source_sha512, sha512)
    assert.equal(imported.source_updated_at, new Date(updatedAt).toISOString())
    assert.equal(imported.source_modified, false)
    assert.match(imported.source_synced_at, /^\d{4}-\d{2}-\d{2}T/)
    assert.match(imported.source_content_hash, /^[0-9a-f]{64}$/)

    // 只生成草稿：不改变能力的生效提示词指针，也没有自动发布。
    const cap = h.runtime.capabilityStore.byId(capabilityId)
    assert.equal(cap?.active_prompt_version, '1.0.1')
    assert.equal(h.runtime.promptTemplate.findVersion(capabilityId, '2.0.0')?.published, false)
    const auditRows = h.db.prepare("SELECT action FROM biz_audit WHERE action = 'prompt.import'").all()
    assert.equal(auditRows.length, 1)

    // 本地编辑导入草稿：来源快照保留，source_modified 变 true；user_template 不被覆盖。
    const edited = h.runtime.promptTemplate.update(capabilityId, '2.0.0', {
      skillMd: content + '\n补充一句。',
      userTemplate: imported.user_template,
    })
    assert.equal(edited.source_modified, true)
    assert.equal(edited.source_name, 'form-mate')
    assert.equal(edited.source_version, 2)

    // 同本地版本重复导入 → 400。
    await assert.rejects(() => handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-import', capabilityId, name: 'form-mate', version: '2.0.0',
    }, fakeResponse() as never), InvalidRequestError)

    // 远程内容不是合法 SKILL.md → 400（详情与导入都在落库前校验）。
    await assert.rejects(() => handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-detail', name: 'bad-skill',
    }, fakeResponse() as never), InvalidRequestError)
    await assert.rejects(() => handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-import', capabilityId, name: 'bad-skill', version: '3.0.0',
    }, fakeResponse() as never), InvalidRequestError)
    assert.equal(h.runtime.promptTemplate.findVersion(capabilityId, '3.0.0'), null)

    // 远程返回 500 → SkillRepositoryUnavailableError（502 映射）。
    failList = true
    await assert.rejects(() => handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-list',
    }, fakeResponse() as never), (error: unknown) => error instanceof SkillRepositoryUnavailableError
      && error.code === 'E_SKILL_REPOSITORY_UNAVAILABLE')
  } finally {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    cleanup(h)
  }
})

test('提示词模板 API：未配置技能仓库时 remote-list 返回 configured=false，详情/导入抛 InvalidRequestError', async () => {
  const h = makeHarness()
  try {
    const listRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-list',
    }, listRes as never)
    const unconfigured = listRes.json() as {
      configured: boolean
      baseUrl: string
      items: unknown[]
      source: string
      timeoutMs: number
      profile: { baseUrl: string; timeoutMs: number }
    }
    assert.equal(unconfigured.configured, false)
    assert.equal(unconfigured.baseUrl, '')
    assert.deepEqual(unconfigured.items, [])
    assert.equal(unconfigured.source, 'none')
    assert.equal(unconfigured.timeoutMs, 5000)
    assert.deepEqual(unconfigured.profile, { baseUrl: '', timeoutMs: 5000 })

    await assert.rejects(() => handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-detail', name: 'form-mate',
    }, fakeResponse() as never), InvalidRequestError)
    await assert.rejects(() => handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-import', capabilityId: 1, name: 'form-mate', version: '1.0.1',
    }, fakeResponse() as never), InvalidRequestError)
  } finally {
    cleanup(h)
  }
})

test('提示词模板 API：技能仓库地址可由管理台配置并持久化覆盖 profile，支持重置', async () => {
  const h = makeHarness()
  h.runtime.config.biz.skillRepository = { baseUrl: 'http://127.0.0.1:9/profile-default', timeoutMs: 4000 }
  h.runtime.skillRepositorySettings = new SkillRepositorySettingsStore(h.db, { audit: h.runtime.auditLog })
  let hits = 0
  const server = createServer((_req, res) => {
    hits += 1
    const text = JSON.stringify({ schemaVersion: 1, generatedAt: 1, total: 0, data: [] })
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
    res.end(text)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const baseUrl = `http://127.0.0.1:${address.port}/api/app/v1`
  try {
    const getRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-config-get',
    }, getRes as never)
    const initial = getRes.json() as {
      config: {
        configured: boolean
        baseUrl: string
        timeoutMs: number
        source: string
        profile: { baseUrl: string; timeoutMs: number }
      }
    }
    assert.deepEqual(initial.config, {
      configured: true,
      baseUrl: 'http://127.0.0.1:9/profile-default',
      timeoutMs: 4000,
      source: 'profile',
      profile: { baseUrl: 'http://127.0.0.1:9/profile-default', timeoutMs: 4000 },
    })

    await assert.rejects(() => handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-config-set', baseUrl: 'ftp://bad',
    }, fakeResponse() as never), InvalidRequestError)
    await assert.rejects(() => handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-config-set', baseUrl: 'http://127.0.0.1:9/x', timeoutMs: 50,
    }, fakeResponse() as never), InvalidRequestError)
    await assert.rejects(() => handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-config-set',
    }, fakeResponse() as never), InvalidRequestError)

    const setRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-config-set', baseUrl: ` ${baseUrl}/// `, timeoutMs: 2500,
    }, setRes as never)
    const saved = setRes.json() as {
      config: {
        configured: boolean
        baseUrl: string
        timeoutMs: number
        source: string
        profile: { baseUrl: string; timeoutMs: number }
      }
    }
    assert.equal(saved.config.baseUrl, baseUrl)
    assert.equal(saved.config.timeoutMs, 2500)
    assert.equal(saved.config.source, 'database')
    assert.equal(saved.config.configured, true)
    assert.equal(saved.config.profile.baseUrl, 'http://127.0.0.1:9/profile-default')
    assert.deepEqual(h.runtime.skillRepositorySettings.get(), { baseUrl, timeoutMs: 2500 })

    // 数据库覆盖即时生效：remote-list 实际访问新地址（而非 profile 默认或注入的 client）。
    const listRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-list',
    }, listRes as never)
    const listed = listRes.json() as { configured: boolean; baseUrl: string; source: string; items: unknown[] }
    assert.equal(listed.configured, true)
    assert.equal(listed.baseUrl, baseUrl)
    assert.equal(listed.source, 'database')
    assert.deepEqual(listed.items, [])
    assert.equal(hits, 1)

    // 写入空地址 = 在覆盖层显式停用（区别于重置为 profile 默认）。
    const disableRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-config-set', baseUrl: '',
    }, disableRes as never)
    const disabled = disableRes.json() as {
      config: {
        configured: boolean
        baseUrl: string
        timeoutMs: number
        source: string
        profile: { baseUrl: string; timeoutMs: number }
      }
    }
    assert.deepEqual(disabled.config, {
      configured: false,
      baseUrl: '',
      timeoutMs: 5000,
      source: 'database',
      profile: { baseUrl: 'http://127.0.0.1:9/profile-default', timeoutMs: 4000 },
    })
    const listDisabled = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-list',
    }, listDisabled as never)
    assert.deepEqual((listDisabled.json() as { items: unknown[] }).items, [])
    assert.equal(hits, 1)

    // 重置：清除管理台覆盖，回到 profile 默认。
    const resetRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities/prompt', {
      action: 'remote-config-reset',
    }, resetRes as never)
    const reset = resetRes.json() as { config: { source: string; baseUrl: string } }
    assert.equal(reset.config.source, 'profile')
    assert.equal(reset.config.baseUrl, 'http://127.0.0.1:9/profile-default')
    assert.equal(h.runtime.skillRepositorySettings.get(), null)

    const actions = h.db.prepare("SELECT action FROM biz_audit WHERE action LIKE 'skillRepository.config.%'").all()
    assert.equal(actions.length, 3)
  } finally {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    cleanup(h)
  }
})

test('制品上传：raw body 落盘 + sha256 + 版本发布', async () => {
  const h = makeHarness()
  try {
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/capabilities', {
      action: 'create', slug: 'hello', name: '填表助手',
    }, fakeResponse() as never)
    const body = Buffer.from('window.__biz = 1\n')
    const req = {
      headers: { 'x-file-name': 'sdk.js' },
      url: `${ADMIN_ARTIFACT_PATH}?slug=hello&version=1.0.0`,
      socket: { remoteAddress: '127.0.0.1' },
    }
    const res = fakeResponse()
    await handleArtifactUpload(h.runtime, ADMIN, req as never, ADMIN_ARTIFACT_PATH, res as never, body)
    const payload = res.json() as { artifact: { version: string; sha256: string; size: number } }
    assert.equal(payload.artifact.version, '1.0.0')
    assert.equal(payload.artifact.sha256, createHash('sha256').update(body).digest('hex'))
    assert.equal(payload.artifact.size, body.byteLength)
    assert.deepEqual(h.runtime.artifactStore.readBytes(h.runtime.artifactStore.list('hello')[0]!), body)

    const tooBig = { ...req, url: `${ADMIN_ARTIFACT_PATH}?slug=hello&version=1.0.1`, headers: { 'x-file-name': 'sdk.js' } }
    const tooBigRes = fakeResponse()
    await assert.rejects(
      handleArtifactUpload(h.runtime, ADMIN, tooBig as never, ADMIN_ARTIFACT_PATH, tooBigRes as never, Buffer.alloc(2 * 1024 * 1024 + 1)),
      (error: unknown) => error instanceof ArtifactTooLargeError,
    )
  } finally {
    cleanup(h)
  }
})

test('clients 列表与启停', async () => {
  const h = makeHarness()
  try {
    h.runtime.clientRegistry.upsert({ clientId: 'acme', publicKey: 'pk', scope: ['stream'] })
    const listRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/clients', { action: 'list' }, listRes as never)
    assert.equal((listRes.json() as { items: unknown[] }).items.length, 1)

    const disableRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/clients', {
      action: 'setStatus', clientId: 'acme', status: 'disabled',
    }, disableRes as never)
    assert.equal((disableRes.json() as { client: { status: string } }).client.status, 'disabled')
  } finally {
    cleanup(h)
  }
})

test('审计尾部与用量查询；未知管理路由 404 且留痕', async () => {
  const h = makeHarness()
  try {
    h.runtime.auditLog.write({ actor: 'admin', action: 'test.op', result: 'ok' })
    const auditRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/audit', { limit: 5 }, auditRes as never)
    assert.equal((auditRes.json() as { items: Array<{ action: string }> }).items[0]?.action, 'test.op')

    h.runtime.quotaMeter.record('acme', 1, { calls: 2 })
    const quotaRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/quota', { clientId: 'acme' }, quotaRes as never)
    assert.equal((quotaRes.json() as { items: Array<{ calls: number }> }).items[0]?.calls, 2)

    const unknownRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/nope', {}, unknownRes as never)
    assert.equal(unknownRes.status, 404)
    assert.equal(h.runtime.auditLog.tail(1)[0]?.action, 'admin.unknown')
    assert.equal(h.runtime.auditLog.tail(1)[0]?.result, 'deny')
  } finally {
    cleanup(h)
  }
})

test('client.create：PEM 落库、scope 与公钥格式校验、审计留痕', async () => {
  const h = makeHarness()
  try {
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const res = fakeResponse()
    await handleAdminDispatch(
      h.runtime,
      ADMIN,
      '/bizbridge/api/v1/admin/clients',
      { action: 'create', clientId: 'acme', publicKey: pem, scope: ['stream', 'callback'], displayName: 'Acme', authorizeUrl: 'https://acme.example/authorize' },
      res as never,
    )
    assert.equal(res.status, 200)
    const client = res.json().client as Record<string, unknown>
    assert.equal(client.client_id, 'acme')
    assert.deepEqual(client.scope, ['stream', 'callback'])
    assert.equal(client.status, 'active')
    assert.equal(h.runtime.clientRegistry.get('acme')?.authorize_url, 'https://acme.example/authorize')

    const audit = h.runtime.auditLog.tail(10)
    assert.equal(audit.some((row) => row.action === 'client.create' && row.target === 'acme'), true)

    // update 走同一动作，审计记 client.update。
    const updated = fakeResponse()
    await handleAdminDispatch(
      h.runtime,
      ADMIN,
      '/bizbridge/api/v1/admin/clients',
      { action: 'update', clientId: 'acme', publicKey: pem, scope: ['stream'], note: 'rotated' },
      updated as never,
    )
    assert.equal(updated.status, 200)
    assert.deepEqual((updated.json().client as Record<string, unknown>).scope, ['stream'])
    assert.equal(h.runtime.auditLog.tail(10).some((row) => row.action === 'client.update'), true)

    // 非法 PEM 与非 RSA 公钥都要拒绝。
    await assert.rejects(
      async () =>
        await handleAdminDispatch(
          h.runtime,
          ADMIN,
          '/bizbridge/api/v1/admin/clients',
          { action: 'create', clientId: 'bad', publicKey: 'not-a-key', scope: ['stream'] },
          fakeResponse() as never,
        ),
      /not a valid PEM/,
    )
    const ed = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()
    await assert.rejects(
      async () =>
        await handleAdminDispatch(
          h.runtime,
          ADMIN,
          '/bizbridge/api/v1/admin/clients',
          { action: 'create', clientId: 'bad', publicKey: ed, scope: ['stream'] },
          fakeResponse() as never,
        ),
      /must be an RSA key/,
    )

    // 未知 scope 拒绝（逗号串形式也支持）。
    await assert.rejects(
      async () =>
        await handleAdminDispatch(
          h.runtime,
          ADMIN,
          '/bizbridge/api/v1/admin/clients',
          { action: 'create', clientId: 'bad', publicKey: pem, scope: 'stream,superuser' },
          fakeResponse() as never,
        ),
      /unknown scope "superuser"/,
    )

    const comma = fakeResponse()
    await handleAdminDispatch(
      h.runtime,
      ADMIN,
      '/bizbridge/api/v1/admin/clients',
      { action: 'create', clientId: 'comma', publicKey: pem, scope: 'stream,callback' },
      comma as never,
    )
    assert.deepEqual((comma.json().client as Record<string, unknown>).scope, ['stream', 'callback'])
  } finally {
    cleanup(h)
  }
})

test('client.create：模型锁定落库；admin scope 与残缺模型字段被拒绝', async () => {
  const h = makeHarness()
  try {
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const created = fakeResponse()
    await handleAdminDispatch(
      h.runtime,
      ADMIN,
      '/bizbridge/api/v1/admin/clients',
      {
        action: 'create',
        clientId: 'locked',
        publicKey: pem,
        scope: ['stream'],
        modelProvider: 'deepseek-official',
        modelName: 'deepseek-flash',
        reasoningEffort: 'high',
      },
      created as never,
    )
    assert.equal(created.status, 200)
    const client = created.json().client as Record<string, unknown>
    assert.equal(client.model_provider, 'deepseek-official')
    assert.equal(client.model_name, 'deepseek-flash')
    assert.equal(client.reasoning_effort, 'high')
    assert.equal(h.runtime.clientRegistry.get('locked')?.model_name, 'deepseek-flash')

    // 编辑时换模型，落库同步更新。
    const updated = fakeResponse()
    await handleAdminDispatch(
      h.runtime,
      ADMIN,
      '/bizbridge/api/v1/admin/clients',
      {
        action: 'update',
        clientId: 'locked',
        publicKey: pem,
        scope: ['stream'],
        modelProvider: 'deepseek-official',
        modelName: 'deepseek-reasoner',
        reasoningEffort: 'low',
      },
      updated as never,
    )
    assert.equal(h.runtime.clientRegistry.get('locked')?.model_name, 'deepseek-reasoner')
    assert.equal(h.runtime.clientRegistry.get('locked')?.reasoning_effort, 'low')

    // admin 权限归管理台，client 侧不得再分配。
    await assert.rejects(
      async () =>
        await handleAdminDispatch(
          h.runtime,
          ADMIN,
          '/bizbridge/api/v1/admin/clients',
          { action: 'create', clientId: 'ops', publicKey: pem, scope: ['stream', 'admin'], modelProvider: 'p', modelName: 'm' },
          fakeResponse() as never,
        ),
      /admin scope is managed by the admin console/,
    )

    // provider/model 必须成对给。
    await assert.rejects(
      async () =>
        await handleAdminDispatch(
          h.runtime,
          ADMIN,
          '/bizbridge/api/v1/admin/clients',
          { action: 'create', clientId: 'half', publicKey: pem, scope: ['stream'], modelProvider: 'deepseek-official' },
          fakeResponse() as never,
        ),
      /modelProvider and modelName must be provided together/,
    )
  } finally {
    cleanup(h)
  }
})

test('运行区路由：任务列表 / 统计 / 会话消息（无 sessionQuery 时报错）/ 未知动作', async () => {
  const h = makeHarness()
  try {
    const listRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/tasks', { action: 'list' }, listRes as never)
    assert.equal(listRes.status, 200)
    const listBody = listRes.json() as { total: number; tasks: unknown[] }
    assert.equal(listBody.total, 0)
    assert.deepEqual(listBody.tasks, [])

    const statsRes = fakeResponse()
    await handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/stats', {}, statsRes as never)
    assert.equal(statsRes.status, 200)
    const statsBody = statsRes.json() as { tasks: { stream: unknown }; queue: { queued: unknown } }
    assert.ok(statsBody.tasks.stream !== undefined)
    assert.equal(typeof statsBody.queue.queued, 'number')

    await assert.rejects(
      handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/session-msgs', { session_id: 'x' }, fakeResponse() as never),
      /sessionQuery service is not available/,
    )

    await assert.rejects(
      handleAdminDispatch(h.runtime, ADMIN, '/bizbridge/api/v1/admin/tasks', { action: 'nope' }, fakeResponse() as never),
      /unknown task action "nope"/,
    )
  } finally {
    cleanup(h)
  }
})
