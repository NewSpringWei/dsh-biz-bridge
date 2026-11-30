/**
 * 数据根路径约定（panel 与 runtime 两个进程共用同一份 DSH_HOME，因此都从 DSH_HOME 推导）。
 *
 *   <DSH_HOME>/dsh-biz-bridge-home/                 插件私有 home
 *     README.md                                     首次启动时由服务写入（说明数据目录用途）
 *     runtime/                                      数据根（= profile 里 runtime.path 的落点）
 *       data/  logs/  workspace/  clients/  capabilities/
 *
 * 便携包的 DSH_HOME 默认是 <包根>/dsh-home/（启动脚本设置），于是数据根是
 *   <包根>/dsh-home/dsh-biz-bridge-home/runtime/
 *
 * 这里只做路径推导，不创建目录：目录由服务激活时幂等 mkdir。
 */

import { join } from 'node:path'

/** 插件私有 home 的目录名（DSH_HOME 之下）。 */
export const BRIDGE_HOME_DIR_NAME = 'dsh-biz-bridge-home'

/** 数据根在插件 home 下的目录名。 */
export const BRIDGE_RUNTIME_DIR_NAME = 'runtime'

/** profile patch 里 runtime.path 的求值表达式（YAML `!!js` 标量）。 */
export const BRIDGE_RUNTIME_PATH_EXPRESSION = "dshHomePath('dsh-biz-bridge-home', 'runtime')"

/** 插件私有 home 绝对路径。 */
export function bridgeHomeDir(dshHome: string): string {
  return join(dshHome, BRIDGE_HOME_DIR_NAME)
}

/** 数据根绝对路径（面板据此推导日志 / 服务库位置）。 */
export function bridgeRuntimeDir(dshHome: string): string {
  return join(bridgeHomeDir(dshHome), BRIDGE_RUNTIME_DIR_NAME)
}

/** 服务管理库相对 DSH_HOME 的路径。 */
export const SERVICE_DB_RELATIVE_PATH = join(
  BRIDGE_HOME_DIR_NAME,
  BRIDGE_RUNTIME_DIR_NAME,
  'data',
  'dsh-biz-bridge.db',
)
