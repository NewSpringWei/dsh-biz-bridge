/**
 * 业务桥接 · 管理台前端（无构建，原生 DOM）。
 *
 * 只与 `/bizbridge/api/v1/admin/*` 交互；会话态由 `bizbridge_admin` cookie 维持。
 * 页面从不缓存业务数据：刷新即重新拉取。所有外部数据经 textContent 渲染，不拼 HTML。
 */
'use strict'

const ADMIN_API = '/bizbridge/api/v1/admin'
const LOGIN_PAGE = '/bizbridge/admin/login'
const HOME_PAGE = '/bizbridge/admin/'
const AUTH_MODES = { authorize: '浏览器确认', rsa: '服务端签名' }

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
  }, 4200)
}

function failToast(cause) {
  showToast(cause instanceof Error ? cause.message : String(cause), true)
}

/* --------------------------------- 渲染工具 -------------------------------- */

function el(tag, attrs, children) {
  const node = document.createElement(tag)
  if (attrs !== undefined) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null) continue
      if (key === 'class') node.className = value
      else if (key === 'text') node.textContent = String(value)
      else if (key === 'hidden') node.hidden = value === true
      else if (key === 'onclick') node.addEventListener('click', value)
      else node.setAttribute(key, String(value))
    }
  }
  for (const child of children ?? []) node.append(child)
  return node
}

function clear(node) {
  while (node.firstChild !== null) node.removeChild(node.firstChild)
}

function cell(text, className) {
  return el('td', { class: className, text })
}

function setText(id, text) {
  const node = document.getElementById(id)
  if (node !== null) node.textContent = text
}

function formValue(id) {
  const node = document.getElementById(id)
  return node === null ? '' : node.value.trim()
}

