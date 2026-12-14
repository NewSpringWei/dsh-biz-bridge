/**
 * dsh-biz-bridge 的 **panel 角色** 入口（GUI 宿主里的轻半边）。
 *
 * 一个包两种角色（规划 v0.3 §5 P1 / exec-01 C1）：
 * - panel（本文件，裸包名 = `.` 出口）：装进 web/desktop 的 GUI profile，
 *   注册只读状态路由与 P3 的启停路由，**不建目录、不开 DB、自己不起桥服务进程**
 *   （P3 起它会按用户点击去 spawn 独立的 bizbridge profile 子进程，但宿主这一侧
 *   仍然不建 DB、不写业务数据）。
 * - runtime（`./runtime` 出口 = src/index.ts）：装进独立的 bizbridge profile，
 *   承载完整的桥接服务（SQLite 队列、/bizbridge 前缀、调度器）。
 *
 * 激活条件不在 patch 里做 `!!js` 求值：loader 求值 disabled 表达式时服务尚未
 * ACTIVE，会把行判成 disabled 而永不加载（实测在 0.2.1-rc.3 上表现为
 * `warning: 1 entry did not activate` + `failed to import`）。这里改为
 * `inject = []` + `ctx.inject(['webServer'], ...)`：没有 webServer 的 profile
 * （bizbridge / headless）里回调永不触发，panel 保持零副作用（C6）。
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { PanelConfig as PanelConfigSchema, resolvePanelConfig, type PanelConfig } from './panel/config.ts'
import {
  createPanelHandler,
  PANEL_CONFIG_PATH,
  PANEL_HOST_PATH,
  PANEL_INSTANCES_PATH,
  PANEL_OPEN_LOGS_PATH,
  PANEL_START_PATH,
  PANEL_STATUS_PATH,
  PANEL_STOP_PATH,
} from './panel/routes.ts'
import type {
  PanelSessionPersistenceLike,
  PanelWorkspaceRegistryLike,
  PanelWorkspaceServices,
} from './panel/workspaces.ts'
import {
  createWorkspacesHandler,
  PANEL_WORKSPACES_ARCHIVE_PATH,
  PANEL_WORKSPACES_PATH,
  PANEL_WORKSPACES_SYNC_PATH,
} from './panel/workspaces.ts'
import { PANEL_ROUTE_AUTH } from './panel/route-guard.ts'

/** 插件名（诊断用；patch 行 id 是 `bizbridge-panel`）。 */
export const name = 'bizbridge-panel'

/** 不声明 required 服务：缺失时不应该让整行 PENDING，而是回调永不触发。 */
export const inject: string[] = []

/** 配置 schema（缺省化由 schemastery 完成）。 */
export const Config = PanelConfigSchema

export function apply(ctx: Context, rawConfig: PanelConfig): void {
  const config = resolvePanelConfig(rawConfig)
  const handler = createPanelHandler(ctx, config.serviceProfile)
  // 只有注册了 Web 服务的 profile（web / desktop）里 webServer 才会就绪。
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: PANEL_STATUS_PATH, handler, auth: PANEL_ROUTE_AUTH }),
      'bizbridge-panel: status route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: PANEL_HOST_PATH, handler, auth: PANEL_ROUTE_AUTH }),
      'bizbridge-panel: host route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: PANEL_INSTANCES_PATH, handler, auth: PANEL_ROUTE_AUTH }),
      'bizbridge-panel: instances route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: PANEL_CONFIG_PATH, handler, auth: PANEL_ROUTE_AUTH }),
      'bizbridge-panel: config route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: PANEL_START_PATH, handler, auth: PANEL_ROUTE_AUTH }),
      'bizbridge-panel: start route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: PANEL_STOP_PATH, handler, auth: PANEL_ROUTE_AUTH }),
      'bizbridge-panel: stop route',
    )
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: PANEL_OPEN_LOGS_PATH, handler, auth: PANEL_ROUTE_AUTH }),
      'bizbridge-panel: open-logs route',
    )

    // 会话工作区：两个宿主服务都就绪才注册。缺服务时保持 404（面板其余
    // 功能不受影响），而不是把整行插件卡进 PENDING。
    webCtx.inject(['workspaceRegistry', 'sessionPersistence'], (workspaceCtx) => {
      const services: PanelWorkspaceServices = {
        registry: (workspaceCtx as unknown as { workspaceRegistry: PanelWorkspaceRegistryLike }).workspaceRegistry,
        persistence: (workspaceCtx as unknown as { sessionPersistence: PanelSessionPersistenceLike }).sessionPersistence,
      }
      const workspacesHandler = createWorkspacesHandler(services)
      const routes = [
        [PANEL_WORKSPACES_PATH, 'workspaces route'],
        [PANEL_WORKSPACES_SYNC_PATH, 'workspaces sync route'],
        [PANEL_WORKSPACES_ARCHIVE_PATH, 'workspaces archive route'],
      ] as const
      for (const [path, label] of routes) {
        webCtx.effect(
          () => webCtx.webServer.register({ kind: 'exact', path, handler: workspacesHandler, auth: PANEL_ROUTE_AUTH }),
          'bizbridge-panel: ' + label,
        )
      }
    })
  })
}
