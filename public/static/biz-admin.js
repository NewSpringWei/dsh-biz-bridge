/**
 * 业务桥接 · 管理台前端（无构建，原生 DOM）。
 *
 * 只与 `/bizbridge/api/v1/admin/*` 交互；会话态由 `bizbridge_admin` cookie 维持。
 * 页面从不缓存业务数据：刷新即重新拉取。
 */
'use strict'

const ADMIN_API = '/bizbridge/api/v1/admin'
const LOGIN_PAGE = '/bizbridge/admin/login'
const HOME_PAGE = '/bizbridge/admin/'

/** 管理接口调用；401 直接回登录页。 */
async function api(path, body) {
  const response = await fetch(ADMIN_API + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body ?? {}),
  })
  if (response.status === 401) {
    location.href = LOGIN_PAGE
    throw new Error('会话已失效，请重新登录')
  }
  let payload = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok) {
    const code = payload?.error?.code ?? `HTTP_${response.status}`
    const message = payload?.error?.message ?? '请求失败'
    throw new Error(`${code}：${message}`)
  }
  return payload
}

function showToast(message, isError) {
  const node = document.getElementById('toast')
  if (node === null) {
    if (isError) window.alert(message)
    return
  }
  node.textContent = message
  node.classList.toggle('error', isError === true)
  node.hidden = false
  clearTimeout(showToast.timer)
  showToast.timer = setTimeout(() => {
    node.hidden = true
  }, 3600)
}

/* ---------------------------------- 登录页 ---------------------------------- */

function bindLogin() {
  const form = document.getElementById('login')
  if (form === null) return
  const password = document.getElementById('password')
  const error = document.getElementById('login-error')
  const submit = form.querySelector('button[type="submit"]')

  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (error !== null) error.hidden = true
    if (submit !== null) submit.disabled = true
    try {
      const response = await fetch(`${ADMIN_API}/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ password: password === null ? '' : password.value }),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok) {
        const code = payload?.error?.code ?? `HTTP_${response.status}`
        const message = payload?.error?.message ?? '登录失败'
        const hint =
          code === 'E_ADMIN_LOCKED'
            ? '尝试过于频繁，请稍后再试。'
            : code === 'E_ADMIN_NOT_CONFIGURED'
              ? '还没有配置管理员密码：在插件配置的 biz.adminPasswordHash 填入 scrypt 哈希后重启。'
              : ''
        if (error !== null) {
          error.textContent = hint === '' ? `${code}：${message}` : `${code}：${message}（${hint}）`
          error.hidden = false
        }
        return
      }
      location.href = HOME_PAGE
    } catch (cause) {
      if (error !== null) {
        error.textContent = `连接失败：${cause instanceof Error ? cause.message : String(cause)}`
        error.hidden = false
      }
    } finally {
      if (submit !== null) submit.disabled = false
    }
  })
}

/* --------------------------------- 管理台 --------------------------------- */

const TAB_LOADERS = {
  overview: loadOverview,
  clients: null,
  capabilities: null,
  audit: null,
  quota: null,
}

function setActiveTab(name) {
  for (const tab of document.querySelectorAll('.tab')) {
    tab.classList.toggle('active', tab.dataset.tab === name)
  }
  for (const panel of document.querySelectorAll('[data-panel]')) {
    panel.hidden = panel.dataset.panel !== name
  }
  const loader = TAB_LOADERS[name]
  if (typeof loader === 'function') {
    loader().catch((cause) => showToast(cause instanceof Error ? cause.message : String(cause), true))
  }
}

async function loadOverview() {
  const session = document.getElementById('session-state')
  if (session !== null) session.textContent = '会话有效'

  const [clients, capabilities, audit] = await Promise.all([
    api('/clients', { action: 'list' }),
    api('/capabilities', { action: 'list', page: 1, pageSize: 1 }),
    api('/audit', { action: 'tail', limit: 1 }),
  ])

  const clientCount = Array.isArray(clients?.items) ? clients.items.length : '—'
  const capabilityTotal = typeof capabilities?.total === 'number' ? capabilities.total : '—'
  setText('fact-session', '有效')
  setText('fact-clients', String(clientCount))
  setText('fact-capabilities', String(capabilityTotal))
  const lastAudit = Array.isArray(audit?.items) && audit.items.length > 0 ? audit.items[0] : null
  setText(
    'fact-audit',
    lastAudit === null ? '暂无' : `${lastAudit.action}（${lastAudit.at ?? ''}）`,
  )
}

function setText(id, text) {
  const node = document.getElementById(id)
  if (node !== null) node.textContent = text
}

function bindConsole() {
  const tabs = document.getElementById('tabs')
  if (tabs === null) return
  tabs.addEventListener('click', (event) => {
    const button = event.target.closest('.tab')
    if (button !== null) setActiveTab(button.dataset.tab)
  })

  const logout = document.getElementById('logout')
  if (logout !== null) {
    logout.addEventListener('click', async () => {
      try {
        await fetch(`${ADMIN_API}/session`, { method: 'DELETE', credentials: 'same-origin' })
      } catch {
        // 登出失败也回登录页
      }
      location.href = LOGIN_PAGE
    })
  }

  setActiveTab('overview')
}

/* ---------------------------------- 启动 ---------------------------------- */

if (document.getElementById('login') !== null) {
  bindLogin()
} else if (document.getElementById('tabs') !== null) {
  bindConsole()
}
