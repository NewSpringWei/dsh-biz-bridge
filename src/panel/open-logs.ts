/**
 * 「打开日志文件夹」—— panel 里唯一一个会触碰宿主桌面环境的能力。
 *
 * 浏览器不能直接打开本地目录（安全模型），所以这一步必须落到宿主进程：
 * panel 在 dsh 进程内跑，由它用平台默认文件管理器 reveal 目录即可。
 *
 * 目录从哪来：runtime 的日志目录是 `resolve(cwd, config.runtime.path)/logs`
 * （见 `src/config/config.ts` 的 `resolveRuntimeLayout`），panel 不知道
 * bizbridge 的 `runtime.path`，但两边约定 DSH_HOME 相同，所以按 layout 推断
 * `<DSH_HOME>/logs`。
 *
 * 只做 reveal：不解析、不读取日志内容，也不判断哪一天的文件最新。
 *
 * 两个曾经让界面「点了没反应」的坑：
 *  1. 目录由服务首次启动时创建，服务从没启动过就只剩一个 404 式的静默失败
 *     ——现在改成先补建目录再打开（P3 面板即装即用）。
 *  2. `spawn()` 只会在同步阶段抛错，命令不存在之类的失败走异步 `error`
 *     事件，旧实现直接吞掉，于是界面只会看到 200。现在等一个很短的窗口，
 *     把 `error` 变成可展示的 message。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDshHome } from '../service/descriptor.ts'
import { bridgeRuntimeDir } from '../service/paths.ts'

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

/** 日志目录：数据根按 DSH_HOME 推导（`<DSH_HOME>/dsh-biz-bridge-home/runtime/logs`）。 */
export function resolveLogsDir(): string {
  return join(bridgeRuntimeDir(resolveDshHome()), 'logs')
}

/** 目录不存在时先补建：日志目录由服务首次启动产生，先点按钮的用户不该吃闭门羹。 */
function ensureDir(dir: string): { ok: boolean; message?: string } {
  try {
    mkdirSync(dir, { recursive: true })
    return { ok: true }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 拉起一个后台进程，把「同步异常 / 异步 error / 超时」折算成结果。
 *
 * `explorer.exe` 成功时也常返回非 0，退出码不可信，只看进程有没有被拉起。
 */
function spawnDetached(
  command: string,
  args: string[],
  windowsVerbatimArguments = false,
): Promise<{ ok: boolean; message?: string }> {
  return new Promise(resolve => {
    let settled = false
    const finish = (result: { ok: boolean; message?: string }): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    let child
    try {
      child = spawn(command, args, { detached: true, stdio: 'ignore', windowsVerbatimArguments })
    } catch (error) {
      finish({ ok: false, message: error instanceof Error ? error.message : String(error) })
      return
    }
    child.once('error', error => {
      const detail = error instanceof Error ? error.message : String(error)
      const code = (error as { code?: string } | null)?.code
      finish({ ok: false, message: `${command} 启动失败：${detail}${code ? ` (${code})` : ''}` })
    })
    child.once('spawn', () => {
      // 进程拉起来了：文件管理器会把窗口交给桌面，退出码不可信，直接算成功。
      finish({ ok: true })
    })
    // `spawn` 事件理论上先到；留一个超时兜底，避免永远挂着。
    const timer = setTimeout(() => { finish({ ok: true }) }, 800)
    timer.unref()
    child.unref()
  })
}

/**
 * 用平台默认文件管理器打开目录。
 *
 * Windows 上 `explorer.exe` 有一个「点了没反应」的已知场景：宿主权限受限时
 * explorer 会把请求转交给已有实例再静默退出，窗口不出现，但 spawn 事件已经
 * 成功，旧实现因此只看到 200。这里在 explorer 拉不起来时回退到
 * `cmd /c start`（ShellExecute 语义），并把两次失败原因都带回界面。
 */
async function reveal(dir: string): Promise<{ ok: boolean; message?: string }> {
  if (process.platform === 'win32') {
    const viaExplorer = await spawnDetached('explorer.exe', [dir])
    if (viaExplorer.ok) return viaExplorer
    const viaStart = await spawnDetached('cmd.exe', ['/d', '/s', '/c', `start "" "${dir}"`], true)
    if (viaStart.ok) return viaStart
    return {
      ok: false,
      message: `${viaExplorer.message ?? 'explorer 启动失败'}；${viaStart.message ?? 'cmd start 启动失败'}`,
    }
  }
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open'
  return spawnDetached(command, [dir])
}

/** 可注入的依赖：测试里替换 `reveal` / `resolveDir`，生产走默认实现。 */
export interface OpenLogsDeps {
  resolveDir?: () => string
  /** 返回目录的绝对路径 + 是否成功；默认 `mkdir -p`。 */
  ensureDir?: (dir: string) => { ok: boolean; message?: string }
  reveal?: (dir: string) => Promise<{ ok: boolean; message?: string }>
}

/** 展开日志目录 → HTTP 结果。目录不存在就先建，打不开则回可展示的失败原因。 */
export async function runOpenLogs(deps: OpenLogsDeps = {}): Promise<OpenLogsOutcome> {
  const dir = (deps.resolveDir ?? resolveLogsDir)()
  if (existsSync(dir) && !statSync(dir).isDirectory()) {
    return {
      status: 409,
      body: { ok: false, dir, reason: 'not-a-directory', message: `日志路径不是目录：${dir}` },
    }
  }
  const ensured = (deps.ensureDir ?? ensureDir)(dir)
  if (!ensured.ok) {
    return {
      status: 500,
      body: {
        ok: false,
        dir,
        reason: 'mkdir-failed',
        message: `无法创建日志目录：${dir}${ensured.message ? `（${ensured.message}）` : ''}`,
      },
    }
  }
  const revealed = await (deps.reveal ?? reveal)(dir)
  if (!revealed.ok) {
    return {
      status: 500,
      body: {
        ok: false,
        dir,
        reason: 'reveal-failed',
        message: revealed.message ?? '系统文件管理器没有接受打开请求',
      },
    }
  }
  return { status: 200, body: { ok: true, dir, reason: 'opened' } }
}
