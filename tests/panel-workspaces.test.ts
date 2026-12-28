/**
 * 面板会话工作区（workspaces.ts 的纯逻辑与两个写操作）。
 *
 * mock 只提供结构子集：registry（list/create/archiveSession/environments）与
 * sessionPersistence（list）；attachSession 挂在 workspace 对象上。
 *
 * DSH 0.4.0 起 Workspace 不再有 path，主目录由 defaultEnvironmentId 对应
 * 环境的 mainDirectory() 给出；这里按同样的形态构造 mock。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  archiveUngroupedBridgeSessions,
  buildWorkspacesView,
  clientIdOf,
  listBridgeSessions,
  resolveBridgeWorkspaceRoot,
  syncBridgeWorkspaces,
  type PanelWorkspaceLike,
  type PanelWorkspaceServices,
} from '../src/panel/workspaces.ts'

process.env.DSH_HOME = join(tmpdir(), 'dsh-workspaces-test')

function root(): string {
  return resolveBridgeWorkspaceRoot()
}

const envDirs = new Map<string, string>()

function environments(): PanelWorkspaceServices['registry']['environments'] {
  return {
    mainDirectory(id: string): string {
      const dir = envDirs.get(id)
      if (dir === undefined) throw new Error('unknown environment: ' + id)
      return dir
    },
  }
}

function workspaceAt(path: string, id: string, sessionIds: string[] = []): PanelWorkspaceLike & { sessionIds: string[] } {
  const envId = 'env:' + id
  envDirs.set(envId, path)
  return {
    id,
    defaultEnvironmentId: envId,
    title: 'ws ' + id,
    sessionIds,
    attachSession(sessionId: string) {
      if (!sessionIds.includes(sessionId)) sessionIds.push(sessionId)
    },
  }
}

function sessionsOf(entries: Array<[string, string]>): PanelWorkspaceServices['persistence'] {
  return {
    list: async () => entries.map(([id, cwd]) => ({ header: { id, cwd } })),
  }
}

test('clientIdOf：根下取第一段，根外与根本身为 null', () => {
  const base = root()
  assert.equal(clientIdOf(join(base, 'hc-travel'), base), 'hc-travel')
  assert.equal(clientIdOf(join(base, 'hc-travel', 'nested'), base), 'hc-travel')
  assert.equal(clientIdOf(base, base), null)
  assert.equal(clientIdOf(join(tmpdir(), 'elsewhere', 'x'), base), null)
})

test('listBridgeSessions：只收桥接根下的会话，跳过无 cwd / 根外', async () => {
  const base = root()
  const persistence = sessionsOf([
    ['demo-client:stream:a', join(base, 'demo-client')],
    ['hc-travel:cb:b', join(base, 'hc-travel', 'nested')],
    ['outside', join(tmpdir(), 'elsewhere')],
    ['nocwd', ''],
  ])
  const sessions = await listBridgeSessions(persistence, base)
  assert.deepEqual(sessions.map(session => [session.id, session.clientId]), [
    ['demo-client:stream:a', 'demo-client'],
    ['hc-travel:cb:b', 'hc-travel'],
  ])
})

test('buildWorkspacesView：统计 grouped/ungrouped，只列桥接根下的项目', async () => {
  const base = root()
  const demo = workspaceAt(join(base, 'demo-client'), 'w-demo', ['demo-client:stream:a'])
  const outside = workspaceAt(join(tmpdir(), 'user-project'), 'w-user')
  const services: PanelWorkspaceServices = {
    registry: {
      environments: environments(),
      list: () => [demo, outside],
      create: () => { throw new Error('unused') },
      archiveSession: () => {},
    },
    persistence: sessionsOf([
      ['demo-client:stream:a', join(base, 'demo-client')],
      ['hc-travel:stream:b', join(base, 'hc-travel')],
    ]),
  }
  const view = await buildWorkspacesView(services)
  assert.equal(view.available, true)
  assert.deepEqual(view.sessions, { total: 2, grouped: 1, ungrouped: 1 })
  assert.equal(view.workspaces.length, 1)
  assert.equal(view.workspaces[0].id, 'w-demo')
  assert.equal(view.workspaces[0].bridgeSessionCount, 1)
  assert.equal(view.workspaces[0].sessionCount, 1)
})

test('buildWorkspacesView：缺服务回 available:false', async () => {
  const view = await buildWorkspacesView(null)
  assert.equal(view.available, false)
  assert.equal(view.reason, 'no-service')
  assert.equal(view.root, null)
})

test('syncBridgeWorkspaces：已有项目只 attach 缺的会话，新 client 建项目且幂等', async () => {
  const base = root()
  const demo = workspaceAt(join(base, 'demo-client'), 'w-demo', ['demo-client:stream:b'])
  const all: PanelWorkspaceLike[] = [demo]
  const created: Array<{ path: string; title?: string }> = []
  const services: PanelWorkspaceServices = {
    registry: {
      environments: environments(),
      list: () => all,
      create: (path, title) => {
        const workspace = workspaceAt(path, 'w-new-' + created.length)
        created.push({ path, title })
        all.push(workspace)
        return workspace
      },
      archiveSession: () => {},
    },
    persistence: sessionsOf([
      ['demo-client:stream:a', join(base, 'demo-client')],
      ['demo-client:stream:b', join(base, 'demo-client')],
      ['hc-travel:stream:c', join(base, 'hc-travel')],
    ]),
  }
  const result = await syncBridgeWorkspaces(services)
  assert.deepEqual(result.created, ['hc-travel'])
  assert.equal(result.attached, 2)
  assert.deepEqual([...demo.sessionIds].sort(), ['demo-client:stream:a', 'demo-client:stream:b'])
  assert.equal(created[0].path, join(base, 'hc-travel'))
  assert.equal(created[0].title, '业务桥接 · hc-travel')
  const again = await syncBridgeWorkspaces(services)
  assert.equal(again.attached, 0)
  assert.deepEqual(again.created, [])
})

test('archiveUngroupedBridgeSessions：归档未归组，活跃会话跳过', async () => {
  const base = root()
  const demo = workspaceAt(join(base, 'demo-client'), 'w-demo', ['demo-client:stream:a'])
  const archived: string[] = []
  const services: PanelWorkspaceServices = {
    registry: {
      environments: environments(),
      list: () => [demo],
      create: () => { throw new Error('unused') },
      archiveSession: async (sessionId: string) => {
        if (sessionId === 'hc-travel:stream:active') {
          const error = new Error('active session cannot be archived')
          error.name = 'WorkspaceActiveSessionError'
          throw error
        }
        archived.push(sessionId)
      },
    },
    persistence: sessionsOf([
      ['demo-client:stream:a', join(base, 'demo-client')],
      ['hc-travel:stream:active', join(base, 'hc-travel')],
      ['hc-travel:stream:idle', join(base, 'hc-travel')],
    ]),
  }
  const result = await archiveUngroupedBridgeSessions(services)
  assert.deepEqual(archived, ['hc-travel:stream:idle'])
  assert.equal(result.archived, 1)
  assert.equal(result.skippedActive, 1)
  assert.deepEqual(result.failed, [])
})
