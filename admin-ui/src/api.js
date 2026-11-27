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
  await fetch(`${ADMIN_API}/session`, {
    method: 'DELETE',
    credentials: 'same-origin',
  })
}

/** 制品上传（原始字节 + x-file-name；v3 制品属于能力池，不再带 clientId）。 */
export async function uploadArtifact({ slug, version, file, description = '' }) {
  const query = new URLSearchParams({ slug, version, description })
  const response = await fetch(`${ADMIN_API}/capabilities/artifact?${query.toString()}`, {
    method: 'POST',
    headers: {
      'x-file-name': file.name,
      'content-type': 'application/javascript',
    },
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

/** 制品下载：GET 后交给浏览器保存为 fileName。 */
export async function downloadArtifact(artifactId, fileName) {
  const response = await fetch(`${ADMIN_API}/capabilities/artifact/download?id=${encodeURIComponent(artifactId)}`, {
    credentials: 'same-origin',
  })
  if (response.status === 401) {
    sessionExpiredHandler()
    throw new SessionExpiredError()
  }
  if (!response.ok) {
    const payload = await readJson(response)
    const code = payload?.error?.code ?? `HTTP_${response.status}`
    throw new AdminApiError(code, payload?.error?.message ?? '下载失败')
  }
  const blob = await response.blob()
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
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

/**
 * SSE 请求：POST 后逐事件回调（接入测试的流式试跑专用）。
 * 后端事件体是 `data: {"event":"chunk","content":"..."}` 形式。
 */
export async function streamApi(path, body, { signal, onEvent }) {
  const res = await fetch(`${ADMIN_API}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    let payload = null
    try {
      payload = await res.json()
    } catch {
      payload = null
    }
    if (res.status === 401) sessionExpiredHandler()
    throw new AdminApiError(
      payload?.error?.code ?? `HTTP_${res.status}`,
      payload?.error?.message ?? `请求失败（${res.status}）`,
    )
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let at = buffer.indexOf('\n\n')
    while (at >= 0) {
      const block = buffer.slice(0, at)
      buffer = buffer.slice(at + 2)
      const dataLines = block.split('\n').filter((line) => line.startsWith('data:'))
      if (dataLines.length > 0) {
        const raw = dataLines.map((line) => line.slice(5).trim()).join('\n')
        try {
          onEvent(JSON.parse(raw))
        } catch {
          onEvent({ event: 'raw', content: raw })
        }
      }
      at = buffer.indexOf('\n\n')
    }
  }
}
