/**
 * panel 角色（GUI 宿主里的轻半边）的配置段。
 *
 * 只描述「纳管谁」与「入口怎么显示」，**不出现** runtime 的任何一段
 * （runtime/database/auth/scheduler/http/models/security/attachments）。
 * 原因（C6）：panel 在 GUI profile 里激活，若暴露 runtime 段就会诱导
 * 在同一个进程里派生数据/日志目录、甚至打开同一个 SQLite 文件 —— 与
 * runtime profile 抢同一份磁盘状态（规划 §7 红线 8）。
 */

import z from '@deepseek-ai/schemastery'

/** 配置 schema 的 TS 接口（字段与下方 schema 一一对应）。 */
export interface PanelConfig {
  /** 被纳管的 runtime profile 名；P3 起用于定位发现文件所在的 serviceRoot。 */
  serviceProfile?: string
  ui?: {
    /** 是否在左侧边栏挂「业务桥接服务」入口（默认开）。 */
    showSidebarEntry?: boolean
    /** 是否在「插件」页挂顶层 tab（默认关：会占用宿主预留的发现 tab 位）。 */
    showPluginsTab?: boolean
    /** 是否在设置弹窗左侧导航挂一行入口（默认关）。 */
    showSettingsTab?: boolean
  }
}

/** 缺省值口径（schema 已做缺省化；这里只给 TS 侧一个可读的常量）。 */
export const PANEL_DEFAULTS: Readonly<Required<{ serviceProfile: string }>> = Object.freeze({
  serviceProfile: 'bizbridge',
})

/**
 * 配置 schema。
 *
 * 三个 `ui.*` 开关都标了 `.volatile()`：GUI 的表单投影只允许改写固定的、
 * 非持久化路径上的字段（schemastery 的 volatile 语义）。**volatile 不能
 * 嵌套**（祖先不能也是 volatile），所以只标在叶子字段上。
 *
 * 这三个开关决定 client 半边挂不挂对应入口（sidebar.panellist+main /
 * plugins.tab / settings.section）；改完由客户端轮询 + 订阅在运行期重挂，
 * 不重载插件。
 */
export const PanelConfig: z<PanelConfig> = z.object({
  serviceProfile: z.string().default('bizbridge'),
  ui: z.object({
    showSidebarEntry: z.boolean().default(true).volatile(),
    showPluginsTab: z.boolean().default(false).volatile(),
    showSettingsTab: z.boolean().default(false).volatile(),
  }).default({ showSidebarEntry: true, showPluginsTab: false, showSettingsTab: false }),
}).default({
  serviceProfile: 'bizbridge',
  ui: { showSidebarEntry: true, showPluginsTab: false, showSettingsTab: false },
})

/** 归一化后的面板配置（schema 已填默认值，这里只收敛 TS 类型）。 */
export interface ResolvedPanelConfig {
  serviceProfile: string
  ui: { showSidebarEntry: boolean; showPluginsTab: boolean; showSettingsTab: boolean }
}

/** 把 loader 传入的行配置收敛成确定形态；schema 缺省化后不会缺键。 */
export function resolvePanelConfig(raw: PanelConfig | undefined): ResolvedPanelConfig {
  const serviceProfile = raw?.serviceProfile !== undefined && raw.serviceProfile !== ''
    ? raw.serviceProfile
    : PANEL_DEFAULTS.serviceProfile
  return {
    serviceProfile,
    ui: {
      showSidebarEntry: raw?.ui?.showSidebarEntry !== false,
      showPluginsTab: raw?.ui?.showPluginsTab === true,
      showSettingsTab: raw?.ui?.showSettingsTab === true,
    },
  }
}
