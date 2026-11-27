/**
 * 触发器 + 对话面板（视觉对齐 jsxmsp 填表助手窗口）。
 *
 * 用 Shadow DOM 把样式关在内部，宿主只有一个 <div>，不碰业务页面的 CSS。
 * 本文件只负责「长什么样」：圆形入口、右侧抽屉、标题栏、消息气泡、等待动画、状态条；
 * 抓取页面、请求、回填都在内核里，对外接口保持不变：
 *   setState / appendText / showError / showNote / clearNote / clear / open / destroy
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
.who {
  flex: 0 0 28px; height: 28px; border-radius: 50%; color: #fff; font-size: 11px;
  display: flex; align-items: center; justify-content: center; background: #2b7fd8;
}
.bubble {
  background: #fff; border: 1px solid #dbe5ef; border-radius: 6px; padding: 8px 10px;
  font-size: 12.5px; white-space: pre-wrap; word-break: break-word; flex: 1; min-width: 0;
}
.bubble.err { border-color: #f3c2bd; background: #fef3f2; color: #b42318; }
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
.stat {
  display: none; padding: 8px 12px; border-top: 1px solid #dbe5ef; background: #fff;
  color: #7b8794; font-size: 11.5px;
}
.stat.show { display: block; }
`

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

  const stat = document.createElement('div')
  stat.className = 'stat'

  drawer.append(hd, msgs, stat)
  root.append(style, fab, drawer)
  ;(container ?? document.body).appendChild(host)

  let busy = false
  /** 当前流式气泡（一次请求内复用）。 */
  let stream = null
  /** 等待指示器节点与文案节点。 */
  let wait = null

  const scroll = () => {
    msgs.scrollTop = msgs.scrollHeight
  }
  const atBottom = () => msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 40

  function setOpen(value) {
    drawer.classList.toggle('open', value)
    drawer.setAttribute('aria-hidden', String(!value))
    if (value) scroll()
  }

  function addBubble(text, isError) {
    const stick = atBottom()
    const row = document.createElement('div')
    row.className = 'msg'
    const who = document.createElement('div')
    who.className = 'who'
    who.textContent = 'AI'
    const bubble = document.createElement('div')
    bubble.className = 'bubble' + (isError ? ' err' : '')
    if (text) bubble.textContent = text
    row.append(who, bubble)
    msgs.appendChild(row)
    if (stick) scroll()
    return bubble
  }

  function removeWait() {
    if (wait === null) return
    wait.row.remove()
    wait = null
  }

  function showWait(text) {
    removeWait()
    const row = document.createElement('div')
    row.className = 'msg'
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
    row.append(who, bubble)
    msgs.appendChild(row)
    wait = { row, label }
    scroll()
  }

  function clearNote() {
    stat.classList.remove('show')
    stat.textContent = ''
  }

  addBubble('我是填表助手：点右下角的按钮，我会读取当前表单，把缺的字段补上。')

  fab.addEventListener('click', () => {
    if (busy) return
    setOpen(true)
    onClick()
  })

  return {
    /** @param {'idle'|'sending'|'streaming'} state */
    setState(state) {
      busy = state !== 'idle'
      fab.dataset.busy = busy ? '1' : '0'
      fab.disabled = busy
      if (busy) {
        setOpen(true)
        stream = null
        showWait(state === 'sending' ? '正在读取页面表单…' : '模型处理中…')
      } else {
        removeWait()
      }
    },
    appendText(text) {
      removeWait()
      if (stream === null) stream = addBubble('')
      stream.textContent += text
      scroll()
    },
    showError(message) {
      removeWait()
      stream = null
      addBubble(String(message ?? '出错了'), true)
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
    destroy() {
      host.remove()
    },
  }
}