function formNode(id) {
  const node = document.getElementById(id)
  return node === null ? null : node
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

/* --------------------------------- 概览 ------------------------------------ */

async function loadOverview() {
  setText('session-state', '会话有效')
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
  setText('fact-audit', lastAudit === null ? '暂无' : `${lastAudit.action}（${lastAudit.at ?? ''}）`)
}

/* --------------------------------- 客户端 ---------------------------------- */

/** 能力 tab 的客户端下拉需要同一份列表，缓存一次会话内复用。 */
let clientCache = null

async function ensureClientOptions() {
  if (clientCache !== null) return clientCache
  const payload = await api('/clients', { action: 'list' })
  return fillClientOptions(Array.isArray(payload?.items) ? payload.items : [])
}

async function loadClients() {
  const status = formValue('client-filter')
  const payload = await api('/clients', status === '' ? { action: 'list' } : { action: 'list', status })
  const items = Array.isArray(payload?.items) ? payload.items : []
  clientCache = null
  const tbody = document.querySelector('#client-table tbody')
  if (tbody === null) return
  clear(tbody)
  if (items.length === 0) {
    tbody.append(el('tr', {}, [el('td', { class: 'muted', colspan: '5', text: '暂无客户端' })]))
    return
  }
  for (const client of items) {
    const actions = el('div', { class: 'row-actions' }, [
      el('button', {
        class: 'btn tiny',
        type: 'button',
        text: '编辑',
        onclick: () => editClient(client),
      }),
      el('button', {
        class: 'btn tiny ghost',
        type: 'button',
        text: client.status === 'active' ? '禁用' : '启用',
        onclick: () => toggleClient(client),
      }),
    ])
    tbody.append(
      el('tr', {}, [
        cell(client.client_id, 'mono'),
        cell(client.display_name === '' ? '—' : client.display_name),
        cell((client.scope ?? []).join(' · ') || '—'),
        cell(client.authorize_url === null ? '—' : client.authorize_url),
        cell(client.status === 'active' ? '启用' : '已禁用', client.status === 'active' ? 'ok' : 'muted'),
        el('td', {}, [actions]),
      ]),
    )
  }
}

function fillClientOptions(items) {
  clientCache = items
  const selects = [document.getElementById('cap-client'), document.getElementById('cap-form-client')]
  for (const select of selects) {
    if (select === null) continue
    const current = select.value
    while (select.firstChild !== null) select.removeChild(select.firstChild)
    if (select.id === 'cap-client') select.append(el('option', { value: '', text: '全部客户端' }))
    for (const client of items) {
      select.append(el('option', { value: client.client_id, text: client.client_id }))
    }
    if (current !== '') select.value = current
  }
  return clientCache
}

function showClientForm(client) {
  const form = formNode('client-form')
  if (form === null) return
  form.hidden = false
  form.dataset.mode = client === undefined ? 'create' : 'update'
  formNode('client-id').value = client === undefined ? '' : client.client_id
  formNode('client-id').readOnly = client !== undefined
  formNode('client-name').value = client === undefined ? '' : client.display_name
  formNode('client-key').value = client === undefined ? '' : client.public_key
  formNode('client-authorize').value = client === undefined || client.authorize_url === null ? '' : client.authorize_url
  formNode('client-note').value = client === undefined || client.note === null ? '' : client.note
  for (const box of form.querySelectorAll('input[name="client-scope"]')) {
    box.checked = client !== undefined && Array.isArray(client.scope) && client.scope.includes(box.value)
  }
  formNode('client-id').focus()
}

function editClient(client) {
  showClientForm(client)
}

async function toggleClient(client) {
  const next = client.status === 'active' ? 'disabled' : 'active'
  if (!window.confirm(`确认将 ${client.client_id} 设为${next === 'active' ? '启用' : '禁用'}？`)) return
  try {
    await api('/clients', { action: 'setStatus', clientId: client.client_id, status: next })
    showToast(`${client.client_id} 已${next === 'active' ? '启用' : '禁用'}`)
    await loadClients()
    void loadOverview().catch(() => {})
  } catch (cause) {
    failToast(cause)
  }
}

async function submitClientForm(event) {
  event.preventDefault()
  const form = formNode('client-form')
  if (form === null) return
  const publicKey = formValue('client-key')
  if (publicKey === '') {
    showToast('公钥不能为空：请粘贴 RSA 公钥 PEM', true)
    return
  }
  const scopes = []
  for (const box of form.querySelectorAll('input[name="client-scope"]')) {
    if (box.checked) scopes.push(box.value)
  }
  const body = {
    action: form.dataset.mode === 'update' ? 'update' : 'create',
    clientId: formValue('client-id'),
    publicKey,
    scope: scopes,
  }
  const displayName = formValue('client-name')
  const authorizeUrl = formValue('client-authorize')
  const note = formValue('client-note')
  if (displayName !== '') body.displayName = displayName
  if (authorizeUrl !== '') body.authorizeUrl = authorizeUrl
  if (note !== '') body.note = note
  try {
    await api('/clients', body)
    showToast(`${body.clientId} 已保存`)
    form.hidden = true
    await loadClients()
    void loadOverview().catch(() => {})
  } catch (cause) {
    failToast(cause)
  }
}

/* ---------------------------------- 能力 ----------------------------------- */

async function loadCapabilities() {
  const clientId = formValue('cap-client')
  const payload = await api('/capabilities', {
    action: 'list',
    page: 1,
    pageSize: 100,
    ...(clientId === '' ? {} : { clientId }),
  })
  const items = Array.isArray(payload?.items) ? payload.items : []
  const tbody = document.querySelector('#cap-table tbody')
  if (tbody === null) return
  clear(tbody)
  if (items.length === 0) {
    tbody.append(el('tr', {}, [el('td', { class: 'muted', colspan: '7', text: '暂无能力' })]))
    return
  }
  for (const capability of items) {
    const version = el('input', { class: 'version', placeholder: '版本', 'data-role': 'version' })
    const actions = el('div', { class: 'row-actions' }, [
      el('button', {
        class: 'btn tiny ghost',
        type: 'button',
        text: '制品',
        onclick: () => openArtifacts(capability),
      }),
      el('button', {
        class: 'btn tiny ghost',
        type: 'button',
        text: '模板',
        onclick: () => openPrompt(capability),
      }),
      el('button', {
        class: 'btn tiny',
        type: 'button',
        text: '发布',
        onclick: () => publishCapability(capability, version.value.trim()),
      }),
      el('button', {
        class: 'btn tiny ghost',
        type: 'button',
        text: '停用',
        onclick: () => disableCapability(capability),
      }),
    ])
    tbody.append(
      el('tr', {}, [
        cell(capability.client_id, 'mono'),
        cell(capability.slug, 'mono'),
        cell(capability.route, 'mono small'),
        cell(AUTH_MODES[capability.auth_mode] ?? capability.auth_mode),
        cell(capability.enabled ? '启用' : '已停用', capability.enabled ? 'ok' : 'muted'),
        cell(capability.current_version === null ? '未发布' : capability.current_version),
        el('td', {}, [el('div', { class: 'row-inline' }, [version, actions])]),
      ]),
    )
  }
}

function showCapabilityForm() {
  const form = formNode('cap-form')
  if (form === null) return
  form.hidden = false
  formNode('cap-form-client').value = formValue('cap-client')
  formNode('cap-slug').value = ''
  formNode('cap-route').value = ''
  formNode('cap-auth').value = 'authorize'
  formNode('cap-slug').focus()
}

async function submitCapabilityForm(event) {
  event.preventDefault()
  const body = {
    action: 'create',
    clientId: formValue('cap-form-client'),
    slug: formValue('cap-slug'),
    authMode: formValue('cap-auth'),
  }
  const route = formValue('cap-route')
  if (route !== '') body.route = route
  try {
    await api('/capabilities', body)
    showToast(`能力 ${body.clientId}/${body.slug} 已创建`)
    formNode('cap-form').hidden = true
    await loadCapabilities()
    void loadOverview().catch(() => {})
  } catch (cause) {
    failToast(cause)
  }
}

async function publishCapability(capability, version) {
  if (version === '') {
    showToast('先在行内填写版本号（与上传的制品版本一致）', true)
    return
  }
  try {
    await api('/capabilities/publish', { action: 'publish', id: capability.id, version })
    showToast(`${capability.client_id}/${capability.slug} 已发布 ${version}`)
    await loadCapabilities()
  } catch (cause) {
    failToast(cause)
  }
}

async function disableCapability(capability) {
  if (!window.confirm(`确认停用 ${capability.client_id}/${capability.slug}？`)) return
  try {
    await api('/capabilities', { action: 'disable', id: capability.id })
    showToast(`${capability.client_id}/${capability.slug} 已停用`)
    await loadCapabilities()
  } catch (cause) {
    failToast(cause)
  }
}

/* ---------------------------------- 制品 ----------------------------------- */

let currentCapability = null

function openArtifacts(capability) {
  currentCapability = capability
  const panel = formNode('cap-artifacts')
  if (panel === null) return
  panel.hidden = false
  setText('cap-artifacts-title', `制品 · ${capability.client_id}/${capability.slug}`)
  formNode('artifact-form').reset()
  loadArtifacts().catch(failToast)
  panel.scrollIntoView({ block: 'nearest' })
}

async function loadArtifacts() {
  if (currentCapability === null) return
  const payload = await api('/capabilities/artifact/list', {
    clientId: currentCapability.client_id,
    slug: currentCapability.slug,
  })
  const items = Array.isArray(payload?.items) ? payload.items : []
  const tbody = document.querySelector('#artifact-table tbody')
  if (tbody === null) return
  clear(tbody)
  if (items.length === 0) {
    tbody.append(el('tr', {}, [el('td', { class: 'muted', colspan: '7', text: '还没有上传制品' })]))
    return
  }
  for (const artifact of items) {
    const actions = el('div', { class: 'row-actions' }, [
      el('button', {
        class: 'btn tiny',
        type: 'button',
        text: '发布',
        onclick: () => publishArtifact(artifact),
      }),
    ])
    if (!artifact.published) {
      actions.append(
        el('button', {
          class: 'btn tiny ghost',
          type: 'button',
          text: '回滚到此版本',
          onclick: () => rollbackArtifact(artifact),
        }),
      )
    }
    tbody.append(
      el('tr', {}, [
        cell(artifact.version, 'mono'),
        cell(artifact.sha256.slice(0, 16), 'mono small'),
        cell(formatBytes(artifact.size)),
        cell(artifact.uploaded_by === null ? '—' : artifact.uploaded_by),
        cell(artifact.uploaded_at),
        cell(artifact.published ? '已发布' : '未发布', artifact.published ? 'ok' : 'muted'),
        el('td', {}, [actions]),
      ]),
    )
  }
}

function formatBytes(size) {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`
  return `${(size / 1024 / 1024).toFixed(2)} MiB`
}

async function uploadArtifact(event) {
  event.preventDefault()
  if (currentCapability === null) return
  const version = formValue('artifact-version')
  const input = formNode('artifact-file')
  const file = input !== null && input.files !== null && input.files.length > 0 ? input.files[0] : null
  if (file === null) {
    showToast('请选择要上传的 .js 文件', true)
    return
  }
  const query = new URLSearchParams({
    clientId: currentCapability.client_id,
    slug: currentCapability.slug,
    version,
  })
  const response = await fetch(`${ADMIN_API}/capabilities/artifact?${query.toString()}`, {
    method: 'POST',
    headers: { 'x-file-name': file.name },
    credentials: 'same-origin',
    body: file,
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    const code = payload?.error?.code ?? `HTTP_${response.status}`
    throw new Error(`${code}：${payload?.error?.message ?? '上传失败'}`)
  }
  showToast(`已上传 ${version}（sha256 ${String(payload?.artifact?.sha256 ?? '').slice(0, 12)}…）`)
  formNode('artifact-form').reset()
  await loadArtifacts()
  await loadCapabilities()
}

async function publishArtifact(artifact) {
  try {
    await api('/capabilities/artifact/publish', {
      action: 'publish',
      capabilityId: artifact.capability_id,
      version: artifact.version,
    })
    showToast(`已发布 ${artifact.version}`)
    await loadArtifacts()
    await loadCapabilities()
  } catch (cause) {
    failToast(cause)
  }
}

async function rollbackArtifact(artifact) {
  if (!window.confirm(`确认回滚到 ${artifact.version}？`)) return
  try {
    await api('/capabilities/artifact/publish', {
      action: 'rollback',
      capabilityId: artifact.capability_id,
      version: artifact.version,
    })
    showToast(`已回滚到 ${artifact.version}`)
    await loadArtifacts()
    await loadCapabilities()
  } catch (cause) {
    failToast(cause)
  }
}

function bindArtifacts() {
  formNode('cap-artifacts-close')?.addEventListener('click', () => {
    formNode('cap-artifacts').hidden = true
    currentCapability = null
  })
  formNode('artifact-form')?.addEventListener('submit', (event) => {
    uploadArtifact(event).catch(failToast)
  })
}

/* ------------------------------- 提示与模板 -------------------------------- */

let promptCapability = null

function openPrompt(capability) {
  promptCapability = capability
  const panel = formNode('cap-prompt')
  if (panel === null) return
  formNode('cap-artifacts').hidden = true
  panel.hidden = false
  setText('cap-prompt-title', `提示与模板 · ${capability.client_id}/${capability.slug}`)
  formNode('prompt-form').reset()
  loadPrompts().catch(failToast)
  panel.scrollIntoView({ block: 'nearest' })
}

async function loadPrompts() {
  if (promptCapability === null) return
  const payload = await api('/capabilities/prompt', { action: 'list', capabilityId: promptCapability.id })
  const items = Array.isArray(payload?.items) ? payload.items : []
  const tbody = document.querySelector('#prompt-table tbody')
  if (tbody === null) return
  clear(tbody)
  if (items.length === 0) {
    tbody.append(el('tr', {}, [el('td', { class: 'muted', colspan: '5', text: '还没有模板版本' })]))
    return
  }
  for (const prompt of items) {
    const actions = el('div', { class: 'row-actions' }, [
      el('button', {
        class: 'btn tiny',
        type: 'button',
        text: prompt.published ? '已发布' : '发布',
        onclick: () => publishPrompt(prompt),
      }),
    ])
    tbody.append(
      el('tr', {}, [
        cell(prompt.version, 'mono'),
        cell(prompt.published ? '发布中' : '历史', prompt.published ? 'ok' : 'muted'),
        cell(prompt.created_by === null ? '—' : prompt.created_by),
        cell(prompt.created_at),
        el('td', {}, [actions]),
      ]),
    )
  }
}

async function savePrompt(event) {
  event.preventDefault()
  if (promptCapability === null) return
  const payload = await api('/capabilities/prompt', {
    action: 'save',
    capabilityId: promptCapability.id,
    systemPolicy: formValue('prompt-system'),
    userTemplate: formValue('prompt-user'),
  })
  showToast(`已保存模板版本 ${payload?.prompt?.version ?? ''}`)
  formNode('prompt-form').reset()
  await loadPrompts()
}

async function publishPrompt(prompt) {
  if (promptCapability === null) return
  try {
    await api('/capabilities/prompt', {
      action: 'publish',
      capabilityId: promptCapability.id,
      version: prompt.version,
    })
    showToast(`模板 ${prompt.version} 已发布`)
    await loadPrompts()
  } catch (cause) {
    failToast(cause)
  }
}

function bindPrompt() {
  formNode('cap-prompt-close')?.addEventListener('click', () => {
    formNode('cap-prompt').hidden = true
    promptCapability = null
  })
  formNode('prompt-form')?.addEventListener('submit', (event) => {
    savePrompt(event).catch(failToast)
  })
}

/* --------------------------------- 审计 ------------------------------------ */

async function loadAudit() {
  const limit = Number(formValue('audit-limit') || '50')
  const payload = await api('/audit', { action: 'tail', limit })
  const items = Array.isArray(payload?.items) ? payload.items : []
  const tbody = document.querySelector('#audit-table tbody')
  if (tbody === null) return
  clear(tbody)
  if (items.length === 0) {
    tbody.append(el('tr', {}, [el('td', { class: 'muted', colspan: '6', text: '暂无审计记录' })]))
    return
  }
  for (const row of items) {
    tbody.append(
      el('tr', {}, [
        cell(row.at, 'mono small'),
        cell(row.actor, 'mono'),
        cell(row.action, 'mono'),
        cell(row.target === null ? '—' : row.target, 'small'),
        cell(row.result, row.result === 'ok' ? 'ok' : 'error'),
        cell(typeof row.detail === 'string' ? row.detail : JSON.stringify(row.detail ?? {}), 'small mono'),
      ]),
    )
  }
}

/* --------------------------------- 用量 ------------------------------------ */

async function loadQuota() {
  const clientId = formValue('quota-client')
  const day = formValue('quota-day')
  const payload = await api('/quota', {
    action: 'list',
    limit: 200,
    ...(clientId === '' ? {} : { clientId }),
    ...(day === '' ? {} : { day }),
  })
  const items = Array.isArray(payload?.items) ? payload.items : []
  const tbody = document.querySelector('#quota-table tbody')
  if (tbody === null) return
  clear(tbody)
  if (items.length === 0) {
    tbody.append(el('tr', {}, [el('td', { class: 'muted', colspan: '5', text: '暂无用量' })]))
    return
  }
  for (const row of items) {
    tbody.append(
      el('tr', {}, [
        cell(row.client_id, 'mono'),
        cell(String(row.capability_id)),
        cell(row.day, 'mono'),
        cell(String(row.calls)),
        cell(String(row.tokens)),
      ]),
    )
  }
}

function bindAuditAndQuota() {
  formNode('audit-refresh')?.addEventListener('click', () => loadAudit().catch(failToast))
  formNode('audit-limit')?.addEventListener('change', () => loadAudit().catch(failToast))
  formNode('quota-refresh')?.addEventListener('click', () => loadQuota().catch(failToast))
  formNode('quota-client')?.addEventListener('change', () => loadQuota().catch(failToast))
  formNode('quota-day')?.addEventListener('change', () => loadQuota().catch(failToast))
}

/* ---------------------------------- 控制台 ---------------------------------- */

async function loadCapabilitiesTab() {
  await ensureClientOptions()
  await loadCapabilities()
}

const TAB_LOADERS = {
  overview: loadOverview,
  clients: loadClients,
  capabilities: loadCapabilitiesTab,
  audit: loadAudit,
  quota: loadQuota,
}

function setActiveTab(name) {
  for (const tab of document.querySelectorAll('.tab')) {
    tab.classList.toggle('active', tab.dataset.tab === name)
  }
  for (const panel of document.querySelectorAll('[data-panel]')) {
    panel.hidden = panel.dataset.panel !== name
  }
  const loader = TAB_LOADERS[name]
  if (typeof loader === 'function') loader().catch(failToast)
}

function bindClients() {
  formNode('client-refresh')?.addEventListener('click', () => loadClients().catch(failToast))
  formNode('client-filter')?.addEventListener('change', () => loadClients().catch(failToast))
  formNode('client-new')?.addEventListener('click', () => showClientForm(undefined))
  formNode('client-cancel')?.addEventListener('click', () => {
    formNode('client-form').hidden = true
  })
  formNode('client-form')?.addEventListener('submit', (event) => {
    submitClientForm(event).catch(failToast)
  })
}

function bindCapabilities() {
  formNode('cap-refresh')?.addEventListener('click', () => loadCapabilities().catch(failToast))
  formNode('cap-client')?.addEventListener('change', () => loadCapabilities().catch(failToast))
  formNode('cap-new')?.addEventListener('click', () => {
    ensureClientOptions()
      .then(() => showCapabilityForm())
      .catch(failToast)
  })
  formNode('cap-cancel')?.addEventListener('click', () => {
    formNode('cap-form').hidden = true
  })
  formNode('cap-form')?.addEventListener('submit', (event) => {
    submitCapabilityForm(event).catch(failToast)
  })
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

  bindClients()
  bindCapabilities()
  bindArtifacts()
  bindPrompt()
  bindAuditAndQuota()
  setActiveTab('overview')
}

/* ---------------------------------- 启动 ---------------------------------- */

if (document.getElementById('login') !== null) {
  bindLogin()
} else if (document.getElementById('tabs') !== null) {
  bindConsole()
}
