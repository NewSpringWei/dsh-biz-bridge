/**
 * panel 状态快照 —— 跨包契约的锚点。
 *
 * P1 恒为 `unmanaged`：panel 只做「察觉 + 只读报告」，没有任何可显示的
 * 托管动作。P3 起**只允许加字段、只允许扩 state 枚举**：`schema: 1` 的
 * 读者必须对未知字段无感（新增字段不得改变既有字段的语义）。
 *
 * 本文件只读宿主上下文、`process` 与宿主包清单（读清单取版本），
 * 不建目录、不开 DB、不起进程（C6）。探测与托管动作在 `control.ts`，
 * 二者拼装由 `routes.ts` 完成（单向依赖）。
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

/** 结构版本。只增不改：加字段不改它，改字段语义才升它。 */
export const PANEL_STATUS_SCHEMA = 1

/** dsh 版本的解析来源：诊断「为什么显示未知」用，对读者只是附加信息。 */
export type DshVersionSource = 'app-boot' | 'argv' | 'env' | null

/**
 * 服务态（过去时：描述服务「已经处在」的既成状态）。
 * - `unmanaged`：不可托管（非便携包形态，或托管所需的基础设施缺失）
 * - `started`：已启动，运行中且健康
 * - `stopped`：可托管，已确认停止
 * - `orphaned`：流水里有 started 行，但进程已死（被强杀）
 * - `conflicted`：进程在、health 不应答（启动中 / 端口被占 / 不是本服务）
 * - `external`：本 home 没有活实例，但配置端口被别的 DSH_HOME 的实例占着（只展示、不接管）
 *
 * 只增不改：P1/P2 的读者不认识新值时按「未知态」处理即可。
 */
export type PanelServiceState =
  | 'unmanaged'
  | 'started'
  | 'stopped'
  | 'orphaned'
  | 'conflicted'
  | 'external'

/** 宿主自身的事实（诊断用，页面「环境」区块展示）。 */
export interface PanelHostInfo {
  /** 宿主 profile 名；非 dsh 启动（单测/被嵌入）时为 null。 */
  profile: string | null
  /** 宿主 dsh 版本；取不到可靠来源时为 null。 */
  dshVersion: string | null
  /**
   * `dshVersion` 来自哪条来源（诊断用）：`app-boot` = 官方包清单路线，
   * `argv` = CLI 入口反推，`env` = 环境变量，`null` = 取不到。
   */
  dshVersionSource: DshVersionSource
  nodeVersion: string
  platform: string
  /** 宿主是否提供 webStartup（Web GUI 组合）；desktop/headless 下可能为 false。 */
  hasWebStartup: boolean
}

/** 运行时定位是否可用（CLI 与已安装的服务 profile 插件都就位才可拉起 bizbridge）。 */
/** 首次部署引导：面板把它渲染成「步骤 + 可复制命令」，替代一行提示。 */
export interface PanelHostingGuide {
  reason: string
  /** 按顺序执行的一句话步骤。 */
  steps: string[]
  /** 可直接复制的安装命令；探测不到 CLI 或 tgz 时为 null。 */
  command: string | null
  /** 探测到的插件 tgz 绝对路径；宿主安装下通常为 null。 */
  tgzPath: string | null
}

export interface PanelHostingInfo {
  available: boolean
  /** 不可用原因短码：`no-cli` / `no-plugin` / `no-package`；可用时为 null。 */
  reason: string | null
  /** 不可用时的用户提示（不是错误堆栈）。 */
  hint: string | null
  /** 结构化引导；可用或无可执行步骤时为 null（前端回退到 hint）。 */
  guide: PanelHostingGuide | null
}

