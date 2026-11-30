/**
 * 服务 profile 的内置配置模板（宿主模式首次启动时播种）。
 *
 * 普通 DSH 安装没有便携包的 program/ 目录，面板检测到 profile 缺少 patch 时用本模板
 * 生成 `<profileDir>/cordis.patch.yml`；便携包则由启动脚本播种随包模板
 * （program/templates/cordis.patch.yml，多 Office 技能两行）。两份模板必须保持一致的关键点：
 *
 *   - runtime 子路径入口：name 必须是 `dsh-biz-bridge/runtime`（否则 profile 跑的是面板）
 *   - runtime.path 按 DSH_HOME 推导到 `dsh-biz-bridge-home/runtime`
 *   - 禁用 id=bizbridge-panel 行（服务 profile 没有 GUI）
 */

import { BRIDGE_RUNTIME_PATH_EXPRESSION } from './paths.ts'

/**
 * 渲染服务 profile 模板。
 *
 * @param port webserver 监听端口（其余配置取合理缺省；改端口后需重启服务）
 */
export function renderProfilePatch(port: number): string {
  return `# dsh-biz-bridge 服务 profile 配置（由桥接服务的 GUI 面板首次启动时生成）
#
# 数据根按 DSH_HOME 推导：<DSH_HOME>/dsh-biz-bridge-home/runtime/
# 改完本文件后需要重启服务才生效；端口由面板按 service_config 同步到本文件。
- insert:
    - id: webserver
      name: '@deepseek-ai/dsh-host-webserver'
      config:
        host: "127.0.0.1"
        port: ${port}
        compression: gzip
        compressionLevel: 1
        compressionThresholdBytes: 1024
    - id: dsh-biz-bridge
      name: dsh-biz-bridge/runtime

# 独立部署必须配默认模型，否则每个 agent 轮次都报 has no provider/model。
- id: agent-default-model
  config:
    provider: deepseek-official
    model: deepseek-flash

- id: dsh-biz-bridge
  config:
    runtime:
      # 数据根固定落在 DSH_HOME 下，便携包换盘/换机器/改名都不必改配置。
      path: !!js "${BRIDGE_RUNTIME_PATH_EXPRESSION}"
    database:
      journalMode: "WAL"
      busyTimeout: 5000
    models:
      # 从 dsh-web（--profile web）同步 provider 段；独立部署时留空。
      syncFromProfile: web
    attachments:
      denyInternalHosts: true

# 服务 profile 不需要 GUI 面板。
- id: bizbridge-panel
  disabled: true
`
}
