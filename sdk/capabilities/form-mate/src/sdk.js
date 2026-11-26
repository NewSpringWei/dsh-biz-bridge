/**
 * 填表助手 SDK（主干 v0）。
 *
 * 这个文件属于「form-mate」这个能力，里面的 vendor/bizbridge-sdk 是本能力自己的一份副本，
 * 改它不会影响其它能力。用法见同目录 README。
 *
 * 引入即挂接：
 *   <script src="https://<桥接地址>/bizbridge/cap/<client>/form-mate/sdk.js?fp=sha256:..."
 *           data-biz-id="BIZ-123"></script>
 */

import { create, currentScriptSrc, parseScriptSrc } from '../vendor/bizbridge-sdk/index.js'

const GLOBAL_NAME = '__bb_formMate'
const TRIGGER_TEXT = '填表助手'

/** 业务在 script 标签上可以给的初始值。 */
function readScriptData(script) {
  if (!script || !script.dataset) return {}
  const out = {}
  if (script.dataset.bizId) out.bizId = script.dataset.bizId
  if (script.dataset.sessionId) out.sessionId = script.dataset.sessionId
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
  return out
}

function bootstrap() {
  const script = document.currentScript
  const parsed = parseScriptSrc(currentScriptSrc())
  const instance = create({
    ...parsed,
    ...readScriptData(script),
    labels: { trigger: TRIGGER_TEXT },
    autoMount: true,
  })

  const api = {
    version: '0.1.0',
    slug: parsed.slug,
    client: parsed.client,
    instance,
    create(options = {}) {
      return create({
        ...parsed,
        ...options,
        labels: { trigger: TRIGGER_TEXT, ...(options.labels ?? {}) },
      })
    },
    get default() {
      return instance
    },
  }

  // 同一个页面重复引入时，保留第一个实例（避免按钮叠两个）
  const existing = window[GLOBAL_NAME]
  if (existing && existing.instance) {
    api.instance = existing.instance
    api.default = existing.instance
  }
  window[GLOBAL_NAME] = api
  return api
}

try {
  bootstrap()
} catch (error) {
  // 挂载失败不抛到页面全局，留一条控制台线索即可
  console.error('[form-mate] 初始化失败：', error?.message ?? error)
}