/** 外部实例（占着配置端口、不属于本 DSH_HOME 流水）；只展示，不提供启停。 */
export interface PanelExternalInfo {
  pid: number | null
  port: number
  origin: string
  version: string | null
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

/** 服务配置（`service_config` 表）+ 当前是否允许编辑。 */
export interface PanelServiceConfigView {
  profile: string
  host: string
  port: number
  /** 运行中不允许改：改端口/换 profile 都要重启才生效。 */
  editable: boolean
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
  /** state=external 时的外部实例信息；其余状态为 null。 */
  external: PanelExternalInfo | null
  hosting: PanelHostingInfo
  /** `service_config` 表当前值（面板配置卡的读写对象）。 */
  serviceConfig: PanelServiceConfigView
  host: PanelHostInfo
  /**
   * 服务日志尾部（P3）。只读快照，最多几十行；`actions` 不含 `logs` 时为空数组。
   * 读者必须按「可能为空」处理 —— 服务从未运行、日志目录不存在都返回空。
   */
  logTail: string[]
  /** 日志目录绝对路径（`open-logs` 打开的就是它）。 */
  logDir: string
}

/**
 * 读一份 package.json 的 `version`；`expectedName` 给了就同时校验 `name`。
 * 任何异常都当作「读不到」返回 null —— 版本显示缺失比抛错更合适。
 */
function readManifestVersion(manifestPath: string, expectedName?: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      name?: unknown
      version?: unknown
    }
    if (typeof manifest.version !== 'string' || manifest.version.trim() === '') return null
    if (expectedName !== undefined && manifest.name !== expectedName) return null
    return manifest.version
  } catch {
    return null
  }
}

/**
 * 官方路线：`@deepseek-ai/dsh-app-boot` 的清单版本就是 dsh 运行时版本。
 *
 * 宿主自己的 `getDshRuntimeVersion()`（`packages/boot/app-boot/src/plugin-compatibility.ts`）
 * 就是用 `new URL('../package.json', import.meta.url)` 读这个包的清单 —— 它能在包内
 * 相对定位，我们这个外部插件只能靠解析器把它找出来。
 *
 * profile 里的插件本不该直接依赖 app-boot，所以这里用 `createRequire` 动态解析、
 * 失败就静默回退（普通 dsh 安装里解析链由宿主的 runtime interception 供给）。
 */
function versionFromAppBoot(): string | null {
  try {
    const manifestPath = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-app-boot/package.json')
    return readManifestVersion(manifestPath, '@deepseek-ai/dsh-app-boot')
  } catch {
    return null
  }
}

/** 版本缓存：`undefined` = 还没算过，`null` = 算过但取不到。 */
let cachedDshVersion: string | null | undefined
let cachedDshVersionSource: DshVersionSource = null

/**
 * 读正在运行的 dsh 版本。
 *
 * 宿主没有把版本暴露到 context 里（`ProfileContext` 只有 name/dir/patchPath/...），
 * `process.env.DSH_VERSION` 通常也不存在。三条来源，从官方到兜底：
 *
 * 1. `@deepseek-ai/dsh-app-boot/package.json` 的 `version` —— 宿主
 *    `getDshRuntimeVersion()` 读的就是它，是本插件的首选；
 * 2. `process.argv[1]`（= `<...>/@deepseek-ai/dsh/lib/bin.js`）向上找
 *    `@deepseek-ai/dsh/package.json` —— 便携包与 npm 全局安装都成立；
 * 3. `process.env.DSH_VERSION` —— 有些打包渠道会设，设了就信它。
 *
 * 只读、只算一次；任何异常返回 null（页面显示「未知」而不是报错）。
 */
export function resolveDshVersion(): string | null {
  if (cachedDshVersion !== undefined) return cachedDshVersion
  const appBootVersion = versionFromAppBoot()
  if (appBootVersion !== null) {
    cachedDshVersion = appBootVersion
    cachedDshVersionSource = 'app-boot'
    return cachedDshVersion
  }
  const envVersion = process.env.DSH_VERSION
  if (typeof envVersion === 'string' && envVersion !== '') {
    cachedDshVersion = envVersion
    cachedDshVersionSource = 'env'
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
        cachedDshVersionSource = 'argv'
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

/** 版本号的解析来源；`null` 表示还没解析过或取不到版本。 */
export function dshVersionSource(): DshVersionSource {
  resolveDshVersion()
  return cachedDshVersionSource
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
    dshVersionSource: dshVersionSource(),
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
  /** state=external 时的外部实例信息；其余状态为 null。 */
  external: PanelExternalInfo | null
  hosting: PanelHostingInfo
  serviceConfig: PanelServiceConfigView
  /** 日志尾部；探测时未包含日志则为空数组。 */
  logTail?: string[]
  logDir?: string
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
    external: view.external,
    hosting: view.hosting,
    serviceConfig: view.serviceConfig,
    host: readHostInfo(ctx),
    logTail: view.logTail ?? [],
    logDir: view.logDir ?? '',
  }
}
