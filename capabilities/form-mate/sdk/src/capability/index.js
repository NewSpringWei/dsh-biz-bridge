/**
 * 能力层入口：把页面输入、页面钩子与注入的端口组合成一次能力对话。
 *
 * 依赖方向（六边形）：capability → ports（由装配点注入）。
 * 本文件不 import protocol/ 与 render/，也不接触 BFF 报文与 DOM。
 * 七阶段见 pipeline.js / sections.js；这里只做状态机与编排。
 */

import { SdkError } from '../shared/errors.js'
import {
  apply,
  assemble,
  intake,
  normalizeSessionId,
  present,
  receive,
  // 管道阶段 submit 必须另起别名：本文件还有同名局部函数 submit（输入框提交），
  // 直接 import 会被局部声明遮蔽，send() 会误调用输入框提交并静默空走。
  submit as submitRequest,
} from './pipeline.js'
import { createJsonSectionParser } from './json-sections.js'
import { createSectionParser } from './sections.js'

/** 一次对话最多带几个附件（与桥接侧上限一致）。 */
const MAX_ATTACHMENTS = 20
/** 单附件上限 20 MB。 */
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

/**
 * @param {{
 *   transport: import('./ports.js').Transport,
 *   viewFactory: () => import('./ports.js').View,
 *   page?: import('./ports.js').Page,
 *   profile: { sections: object[], labels?: object },
 *   bizId?: string,
 *   payload?: unknown,
 *   sessionId?: string,
 *   agentOptions?: object,
 *   autoMount?: boolean,
 * }} config
 */
