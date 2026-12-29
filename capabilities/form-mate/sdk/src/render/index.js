/**
 * render 层入口：实现 capability 的 view 端口（触发器 + 对话面板）。
 *
 * 用 Shadow DOM 把样式关在内部，宿主只有一个 <div>，不碰业务页面的 CSS。
 * 本文件只负责「长什么样」与「输入怎么收集」；请求、解析、回填都在能力层。
 * 所有面向用户的文案都由装配点通过 labels 注入（能力 profile 提供），这里只有中性兜底。
 */

import { formatBytes, STYLE } from './style.js'
import { blobToWavBase64, canRecordAudio, createVoiceRecorder } from './voice.js'

/** 中性兜底文案：装配点总会用能力 profile 覆盖。 */
const DEFAULT_LABELS = {
  slug: 'capability',
  trigger: '助手',
  title: '助手',
  placeholder: '输入内容…',
  welcome: '你好，我能帮你做什么？',
  hint: 'Enter 发送 · Shift+Enter 换行',
  attach: '添加附件',
  send: '发送',
  voice: '语音输入',
  voiceStop: '停止录音',
  voiceRecording: '正在录音… 点击麦克风停止',
  voiceTranscribing: '正在识别语音…',
  voiceUnsupported: '当前浏览器不支持麦克风录音（需 HTTPS 或 localhost）',
  voiceDenied: '无法使用麦克风：请检查浏览器权限',
  voiceFailed: '录音失败，请检查麦克风后重试',
  voiceEmpty: '没有识别到语音，请重试',
  waitingSending: '正在处理…',
  waitingStreaming: '模型处理中…',
}

/**
 * @param {{ container?: Element, labels?: object, onClick?: Function }} options
 * @returns {import('../capability/ports.js').View}
 */
