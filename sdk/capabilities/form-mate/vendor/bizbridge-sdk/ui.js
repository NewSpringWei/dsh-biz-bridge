/**
 * 触发器 + 输出区（主干 v0）。
 *
 * 用 Shadow DOM 把样式关在内部，宿主只有一个 <div>，不碰业务页面的 CSS。
 * B2 分支才加消息流、输入框、停止按钮。
 */

const STYLE = `
:host { all: initial; }
.wrap {
  position: fixed; right: 20px; bottom: 20px; z-index: 2147483000;
  font: 13px/1.6 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
  display: flex; flex-direction: column; align-items: flex-end; gap: 8px;
}
.panel {
  width: 360px; max-height: 320px; overflow: auto;
  background: #fff; color: #1f2328; border-radius: 10px;
  border: 1px solid rgba(0,0,0,0.12);
  box-shadow: 0 8px 24px rgba(0,0,0,0.14);
  padding: 12px; white-space: pre-wrap; word-break: break-word;
  display: none;
}
.panel.open { display: block; }
.panel.err { border-color: rgba(220,38,38,0.5); color: #b91c1c; }
.btn {
  appearance: none; border: 1px solid rgba(0,0,0,0.12); cursor: pointer;
  background: #fff; color: #1f2328; border-radius: 999px;
  padding: 8px 16px; font-size: 13px; line-height: 1;
  box-shadow: 0 4px 14px rgba(0,0,0,0.12);
}
.btn:hover { border-color: rgba(0,0,0,0.24); }
.note {
  max-width: 360px; padding: 6px 10px; border-radius: 8px;
  background: rgba(240,242,245,0.96); color: #57606a;
  font-size: 12px; line-height: 1.5; display: none;
  border: 1px solid rgba(0,0,0,0.08);
}
.note.show { display: block; }
.btn[data-busy="1"] { opacity: 0.6; cursor: default; }
`

export function mount(options) {
  const { container, labels, onClick } = options
  const host = document.createElement('div')
  host.setAttribute('data-bizbridge', labels.slug)

  const root = host.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = STYLE

  const wrap = document.createElement('div')
  wrap.className = 'wrap'

  const panel = document.createElement('div')
  panel.className = 'panel'

  const note = document.createElement('div')
  note.className = 'note'

  const button = document.createElement('button')
  button.className = 'btn'
  button.type = 'button'
  button.textContent = labels.trigger
  button.addEventListener('click', () => onClick())

  wrap.appendChild(panel)
  wrap.appendChild(note)
  wrap.appendChild(button)
  root.appendChild(style)
  root.appendChild(wrap)
  ;(container ?? document.body).appendChild(host)

  return {
    /** @param {'idle'|'sending'|'streaming'} state */
    setState(state) {
      const busy = state !== 'idle'
      button.dataset.busy = busy ? '1' : '0'
      button.disabled = busy
      if (busy) panel.classList.add('open')
    },
    appendText(text) {
      panel.classList.remove('err')
      panel.textContent += text
      panel.scrollTop = panel.scrollHeight
    },
    showError(message) {
      panel.classList.add('open', 'err')
      panel.textContent = message
      panel.scrollTop = panel.scrollHeight
    },
    /** 面板下方的浅色提示（如「已回填 4 个字段」），不覆盖正文本 */
    showNote(text) {
      note.textContent = text
      note.classList.add('show')
    },
    clearNote() {
      note.classList.remove('show')
      note.textContent = ''
    },
    clear() {
      panel.classList.remove('err')
      panel.textContent = ''
      note.classList.remove('show')
      note.textContent = ''
    },
    open() {
      panel.classList.add('open')
    },
    destroy() {
      host.remove()
    },
  }
}
