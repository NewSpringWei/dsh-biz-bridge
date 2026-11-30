// 设备报修 demo · 业务系统模拟后端（零依赖 node:http）。
//
// 它模拟「业务系统」这一侧，与填表助手无关：
//   1. 下发 demo 页面，并在下发时把 SDK 引用（含当前已发布制品的指纹）注入页面
//      —— 真实系统里这一步由后端渲染模板完成。
//   2. 提供 authorize 接口，供桥接每轮阻断式确认「这次请求是否有效」（2 秒超时、fail closed）。
//   3. 把 /bizbridge/* 反代到桥接进程（同域，SSE 不缓冲）——生产环境的等价物是 nginx，
//      参考同目录上一级的 nginx/nginx.conf。
//
// 能力清单来自 code/capabilities/*/capability.json 的 demo 声明；每个场景的
// 字段/种子值/页面钩子在 scenarios/<scenario>/。演示数据全部虚构。
//
// 启动顺序：
//   1. 桥接进程 42731（dsh-biz-bridge）
//   2. node capabilities/demo/seed.mjs（登记 demo-client 并分配能力，只需一次）
//   3. node capabilities/demo/server/server.mjs
//   4. 浏览器打开 http://127.0.0.1:42732
//
// 用法：
//   node capabilities/demo/server/server.mjs [--port 42732] [--bridge http://127.0.0.1:42731]
//        [--password bridge-admin] [--client demo-client] [--host 127.0.0.1]

import { createServer, request as httpRequest } from 'node:http'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const demoRoot = resolve(here, '..')
const capabilitiesRoot = resolve(demoRoot, '..')
const webRoot = join(demoRoot, 'web')
const scenarioRoot = join(demoRoot, 'scenarios')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) out[key] = true
    else { out[key] = next; i += 1 }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const port = Number(args.port ?? 42732)
const host = String(args.host ?? '127.0.0.1')
const bridge = String(args.bridge ?? 'http://127.0.0.1:42731')
const password = String(args.password ?? 'bridge-admin')
const client = String(args.client ?? 'demo-client')
const bridgeHost = new URL(bridge).host

// ── 小工具 ──────────────────────────────────────────────────────────────

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

function readBody(req, limit) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > limit) {
        rejectBody(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    req.on('error', rejectBody)
  })
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

// ── 桥接管理 API：查当前已发布制品的指纹 ────────────────────────────────

