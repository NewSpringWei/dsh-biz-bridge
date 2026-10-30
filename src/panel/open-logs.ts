/**
 * 「打开日志文件夹」—— panel 里唯一一个会触碰宿主桌面环境的能力。
 *
 * 浏览器不能直接打开本地目录（安全模型），所以这一步必须落到宿主进程：
 * panel 在 dsh 进程内跑，由它用平台默认文件管理器 reveal 目录即可。
 *
 * 目录从哪来：runtime 的日志目录是 `resolve(cwd, config.runtime.path)/logs`
 * （见 `src/config/config.ts` 的 `resolveRuntimeLayout`），panel 不知道
 * bizbridge 的 `runtime.path`，所以优先读描述符里记下的真实路径；
 * 服务从没跑过（没有描述符）时按 layout 约定推断 `<DSH_HOME>/logs`。
 *
 * 只做 reveal：不解析、不读取日志内容，也不判断哪一天的文件最新。
 */

import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readServiceDescriptor, resolveDshHome } from '../service/descriptor.ts'

/** 打开日志目录（POST）。 */
export const PANEL_OPEN_LOGS_PATH = '/bizbridge/panel/open-logs'

/** 打开动作的 HTTP 结果；`dir` 无论成败都回给调用方，便于界面显示路径。 */
export interface OpenLogsOutcome {
  status: number
  body: {
    ok: boolean
    dir: string
    reason: string
    message?: string
  }
}

/** 日志目录：优先描述符里的真实路径，否则按 layout 约定推断。 */
export function resolveLogsDir(): string {
  const descriptor = readServiceDescriptor()
  if (descriptor !== null && descriptor.logsDir.trim() !== '') return descriptor.logsDir
  return join(resolveDshHome(), 'logs')
}

/**
 * 用平台默认文件管理器打开目录。
 *
 * `explorer.exe` 成功时也常返回非 0，所以这里不看退出码，只看 spawn 有没有
 * 同步抛错（命令不存在要到异步的 'error' 事件才发现，而那时响应已经发出去了，
 * 因此这里只是吞掉、不让它变成 unhandled error）。
 */
function reveal(dir: string): { ok: boolean; message?: string } {
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  try {
    const child = spawn(command, [dir], { detached: true, stdio: 'ignore' })
    child.on('error', () => {
      // 桌面不可用（无 explorer / 无 DISPLAY）：响应已经发出，这里只防未处理事件
    })
    child.unref()
    return { ok: true }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/** 展开日志目录 → HTTP 结果。目录不存在不算错误，回 409 让界面提示即可。 */
export function runOpenLogs(): OpenLogsOutcome {
  const dir = resolveLogsDir()
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return {
      status: 409,
      body: { ok: false, dir, reason: 'missing-dir', message: `日志目录还不存在：${dir}` },
    }
  }
  const revealed = reveal(dir)
  if (!revealed.ok) {
    return { status: 500, body: { ok: false, dir, reason: 'reveal-failed', message: revealed.message } }
  }
  return { status: 200, body: { ok: true, dir, reason: 'opened' } }
}