export function createCapability(config) {
  const { transport, viewFactory, profile, autoMount = true } = config
  const sections = profile.sections
  const hiddenKey = sections.find((item) => item.display === 'hidden')?.key
  let page = config.page && typeof config.page === 'object' ? config.page : {}

  /** 渲染适配器：首次 mount 时创建（autoMount=false 时保持 null）。 */
  let view = null
  /** @type {Map<string, Set<Function>>} */
  const handlers = new Map()
  let bizId = config.bizId
  let payload = config.payload
  let sessionId = config.sessionId
  let agentOptions = config.agentOptions
  /** 已上传、待随下一次请求带走的能力附件。 */
  let attachments = []
  let state = 'idle'
  let controller = null
  /** 语音转写的取消句柄（与对话请求独立）。 */
  let voiceController = null
  let destroyed = false
  /** 是否允许界面可见；hide()/show()/setEnabled() 切换，destroy() 才是终结态。 */
  let enabled = true
  /** 被 hide() 主动中止的请求：收尾静默，不向页面报错。 */
  let silentlyAborted = null

  const chatUrl = transport.chatUrl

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
        // 业务回调自己报错，不能打断 SDK 的收尾
        setTimeout(() => {
          throw error
        }, 0)
      }
    }
  }

  /** 刷新窗口里的附件条。 */
  function refreshAttachments() {
    view?.setAttachments(attachments)
  }

  /** 添加一批附件（逐个上传，成功的进附件条）。 */
  async function addFiles(files) {
    const list = Array.from(files ?? [])
    if (list.length === 0) return []
    const added = []
    for (const file of list) {
      if (!file || typeof file.size !== 'number') continue
      if (attachments.length >= MAX_ATTACHMENTS) {
        view?.showNote(`最多添加 ${MAX_ATTACHMENTS} 个附件`)
        break
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        view?.showError(`附件过大：${file.name || '未命名文件'}（上限 20 MB）`)
        continue
      }
      view?.showNote(`正在上传 ${file.name || '附件'}…`)
      try {
        const result = await transport.uploadFile(file)
        if (result.ok) {
          attachments.push(result.attachment)
          added.push(result.attachment)
          refreshAttachments()
        } else {
          view?.showError(result.message)
        }
      } finally {
        view?.clearNote()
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
    if (typeof restoreText === 'string' && restoreText !== '') view?.setValue(restoreText)
    view?.showError(error.message)
    emit('error', error.toJSON())
  }

  /** 对话发送：把输入框文字与附件条一起发出去，然后清空输入区。 */
  function submit(input) {
    if (state !== 'idle') return
    const text = typeof input === 'string' ? input.trim() : ''
    if (text === '' && attachments.length === 0) {
      view?.setValue('')
      return
    }
    // biz_id 与 session_id 都必须由业务系统提供：缺失时直接拦截，不发送。
    // 多轮对话的会话由 session_id 决定：同一页面内不变，刷新页面才换。
    let roundBizId = bizId
    if (typeof page.getBizId === 'function') {
      try {
        const next = page.getBizId()
        if (typeof next === 'string' && next.trim() !== '') roundBizId = next.trim()
      } catch (error) {
        const failed = new SdkError('E_HOOK_FAILED', { detail: String(error?.message ?? error) })
        view?.setValue(text)
        view?.showError(failed.message)
        emit('error', failed.toJSON())
        return
      }
    }
    if (!roundBizId) {
      failBeforeSend(new SdkError('E_NO_BIZ_ID'), text)
      return
    }
    if (normalizeSessionId(sessionId) === '') {
      failBeforeSend(new SdkError('E_NO_SESSION_ID'), text)
      return
    }
    const outgoing = attachments.slice()
    attachments = []
    refreshAttachments()
    void send({ text, attachments: outgoing, bizId: roundBizId })
  }

  /** 语音转写所需的业务/会话标识（与 submit 同口径；失败只报错不发请求）。 */
  function resolveSpeechIds() {
    let roundBizId = bizId
    if (typeof page.getBizId === 'function') {
      try {
        const next = page.getBizId()
        if (typeof next === 'string' && next.trim() !== '') roundBizId = next.trim()
      } catch (error) {
        return { ok: false, error: new SdkError('E_HOOK_FAILED', { detail: String(error?.message ?? error) }) }
      }
    }
    if (typeof roundBizId !== 'string' || roundBizId.trim() === '') {
      return { ok: false, error: new SdkError('E_NO_BIZ_ID') }
    }
    const normalizedSession = normalizeSessionId(sessionId)
    if (normalizedSession === '') {
      return { ok: false, error: new SdkError('E_NO_SESSION_ID') }
    }
    return { ok: true, bizId: roundBizId.trim(), sessionId: normalizedSession }
  }

  /**
   * 语音转文字（平台基础服务）：调用能力域 BFF 转写入口，返回识别文本。
   * 不改变对话 state、不写对话历史；渲染层负责把 text 插入输入框，由用户确认后再提交。
   */
  async function transcribeAudio(audioBase64) {
    if (destroyed) return { ok: false, error: new SdkError('E_DESTROYED').toJSON() }
    if (state !== 'idle') {
      return { ok: false, error: new SdkError('E_BUSY', { message: '上一次请求还在进行' }).toJSON() }
    }
    const ids = resolveSpeechIds()
    if (!ids.ok) {
      view?.showError(ids.error.message)
      emit('error', ids.error.toJSON())
      return { ok: false, error: ids.error.toJSON() }
    }
    const voiceRequest = new AbortController()
    voiceController = voiceRequest
    try {
      const result = await transport.transcribe({
        sessionId: ids.sessionId,
        bizId: ids.bizId,
        audioBase64,
      }, { signal: voiceRequest.signal })
      return { ok: true, text: typeof result?.text === 'string' ? result.text : '' }
    } catch (error) {
      if (voiceRequest.signal.aborted) {
        return { ok: false, aborted: true, error: new SdkError('E_SPEECH_ABORTED').toJSON() }
      }
      const normalized = error instanceof SdkError
        ? error
        : new SdkError('E_SPEECH_FAILED', { detail: String(error?.message ?? error) })
      view?.showError(normalized.message)
      emit('error', normalized.toJSON())
      return { ok: false, error: normalized.toJSON() }
    } finally {
      if (voiceController === voiceRequest) voiceController = null
    }
  }

  async function send(input = {}) {
    if (destroyed) return { ok: false, error: new SdkError('E_DESTROYED').toJSON() }
    if (state !== 'idle') {
      return { ok: false, error: { code: 'E_BUSY', message: '上一次请求还在进行', retryable: false } }
    }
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

    // ① intake + ② assemble：取上下文、校验 biz_id/session_id
    let draft
    let request
    try {
      draft = intake({ input, hooks: page, current: { bizId, payload, sessionId }, maxAttachments: MAX_ATTACHMENTS })
      request = assemble({ ...draft, options: agentOptions })
    } catch (error) {
      const normalized =
        error instanceof SdkError ? error : new SdkError('E_NO_BIZ_ID', { detail: String(error?.message ?? error) })
      view?.showError(normalized.message)
      emit('error', normalized.toJSON())
      return { ok: false, error: normalized.toJSON() }
    }

    // 对话内容：文字 + 附件元数据；先放进窗口，再发给桥接
    if (draft.text !== '' || draft.attachments.length > 0) {
      const fileNote =
        draft.attachments.length > 0
          ? `\n（附件：${draft.attachments.map((item) => item.name ?? '附件').join('、')}）`
          : ''
      view?.say('user', (draft.text + fileNote).trim() || '（已添加附件）')
    }

    state = 'sending'
    const requestController = new AbortController()
    controller = requestController
    view?.setState(state)

    let taskId = null
    let doneResult = null
    /** 解析模式：首个非空白字符是 { 走 JSON 协议，否则走旧三段式。 */
    let parseMode = null
    let streamRaw = ''
    const emitThinking = (piece) => {
      present(view, 'thinking', piece)
      emit('thinking', { text: piece })
    }
    const emitReply = (piece) => {
      present(view, 'reply', piece)
      emit('chunk', { text: piece })
    }
    const newLegacyParser = () => createSectionParser(sections, { onThinking: emitThinking, onReply: emitReply })
    let legacyParser = newLegacyParser()
    let jsonParser = null

    /** 喂流式片段：先按首个非空白字符判定协议，再把已缓冲内容一次性交给对应解析器。 */
    const feed = (piece) => {
      streamRaw += piece
      if (parseMode === null) {
        const trimmed = streamRaw.replace(/^\uFEFF/, '').trimStart()
        if (trimmed === '') return
        parseMode = trimmed.startsWith('{') ? 'json' : 'legacy'
        if (parseMode === 'json') {
          jsonParser = createJsonSectionParser(sections, { onThinking: emitThinking, onReply: emitReply })
          jsonParser.push(streamRaw)
        } else {
          legacyParser.push(streamRaw)
        }
        return
      }
      if (parseMode === 'json') jsonParser?.push(piece)
      else legacyParser.push(piece)
    }

    /** repair 事件：修复轮不推 chunk，丢弃旧解析状态，最终结果以 done.result 为准。 */
    const resetParser = () => {
      parseMode = null
      streamRaw = ''
      legacyParser = newLegacyParser()
      jsonParser = null
    }

    /** done.result 是 gate 通过后的最终 JSON 原文：优先用它，避免流式残片影响结果。 */
    const parseDoneResult = (text) => {
      try {
        const value = JSON.parse(text)
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
        const thinking = typeof value.thinking === 'string' ? value.thinking : ''
        const reply = typeof value.reply === 'string' ? value.reply : ''
        const data = value.data === undefined ? null : value.data
        return { raw: text, thinking, reply, payload: data === null ? '' : JSON.stringify(data) }
      } catch {
        return null
      }
    }

    try {
      // ③ submit + ④ receive：发请求，事件归一
      await submitRequest(transport, request, {
        signal: requestController.signal,
        onEvent(name, data) {
          const event = receive(name, data)
          if (event.kind === 'start') {
            taskId = event.taskId
            state = 'streaming'
            view?.setState(state)
            emit('start', { taskId })
          } else if (event.kind === 'chunk') {
            if (event.piece) feed(event.piece)
          } else if (event.kind === 'repair') {
            resetParser()
            view?.showNote('输出格式未通过校验，模型正在重新整理…')
            emit('repair', { attempt: event.attempt, reason: event.reason })
          } else if (event.kind === 'done') {
            if (typeof event.result === 'string' && event.result !== '') doneResult = event.result
          } else if (event.kind === 'error') {
            throw event.error
          }
        },
      })
      // ⑤ parse（finish）：done.result 优先（gate 通过后的最终 JSON 原文），否则用流式解析结果
      let parsed
      if (typeof doneResult === 'string') {
        const fromDone = parseDoneResult(doneResult)
        if (fromDone !== null) parsed = fromDone
      }
      if (parsed === undefined) {
        if (parseMode === 'json' && jsonParser !== null) {
          const fromStream = jsonParser.finish()
          if (fromStream !== null) parsed = fromStream
        }
      }
      if (parsed === undefined) {
        // JSON 模式解析失败时回退 legacy（整段文本作为 reply），与旧 SDK 行为一致
        if (parseMode === 'json' && streamRaw !== '') legacyParser.push(streamRaw)
        const legacy = legacyParser.finish()
        parsed = {
          raw: legacy.raw,
          thinking: legacy.thinking ?? '',
          reply: legacy.reply ?? '',
          payload: legacy.payload ?? '',
        }
      }
      const applied = apply(page, parsed, taskId)
      if (applied) {
        view?.showNote(applied.note)
        if (applied.error) emit('applyError', { message: applied.error })
      }
      const resultPayload = hiddenKey ? (parsed[hiddenKey] ?? '') : (parsed.payload ?? '')
      emit('done', {
        text: parsed.reply,
        thinking: parsed.thinking,
        payload: resultPayload,
        taskId,
        applied,
      })
      return {
        ok: true,
        text: parsed.reply,
        thinking: parsed.thinking,
        payload: resultPayload,
        taskId,
        applied,
      }
    } catch (error) {
      // hide() 主动中止：静默收尾，不弹错误、不发 error 事件（历史与附件保留）
      if (silentlyAborted === requestController) {
        silentlyAborted = null
        return { ok: false, aborted: true, error: new SdkError('E_STREAM_ABORTED').toJSON() }
      }
      const normalized =
        error instanceof SdkError ? error : new SdkError('E_NETWORK', { detail: String(error?.message ?? error) })
      view?.showError(normalized.message)
      emit('error', normalized.toJSON())
      return { ok: false, error: normalized.toJSON() }
    } finally {
      if (silentlyAborted === requestController) silentlyAborted = null
      // 旧请求（含被 hide 中止的）不得覆盖新请求的状态
      if (controller === requestController) {
        controller = null
        state = 'idle'
        view?.setState(state)
      }
    }
  }

  /** 创建并绑定渲染适配器（幂等）；autoMount=true 时构造完立即挂载。 */
  function mountView() {
    if (view) {
      // hide() 之后再次 mount()：视为显式恢复可见
      if (!enabled) show()
      return view
    }
    view = viewFactory()
    view.onSend(submit)
    view.onPickFiles((files) => {
      void addFiles(files)
    })
    view.onRemoveAttachment((id) => removeAttachment(id))
    view.onTranscribe?.((audioBase64) => transcribeAudio(audioBase64))
    refreshAttachments()
    // 挂载是显式动作：实例若此前被 hide()，mount() 会恢复显示
    if (!enabled) show()
    return view
  }

  /**
   * 中止流式请求并隐藏界面，但**保留**实例、对话历史与附件。
   * 可逆：show() / mount() 恢复后能继续发送。
   */
  function hide() {
    if (destroyed || !enabled) return instance
    enabled = false
    if (controller) {
      silentlyAborted = controller
      controller.abort()
    }
    if (voiceController) {
      voiceController.abort()
      voiceController = null
    }
    // 立即归位，调用方紧接着读 state 不会看到 streaming
    state = 'idle'
    view?.setState('idle')
    view?.setVisible(false)
    return instance
  }

  /** 恢复 hide() 隐藏的界面；未挂载时为空操作（需显式 mount()）。 */
  function show() {
    if (destroyed || enabled) return instance
    enabled = true
    view?.setVisible(true)
    return instance
  }

  /** setEnabled(true/false) 等价于 show()/hide()。 */
  function setEnabled(value) {
    return value ? show() : hide()
  }

  /**
   * 销毁实例：移除宿主、解绑事件、中止请求，**不可恢复**。
   * 只想临时隐藏（可再显示、保留历史）请用 hide()。
   */
  function destroy() {
    destroyed = true
    enabled = false
    if (controller) {
      // 销毁同样静默中止：页面已不需要这条回答，不再抛 error 事件
      silentlyAborted = controller
      controller.abort()
    }
    if (voiceController) {
      voiceController.abort()
      voiceController = null
    }
    view?.destroy()
    view = null
    handlers.clear()
  }

  const instance = {
    send,
    on,
    off,
    destroy,
    hide,
    show,
    setEnabled,
    mount: mountView,
    /** 对话发送：文字 + 附件条里已上传的附件。 */
    submit,
    /** 直接添加附件（File/Blob 数组），返回上传成功的元数据。 */
    upload(files) {
      return addFiles(files)
    },
    /** 运行期替换钩子（页面脚本晚于 SDK 加载时可用） */
    setHooks(next) {
      page = next && typeof next === 'object' ? next : {}
      return instance
    },
    get hooks() {
      return page
    },
    get enabled() {
      return enabled
    },
    get state() {
      return state
    },
    get sessionId() {
      return normalizeSessionId(sessionId)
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

  if (autoMount) mountView()
  return instance
}
