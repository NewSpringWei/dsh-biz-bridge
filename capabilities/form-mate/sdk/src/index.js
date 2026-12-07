/**
 * form-mate SDK 装配点（composition root）。
 *
 * 三部分在这里接起来：
 *   protocol（实现 transport 端口）→ capability（核心域）→ render（实现 view 端口）
 * capability 不知道 wire 格式与 DOM；protocol/render 不知道能力语义。
 *
 * 页面用法见同目录 README；能力配置见 capability/profile.js。
 */

import { createCapability } from './capability/index.js'
import { SDK_VERSION } from './shared/version.js'
import { formMateProfile } from './capability/profile.js'
import { createTransport, currentScriptSrc, parseScriptSrc } from './protocol/index.js'
import { createView } from './render/index.js'

const profile = formMateProfile

/** 页面在 SDK 之前声明的全局钩子（可选）。 */
function readGlobalHooks() {
  const value = window[profile.hooksName]
  return value && typeof value === 'object' ? value : undefined
}

/** 业务在 script 标签上可以给的初始值。 */
function readScriptData(script) {
  if (!script || !script.dataset) return {}
  const out = {}
  if (script.dataset.bizId) out.bizId = script.dataset.bizId
  if (script.dataset.sessionId) out.sessionId = script.dataset.sessionId
  // 附件上传地址由业务页面给出（相对路径可以，按页面 baseURI 解析）
  if (script.dataset.uploadUrl) out.uploadUrl = script.dataset.uploadUrl
  // 附件上传方式：business（默认，走业务系统上传接口）或 bridge（SDK 直传桥接）
  if (script.dataset.uploadMode) out.uploadMode = script.dataset.uploadMode
  if (script.dataset.payload) {
    try {
      out.payload = JSON.parse(script.dataset.payload)
    } catch {
      // 初始值坏掉不阻断挂载，send() 时业务还能再给
    }
  }
  // 模型可由页面指定；不写则沿用桥接池的默认
  const agentOptions = {}
  if (script.dataset.provider) agentOptions.provider = script.dataset.provider
  if (script.dataset.model) agentOptions.model = script.dataset.model
  if (Object.keys(agentOptions).length > 0) out.agentOptions = agentOptions
  // 声明式挂载开关：readonly = 不建 DOM、不发请求，等业务显式 mount()
  const mode = typeof script.dataset.mode === 'string' ? script.dataset.mode.trim().toLowerCase() : ''
  if (mode === 'readonly') out.autoMount = false
  // data-auto-mount="false" 等价于 data-mode="readonly" 的懒加载用法
  const autoMount = typeof script.dataset.autoMount === 'string' ? script.dataset.autoMount.trim().toLowerCase() : ''
  if (autoMount === 'false' || autoMount === '0' || autoMount === 'no') out.autoMount = false
  return out
}

/**
 * 创建一个实例：先装配两个适配器（transport / view），再把端口注入能力层。
 * options 的字段含义与旧版一致；origin/client/slug/fingerprint 缺省取自脚本地址。
 */
function createInstance(parsed, options = {}) {
  const merged = { ...options }
  const origin = merged.origin ?? parsed.origin
  const client = merged.client ?? parsed.client
  const slug = merged.slug ?? parsed.slug
  const fingerprint = merged.fingerprint ?? parsed.fingerprint

  const transport = createTransport({
    origin,
    client,
    slug,
    fingerprint,
    uploadUrl: merged.uploadUrl,
    uploadMode: merged.uploadMode,
  })
  const labels = {
    ...profile.labels,
    ...(merged.labels ?? {}),
    slug,
  }
  const viewFactory = () =>
    createView({ container: merged.container, labels, onClick: merged.onClick })

  return createCapability({
    transport,
    viewFactory,
    page: merged.hooks ?? readGlobalHooks(),
    profile,
    bizId: merged.bizId,
    payload: merged.payload,
    sessionId: merged.sessionId,
    agentOptions: merged.agentOptions,
    autoMount: merged.autoMount !== false,
  })
}

function bootstrap() {
  // 同一页面重复引入：保留第一个实例（避免叠两个按钮 / 两个宿主），
  // 也不为后来的脚本再建一个实例（它可能已经 autoMount 过了）。
  const existing = window[profile.globalName]
  if (existing && existing.instance) return existing

  const script = document.currentScript
  const parsed = parseScriptSrc(currentScriptSrc())
  // 默认实例：script 上的 data-* 是页面给的初始值；api.create() 不继承它们（与旧版一致）
  const instance = createInstance(parsed, readScriptData(script))

  const api = {
    version: SDK_VERSION,
    slug: parsed.slug,
    client: parsed.client,
    instance,
    create(options = {}) {
      const { hooks = readGlobalHooks(), ...rest } = options
      return createInstance(parsed, { ...rest, hooks })
    },
    /** 便捷入口：给默认实例换钩子（页面脚本晚于 SDK 加载时用） */
    setHooks(hooks) {
      api.instance.setHooks(hooks)
      return api.instance
    },
    get default() {
      return instance
    },
  }

  window[profile.globalName] = api
  return api
}

try {
  bootstrap()
} catch (error) {
  // 挂载失败不抛到页面全局，留一条控制台线索即可
  console.error('[form-mate] 初始化失败：', error?.message ?? error)
}
