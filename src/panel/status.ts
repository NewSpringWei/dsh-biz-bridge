/**
 * panel 状态快照 —— 跨包契约的锚点。
 *
 * P1 恒为 `unmanaged`：panel 只做「察觉 + 只读报告」，没有任何可显示的
 * 托管动作。P3 起**只允许加字段、只允许扩 state 枚举**：`schema: 1` 的
 * 读者必须对未知字段无感（新增字段不得改变既有字段的语义）。
 *
 * 本文件只读宿主上下文与 `process`，不碰文件系统、不建目录、不开 DB（C6）。
 */

/** 结构版本。只增不改：加字段不改它，改字段语义才升它。 */
export const PANEL_STATUS_SCHEMA = 1

/** P1 唯一取值。P3 追加：managed-startable / managed-running / managed-stopped / orphan / conflicting。 */
export type PanelServiceState = 'unmanaged'

/** 宿主自身的事实（诊断用，页面「环境」区块展示）。 */
export interface PanelHostInfo {
  /** 宿主 profile 名；非 dsh 启动（单测/被嵌入）时为 null。 */
  profile: string | null
  /** 宿主 dsh 版本；P1 暂无可靠运行时来源，取不到时为 null（P3 补来源）。 */
  dshVersion: string | null
  nodeVersion: string
  platform: string
  /** 宿主是否提供 webStartup（Web GUI 组合）；desktop/headless 下可能为 false。 */
  hasWebStartup: boolean
}

/** P3 写入的 runtime 运行态；P1 恒 null。 */
export interface PanelRuntimeInfo {
  pid: number
  port: number
  startedAt: string
  origin: string
}

/** GET /bizbridge/panel/status 的响应体。 */
export interface PanelStatus {
  schema: number
  state: PanelServiceState
  /** 面向人的短码，不是错误堆栈。 */
  reason: string
  serviceProfile: string
  /** P1 空数组 → 页面上不出现任何按钮；P3 填 start/stop/adopt 等动作名。 */
  actions: string[]
  runtime: PanelRuntimeInfo | null
  host: PanelHostInfo
}

/** 只读宿主信息；任何分支都不产生副作用。 */
export function readHostInfo(ctx: { get: (name: string) => unknown }): PanelHostInfo {
  const profileContext = ctx.get('profileContext') as { name?: unknown } | undefined
  const profile = typeof profileContext?.name === 'string' && profileContext.name !== ''
    ? profileContext.name
    : null
  const envVersion = process.env.DSH_VERSION
  return {
    profile,
    dshVersion: typeof envVersion === 'string' && envVersion !== '' ? envVersion : null,
    nodeVersion: process.version,
    platform: process.platform,
    hasWebStartup: ctx.get('webStartup') !== undefined,
  }
}

/** P1 的快照构造：恒 unmanaged + 空动作 + 空运行态。 */
export function buildPanelStatus(
  ctx: { get: (name: string) => unknown },
  serviceProfile: string,
): PanelStatus {
  return {
    schema: PANEL_STATUS_SCHEMA,
    state: 'unmanaged',
    reason: 'p1-scope',
    serviceProfile,
    actions: [],
    runtime: null,
    host: readHostInfo(ctx),
  }
}
