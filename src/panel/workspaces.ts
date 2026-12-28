/**
 * 面板「会话工作区」：把桥接发起的会话归组到 GUI 的项目（workspace）。
 *
 * 背景：桥接为每个业务客户端建的会话，cwd 是
 * <DSH_HOME>/dsh-biz-bridge-home/runtime/workspace/<clientId>。GUI 侧栏按
 * workspaceRegistry 的项目分组；没登记过的 cwd 全落「未分组」，测试一多
 * 就没法翻。这里在 web profile 内借用宿主两个服务做两件事：
 *
 * - sync：按 clientId 建项目（create 幂等）并把已有会话 attach 进去；
 * - archive：把仍然散落的桥接会话归档，不再堆在「未分组」。
 *
 * 只声明用到的结构化子集，不 import @deepseek-ai/dsh-workspace 的类型：
 * 本包没有该 peer 依赖，面板在缺服务的 profile 里要安静地回 available:false。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join, relative, resolve, sep } from 'node:path'
import { clientWorkspaceDir } from '../config/config.ts'
import { sendError, writeJson } from '../http/http-util.ts'
import { guardPanelRequest } from './route-guard.ts'
import { resolveDshHome } from '../service/descriptor.ts'

export const PANEL_WORKSPACES_PATH = '/bizbridge/panel/workspaces'
export const PANEL_WORKSPACES_SYNC_PATH = '/bizbridge/panel/workspaces/sync'
export const PANEL_WORKSPACES_ARCHIVE_PATH = '/bizbridge/panel/workspaces/archive'

/** 桥接 runtime 的目录布局（与 cordis.patch.yml 的 runtime.path 一致）。 */
const BRIDGE_RUNTIME_SEGMENTS = ['dsh-biz-bridge-home', 'runtime', 'workspace'] as const

/**
 * 桥接会话工作区根：<DSH_HOME>/dsh-biz-bridge-home/runtime/workspace。
 *
 * 不做 fs 探测：目录不存在时本来也没有会话可归组，create 失败会进 failed。
 */
export function resolveBridgeWorkspaceRoot(): string {
  return resolve(join(resolveDshHome(), ...BRIDGE_RUNTIME_SEGMENTS))
}

/* ------------------------------------------------------------------ */
/* 宿主服务的结构化子集（不 import dsh-workspace / dsh-session 类型） */
/* ------------------------------------------------------------------ */

export interface PanelWorkspaceLike {
  readonly id: string
  /**
   * DSH 0.4.0 起 Workspace 不再记录 `path`；主目录挂在默认环境上，
   * 通过 registry.environments.mainDirectory(id) 解析。
   */
  readonly defaultEnvironmentId: string
  readonly title: string
  readonly sessionIds: readonly string[]
  attachSession(sessionId: string): void | Promise<void>
}

/** 工作区环境的最小结构面（真实实现：ctx.workspaceRegistry.environments）。 */
export interface PanelWorkspaceEnvironmentsLike {
  mainDirectory(id: string): string
}

export interface PanelWorkspaceRegistryLike {
  readonly environments: PanelWorkspaceEnvironmentsLike
  list(): readonly PanelWorkspaceLike[] | Promise<readonly PanelWorkspaceLike[]>
  create(path: string, title?: string): PanelWorkspaceLike | Promise<PanelWorkspaceLike>
  archiveSession(sessionId: string, options?: { stopActivity?: boolean }): void | Promise<void>
}

export interface PanelSessionSnapshotLike {
  readonly header: { readonly id: string; readonly cwd?: string | null }
}

export interface PanelSessionPersistenceLike {
  list(): Promise<readonly PanelSessionSnapshotLike[]>
}

export interface PanelWorkspaceServices {
  readonly registry: PanelWorkspaceRegistryLike
  readonly persistence: PanelSessionPersistenceLike
}

/* ------------------------------------------------------------------ */
/* 路径与会话枚举                                                      */
/* ------------------------------------------------------------------ */

const CASE_INSENSITIVE = process.platform === 'win32'

/** 工作区默认环境的主目录（0.4.0 起取代已移除的 Workspace.path）。 */
function workspacePath(registry: PanelWorkspaceRegistryLike, workspace: PanelWorkspaceLike): string {
  return registry.environments.mainDirectory(workspace.defaultEnvironmentId)
}

/** 归一化：绝对路径 + 去掉尾分隔符 + （Windows）小写。 */
function normalizePath(value: string): string {
  let next = resolve(value)
  if (next.length > 1 && (next.endsWith(sep) || next.endsWith('/'))) next = next.slice(0, -1)
  return CASE_INSENSITIVE ? next.toLowerCase() : next
}

/** cwd 是否落在 root 之下的某个子目录（root 本身不算）。 */
function isUnderRoot(cwd: string, root: string): boolean {
  const child = normalizePath(cwd)
  const parent = normalizePath(root)
  return child !== parent && child.startsWith(parent + sep)
}

/**
 * 从会话 cwd 推出业务 clientId（相对 root 的第一段），保留原始大小写。
 * Windows 上 path.relative 大小写敏感；不一致时用规范化路径回退段数。
 */
