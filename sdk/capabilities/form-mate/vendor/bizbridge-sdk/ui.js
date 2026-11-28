/**
 * 触发器 + 对话面板（视觉对齐 jsxmsp 填表助手窗口）。
 *
 * 用 Shadow DOM 把样式关在内部，宿主只有一个 <div>，不碰业务页面的 CSS。
 * 本文件只负责「长什么样」与「输入怎么收集」：圆形入口、右侧抽屉、标题栏、消息气泡、
 * 附件条、输入区、等待动画；抓页面、上传、请求、回填都在内核里。
 *
 * 兼容旧内核的接口：setState / appendText / showError / showNote / clearNote / clear / open / destroy
 * 对话交互接口：say(role, text) / setAttachments(list) / onSend(fn) / onPickFiles(fn) /
 *              onRemoveAttachment(fn) / setValue(v) / value() / focus()
 * 三段回复接口：appendThinking(text) 写可折叠的思考块，appendReply(text) 写自然语言气泡；
 *              appendText 是 appendReply 的兼容别名。
 */

const STYLE = `
:host { all: initial; }
.fab {
  position: fixed; right: 26px; bottom: 26px; width: 56px; height: 56px; border-radius: 50%;
  border: 0; background: linear-gradient(140deg, #2b7fd8, #1c5fa8); color: #fff;
  font-size: 26px; line-height: 1; cursor: pointer; z-index: 2147483000;
  box-shadow: 0 6px 18px rgba(28, 95, 168, .42); transition: transform .18s;
}
.fab:hover { transform: scale(1.07); }
.fab[data-busy="1"] { opacity: .6; cursor: default; transform: none; }
.fab .tip {
  position: absolute; right: 66px; top: 14px; white-space: nowrap; background: #1f2937;
  color: #fff; font-size: 12px; padding: 4px 9px; border-radius: 4px; opacity: 0;
  pointer-events: none; transition: opacity .18s;
}
.fab:hover .tip { opacity: 1; }
.drawer {
  position: fixed; right: 22px; bottom: 96px; top: 92px; width: 480px;
  max-width: calc(100vw - 44px); background: #fff; border: 1px solid #cfdcea;
  border-radius: 10px; overflow: hidden; display: flex; flex-direction: column;
  box-shadow: 0 10px 34px rgba(20, 60, 120, .2); opacity: 0;
  transform: translateY(12px) scale(.98); pointer-events: none;
  transition: opacity .2s, transform .2s; z-index: 2147482999;
  font: 13px/1.6 "Microsoft YaHei", "Segoe UI", sans-serif; color: #333;
}
.drawer.open { opacity: 1; transform: none; pointer-events: auto; }
.hd {
  display: flex; align-items: center; gap: 8px; padding: 11px 14px; color: #fff;
  background: linear-gradient(120deg, #123a6b, #1e5490);
}
.hd b { font-size: 14px; }
.hd button {
  margin-left: auto; background: transparent; border: 0; color: #fff;
  font-size: 20px; line-height: 1; cursor: pointer;
}
.msgs { flex: 1; overflow: auto; padding: 12px; background: #f7fafd; }
.msg { display: flex; gap: 8px; margin-bottom: 12px; }
.msg.user { flex-direction: row-reverse; }
.who {
  flex: 0 0 28px; height: 28px; border-radius: 50%; color: #fff; font-size: 11px;
  display: flex; align-items: center; justify-content: center; background: #2b7fd8;
}
.msg.user .who { background: #5b7a9d; }
.bubble {
  background: #fff; border: 1px solid #dbe5ef; border-radius: 6px; padding: 8px 10px;
  font-size: 12.5px; white-space: pre-wrap; word-break: break-word; flex: 1; min-width: 0;
  max-width: 86%;
}
.msg.user .bubble { flex: 0 1 auto; background: #eaf3fd; border-color: #cfe2f7; }
.bubble.err { border-color: #f3c2bd; background: #fef3f2; color: #b42318; }
.bubble .files-line { margin-top: 5px; color: #4d6a8a; font-size: 11.5px; }
.wait { display: flex; align-items: center; gap: 7px; color: #7b8794; font-size: 12px; }
.wait .dots { display: inline-flex; gap: 3px; flex: 0 0 auto; }
.wait .dots i {
  width: 6px; height: 6px; border-radius: 50%; background: #6fa8e0;
  animation: blip 1.2s infinite ease-in-out;
}
.wait .dots i:nth-child(2) { animation-delay: .15s; }
.wait .dots i:nth-child(3) { animation-delay: .3s; }
@keyframes blip {
  0%, 80%, 100% { opacity: .25; transform: translateY(0); }
  40% { opacity: 1; transform: translateY(-2px); }
}
.files {
  display: none; flex-wrap: wrap; gap: 6px; padding: 8px 12px 0; background: #fff;
  border-top: 1px solid #e6eef7;
}
.files.show { display: flex; }
.chip {
  display: inline-flex; align-items: center; gap: 5px; max-width: 100%;
  background: #eef4fb; border: 1px solid #cfe2f7; border-radius: 12px; padding: 2px 8px;
  font-size: 11.5px; color: #33506d;
}
.chip b { font-weight: 600; max-width: 210px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip span { color: #7b8794; }
.chip button {
  border: 0; background: transparent; color: #7b8794; cursor: pointer;
  font-size: 14px; line-height: 1; padding: 0 1px;
}
.chip button:hover { color: #b42318; }
.composer { border-top: 1px solid #dbe5ef; padding: 10px; background: #fff; }
.composer textarea {
  width: 100%; box-sizing: border-box; min-height: 86px; max-height: 200px; resize: vertical;
  border: 1px solid #cfdcea; border-radius: 6px; padding: 8px 10px; font: inherit;
  font-size: 12.5px; color: #333; outline: none; background: #fbfdff;
}
.composer textarea:focus { border-color: #2b7fd8; background: #fff; }
.composer textarea:disabled { background: #f2f5f9; color: #98a4b3; }
.row { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.row .grow { flex: 1; }
.btn {
  border: 1px solid #2b7fd8; background: #2b7fd8; color: #fff; border-radius: 4px;
  padding: 5px 14px; font: inherit; font-size: 12.5px; cursor: pointer;
}
.btn:hover { background: #246cb8; }
.btn:disabled { opacity: .55; cursor: default; }
.btn.ghost { background: #fff; color: #2b7fd8; }
.btn.ghost:hover { background: #eef4fb; }
.btn.icon { padding: 4px 8px; display: inline-flex; align-items: center; justify-content: center; }
.hint { color: #98a4b3; font-size: 11.5px; }
.stat {
  display: none; padding: 8px 12px; border-top: 1px solid #dbe5ef; background: #fff;
  color: #7b8794; font-size: 11.5px;
}
.stat.show { display: block; }
.think { display: none; margin: 0 0 6px; border-left: 3px solid #c9dcef; background: #f3f8fd; border-radius: 0 4px 4px 0; }
.think.has { display: block; }
.think-hd {
  width: 100%; text-align: left; border: 0; background: transparent; color: #4d6a8a;
  font: inherit; font-size: 11.5px; padding: 4px 8px; cursor: pointer;
}
.think-hd::before { content: '▸'; display: inline-block; margin-right: 4px; transition: transform .15s; }
.think.open .think-hd::before { transform: rotate(90deg); }
.think-body {
  display: none; padding: 0 8px 6px; color: #5d7288; font-size: 11.8px;
  white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow: auto;
}
.think.open .think-body { display: block; }
`

function formatBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export function mount(options) {
  const { container, labels, onClick } = options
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
  hdTitle.textContent = '智能填表助手'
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
  input.placeholder = '描述你要填的内容，或粘贴申报资料正文…'
  input.rows = 3
  const row = document.createElement('div')
  row.className = 'row'
  const attachBtn = document.createElement('button')
  attachBtn.className = 'btn ghost'
  attachBtn.type = 'button'
  attachBtn.textContent = '📎 添加附件'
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
  hint.textContent = 'Enter 发送 · Shift+Enter 换行'
  const sendBtn = document.createElement('button')
  sendBtn.className = 'btn'
  sendBtn.type = 'button'
  sendBtn.textContent = '发送'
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
      if (!busy) input.focus()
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
   * 结构化数据段不进界面（由内核解析后交给业务页面回填）。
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
    if (!value) input.focus()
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

  addBubble('我是填表助手：把申报资料贴进来或添加附件，我看完就帮你填；也可以直接说「帮我补全表单」。')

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
        showWait(state === 'sending' ? '正在读取页面表单…' : '模型处理中…')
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
