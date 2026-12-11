/**
 * form-mate SDK 单测（不依赖浏览器）。
 *
 * 覆盖两层的「挂载责任」语义：
 * - 能力层：hide() 静默中止进行中的请求、show() 恢复、destroy() 终结；
 * - 渲染层：setVisible() 只切宿主可见性，不销毁 DOM、不清消息、幂等。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createCapability } from '../capabilities/form-mate/sdk/src/capability/index.js'
import { createView } from '../capabilities/form-mate/sdk/src/render/index.js'

/** 最小 DOM 桩：只实现 render 用到的那几个 API。 */
class FakeNode {
  constructor(tagName) {
    this.tagName = tagName
    this.children = []
    this.parentNode = null
    this._text = ''
    this._html = ''
    this._classes = new Set()
    this._listeners = new Map()
    this.style = {}
    this.dataset = {}
    this.attributes = {}
    this.value = ''
    this.disabled = false
    this.hidden = false
    this.files = []
    this.scrollTop = 0
    this.scrollHeight = 0
    this.clientHeight = 0
    this.shadowRoot = null
    this.classList = {
      add: (...names) => {
        for (const name of names) this._classes.add(name)
      },
      remove: (...names) => {
        for (const name of names) this._classes.delete(name)
      },
      contains: (name) => this._classes.has(name),
      toggle: (name, force) => {
        const next = force === undefined ? !this._classes.has(name) : force === true
        if (next) this._classes.add(name)
        else this._classes.delete(name)
        return next
      },
    }
  }

  get className() {
    return [...this._classes].join(' ')
  }

  set className(value) {
    this._classes = new Set(String(value).split(/\s+/).filter(Boolean))
  }

  get textContent() {
    return this._text
  }

  set textContent(value) {
    this._text = String(value)
    this.children = []
  }

  get innerHTML() {
    return this._html
  }

  set innerHTML(value) {
    this._html = String(value)
  }

  appendChild(child) {
    child.parentNode = this
    this.children.push(child)
    return child
  }

  append(...nodes) {
    for (const node of nodes) this.appendChild(node)
  }

  remove() {
    if (!this.parentNode) return
    const index = this.parentNode.children.indexOf(this)
    if (index >= 0) this.parentNode.children.splice(index, 1)
    this.parentNode = null
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value)
  }

  getAttribute(name) {
    return this.attributes[name] ?? null
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, [])
    this._listeners.get(type).push(fn)
  }

  dispatch(type, event = {}) {
    for (const fn of this._listeners.get(type) ?? []) fn(event)
  }

  click() {
    this.dispatch('click')
  }

  focus() {}

  attachShadow() {
    this.shadowRoot = new FakeNode('shadow-root')
    return this.shadowRoot
  }
}

const document = {
  body: new FakeNode('body'),
  createElement: (tagName) => new FakeNode(tagName),
  createTextNode: (text) => {
    const node = new FakeNode('#text')
    node.textContent = text
    return node
  },
}
globalThis.document = document

const PROFILE = {
  sections: [
    { key: 'thinking', token: '【思考】', display: 'thinking' },
    { key: 'reply', token: '【回复】', display: 'reply' },
    { key: 'payload', token: '【数据】', display: 'hidden' },
  ],
  labels: {},
}

function makeView() {
  const calls = { visible: [], states: [], errors: [], said: [], notes: [] }
  return {
    calls,
    setState: (state) => calls.states.push(state),
    say: (role, text) => calls.said.push([role, text]),
    appendThinking() {},
    appendReply() {},
    showError: (message) => calls.errors.push(message),
    showNote: (message) => calls.notes.push(message),
    clearNote() {},
    setValue() {},
    setAttachments() {},
    onSend() {},
    onPickFiles() {},
    onRemoveAttachment() {},
    setVisible: (visible) => calls.visible.push(visible),
    destroy() {},
  }
}

function makeTransport() {
  const calls = { chats: [], aborts: 0 }
  const pending = []
  return {
    chatUrl: 'https://example.test/bizbridge/cap/demo/form-mate/chat',
    calls,
    sendChat(request, { signal, onEvent }) {
      calls.chats.push(request)
      onEvent('start', { task_id: 't' + calls.chats.length })
      return new Promise((resolve, reject) => {
        pending.push(resolve)
        if (!signal) return
        if (signal.aborted) {
          reject(new Error('aborted'))
          return
        }
        signal.addEventListener('abort', () => {
          calls.aborts += 1
          reject(new Error('aborted'))
        })
      })
    },
    uploadFile(file) {
      return Promise.resolve({ ok: true, attachment: { id: 'a1', name: file.name, bytes: file.size } })
    },
    settleAll() {
      while (pending.length > 0) pending.shift()()
    },
  }
}

