/**
 * panel 状态快照 —— 跨包契约的锚点。
 *
 * P1 恒为 `unmanaged`：panel 只做「察觉 + 只读报告」，没有任何可显示的
 * 托管动作。P3 起**只允许加字段、只允许扩 state 枚举**：`schema: 1` 的
 * 读者必须对未知字段无感（新增字段不得改变既有字段的语义）。
 *
 * 本文件只读宿主上下文、`process` 与 CLI 的 `package.json`（读清单取版本），
 * 不建目录、不开 DB、不起进程（C6）。探测与托管动作在 `control.ts`，
 * 二者拼装由 `routes.ts` 完成（单向依赖）。
 */

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** 结构版本。只增不改：加字段不改它，改字段语义才升它。 */
export const PANEL_STATUS_SCHEMA = 1

/**
 * 服务态。
 * - `unmanaged`：不可托管（非便携包形态，或托管所需的基础设施缺失）
 * - `managed-startable`：可托管，当前未运行（P3 起由 `managed-stopped` 承载，保留别名位）
 * - `managed-stopped`：可托管，已确认停止
 * - `managed-running`：运行中且健康
 * - `orphan`：描述符残留但进程已死（被强杀），可清理后重启
 * - `conflicting`：描述符在、进程在，但健康探针不应答（启动中 / 端口被占）
 */
export type PanelServiceState =
  | 'unmanaged'
  | 'managed-startable'
  | 'managed-running'
  | 'managed-stopped'
  | 'orphan'
  | 'conflicting'

/** 宿主自身的事实（诊断用，页面「环境」区块展示）。 */
export interface PanelHostInfo {
  /** 宿主 profile 名；非 dsh 启动（单测/被嵌入）时为 null。 */
  profile: string | null
  /** 宿主 dsh 版本；取不到可靠来源时为 null。 */
  dshVersion: string | null
  nodeVersion: string
  platform: string
  /** 宿主是否提供 webStartup（Web GUI 组合）；desktop/headless 下可能为 false。 */
  hasWebStartup: boolean
}

/** 托管环境是否可用（便携包形态才可拉起 bizbridge profile）。 */
export interface PanelHostingInfo {
  available: boolean
  /** 不可用原因短码：`no-cli` / `no-bundle` / `no-package`；可用时为 null。 */
  reason: string | null
  /** 不可用时的用户提示（不是错误堆栈）。 */
  hint: string | null
}

/** runtime 运行态；未运行时为 null。 */
export interface PanelRuntimeInfo {
  pid: number
  port: number
  startedAt: string
  origin: string
  /** 进程已经跑了多久（ms）；health 探针给出时才有。 */
  uptimeMs: number | null
  /** health 探针是否应答 ok。 */
  healthy: boolean
  /** runtime 侧自报的插件版本。 */
  version: string
}

/** GET /bizbridge/panel/status 的响应体。 */
export interface PanelStatus {
  schema: number
  state: PanelServiceState
  /** 面向人的短码，不是错误堆栈。 */
  reason: string
  serviceProfile: string
  /** 当前可执行动作：start / stop / cleanup / logs；空数组时页面不出现按钮。 */
  actions: string[]
  runtime: PanelRuntimeInfo | null
  hosting: PanelHostingInfo
  host: PanelHostInfo
  /**
   * 服务日志尾部（P3）。只读快照，最多几十行；`actions` 不含 `logs` 时为空数组。
   * 读者必须按「可能为空」处理 —— 服务从未运行、日志目录不存在都返回空。
   */
  logTail: string[]
}

/** 版本缓存：`undefined` = 还没算过，`null` = 算过但取不到。 */
let cachedDshVersion: string | null | undefined

/**
 * 读正在运行的 dsh 版本。
 *
 * 宿主没有把版本暴露到 context 里（`ProfileContext` 只有 name/dir/patchPath/...），
 * `process.env.DSH_VERSION` 也不存在。可靠来源是 CLI 入口的包清单：
 * `process.argv[1]` = `<...>/@deepseek-ai/dsh/lib/bin.js`，从它所在目录向上找
 * `@deepseek-ai/dsh/package.json` 的 `version`。便携包与 npm 全局安装都成立。
 *
 * 只读、只算一次；任何异常返回 null（页面显示「未知」而不是报错）。
 */
export function resolveDshVersion(): string | null {
  if (cachedDshVersion !== undefined) return cachedDshVersion
  const envVersion = process.env.DSH_VERSION
  if (typeof envVersion === 'string' && envVersion !== '') {
    cachedDshVersion = envVersion
    return cachedDshVersion
  }
  cachedDshVersion = null
  const argv1 = process.argv[1]
  if (typeof argv1 !== 'string' || argv1 === '') return cachedDshVersion
  let dir = dirname(resolve(argv1))
  for (let depth = 0; depth < 6; depth += 1) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        name?: unknown
        version?: unknown
      }
      if (manifest.name === '@deepseek-ai/dsh'
        && typeof manifest.version === 'string'
        && manifest.version !== '') {
        cachedDshVersion = manifest.version
        return cachedDshVersion
      }
    } catch {
      // 这一层没有 package.json（或不可读）：继续往上找
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return cachedDshVersion
}

/** 只读宿主信息；任何分支都不产生副作用。 */
export function readHostInfo(ctx: { get: (name: string) => unknown }): PanelHostInfo {
  const profileContext = ctx.get('profileContext') as { name?: unknown } | undefined
  const profile = typeof profileContext?.name === 'string' && profileContext.name !== ''
    ? profileContext.name
    : null
  return {
    profile,
    dshVersion: resolveDshVersion(),
    nodeVersion: process.version,
    platform: process.platform,
    hasWebStartup: ctx.get('webStartup') !== undefined,
  }
}

/** 由 `control.buildRuntimeView()` 提供的动态部分（避免 status ↔ control 循环依赖）。 */
export interface PanelRuntimeViewInput {
  state: PanelServiceState
  reason: string
  actions: string[]
  runtime: PanelRuntimeInfo | null
  hosting: PanelHostingInfo
  /** 日志尾部；探测时未包含日志则为空数组。 */
  logTail?: string[]
}

/** 把静态宿主事实与动态运行态拼成完整快照。 */
export function composePanelStatus(
  ctx: { get: (name: string) => unknown },
  serviceProfile: string,
  view: PanelRuntimeViewInput,
): PanelStatus {
  return {
    schema: PANEL_STATUS_SCHEMA,
    state: view.state,
    reason: view.reason,
    serviceProfile,
    actions: view.actions,
    runtime: view.runtime,
    hosting: view.hosting,
    host: readHostInfo(ctx),
    logTail: view.logTail ?? [],
  }
}
