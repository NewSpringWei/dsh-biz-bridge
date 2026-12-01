/**
 * 内核入口（主干 v0）：解析脚本地址、组装实例、驱动一次请求。
 *
 * 架构上这里只做「通用能力」，能力特有的东西（全局名、按钮文案、payload 怎么来）
 * 放在各能力的 src/sdk.js 里。本目录的解释见 capabilities/README.md。
 *
 * 交互形态：悬浮入口只负责开窗；用户在窗口里输入文字、添加附件，点「发送」才发起请求。
 * 附件先在业务系统上传（uploadUrl），拿到 id 与 uri 后随 BFF 请求带给桥接。
 *
 * 回复分三段（思考 / 自然语言 / 结构化数据）：前两段实时显示在窗口里，
 * 数据段不显示，仅解析后交给业务页面的 applyResult 回填表单。
 */

import { SdkError } from './errors.js'
import { buildBody, requestChat, FINGERPRINT_PATTERN } from './request.js'
import { createSectionParser } from './format.js'
import { mount } from './ui.js'

export { SdkError } from './errors.js'
export { mount } from './ui.js'

/** 一次对话最多带几个附件（与桥接侧上限一致）。 */
const MAX_ATTACHMENTS = 20
/** 单附件上限 20 MB。 */
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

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
 *   bizId?: string, payload?: unknown, sessionId?: string, uploadUrl?: string,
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
    uploadUrl: uploadUrlOption,
    uploadMode: uploadModeOption,
    autoMount = true,
  } = options

  /** @type {Map<string, Set<Function>>} */
  const handlers = new Map()
  let hooks = options.hooks && typeof options.hooks === 'object' ? options.hooks : {}
  let bizId = options.bizId
  let payload = options.payload
  let sessionId = options.sessionId
  let agentOptions = options.agentOptions
  const uploadUrl = typeof uploadUrlOption === 'string' && uploadUrlOption !== '' ? uploadUrlOption : ''
  /** 附件上传方式：business = 业务系统上传接口；bridge = 直传桥接（方案 A）。 */
  const uploadMode = uploadModeOption === 'bridge' ? 'bridge' : 'business'
  /** bridge 模式的上传端点：与 chat 一样走旧形态路径，路径里的 client 段由桥接识别。 */
  const uploadEndpoint = `${origin}/bizbridge/cap/${encodeURIComponent(client)}/${encodeURIComponent(slug)}/upload`
  /** 已上传、待随下一次请求带走的能力附件。 */
  let attachments = []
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

  /** session_id 必须由业务系统提供：SDK 不生成、不兜底；空值由调用方拦截。 */
  function normalizeSessionId() {
    return typeof sessionId === 'string' ? sessionId.trim() : ''
  }

  /** 刷新窗口里的附件条。 */
  function refreshAttachments() {
    ui?.setAttachments(attachments)
  }

  /**
   * 把用户选中的文件上传到业务系统，返回桥接可回拉的元数据（失败返回 null）。
   * 走业务页面自己的 uploadUrl（相对地址按页面 baseURI 解析），所以不跨域。
   */
  async function uploadFile(file) {
    if (!file || typeof file.size !== 'number') return null
    if (file.size > MAX_ATTACHMENT_BYTES) {
      ui?.showError(`附件过大：${file.name || '未命名文件'}（上限 20 MB）`)
      return null
    }
    if (uploadMode === 'bridge') return uploadFileDirect(file)
    if (!uploadUrl) {
      ui?.showError('页面没有配置附件上传地址，暂时无法添加附件。')
      return null
    }
    let endpoint
    try {
      endpoint = new URL(uploadUrl, document.baseURI)
    } catch {
      ui?.showError('附件上传地址不合法。')
      return null
    }
    endpoint.searchParams.set('name', file.name || 'file')
    ui?.showNote(`正在上传 ${file.name || '附件'}…`)
    try {
      const response = await fetch(endpoint.toString(), {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
        credentials: 'same-origin',
      })
      const data = await response.json().catch(() => null)
      if (!response.ok || !data || data.ok !== true) {
        const reason = data?.error?.message ?? data?.message
        ui?.showError(typeof reason === 'string' ? reason : `附件上传失败（HTTP ${response.status}）`)
        return null
      }
      return {
        id: data.id,
        name: data.name ?? file.name ?? '附件',
        bytes: data.bytes ?? file.size,
        mime: data.mime ?? file.type ?? '',
        uri: data.uri,
      }
    } catch (error) {
      ui?.showError(`附件上传失败：${error?.message ?? error}`)
      return null
    } finally {
      ui?.clearNote()
    }
  }

  /**
   * 方案 A：不经业务系统后端，直接把文件 POST 给桥接上传端点；
   * 返回 { id, name, bytes, mime }，chat 时只带 id 引用（桥接按 client 归属暂存）。
   */
  async function uploadFileDirect(file) {
    const endpoint = new URL(uploadEndpoint)
    endpoint.searchParams.set('name', file.name || 'file')
    ui?.showNote(`正在上传 ${file.name || '附件'}…`)
    try {
      const response = await fetch(endpoint.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          'x-sdk-fingerprint': fingerprint,
        },
        body: file,
        credentials: 'same-origin',
      })
      const data = await response.json().catch(() => null)
      if (!response.ok || !data || data.ok !== true) {
        const reason = data?.error?.message ?? data?.message
        ui?.showError(typeof reason === 'string' ? reason : `附件上传失败（HTTP ${response.status}）`)
        return null
      }
      return {
        id: data.id,
        name: data.name ?? file.name ?? '附件',
        bytes: data.bytes ?? file.size,
        mime: data.mime ?? file.type ?? '',
      }
    } catch (error) {
      ui?.showError(`附件上传失败：${error?.message ?? error}`)
      return null
    } finally {
      ui?.clearNote()
    }
  }

  /** 添加一批附件（逐个上传，成功的进附件条）。 */
  async function addFiles(files) {
    const list = Array.from(files ?? [])
    if (list.length === 0) return []
    const added = []
    for (const file of list) {
      if (attachments.length >= MAX_ATTACHMENTS) {
        ui?.showNote(`最多添加 ${MAX_ATTACHMENTS} 个附件`)
        break
      }
      const meta = await uploadFile(file)
      if (meta) {
        attachments.push(meta)
        added.push(meta)
        refreshAttachments()
      }
    }
    return added
  }

  function removeAttachment(id) {
    attachments = attachments.filter((item) => item.id !== id)
    refreshAttachments()
  }

  /** 拦截发送前的错误：提示、抛事件，并把用户文字放回输入框（输入框已由 UI 清空）。 */
  function failBeforeSend(error, restoreText) {
    if (typeof restoreText === 'string' && restoreText !== '') ui?.setValue(restoreText)
    ui?.showError(error.message)
    emit('error', error.toJSON())
  }

  /** 对话发送：把输入框文字与附件条一起发出去，然后清空输入区。 */
  function submit(input) {
    if (state !== 'idle') return
    const text = typeof input === 'string' ? input.trim() : ''
    if (text === '' && attachments.length === 0) {
      ui?.setValue('')
      return
    }
    // biz_id 与 session_id 都必须由业务系统提供：缺失时直接拦截，不发送。
    // 多轮对话的会话由 session_id 决定：同一页面内不变，刷新页面才换。
    let roundBizId = bizId
    if (typeof hooks.getBizId === 'function') {
      try {
        const next = hooks.getBizId()
        if (typeof next === 'string' && next.trim() !== '') roundBizId = next.trim()
      } catch (error) {
        const failed = new SdkError('E_HOOK_FAILED', { detail: String(error?.message ?? error) })
        ui?.setValue(text)
        ui?.showError(failed.message)
        emit('error', failed.toJSON())
        return
      }
    }
    if (!roundBizId) {
      failBeforeSend(new SdkError('E_NO_BIZ_ID'), text)
      return
    }
    if (normalizeSessionId() === '') {
      failBeforeSend(new SdkError('E_NO_SESSION_ID'), text)
      return
    }
    const outgoing = attachments.slice()
    attachments = []
    refreshAttachments()
    void send({ text, attachments: outgoing, bizId: roundBizId })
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
      ui?.showError(error.message)
      emit('error', error.toJSON())
      return { ok: false, error: error.toJSON() }
    }
    const effectiveSessionId = normalizeSessionId()
    if (effectiveSessionId === '') {
      const error = new SdkError('E_NO_SESSION_ID')
      ui?.showError(error.message)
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

    // 对话内容：文字 + 附件元数据；先放进窗口，再发给桥接
    const userText = typeof input.text === 'string' ? input.text.trim() : ''
    const outgoing = Array.isArray(input.attachments) ? input.attachments.slice(0, MAX_ATTACHMENTS) : []
    if (userText !== '' || outgoing.length > 0) {
      const fileNote = outgoing.length > 0 ? `\n（附件：${outgoing.map((item) => item.name ?? '附件').join('、')}）` : ''
      ui?.say('user', (userText + fileNote).trim() || '（已添加附件）')
    }

    let body
    try {
      body = buildBody({
        sessionId: effectiveSessionId,
        bizId,
        sdkFingerprint: fingerprint,
        payload: effectivePayload,
        options: agentOptions,
        text: userText !== '' ? userText : undefined,
        attachments: outgoing.length > 0 ? outgoing : undefined,
      })
    } catch (error) {
      const normalized = error instanceof SdkError ? error : new SdkError('E_BAD_PAYLOAD')
      emit('error', normalized.toJSON())
      return { ok: false, error: normalized.toJSON() }
    }

    state = 'sending'
    controller = new AbortController()
    ui?.setState(state)

    let taskId = null
    /** 三段回复的增量解析：思考与回复实时展示，数据段只收集不显示。 */
    const parser = createSectionParser({
      onThinking(piece) {
        ui?.appendThinking(piece)
        emit('thinking', { text: piece })
      },
      onReply(piece) {
        ui?.appendReply(piece)
        emit('chunk', { text: piece })
      },
    })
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
            if (piece) parser.push(piece)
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
      const sections = parser.finish()
      const applied = applyHooks(sections, taskId)
      emit('done', {
        text: sections.reply,
        thinking: sections.thinking,
        payload: sections.payload,
        taskId,
        applied,
      })
      return {
        ok: true,
        text: sections.reply,
        thinking: sections.thinking,
        payload: sections.payload,
        taskId,
        applied,
      }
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
   * B1：收尾后把结构化数据交给业务页面回填。
   * 只交出「【数据】」段：思考与自然语言回复留在对话框里，不参与页面解析。
   * 异常隔离——回填失败只提示，不改本次结果。
   * 返回值约定：false = 未应用；string = 提示文案；{ note } = 提示文案；其它 = 已应用。
   */
  function applyHooks(sections, taskId) {
    if (typeof hooks.applyResult !== 'function') return undefined
    try {
      const result = hooks.applyResult(sections.payload, {
        taskId,
        thinking: sections.thinking,
        reply: sections.reply,
      })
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
      // 悬浮入口只负责开窗；真正的请求由输入区的「发送」触发
      onClick: () => {},
    })
    ui.onSend((text) => submit(text))
    ui.onPickFiles((files) => {
      void addFiles(files)
    })
    ui.onRemoveAttachment((id) => removeAttachment(id))
    refreshAttachments()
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
    /** 对话发送：文字 + 附件条里已上传的附件。 */
    submit,
    /** 直接添加附件（File/Blob 数组），返回上传成功的元数据。 */
    upload(files) {
      return addFiles(files)
    },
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
      return normalizeSessionId()
    },
    get bizId() {
      return bizId
    },
    get chatUrl() {
      return chatUrl
    },
    get attachments() {
      return attachments.slice()
    },
  }

  if (autoMount) mountUi()
  return instance
}
