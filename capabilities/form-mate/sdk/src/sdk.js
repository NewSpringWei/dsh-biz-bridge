/**
 * 填表助手 SDK（主干 + 附件直传 + B1 回填）。
 *
 * 这个文件属于「form-mate」这个能力，里面的 vendor/bizbridge-sdk 是本能力自己的一份副本，
 * 改它不会影响其它能力。用法见同目录 README。
 *
 * 引入即挂接（最小用法，只看输出不回填）：
 *   <script src="https://<桥接地址>/bizbridge/cap/<client>/form-mate/sdk.js?fp=sha256:..."
 *           data-biz-id="BIZ-123"        ← 初始 biz_id（每轮由页面换新，见 getBizId）
 *           data-session-id="SESSION-1"  ← 页面会话（刷新页面换新，页面内多轮复用）
 *           data-upload-mode="bridge"></script>
 *
 * 悬浮入口只负责开窗；对话输入与附件在窗口里完成。附件默认由 SDK 直传桥接（data-upload-mode="bridge"），
 * 也可沿用业务系统上传接口（缺省 business，配合 data-upload-url）。
 *
 * biz_id 与 session_id 都由业务系统提供，缺任何一个 SDK 直接拦截、不发请求：
 * biz_id 每次请求都不同（同一次提交重试才复用），session_id 刷新页面后更新、页面内多轮保持不变，
 * 桥接靠 session_id 串多轮上下文。
 *
 * 需要回填时提供钩子（B1）：
 *   window.__bbFormMateHooks = {
 *     getBizId: () => 'BIZ-' + Date.now(),       // 每次提交前现取一个 biz_id（必须唯一）
 *     getContext: () => ({ fields: { ... } }),   // 发送前现抓页面状态，作为 payload
 *     applyResult: (text, { taskId }) => ({ note: '已回填 4 个字段' }), // 收尾后回填
 *   }
 * 也可以在 SDK 之后调用 window.__bb_formMate.setHooks({ ... })。
 */

import { create, currentScriptSrc, parseScriptSrc } from '../vendor/bizbridge-sdk/index.js'

const GLOBAL_NAME = '__bb_formMate'
const HOOKS_NAME = '__bbFormMateHooks'
const TRIGGER_TEXT = '填表助手'

/** 页面在 SDK 之前声明的全局钩子（可选）。 */
function readGlobalHooks() {
  const value = window[HOOKS_NAME]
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
  return out
}

function bootstrap() {
  const script = document.currentScript
  const parsed = parseScriptSrc(currentScriptSrc())
  const instance = create({
    ...parsed,
    ...readScriptData(script),
    hooks: readGlobalHooks(),
    labels: { trigger: TRIGGER_TEXT },
    autoMount: true,
  })

  const api = {
    version: '0.2.0',
    slug: parsed.slug,
    client: parsed.client,
    instance,
    create(options = {}) {
      return create({
        ...parsed,
        hooks: options.hooks ?? readGlobalHooks(),
        ...options,
        labels: { trigger: TRIGGER_TEXT, ...(options.labels ?? {}) },
      })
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
