/**
 * render 层入口：实现 capability 的 view 端口（触发器 + 对话面板）。
 *
 * 用 Shadow DOM 把样式关在内部，宿主只有一个 <div>，不碰业务页面的 CSS。
 * 本文件只负责「长什么样」与「输入怎么收集」；请求、解析、回填都在能力层。
 * 所有面向用户的文案都由装配点通过 labels 注入（能力 profile 提供），这里只有中性兜底。
 */

import { formatBytes, STYLE } from './style.js'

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
  // 语音输入入口：本轮只有图标与点击位，不接麦克风能力。
  const voiceBtn = document.createElement('button')
  voiceBtn.className = 'btn ghost icon'
  voiceBtn.type = 'button'
  voiceBtn.title = '语音输入（暂未接入）'
  voiceBtn.setAttribute('aria-label', '语音输入（暂未接入）')
  voiceBtn.innerHTML =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/></svg>'
  voiceBtn.addEventListener('click', () => {
    // 语音输入占位：点击不触发任何行为。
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

  const scroll = () => {
    msgs.scrollTop = msgs.scrollHeight
  }
  const atBottom = () => msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 40

  function setOpen(value) {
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
  }

  function setBusy(value) {
    busy = value
    sendBtn.disabled = value
    attachBtn.disabled = value
    input.disabled = value
    fab.dataset.busy = value ? '1' : '0'
    fab.disabled = value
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
    host.hidden = !next
    host.style.display = next ? '' : 'none'
    if (!next) setOpen(false)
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
    if (busy) return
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
      removeWait()
      stream = null
      addBubble(String(message ?? '出错了'), 'error')
      setOpen(true)
      scroll()
    },
    /** 面板下方的浅色提示（如「已回填 4 个字段」）。 */
    showNote(text) {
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
      host.remove()
    },
  }
}