export function clientIdOf(cwd: string, root: string): string | null {
  if (!isUnderRoot(cwd, root)) return null
  const raw = relative(root, cwd)
  if (raw !== '' && raw !== '..' && !raw.startsWith('..' + sep) && !raw.startsWith('../')) {
    return firstSegment(raw)
  }
  const normalized = relative(normalizePath(root), normalizePath(cwd))
  if (normalized === '' || normalized === '..' || normalized.startsWith('..' + sep) || normalized.startsWith('../')) {
    return null
  }
  const parts = normalized.split(/[\\/]/).filter(part => part !== '')
  const cwdParts = cwd.split(/[\\/]/).filter(part => part !== '')
  if (parts.length === 0 || cwdParts.length < parts.length) return null
  const index = cwdParts.length - parts.length
  return cwdParts[index] ?? null
}

function firstSegment(value: string): string | null {
  const segment = value.split(/[\\/]/)[0]
  return segment !== undefined && segment !== '' ? segment : null
}

export interface BridgeSessionInfo {
  readonly id: string
  readonly clientId: string
  readonly cwd: string
}

/** 枚举 cwd 在桥接工作区根下的会话（只取 header.id / header.cwd）。 */
export async function listBridgeSessions(
  persistence: PanelSessionPersistenceLike,
  root: string,
): Promise<BridgeSessionInfo[]> {
  const snapshots = await persistence.list()
  const sessions: BridgeSessionInfo[] = []
  for (const snapshot of snapshots) {
    const id = snapshot?.header?.id
    const cwd = snapshot?.header?.cwd
    if (typeof id !== 'string' || typeof cwd !== 'string' || cwd === '') continue
    const clientId = clientIdOf(cwd, root)
    if (clientId === null) continue
    sessions.push({ id, clientId, cwd })
  }
  return sessions
}

function collectGroupedIds(workspaces: readonly PanelWorkspaceLike[]): Set<string> {
  const grouped = new Set<string>()
  for (const workspace of workspaces) {
    for (const id of workspace.sessionIds) grouped.add(id)
  }
  return grouped
}

/* ------------------------------------------------------------------ */
/* 只读视图                                                            */
/* ------------------------------------------------------------------ */

export interface BridgeWorkspaceView {
  schema: 1
  available: boolean
  reason: string | null
  root: string | null
  sessions: { total: number; grouped: number; ungrouped: number }
  workspaces: Array<{
    id: string
    title: string
    path: string
    sessionCount: number
    bridgeSessionCount: number
  }>
}

function emptyView(reason: string): BridgeWorkspaceView {
  return {
    schema: 1,
    available: false,
    reason,
    root: null,
    sessions: { total: 0, grouped: 0, ungrouped: 0 },
    workspaces: [],
  }
}

export async function buildWorkspacesView(
  services: PanelWorkspaceServices | null,
): Promise<BridgeWorkspaceView> {
  if (services === null) return emptyView('no-service')
  const root = resolveBridgeWorkspaceRoot()
  const workspaces = await services.registry.list()
  const sessions = await listBridgeSessions(services.persistence, root)
  const bridgeIds = new Set(sessions.map(session => session.id))
  const groupedIds = collectGroupedIds(workspaces)
  const rows = workspaces
    .map(workspace => ({ workspace, path: workspacePath(services.registry, workspace) }))
    .filter(({ path }) => isUnderRoot(path, root))
    .map(({ workspace, path }) => ({
      id: workspace.id,
      title: workspace.title,
      path,
      sessionCount: workspace.sessionIds.length,
      bridgeSessionCount: workspace.sessionIds.filter(id => bridgeIds.has(id)).length,
    }))
    .sort((a, b) => a.path.localeCompare(b.path))
  const grouped = sessions.filter(session => groupedIds.has(session.id)).length
  return {
    schema: 1,
    available: true,
    reason: null,
    root,
    sessions: { total: sessions.length, grouped, ungrouped: sessions.length - grouped },
    workspaces: rows,
  }
}

/* ------------------------------------------------------------------ */
/* 写操作：串行化，避免连点把同一会话 attach 两次                      */
/* ------------------------------------------------------------------ */

let serial: Promise<void> = Promise.resolve()