test('hide(): 中止进行中的请求并隐藏，不报错、不发 done', async () => {
  const view = makeView()
  const transport = makeTransport()
  const capability = createCapability({
    transport,
    viewFactory: () => view,
    profile: PROFILE,
    bizId: 'BIZ-1',
    sessionId: 'SESSION-1',
  })
  const errors = []
  const dones = []
  capability.on('error', (event) => errors.push(event))
  capability.on('done', (event) => dones.push(event))

  const pending = capability.send({ text: '帮我填' })
  assert.equal(capability.state, 'streaming')

  capability.hide()
  const result = await pending

  assert.equal(result.ok, false)
  assert.equal(result.aborted, true)
  assert.equal(result.error.code, 'E_STREAM_ABORTED')
  assert.equal(capability.state, 'idle')
  assert.equal(capability.enabled, false)
  assert.deepEqual(view.calls.visible, [false])
  assert.deepEqual(view.calls.errors, [])
  assert.deepEqual(errors, [])
  assert.deepEqual(dones, [])
  assert.equal(transport.calls.aborts, 1)
  assert.equal(capability.sessionId, 'SESSION-1')
})

test('show(): 恢复可见后能继续发送，且不被旧请求的状态覆盖', async () => {
  const view = makeView()
  const transport = makeTransport()
  const capability = createCapability({
    transport,
    viewFactory: () => view,
    profile: PROFILE,
    bizId: 'BIZ-1',
    sessionId: 'SESSION-1',
  })

  const first = capability.send({ text: '第一轮' })
  capability.hide()
  await first

  capability.show()
  assert.equal(capability.enabled, true)
  assert.deepEqual(view.calls.visible, [false, true])

  const second = capability.send({ text: '第二轮' })
  assert.equal(transport.calls.chats.length, 2)
  transport.settleAll()
  const result = await second

  assert.equal(result.ok, true)
  assert.equal(result.text, '')
  assert.equal(capability.state, 'idle')
})

test('destroy(): 终结态，send 返回 E_DESTROYED；hide()/show() 不再生效', async () => {
  const view = makeView()
  const transport = makeTransport()
  const capability = createCapability({
    transport,
    viewFactory: () => view,
    profile: PROFILE,
    bizId: 'BIZ-1',
    sessionId: 'SESSION-1',
  })
  const errors = []
  capability.on('error', (event) => errors.push(event))

  const pending = capability.send({ text: '进行中' })
  capability.destroy()
  const aborted = await pending
  assert.equal(aborted.aborted, true)
  assert.deepEqual(errors, [])

  const after = await capability.send({ text: '再发' })
  assert.equal(after.ok, false)
  assert.equal(after.error.code, 'E_DESTROYED')

  capability.hide()
  capability.show()
  assert.equal(capability.enabled, false)
  assert.deepEqual(view.calls.visible, [])
  assert.equal(capability.state, 'idle')
})

test('setEnabled(): false 等价 hide()，true 等价 show()', async () => {
  const view = makeView()
  const capability = createCapability({
    transport: makeTransport(),
    viewFactory: () => view,
    profile: PROFILE,
    bizId: 'BIZ-1',
    sessionId: 'SESSION-1',
  })
  const pending = capability.send({ text: '进行中' })
  capability.setEnabled(false)
  const result = await pending
  assert.equal(result.aborted, true)
  assert.equal(capability.enabled, false)
  capability.setEnabled(true)
  assert.equal(capability.enabled, true)
  assert.deepEqual(view.calls.visible, [false, true])
})

test('未挂载时 hide()，mount() 作为显式恢复', () => {
  const view = makeView()
  const capability = createCapability({
    transport: makeTransport(),
    viewFactory: () => view,
    profile: PROFILE,
    bizId: 'BIZ-1',
    sessionId: 'SESSION-1',
    autoMount: false,
  })
  capability.hide()
  assert.equal(capability.enabled, false)
  capability.mount()
  assert.equal(capability.enabled, true)
  assert.equal(capability.state, 'idle')
})