async function adminLogin() {
  const response = await fetch(bridge + '/bizbridge/api/v1/admin/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  })
  if (!response.ok) throw new Error('管理接口登录失败：HTTP ' + response.status)
  const raw = response.headers.getSetCookie?.()?.[0] ?? response.headers.get('set-cookie') ?? ''
  return raw.split(';')[0]
}

async function adminPost(cookie, path, body) {
  const response = await fetch(bridge + '/bizbridge/api/v1/admin' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(path + ' 失败：HTTP ' + response.status + ' ' + text.slice(0, 200))
  return text === '' ? {} : JSON.parse(text)
}

/**
 * 查能力当前版本指针指向的制品，得到 sdk.js 地址与指纹。
 * 页面必须引用「当前已发布制品」的 sha256，否则桥接 403。
 */
async function resolvePublished(slug) {
  const cookie = await adminLogin()
  const got = await adminPost(cookie, '/capabilities', { action: 'get', slug })
  const capability = got.capability
  if (!capability) throw new Error('能力不存在：' + slug)
  if (!capability.current_version) throw new Error('能力 ' + slug + ' 还没有发布版本')
  const versions = await adminPost(cookie, '/capabilities', { action: 'versions', capabilityId: capability.id })
  const current = (versions.items ?? []).find((item) => item.version === capability.current_version)
  const artifactVersion = current?.artifact_version
  if (!artifactVersion) throw new Error('能力 ' + slug + ' 当前版本没有指向制品')
  const listed = await adminPost(cookie, '/capabilities/artifact/list', { slug })
  const artifact = (listed.items ?? []).find((item) => item.version === artifactVersion)
  if (!artifact) throw new Error('能力 ' + slug + ' 的制品 ' + artifactVersion + ' 不存在')
  return {
    capabilityId: capability.id,
    version: capability.current_version,
    artifactVersion,
    fingerprint: artifact.sha256,
    sdkPath: '/bizbridge/cap/' + client + '/' + slug + '/sdk.js?fp=sha256:' + artifact.sha256,
  }
}

// ── 能力清单与场景数据 ──────────────────────────────────────────────────

function loadCapabilities() {
  const out = []
  let entries = []
  try {
    entries = readdirSync(capabilitiesRoot, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'demo' || entry.name.startsWith('.')) continue
    const metaPath = join(capabilitiesRoot, entry.name, 'capability.json')
    if (!existsSync(metaPath)) continue
    let meta
    try {
      meta = readJson(metaPath)
    } catch {
      continue
    }
    const scenario = meta.demo?.scenario
    if (!scenario) continue
    const fieldsPath = join(scenarioRoot, scenario, 'fields.json')
    let fields = null
    if (existsSync(fieldsPath)) {
      try {
        fields = readJson(fieldsPath)
      } catch {
        fields = null
      }
    }
    out.push({
      slug: meta.slug || entry.name,
      name: meta.name || meta.slug || entry.name,
      description: meta.description || '',
      scenario,
      title: fields?.title || scenario,
      subtitle: fields?.subtitle || '',
      fieldCount: (fields?.sections ?? []).reduce((sum, section) => sum + (section.fields?.length ?? 0), 0),
    })
  }
  return out
}

function loadScenario(scenario) {
  const dir = join(scenarioRoot, scenario)
  const fieldsPath = join(dir, 'fields.json')
  if (!existsSync(fieldsPath)) throw new Error('场景数据不存在：' + scenario)
  const fields = readJson(fieldsPath)
  let seed = {}
  const seedPath = join(dir, 'seed.json')
  if (existsSync(seedPath)) {
    try {
      seed = readJson(seedPath)
    } catch {
      seed = {}
    }
  }
  return { fields, seed }
}

// ── 表单渲染 ────────────────────────────────────────────────────────────

function renderOptions(options) {
  return (options ?? []).map((option) => {
    const value = typeof option === 'string' ? option : option.value
    const label = typeof option === 'string' ? option : (option.label ?? option.value)
    return '<option value="' + escapeHtml(value) + '">' + escapeHtml(label) + '</option>'
  }).join('')
}

function renderControl(def, value) {
  const name = def.name
  const id = 'f-' + name
  const seedValue = value === undefined || value === null ? '' : String(value)
  const type = def.type || 'text'
  if (type === 'textarea') {
    return '<textarea id="' + id + '" name="' + escapeHtml(name) + '" rows="' + (def.rows ?? 3) + '" placeholder="' + escapeHtml(def.placeholder ?? '') + '">' + escapeHtml(seedValue) + '</textarea>'
  }
  if (type === 'select') {
    return '<select id="' + id + '" name="' + escapeHtml(name) + '"><option value="">请选择</option>' + renderOptions(def.options) + '</select>'
  }
  if (type === 'radio') {
    return (def.options ?? []).map((option, index) => {
      const value = typeof option === 'string' ? option : option.value
      const label = typeof option === 'string' ? option : (option.label ?? option.value)
      return '<label class="radio"><input type="radio" name="' + escapeHtml(name) + '" value="' + escapeHtml(value) + '"' + (seedValue === value ? ' checked' : '') + '>' + escapeHtml(label) + '</label>'
    }).join('')
  }
  if (type === 'checkbox') {
    return (def.options ?? []).map((option) => {
      const value = typeof option === 'string' ? option : option.value
      const label = typeof option === 'string' ? option : (option.label ?? option.value)
      return '<label class="radio"><input type="checkbox" name="' + escapeHtml(name) + '" value="' + escapeHtml(value) + '>' + escapeHtml(label) + '</label>'
    }).join('')
  }
  if (type === 'file') {
    return '<input id="' + id + '" type="file" disabled><span class="file-hint">在对话窗口上传</span>'
  }
  return '<input id="' + id + '" type="' + escapeHtml(type) + '" name="' + escapeHtml(name) + '" value="' + escapeHtml(seedValue) + '" placeholder="' + escapeHtml(def.placeholder ?? '') + '">'
}

function renderSections(fields, seed) {
  return (fields.sections ?? []).map((section) => {
    const rows = (section.fields ?? []).map((def) => {
      const required = def.required ? '<span class="req">*</span>' : ''
      const optionsAttr = def.options ? " data-options='" + escapeHtml(JSON.stringify(def.options)) + "'" : ''
      const hint = def.hint ? '<p class="hint">' + escapeHtml(def.hint) + '</p>' : ''
      const unit = def.unit ? '<span class="unit">' + escapeHtml(def.unit) + '</span>' : ''
      return (
        '<div class="field" data-field="' + escapeHtml(def.name) + '" data-label="' + escapeHtml(def.label) +
        '" data-type="' + escapeHtml(def.type || 'text') + '" data-required="' + (def.required ? '1' : '0') + '"' + optionsAttr + '>' +
        '<label class="label" for="f-' + escapeHtml(def.name) + '">' + escapeHtml(def.label) + required + '</label>' +
        '<div class="control">' + renderControl(def, seed[def.name]) + unit + '</div>' + hint +
        '</div>'
      )
    }).join('')
    return '<fieldset class="section"><legend>' + escapeHtml(section.name) + '</legend><div class="grid">' + rows + '</div></fieldset>'
  }).join('')
}

function renderCards(capabilities) {
  if (capabilities.length === 0) {
    return '<p class="empty">还没有带 demo 声明的能力包。在 code/capabilities/&lt;能力&gt;/capability.json 里加 <code>demo.scenario</code> 即可出现在这里。</p>'
  }
  return capabilities.map((item) => {
    return (
      '<a class="card" href="/scenario?cap=' + encodeURIComponent(item.slug) + '">' +
      '<div class="card-head"><h2>' + escapeHtml(item.name) + '</h2><span class="badge">' + escapeHtml(item.slug) + '</span></div>' +
      '<p class="card-desc">' + escapeHtml(item.description) + '</p>' +
      '<div class="card-foot"><span>' + escapeHtml(item.title) + ' · ' + item.fieldCount + ' 个字段</span><span class="go">进入演示 →</span></div>' +
      '</a>'
    )
  }).join('')
}

// ── 页面模板 ────────────────────────────────────────────────────────────

function template(name) {
  return readFileSync(join(webRoot, name), 'utf8')
}

function fill(html, map) {
  let out = html
  for (const [key, value] of Object.entries(map)) out = out.split('{{' + key + '}}').join(value)
  return out
}

// ── authorize 状态（演示用）──────────────────────────────────────────────

let mode = 'allow'
const authorizeLog = []

function recordAuthorize(entry) {
  authorizeLog.push(entry)
  if (authorizeLog.length > 50) authorizeLog.shift()
}

// ── 反代：/bizbridge/* → 桥接进程（同域，SSE 直通）──────────────────────

function proxy(req, res) {
  const headers = Object.assign({}, req.headers, { host: bridgeHost })
  delete headers.connection
  const upstream = httpRequest(bridge + req.url, { method: req.method, headers }, (up) => {
    res.writeHead(up.statusCode ?? 502, up.headers)
    up.pipe(res)
  })
  upstream.on('error', () => {
    if (!res.headersSent) json(res, 502, { ok: false, error: 'bridge unreachable' })
    else res.end()
  })
  if (req.method === 'GET' || req.method === 'HEAD') upstream.end()
  else req.pipe(upstream)
}

// ── 主处理器 ────────────────────────────────────────────────────────────

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://' + host + ':' + port)
  const pathname = normalize(decodeURIComponent(url.pathname)).replace(/\\/g, '/')

  try {
    // 桥接反代
    if (pathname.startsWith('/bizbridge/')) {
      proxy(req, res)
      return
    }

    // authorize：桥接每轮调用；ok:false / 非 2xx 都会被桥接当作拒绝（fail closed）
    if (pathname === '/demo-api/authorize' && req.method === 'POST') {
      const raw = await readBody(req, 1024 * 1024)
      let body = {}
      try {
        body = raw === '' ? {} : JSON.parse(raw)
      } catch {
        json(res, 400, { ok: false, reason: 'authorize body is not JSON' })
        return
      }
      const entry = {
        at: new Date().toISOString(),
        bizId: body.bizId ?? body.biz_id ?? null,
        sessionId: body.sessionId ?? body.session_id ?? null,
        capability: body.capability ?? null,
        fingerprint: String(body.sdkFingerprint ?? body.fingerprint ?? '').slice(0, 24),
        mode,
      }
      if (mode === 'deny') {
        recordAuthorize(Object.assign({}, entry, { result: 'deny' }))
        json(res, 200, { ok: false, reason: '业务系统按当前策略拒绝（mode=deny）' })
        return
      }
      recordAuthorize(Object.assign({}, entry, { result: 'ok' }))
      json(res, 200, { ok: true })
      return
    }

    if (pathname === '/demo-api/mode' && req.method === 'POST') {
      const raw = await readBody(req, 4096)
      const next = JSON.parse(raw || '{}').mode
      if (next !== 'allow' && next !== 'deny') {
        json(res, 400, { ok: false, message: 'mode must be allow|deny' })
        return
      }
      mode = next
      json(res, 200, { ok: true, mode })
      return
    }

    if (pathname === '/demo-api/logs' && req.method === 'GET') {
      const limit = Number(url.searchParams.get('limit') ?? '10')
      json(res, 200, { ok: true, mode, items: authorizeLog.slice(-Math.max(1, limit)).reverse() })
      return
    }

    if (pathname === '/demo-api/info' && req.method === 'GET') {
      const capabilities = loadCapabilities()
      const first = capabilities[0]
      let published = null
      try {
        published = await resolvePublished(first?.slug ?? 'form-mate')
      } catch (error) {
        published = { error: String(error.message ?? error) }
      }
      json(res, 200, { ok: true, bridge, client, mode, port, capabilities, published })
      return
    }

    // 首页
    if (pathname === '/' && req.method === 'GET') {
      const capabilities = loadCapabilities()
      const html = fill(template('index.html'), {
        CARDS: renderCards(capabilities),
        BRIDGE: escapeHtml(bridge),
        CLIENT: escapeHtml(client),
        CAPABILITY_COUNT: String(capabilities.length),
      })
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' })
      res.end(html)
      return
    }

    // 场景页：?cap=<能力 slug>
    if (pathname === '/scenario' && req.method === 'GET') {
      const slug = url.searchParams.get('cap') ?? ''
      const capabilities = loadCapabilities()
      const capability = capabilities.find((item) => item.slug === slug)
      if (!capability) {
        json(res, 404, { ok: false, message: 'unknown capability: ' + slug })
        return
      }
      const { fields, seed } = loadScenario(capability.scenario)
      const published = await resolvePublished(slug)
      const html = fill(template('scenario.html'), {
        TITLE: escapeHtml(fields.title ?? capability.name),
        SUBTITLE: escapeHtml(fields.subtitle ?? capability.description),
        HINT: escapeHtml(fields.hint ?? ''),
        CAPABILITY_NAME: escapeHtml(capability.name),
        CAPABILITY_SLUG: escapeHtml(slug),
        SCENARIO: escapeHtml(capability.scenario),
        SECTIONS: renderSections(fields, seed),
        SDK_URL: published.sdkPath,
        ARTIFACT_VERSION: escapeHtml(published.artifactVersion),
        FINGERPRINT_SHORT: escapeHtml(String(published.fingerprint).slice(0, 12)),
        SESSION_ID: 'DEMO-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
        FORM_ID: escapeHtml(fields.formId ?? capability.scenario),
        CLIENT: escapeHtml(client),
        BRIDGE: escapeHtml(bridge),
      })
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' })
      res.end(html)
      return
    }

    // 静态资源：/web/* 与 /scenarios/*
    let file = null
    if (pathname.startsWith('/web/')) file = join(webRoot, pathname.slice('/web/'.length))
    else if (pathname.startsWith('/scenarios/')) file = join(scenarioRoot, pathname.slice('/scenarios/'.length))
    if (file) {
      const root = pathname.startsWith('/web/') ? webRoot : scenarioRoot
      if (!resolve(file).startsWith(root) || !existsSync(file) || !statSync(file).isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store' })
      res.end(readFileSync(file))
      return
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found: ' + pathname)
  } catch (error) {
    if (!res.headersSent) json(res, 500, { ok: false, error: String(error.message ?? error) })
    else res.end()
  }
})

await new Promise((resolveListen, rejectListen) => {
  server.once('error', rejectListen)
  server.listen(port, host, resolveListen)
})

console.log('demo 业务后端已启动：http://' + host + ':' + port)
console.log('  桥接：' + bridge + '（client=' + client + '）')
console.log('  页面：http://' + host + ':' + port + '/')
console.log('  提示：先跑 node capabilities/demo/seed.mjs 登记 client 并分配能力')