function serialized<T>(task: () => Promise<T>): Promise<T> {
  const next = serial.then(task, task)
  serial = next.then(() => undefined, () => undefined)
  return next
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface WorkspacesSyncResult {
  ok: boolean
  root: string
  sessions: number
  created: string[]
  attached: number
  failed: Array<{ sessionId?: string; clientId?: string; message: string }>
}

async function doSync(services: PanelWorkspaceServices): Promise<WorkspacesSyncResult> {
  const root = resolveBridgeWorkspaceRoot()
  const sessions = await listBridgeSessions(services.persistence, root)
  const byClient = new Map<string, BridgeSessionInfo[]>()
  for (const session of sessions) {
    const group = byClient.get(session.clientId)
    if (group === undefined) byClient.set(session.clientId, [session])
    else group.push(session)
  }
  const workspaces = await services.registry.list()
  const byPath = new Map<string, PanelWorkspaceLike>()
  for (const workspace of workspaces) byPath.set(normalizePath(workspacePath(services.registry, workspace)), workspace)
  const created: string[] = []
  const failed: WorkspacesSyncResult['failed'] = []
  let attached = 0
  for (const clientId of [...byClient.keys()].sort()) {
    const group = byClient.get(clientId) ?? []
    const path = clientWorkspaceDir(root, clientId)
    let workspace = byPath.get(normalizePath(path))
    if (workspace === undefined) {
      try {
        workspace = await services.registry.create(path, '业务桥接 · ' + clientId)
        byPath.set(normalizePath(path), workspace)
        created.push(clientId)
      } catch (error) {
        failed.push({ clientId, message: messageOf(error) })
        continue
      }
    }
    const known = new Set(workspace.sessionIds)
    for (const session of group) {
      if (known.has(session.id)) continue
      try {
        await workspace.attachSession(session.id)
        known.add(session.id)
        attached += 1
      } catch (error) {
        failed.push({ sessionId: session.id, clientId, message: messageOf(error) })
      }
    }
  }
  return { ok: failed.length === 0, root, sessions: sessions.length, created, attached, failed }
}

export function syncBridgeWorkspaces(services: PanelWorkspaceServices): Promise<WorkspacesSyncResult> {
  return serialized(() => doSync(services))
}

export interface WorkspacesArchiveResult {
  ok: boolean
  root: string
  archived: number
  skippedActive: number
  failed: Array<{ sessionId: string; message: string }>
}

/** 活跃会话归档会抛 WorkspaceActiveSessionError（不 stopActivity，避免踢掉正在跑的任务）。 */
function isActiveSessionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const name = (error as { name?: unknown }).name
  if (name === 'WorkspaceActiveSessionError') return true
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && /\bactive\b/i.test(message)
}

async function doArchive(services: PanelWorkspaceServices): Promise<WorkspacesArchiveResult> {
  const root = resolveBridgeWorkspaceRoot()
  const sessions = await listBridgeSessions(services.persistence, root)
  const groupedIds = collectGroupedIds(await services.registry.list())
  const candidates = sessions.filter(session => !groupedIds.has(session.id))
  let archived = 0
  let skippedActive = 0
  const failed: WorkspacesArchiveResult['failed'] = []
  for (const session of candidates) {
    try {
      await services.registry.archiveSession(session.id)
      archived += 1
    } catch (error) {
      if (isActiveSessionError(error)) skippedActive += 1
      else failed.push({ sessionId: session.id, message: messageOf(error) })
    }
  }
  return { ok: failed.length === 0, root, archived, skippedActive, failed }
}

export function archiveUngroupedBridgeSessions(
  services: PanelWorkspaceServices,
): Promise<WorkspacesArchiveResult> {
  return serialized(() => doArchive(services))
}

/* ------------------------------------------------------------------ */
/* HTTP 分发                                                           */
/* ------------------------------------------------------------------ */

function methodNotAllowed(res: ServerResponse, allow: string): void {
  if (res.writableEnded || res.headersSent) return
  res.setHeader('allow', allow)
  writeJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'use ' + allow, details: {} } })
}

function serviceUnavailable(res: ServerResponse): void {
  writeJson(res, 503, {
    error: {
      code: 'PANEL_SERVICE_UNAVAILABLE',
      message: 'workspaceRegistry / sessionPersistence are not available in this profile',
      details: {},
    },
  })
}

/**
 * 三条 exact 路由共用同一个 handler：GET /workspaces 视图，
 * POST /workspaces/sync 归组，POST /workspaces/archive 归档未归组。
 */
export function createWorkspacesHandler(
  services: PanelWorkspaceServices | null,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    try {
      // 0.3.0 下 3 条 workspaces 路由声明 anonymous，来源校验与 panel 路由一致。
      if (!guardPanelRequest(req, res)) return
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
      const method = (req.method ?? 'GET').toUpperCase()
      if (pathname === PANEL_WORKSPACES_PATH) {
        if (method !== 'GET' && method !== 'HEAD') {
          methodNotAllowed(res, 'GET')
          return
        }
        writeJson(res, 200, { ok: true, view: await buildWorkspacesView(services) })
        return
      }
      if (pathname === PANEL_WORKSPACES_SYNC_PATH) {
        if (method !== 'POST') {
          methodNotAllowed(res, 'POST')
          return
        }
        if (services === null) {
          serviceUnavailable(res)
          return
        }
        writeJson(res, 200, { ok: true, result: await syncBridgeWorkspaces(services) })
        return
      }
      if (pathname === PANEL_WORKSPACES_ARCHIVE_PATH) {
        if (method !== 'POST') {
          methodNotAllowed(res, 'POST')
          return
        }
        if (services === null) {
          serviceUnavailable(res)
          return
        }
        writeJson(res, 200, { ok: true, result: await archiveUngroupedBridgeSessions(services) })
        return
      }
      writeJson(res, 404, { error: { code: 'NOT_FOUND', message: 'unknown workspaces route', details: {} } })
    } catch (error) {
      sendError(res, error)
    }
  }
}
