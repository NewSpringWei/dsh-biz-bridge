/**
 * 管理接口客户端。
 *
 * 所有请求打 `/bizbridge/api/v1/admin/*`（POST + JSON，`action` 区分动作），
 * 会话由 `bizbridge_admin` cookie 维持。401 统一抛 `SessionExpiredError`，
 * 由 App 切回登录视图。
 */

const ADMIN_API = '/bizbridge/api/v1/admin'

let sessionExpiredHandler = () => {}

/** 由 App 注册：任意请求 401 时切回登录视图。 */
export function setSessionExpiredHandler(handler) {
  sessionExpiredHandler = typeof handler === 'function' ? handler : () => {}
}

export class SessionExpiredError extends Error {
  constructor() {
    super('会话已失效，请重新登录')
    this.name = 'SessionExpiredError'
  }
}

export class AdminApiError extends Error {
  constructor(code, message) {
    super(message === '' ? code : `${code}：${message}`)
    this.name = 'AdminApiError'
    this.code = code
  }
}

async function readJson(response) {
  try {
    return await response.json()
  } catch {
    return null
  }
}

/** POST JSON 到管理接口。`silent` 用于会话探测：401 时不触发全局跳转。 */
export async function api(path, body, options = {}) {
  const silent = options.silent === true
  const response = await fetch(ADMIN_API + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body ?? {}),
  })
  if (response.status === 401) {
    if (!silent) sessionExpiredHandler()
    throw new SessionExpiredError()
  }
  const payload = await readJson(response)
  if (!response.ok) {
    const code = payload?.error?.code ?? `HTTP_${response.status}`
    throw new AdminApiError(code, payload?.error?.message ?? '请求失败')
  }
  return payload
}

/** 登录：成功返回 { ok, expires_at }。 */
export async function login(password) {
  const response = await fetch(`${ADMIN_API}/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ password }),
  })
  const payload = await readJson(response)
  if (!response.ok) {
    const code = payload?.error?.code ?? `HTTP_${response.status}`
    throw new AdminApiError(code, payload?.error?.message ?? '登录失败')
  }
  return payload
}

/** 登出。 */
export async function logout() {
  await fetch(`${ADMIN_API}/session`, { method: 'DELETE', credentials: 'same-origin' })
}

/** 制品上传（原始字节 + x-file-name）。 */
export async function uploadArtifact({ clientId, slug, version, file }) {
  const query = new URLSearchParams({ clientId, slug, version })
  const response = await fetch(`${ADMIN_API}/capabilities/artifact?${query.toString()}`, {
    method: 'POST',
    headers: { 'x-file-name': file.name, 'content-type': 'application/javascript' },
    credentials: 'same-origin',
    body: file,
  })
  if (response.status === 401) {
    sessionExpiredHandler()
    throw new SessionExpiredError()
  }
  const payload = await readJson(response)
  if (!response.ok) {
    const code = payload?.error?.code ?? `HTTP_${response.status}`
    throw new AdminApiError(code, payload?.error?.message ?? '上传失败')
  }
  return payload
}

/** 会话探测：概览接口能通即视为已登录（401 不弹全局提示）。 */
export async function probeSession() {
  try {
    await api('/clients', { action: 'list' }, { silent: true })
    return true
  } catch (cause) {
    if (cause instanceof SessionExpiredError) return false
    throw cause
  }
}