test('render.setVisible(): 只切宿主可见性，保留 DOM、消息与运行状态', () => {
  const view = createView({ labels: { slug: 'test-mount' } })
  const host = document.body.children.find((node) => node.attributes['data-bizbridge'] === 'test-mount')
  assert.ok(host)
  assert.equal(host.hidden || host.style.display === 'none', false)

  const drawer = host.shadowRoot.children.find((node) => node.classList.contains('drawer'))
  const messages = drawer.children.find((node) => node.classList.contains('msgs'))
  assert.ok(drawer && messages)

  view.say('bot', '历史消息')
  const before = messages.children.length
  assert.ok(before > 0)

  view.open()
  assert.equal(drawer.classList.contains('open'), true)

  view.setVisible(false)
  assert.equal(host.hidden, true)
  assert.equal(host.style.display, 'none')
  assert.equal(drawer.classList.contains('open'), false)
  assert.equal(messages.children.length, before)

  view.setVisible(false)
  assert.equal(host.hidden, true)
  assert.equal(messages.children.length, before)

  view.setVisible(true)
  assert.equal(host.hidden, false)
  assert.equal(host.style.display, '')
  assert.equal(messages.children.length, before)

  view.destroy()
});

function makeScriptedTransport(script) {
  return {
    chatUrl: 'https://example.test/bizbridge/cap/demo/form-mate/chat',
    sendChat(request, { onEvent }) {
      for (const [name, data] of script) onEvent(name, data)
      return Promise.resolve()
    },
    uploadFile(file) {
      return Promise.resolve({ ok: true, attachment: { id: 'a1', name: file.name, bytes: file.size } })
    },
  }
}

async function sendWith(script) {
  const view = makeView()
  const capability = createCapability({
    transport: makeScriptedTransport(script),
    viewFactory: () => view,
    profile: PROFILE,
    bizId: 'BIZ-1',
    sessionId: 'SESSION-1',
    autoMount: false,
  })
  const repairs = []
  capability.on('repair', (event) => repairs.push(event))
  capability.mount()
  const result = await capability.send({ text: '你好' })
  return { result, view, repairs }
}

test('JSON 输出：流式分段解析 thinking/reply，done.result 定稿', async () => {
  const json = JSON.stringify({ thinking: '看快照', reply: '已补全', data: { fields: { name: '张三' } } })
  const { result } = await sendWith([
    ['start', { task_id: 't-json' }],
    ['chunk', { content: json.slice(0, 20) }],
    ['chunk', { content: json.slice(20) }],
    ['done', { task_id: 't-json', result: json }],
  ])
  assert.equal(result.ok, true)
  assert.equal(result.text, '已补全')
  assert.equal(result.thinking, '看快照')
  assert.equal(result.payload, '{"fields":{"name":"张三"}}')
})

test('JSON 输出：chunk 残缺时 done.result 优先', async () => {
  const good = JSON.stringify({ thinking: '重新想', reply: '最终回复', data: { fields: { a: '1' } } })
  const { result } = await sendWith([
    ['start', { task_id: 't-done' }],
    ['chunk', { content: '{"reply":"旧' }],
    ['done', { task_id: 't-done', result: good }],
  ])
  assert.equal(result.ok, true)
  assert.equal(result.text, '最终回复')
  assert.equal(result.thinking, '重新想')
  assert.equal(result.payload, '{"fields":{"a":"1"}}')
})

test('repair：重置解析状态、提示用户，最终以 done.result 为准', async () => {
  const good = JSON.stringify({ thinking: '', reply: '修复后', data: null })
  const { result, view, repairs } = await sendWith([
    ['start', { task_id: 't-repair' }],
    ['chunk', { content: '{"reply":"坏' }],
    ['repair', { attempt: 1, reason: 'invalid' }],
    ['done', { task_id: 't-repair', result: good }],
  ])
  assert.equal(result.ok, true)
  assert.equal(result.text, '修复后')
  assert.equal(result.payload, '')
  assert.equal(repairs.length, 1)
  assert.equal(repairs[0].reason, 'invalid')
  assert.ok(view.calls.notes.some((note) => note.includes('重新整理')))
})

test('legacy 兼容：没有 done.result 时按旧三段式解析', async () => {
  const { result } = await sendWith([
    ['start', { task_id: 't-legacy' }],
    ['chunk', { content: '【思考】旧思路【回复】旧回复【数据】{"a":1}' }],
    ['done', { task_id: 't-legacy' }],
  ])
  assert.equal(result.ok, true)
  assert.equal(result.text, '旧回复')
  assert.equal(result.thinking, '旧思路')
  assert.equal(result.payload, '{"a":1}')
})

