/**
 * form-mate 的能力 profile：能力名、全局挂载名、钩子名、文案、回复分段。
 *
 * 这些是「这个能力特有」的配置；换一个能力（审批助手/问答助手/OA 助手）时，
 * 通常只需要新的 profile + 少量 pipeline 约定，protocol/render 不用动。
 * 回复分段用 sections 显式声明，避免把表单助手的三段写死进模板。
 */

export const formMateProfile = Object.freeze({
  slug: 'form-mate',
  /** SDK 挂在 window 上的入口名。 */
  globalName: '__bb_formMate',
  /** 页面声明钩子的全局名（getBizId / getContext / applyResult）。 */
  hooksName: '__bbFormMateHooks',
  /** 面向用户的文案（渲染层只负责排版，不内置业务文案）。 */
  labels: Object.freeze({
    trigger: '填表助手',
    title: '智能填表助手',
    placeholder: '描述你要填的内容，或粘贴申报资料正文…',
    welcome: '我是填表助手：把申报资料贴进来或添加附件，我看完就帮你填；也可以直接说「帮我补全表单」。',
    hint: 'Enter 发送 · Shift+Enter 换行',
    attach: '添加附件',
    send: '发送',
    voice: '语音输入',
    voiceStop: '停止录音',
    voiceRecording: '正在录音… 点击麦克风停止',
    voiceTranscribing: '正在识别语音…',
    voiceUnsupported: '当前页面无法录音：请使用 HTTPS 或 localhost，并确认浏览器支持麦克风',
    voiceDenied: '无法使用麦克风，请在浏览器地址栏允许麦克风权限后重试',
    voiceFailed: '录音或识别失败，请重试',
    voiceEmpty: '没有识别到语音，请再说一次',
    waitingSending: '正在读取页面表单…',
    waitingStreaming: '模型处理中…',
  }),
  /**
   * 回复分段：JSON 模式按 key 取值；token 仅用于兼容旧三段式文本。
   * display: stream = 流式显示；hidden = 不在对话里显示，只交给 apply 回填。
   */
  sections: Object.freeze([
    { key: 'thinking', token: '【思考】', display: 'stream' },
    { key: 'reply', token: '【回复】', display: 'stream' },
    { key: 'payload', token: '【数据】', display: 'hidden' },
  ]),
})