export function createView(options = {}) {
  const labels = { ...DEFAULT_LABELS, ...(options.labels ?? {}) }
  const { container, onClick } = options

  const host = document.createElement('div')
  host.setAttribute('data-bizbridge', labels.slug)

  const root = host.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = STYLE

  const fab = document.createElement('button')
  fab.className = 'fab'
  fab.type = 'button'
  fab.title = labels.trigger
  fab.appendChild(document.createTextNode('🤖'))
  const tip = document.createElement('span')
  tip.className = 'tip'
  tip.textContent = labels.trigger
  fab.appendChild(tip)

  const drawer = document.createElement('aside')
  drawer.className = 'drawer'
  drawer.setAttribute('aria-hidden', 'true')

  const hd = document.createElement('div')
  hd.className = 'hd'
  const hdIcon = document.createElement('span')
  hdIcon.textContent = '🤖'
  const hdTitle = document.createElement('b')
  hdTitle.textContent = labels.title
  const close = document.createElement('button')
  close.type = 'button'
  close.textContent = '×'
  close.title = '收起'
  close.addEventListener('click', () => setOpen(false))
  hd.append(hdIcon, hdTitle, close)

  const msgs = document.createElement('div')
  msgs.className = 'msgs'

  const files = document.createElement('div')
  files.className = 'files'

  const composer = document.createElement('div')
  composer.className = 'composer'
  const input = document.createElement('textarea')
  input.placeholder = labels.placeholder
  input.rows = 3
  const row = document.createElement('div')
  row.className = 'row'
  const attachBtn = document.createElement('button')
  attachBtn.className = 'btn ghost'
  attachBtn.type = 'button'
  attachBtn.textContent = labels.attach
  // 麦克风入口：录音 → 能力域转写（平台基础服务）→ 文字回填输入框；不自动发送。
  const MIC_ICON =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/></svg>'
  const STOP_ICON =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>'
  const voiceBtn = document.createElement('button')
  voiceBtn.className = 'btn ghost icon'
  voiceBtn.type = 'button'
  voiceBtn.title = labels.voice
  voiceBtn.setAttribute('aria-label', labels.voice)
  voiceBtn.innerHTML = MIC_ICON
  voiceBtn.addEventListener('click', () => {
    void onVoiceButtonClick()
  })
  const grow = document.createElement('span')
  grow.className = 'grow'
  const hint = document.createElement('span')
  hint.className = 'hint'
  hint.textContent = labels.hint
  const sendBtn = document.createElement('button')
  sendBtn.className = 'btn'
  sendBtn.type = 'button'
  sendBtn.textContent = labels.send
  row.append(attachBtn, voiceBtn, grow, hint, sendBtn)
  const fileInput = document.createElement('input')
  fileInput.type = 'file'
  fileInput.multiple = true
  fileInput.style.display = 'none'
  composer.append(input, row, fileInput)

  const stat = document.createElement('div')
  stat.className = 'stat'

  drawer.append(hd, msgs, files, composer, stat)
  root.append(style, fab, drawer)
  ;(container ?? document.body).appendChild(host)

  let busy = false
  /** 宿主是否可见（hide() 只切可见性，不销毁 DOM）。 */
  let visible = true
  /** 当前流式气泡（一次请求内复用）。 */
  let stream = null
  /** 等待指示器节点与文案节点。 */
  let wait = null
  /** 已挂着的附件（渲染用）。 */
  let attachmentList = []
  /** 回调。 */
  let onSendHandler = null
  let onPickFilesHandler = null
  let onRemoveAttachmentHandler = null
  let onTranscribeHandler = null
  /** 语音状态：idle | starting（等待麦克风授权）| recording | transcribing */
  let voiceState = 'idle'
  /** 每次录音/取消递增；晚到的异步回调据此失效。 */
  let voiceSession = 0
  let voiceRecorder = null
  let voiceNoteActive = false

  const scroll = () => {
    msgs.scrollTop = msgs.scrollHeight
  }
  const atBottom = () => msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 40

  function setOpen(value) {
    if (!value && voiceState !== 'idle') cancelVoice()
    drawer.classList.toggle('open', value)
    drawer.setAttribute('aria-hidden', String(!value))
    if (value) {
      scroll()
      if (!busy && visible) input.focus()
    }
  }

  function addBubble(text, kind) {
    const stick = atBottom()
    const rowEl = document.createElement('div')
    rowEl.className = 'msg' + (kind === 'user' ? ' user' : '')
    const who = document.createElement('div')
    who.className = 'who'
    who.textContent = kind === 'user' ? '我' : 'AI'
    const bubble = document.createElement('div')
    bubble.className = 'bubble' + (kind === 'error' ? ' err' : '')
    if (text) bubble.textContent = text
    rowEl.append(who, bubble)
    msgs.appendChild(rowEl)
    if (stick) scroll()
    return bubble
  }

  /**
   * 流式回答消息：一条消息里先放「思考过程」折叠块，再放自然语言气泡。
   * 结构化数据段不进界面（由能力层解析后交给业务页面回填）。
   */
  function ensureAnswer() {
    if (stream !== null) return stream
    const stick = atBottom()
    const rowEl = document.createElement('div')
    rowEl.className = 'msg'
    const who = document.createElement('div')
    who.className = 'who'
    who.textContent = 'AI'
    const bubble = document.createElement('div')
    bubble.className = 'bubble'
    const think = document.createElement('div')
    think.className = 'think'
    const thinkHd = document.createElement('button')
    thinkHd.className = 'think-hd'
    thinkHd.type = 'button'
    thinkHd.textContent = '思考过程'
    const thinkBody = document.createElement('div')
    thinkBody.className = 'think-body'
    think.append(thinkHd, thinkBody)
    const reply = document.createElement('div')
    reply.className = 'reply'
    bubble.append(think, reply)
    rowEl.append(who, bubble)
    msgs.appendChild(rowEl)
    thinkHd.addEventListener('click', () => {
      think.classList.toggle('open')
      scroll()
    })
    stream = { row: rowEl, bubble, think, thinkBody, reply }
    if (stick) scroll()
    return stream
  }

  function appendThinking(text) {
    if (text === '') return
    removeWait()
    const answer = ensureAnswer()
    answer.think.classList.add('has', 'open')
    answer.thinkBody.textContent += text
    scroll()
  }

  function appendReply(text) {
    if (text === '') return
    removeWait()
    ensureAnswer().reply.textContent += text
    scroll()
  }

  function removeWait() {
    if (wait === null) return
    wait.row.remove()
    wait = null
  }

  function showWait(text) {
    removeWait()
    const rowEl = document.createElement('div')
    rowEl.className = 'msg'
    const who = document.createElement('div')
    who.className = 'who'
    who.textContent = 'AI'
    const bubble = document.createElement('div')
    bubble.className = 'bubble'
    const line = document.createElement('div')
    line.className = 'wait'
    const dots = document.createElement('span')
    dots.className = 'dots'
    for (let i = 0; i < 3; i += 1) dots.appendChild(document.createElement('i'))
    const label = document.createElement('span')
    label.className = 'wait-text'
    label.textContent = text
    line.append(dots, label)
    bubble.appendChild(line)
    rowEl.append(who, bubble)
    msgs.appendChild(rowEl)
    wait = { row: rowEl, label }
    scroll()
  }

  function clearNote() {
    stat.classList.remove('show')
    stat.textContent = ''
    voiceNoteActive = false
  }

  function showVoiceNote(text) {
    stat.textContent = text
    stat.classList.add('show')
    voiceNoteActive = true
  }

  function updateVoiceUi() {
    const active = voiceState !== 'idle'
    const recording = voiceState === 'recording'
    voiceBtn.disabled = busy || voiceState === 'starting' || voiceState === 'transcribing'
    voiceBtn.dataset.recording = recording ? '1' : '0'
    const label = recording ? labels.voiceStop : labels.voice
    voiceBtn.title = label
    voiceBtn.setAttribute('aria-label', label)
    voiceBtn.innerHTML = recording ? STOP_ICON : MIC_ICON
    sendBtn.disabled = busy || active
    attachBtn.disabled = busy || active
  }

  /** 取消当前录音/识别（隐藏、销毁、发送对话前调用）。 */
  function cancelVoice() {
    voiceSession += 1
    if (voiceRecorder !== null) {
      try {
        voiceRecorder.cancel()
      } catch {
        // 已结束的录音忽略
      }
      voiceRecorder = null
    }
    if (voiceState !== 'idle') {
      voiceState = 'idle'
      if (voiceNoteActive) clearNote()
    }
    updateVoiceUi()
  }

  async function startVoice() {
    if (busy || !visible || voiceState !== 'idle') return
    if (!canRecordAudio()) {
      showUiError(labels.voiceUnsupported)
      return
    }
    const session = ++voiceSession
    voiceState = 'starting'
    updateVoiceUi()
    let recorder
    try {
      recorder = await createVoiceRecorder()
    } catch (error) {
      if (voiceSession !== session) return
      voiceState = 'idle'
      updateVoiceUi()
      const denied = error?.name === 'NotAllowedError' || error?.name === 'SecurityError'
      showUiError(denied ? labels.voiceDenied : labels.voiceFailed)
      return
    }
    if (voiceSession !== session || !visible || busy) {
      try {
        recorder.cancel()
      } catch {
        // 忽略
      }
      return
    }
    voiceRecorder = recorder
    voiceState = 'recording'
    updateVoiceUi()
    showVoiceNote(labels.voiceRecording)
  }

  async function stopVoice() {
    if (voiceState !== 'recording' || voiceRecorder === null) return
    const session = voiceSession
    const recorder = voiceRecorder
    voiceRecorder = null
    voiceState = 'transcribing'
    updateVoiceUi()
    showVoiceNote(labels.voiceTranscribing)
    try {
      const blob = await recorder.stop()
      if (voiceSession !== session) return
      const audioBase64 = await blobToWavBase64(blob)
      if (voiceSession !== session) return
      const result = typeof onTranscribeHandler === 'function'
        ? await onTranscribeHandler(audioBase64)
        : { ok: false }
      if (voiceSession !== session) return
      voiceState = 'idle'
      if (voiceNoteActive) clearNote()
      updateVoiceUi()
      if (result?.ok === true && typeof result.text === 'string') {
        if (result.text.trim() === '') {
          showNote(labels.voiceEmpty)
        } else {
          insertValue(result.text)
        }
        input.focus()
      }
    } catch (error) {
      if (voiceSession !== session) return
      voiceState = 'idle'
      if (voiceNoteActive) clearNote()
      updateVoiceUi()
      showUiError(labels.voiceFailed)
    }
  }

  function onVoiceButtonClick() {
    if (busy || !visible) return
    if (voiceState === 'idle') {
      void startVoice()
      return
    }
    if (voiceState === 'recording') void stopVoice()
  }

  function showUiError(message) {
    removeWait()
    stream = null
    addBubble(String(message ?? '出错了'), 'error')
    setOpen(true)
    scroll()
  }

  /** 把识别文字插入输入框当前光标处；与已有内容相邻时补空格。 */
  function insertValue(text) {
    const value = String(text ?? '')
    if (value === '') return
    const current = input.value
    const start = typeof input.selectionStart === 'number' ? input.selectionStart : current.length
    const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : start
    const before = current.slice(0, start)
    const after = current.slice(end)
    const sepBefore = before !== '' && !/\s$/.test(before) ? ' ' : ''
    const sepAfter = after !== '' && !/^\s/.test(after) ? ' ' : ''
    input.value = before + sepBefore + value + sepAfter + after
    const caret = (before + sepBefore + value).length
    try {
      input.setSelectionRange(caret, caret)
    } catch {
      // 某些输入控件不支持 selection 时忽略
    }
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  function setBusy(value) {
    busy = value
    if (value && voiceState !== 'idle') cancelVoice()
    input.disabled = value
    fab.dataset.busy = value ? '1' : '0'
    fab.disabled = value
    updateVoiceUi()
    if (!value && visible) input.focus()
  }

  /**
   * 只切换宿主可见性：不销毁 DOM、不清消息、不丢附件；幂等。
   * 隐藏时若抽屉开着，先收起。
   */
  function setVisible(value) {
    const next = value !== false
    if (next === visible) return
    visible = next
    if (!next) {
      cancelVoice()
      setOpen(false)
    }
    host.hidden = !next
    host.style.display = next ? '' : 'none'
  }

  function renderAttachments() {
    files.textContent = ''
    files.classList.toggle('show', attachmentList.length > 0)
    for (const item of attachmentList) {
      const chip = document.createElement('span')
      chip.className = 'chip'
      const name = document.createElement('b')
      name.textContent = item.name ?? '附件'
      name.title = item.name ?? '附件'
      const size = document.createElement('span')
      size.textContent = formatBytes(item.bytes)
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.textContent = '×'
      remove.title = '移除附件'
      remove.addEventListener('click', () => {
        if (typeof onRemoveAttachmentHandler === 'function') onRemoveAttachmentHandler(item.id, item)
      })
      chip.append(name, size, remove)
      files.appendChild(chip)
    }
  }

  function submit() {
    if (busy || voiceState !== 'idle') return
    const text = input.value.trim()
    if (text === '' && attachmentList.length === 0) {
      input.focus()
      return
    }
    input.value = ''
    if (typeof onSendHandler === 'function') onSendHandler(text)
  }

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault()
      submit()
    }
  })
  sendBtn.addEventListener('click', submit)
  attachBtn.addEventListener('click', () => fileInput.click())
  fileInput.addEventListener('change', () => {
    const picked = Array.from(fileInput.files ?? [])
    fileInput.value = ''
    if (picked.length > 0 && typeof onPickFilesHandler === 'function') onPickFilesHandler(picked)
  })

  addBubble(labels.welcome)

  fab.addEventListener('click', () => {
    setOpen(true)
    if (typeof onClick === 'function') onClick()
  })

  updateVoiceUi()

  return {
    /** @param {'idle'|'sending'|'streaming'} state */
    setState(state) {
      const nextBusy = state !== 'idle'
      setBusy(nextBusy)
      if (nextBusy) {
        setOpen(true)
        stream = null
        showWait(state === 'sending' ? labels.waitingSending : labels.waitingStreaming)
      } else {
        removeWait()
        // 收尾后把思考过程折叠起来（回复保持展开），用户可点开回看
        if (stream !== null) stream.think.classList.remove('open')
      }
    },
    /** 兼容旧内核：没有三段标记时，正文全部当自然语言回复。 */
    appendText(text) {
      appendReply(text)
    },
    appendThinking,
    appendReply,
    showError(message) {
      showUiError(message)
    },
    /** 面板下方的浅色提示（如「已回填 4 个字段」）。 */
    showNote(text) {
      voiceNoteActive = false
      stat.textContent = text
      stat.classList.add('show')
    },
    clearNote,
    clear() {
      removeWait()
      msgs.textContent = ''
      stream = null
      clearNote()
    },
    open() {
      setOpen(true)
    },
    close() {
      setOpen(false)
    },
    setVisible,
    say(role, text) {
      addBubble(String(text ?? ''), role === 'user' ? 'user' : 'bot')
    },
    setBusy,
    setAttachments(list) {
      attachmentList = Array.isArray(list) ? list.slice() : []
      renderAttachments()
    },
    onSend(fn) {
      onSendHandler = typeof fn === 'function' ? fn : null
    },
    onPickFiles(fn) {
      onPickFilesHandler = typeof fn === 'function' ? fn : null
    },
    onRemoveAttachment(fn) {
      onRemoveAttachmentHandler = typeof fn === 'function' ? fn : null
    },
    onTranscribe(fn) {
      onTranscribeHandler = typeof fn === 'function' ? fn : null
    },
    insertValue,
    setValue(value) {
      input.value = String(value ?? '')
    },
    value() {
      return input.value
    },
    focus() {
      input.focus()
    },
    destroy() {
      cancelVoice()
      host.remove()
    },
  }
}
