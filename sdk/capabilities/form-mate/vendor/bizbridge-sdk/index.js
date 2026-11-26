/**
 * 内核入口（主干 v0）：解析脚本地址、组装实例、驱动一次请求。
 *
 * 架构上这里只做「通用能力」，能力特有的东西（全局名、按钮文案、payload 怎么来）
 * 放在各能力的 src/sdk.js 里。本目录的解释见 sdk/README.md。
 */

import { SdkError } from './errors.js'
import { buildBody, requestChat, FINGERPRINT_PATTERN } from './request.js'
import { mount } from './ui.js'

export { SdkError } from './errors.js'
export { mount } from './ui.js'

/**
 * 从 sdk.js 的完整地址解析出运行参数。
 * 期望形如 https://host/bizbridge/cap/<client>/<slug>/sdk.js?fp=sha256:...
 */
export function parseScriptSrc(src) {
  let url
  try {
    const base = typeof document === 'undefined' ? 'http://localhost/' : document.baseURI
    url = new URL(src, base)
  } catch {
    throw new SdkError('E_NO_FP', { detail: `无法解析脚本地址：${src}` })
  }
  const match = /\/bizbridge\/cap\/([^/]+)\/([^/]+)\/sdk\.js$/.exec(url.pathname)
  if (!match) {
    throw new SdkError('E_NO_FP', {
      detail: `脚本地址不符合 /bizbridge/cap/<client>/<slug>/sdk.js：${url.pathname}`,
    })
  }
  const fingerprint = url.searchParams.get('fp') ?? ''
  if (!fingerprint) throw new SdkError('E_NO_FP')
  if (!FINGERPRINT_PATTERN.test(fingerprint)) {
    throw new SdkError('E_FP_INVALID', { detail: fingerprint.slice(0, 72) })
  }
  return { origin: url.origin, client: decodeURIComponent(match[1]), slug: decodeURIComponent(match[2]), fingerprint }
}

/** 取当前脚本地址：优先 document.currentScript，回退到「唯一一个 cap 脚本」。 */
export function currentScriptSrc() {
  const current = document.currentScript
  if (current && current.src) return current.src
  const candidates = Array.from(document.querySelectorAll('script[src*="/bizbridge/cap/"]'))
  if (candidates.length === 1) return candidates[0].src
  throw new SdkError('E_NO_FP', { detail: '未能确定 SDK 脚本地址（请在 script 标签内直接引入）' })
}

/**
 * 创建实例。
 * @param {{
 *   origin: string, client: string, slug: string, fingerprint: string,
 *   bizId?: string, payload?: unknown, sessionId?: string,
 *   container?: Element, labels?: { trigger?: string }, autoMount?: boolean,
 *   hooks?: { getContext?: Function, applyResult?: Function }
 * }} options
 */
