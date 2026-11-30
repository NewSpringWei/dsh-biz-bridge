// 设备报修 demo · 环境准备（一次即可，可重复执行）。
//
// 做的事：
//   1. 登记（或更新）代调用身份 demo-client，authorize_url 指向本 demo 的 /demo-api/authorize
//   2. 把填表助手（form-mate）分配给 demo-client
//
// authorize 模式下桥接不验签，client 公钥只为满足表约束 —— 这里借用已登记 client 的公钥。
// 能力本身需要先发布：node code/scripts/publish-capability.mjs --slug form-mate
//
// 用法：
//   node code/capabilities/demo/seed.mjs
//   node code/capabilities/demo/seed.mjs --bridge http://127.0.0.1:42731 --client demo-client
//        --authorize-url http://127.0.0.1:42732/demo-api/authorize --template-client smoke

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
const bridge = String(args.bridge ?? 'http://127.0.0.1:42731')
const password = String(args.password ?? 'bridge-admin')
const clientId = String(args.client ?? 'demo-client')
const authorizeUrl = String(args.authorizeUrl ?? 'http://127.0.0.1:42732/demo-api/authorize')
const templateClient = String(args.templateClient ?? 'smoke')
const slug = String(args.slug ?? 'form-mate')

async function login() {
  const response = await fetch(bridge + '/bizbridge/api/v1/admin/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  })
  if (!response.ok) throw new Error('登录失败：HTTP ' + response.status)
  const raw = response.headers.getSetCookie?.()?.[0] ?? response.headers.get('set-cookie') ?? ''
  return raw.split(';')[0]
}

async function call(cookie, path, body) {
  const response = await fetch(bridge + '/bizbridge/api/v1/admin' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  let parsed = {}
  try {
    parsed = text === '' ? {} : JSON.parse(text)
  } catch {
    parsed = { raw: text }
  }
  if (!response.ok) {
    const message = parsed?.error?.message ?? parsed?.message ?? text.slice(0, 200)
    throw new Error(path + ' → HTTP ' + response.status + ' ' + message)
  }
  return parsed
}

const cookie = await login()
console.log('已登录 ' + bridge)

const existing = await call(cookie, '/clients', { action: 'list' })
const items = existing.items ?? []
const template = items.find((item) => item.client_id === templateClient) ?? items[0]
if (!template) throw new Error('没有任何已登记 client 可借公钥，请先启动一次桥接（会自动建 smoke）或手工登记一个')
const publicKey = template.public_key

const exists = items.some((item) => item.client_id === clientId)
const clientPayload = {
  clientId,
  publicKey,
  scope: ['stream', 'callback'],
  displayName: '设备报修 demo（业务系统侧样例）',
  authorizeUrl,
  note: 'capabilities/demo',
}
if (exists) {
  await call(cookie, '/clients', Object.assign({ action: 'update' }, clientPayload))
  console.log('· client ' + clientId + ' 已更新（authorize_url → ' + authorizeUrl + '）')
} else {
  await call(cookie, '/clients', Object.assign({ action: 'create' }, clientPayload))
  console.log('· client ' + clientId + ' 已创建（authorize_url → ' + authorizeUrl + '）')
}

const listed = await call(cookie, '/capabilities', { action: 'list' })
const capability = (listed.items ?? []).find((item) => item.slug === slug)
if (!capability) {
  throw new Error('找不到能力 ' + slug + '，先跑：node code/scripts/publish-capability.mjs --slug ' + slug)
}
if (!capability.current_version) {
  throw new Error('能力 ' + slug + ' 还没有发布版本，先跑：node code/scripts/publish-capability.mjs --slug ' + slug)
}
await call(cookie, '/capabilities/grants', {
  action: 'grant',
  capabilityId: capability.id,
  clientId,
  note: 'capabilities/demo',
})
console.log('· 能力 ' + slug + '（' + capability.current_version + '）已分配给 ' + clientId)
console.log('完成。现在可以启动 demo 后端：node code/capabilities/demo/server/server.mjs')