export function create(options) {
  const {
    origin,
    client,
    slug,
    fingerprint,
    container,
    labels,
    autoMount = true,
  } = options

  /** @type {Map<string, Set<Function>>} */
  const handlers = new Map()
  let hooks = options.hooks && typeof options.hooks === 'object' ? options.hooks : {}
  let bizId = options.bizId
  let payload = options.payload
  let sessionId = options.sessionId
  let agentOptions = options.agentOptions
  let state = 'idle'
  let controller = null
  let destroyed = false
  let ui = null

  const chatUrl = `${origin}/bizbridge/cap/${encodeURIComponent(client)}/${encodeURIComponent(slug)}/chat`

  function on(event, fn) {
    if (typeof fn !== 'function') return () => {}
    if (!handlers.has(event)) handlers.set(event, new Set())
    handlers.get(event).add(fn)
    return () => off(event, fn)
  }

  function off(event, fn) {
    handlers.get(event)?.delete(fn)
  }

  function emit(event, data) {
    const set = handlers.get(event)
    if (!set) return
    for (const fn of [...set]) {
      try {
        fn(data)
      } catch (error) {
        // 业务回调自己报错，不能打断 SDK 的收尾（B1 会细化）
        setTimeout(() => {
          throw error
        }, 0)
      }
    }
  }

  function ensureSessionId() {
    if (!sessionId) {
      const random = Math.random().toString(36).slice(2, 10)
      sessionId = `bb-${random}-${Date.now().toString(36)}`
    }
    return sessionId
  }

  async function send(input = {}) {
    if (destroyed) return { ok: false, error: new SdkError('E_DESTROYED').toJSON() }
    if (state !== 'idle') return { ok: false, error: { code: 'E_BUSY', message: '上一次请求还在进行', retryable: false } }
    if (input && typeof input !== 'object') {
      return { ok: false, error: new SdkError('E_BAD_INPUT').toJSON() }
    }
    if (input.bizId !== undefined) bizId = input.bizId
    if (input.payload !== undefined) payload = input.payload
    if (input.options !== undefined) {
      if (input.options === null || typeof input.options !== 'object') {
        return { ok: false, error: new SdkError('E_BAD_INPUT', { detail: 'options must be an object' }).toJSON() }
      }
      agentOptions = input.options
    }
    if (!bizId) {
      const error = new SdkError('E_NO_BIZ_ID')
      emit('error', error.toJSON())
      return { ok: false, error: error.toJSON() }
    }

    // B1：发送前让业务页面现抓上下文；显式 send({ payload }) 优先于钩子
    let effectivePayload = payload
    if (input.payload === undefined && typeof hooks.getContext === 'function') {
      try {
        const context = hooks.getContext()
        if (context !== undefined) effectivePayload = context
      } catch (error) {
        const failed = new SdkError('E_HOOK_FAILED', { detail: String(error?.message ?? error) })
        ui?.showError(failed.message)
        emit('error', failed.toJSON())
        return { ok: false, error: failed.toJSON() }
      }
    }

    let body
    try {
      body = buildBody({ sessionId: ensureSessionId(), bizId, sdkFingerprint: fingerprint, payload: effectivePayload, options: agentOptions })
    } catch (error) {
      const normalized = error instanceof SdkError ? error : new SdkError('E_BAD_PAYLOAD')
      emit('error', normalized.toJSON())
      return { ok: false, error: normalized.toJSON() }
    }

    state = 'sending'
    controller = new AbortController()
    ui?.setState(state)
    ui?.clear()

    let text = ''
    let taskId = null
    try {
      await requestChat({
        url: chatUrl,
        body,
        signal: controller.signal,
        onEvent(name, data) {
          if (name === 'start') {
            taskId = data?.task_id ?? null
            state = 'streaming'
            ui?.setState(state)
            emit('start', { taskId })
          } else if (name === 'chunk') {
            const piece = typeof data?.content === 'string' ? data.content : ''
            if (piece) {
              text += piece
              ui?.appendText(piece)
              emit('chunk', { text: piece })
            }
          } else if (name === 'error') {
            const reason = data?.reason ?? {}
            const detail = reason.error ?? reason
            throw new SdkError('E_STREAM_INCOMPLETE', {
              message: typeof detail?.message === 'string' ? detail.message : undefined,
              detail: detail?.code ?? reason.kind ?? 'stream error',
            })
          }
        },
      })
      const applied = applyHooks(text, taskId)
      emit('done', { text, taskId, applied })
      return { ok: true, text, taskId, applied }
    } catch (error) {
      const normalized =
        error instanceof SdkError
          ? error
          : new SdkError('E_NETWORK', { detail: String(error?.message ?? error) })
      ui?.showError(normalized.message)
      emit('error', normalized.toJSON())
      return { ok: false, error: normalized.toJSON() }
    } finally {
      controller = null
      state = 'idle'
      ui?.setState(state)
    }
  }

  /**
   * B1：收尾后把正文交给业务页面回填。异常隔离——回填失败只提示，不改本次结果。
   * 返回值约定：false = 未应用；string = 提示文案；{ note } = 提示文案；其它 = 已应用。
   */
  function applyHooks(text, taskId) {
    if (typeof hooks.applyResult !== 'function') return undefined
    try {
      const result = hooks.applyResult(text, { taskId })
      const note =
        typeof result === 'string'
          ? result
          : result === false
            ? '未应用到页面'
            : result && typeof result === 'object' && typeof result.note === 'string'
              ? result.note
              : '已应用到页面'
      ui?.showNote(note)
      return { ok: result !== false, note }
    } catch (error) {
      const message = `应用到页面失败：${error?.message ?? error}`
      ui?.showNote(message)
      emit('applyError', { message: String(error?.message ?? error) })
      return { ok: false, note: message }
    }
  }

  function mountUi(mountOptions = {}) {
    if (ui) return ui
    ui = mount({
      container: mountOptions.container ?? container,
      labels: { slug, trigger: labels?.trigger ?? '填表助手' },
      onClick: () => {
        void send()
      },
    })
    return ui
  }

  function destroy() {
    destroyed = true
    controller?.abort()
    ui?.destroy()
    ui = null
    handlers.clear()
  }

  const instance = {
    send,
    on,
    off,
    destroy,
    mount: mountUi,
    /** 运行期替换钩子（页面脚本晚于 SDK 加载时可用） */
    setHooks(next) {
      hooks = next && typeof next === 'object' ? next : {}
      return instance
    },
    get hooks() {
      return hooks
    },
    get state() {
      return state
    },
    get sessionId() {
      return sessionId
    },
    get chatUrl() {
      return chatUrl
    },
  }

  if (autoMount) mountUi()
  return instance
}
