/**
 * capability 的端口契约（零实现，仅类型与不变式）。
 *
 * 六边形约束：
 * - capability 只依赖这三个端口；protocol 实现 Transport，render 实现 View，业务页面提供 Page；
 * - 装配点（src/index.js）负责创建实现并注入；
 * - capability 不得 import protocol/ 或 render/，也不得接触 wire 格式、SSE 报文、DOM。
 *
 * @typedef {Object} ChatRequest  能力语义请求（与 BFF wire 格式无关）
 * @property {string} sessionId   页面会话标识（业务系统提供，SDK 不生成）
 * @property {string} bizId       业务单据标识（业务系统提供，每轮唯一）
 * @property {unknown} [payload]  页面上下文（业务不透明数据，原样上行）
 * @property {object} [options]   agent 参数覆盖（provider/model 等）
 * @property {string} [text]      用户输入文字
 * @property {object[]} [attachments] 已上传附件的元数据
 *
 * @typedef {Object} WireContext
 * @property {AbortSignal} [signal]
 * @property {(name: string, data: any) => void} onEvent  wire 事件（start/chunk/done/error 等，原样）
 *
 * @typedef {Object} AttachmentResult
 * @property {boolean} ok
 * @property {object} [attachment]  成功时的附件元数据 { id, name, bytes, mime, uri? }
 * @property {string} [message]     失败时面向用户的提示
 *
 * @typedef {Object} Transport  协议适配器（能力层唯一的外呼通道）
 * @property {string} chatUrl
 * @property {(request: ChatRequest, context: WireContext) => Promise<void>} sendChat
 * @property {(file: File) => Promise<AttachmentResult>} uploadFile
 * @property {(request: { sessionId: string, bizId: string, audioBase64: string }, context?: { signal?: AbortSignal }) => Promise<{ text: string, audioSeconds?: number, inferenceSeconds?: number, provider?: string }>} transcribe
 *
 * @typedef {Object} View  渲染适配器（能力层唯一的界面通道）
 * @property {(state: string) => void} setState
 * @property {(role: string, text: string) => void} say
 * @property {(text: string) => void} appendThinking
 * @property {(text: string) => void} appendReply
 * @property {(message: string) => void} showError
 * @property {(text: string) => void} showNote
 * @property {() => void} clearNote
 * @property {(text: string) => void} setValue
 * @property {(list: object[]) => void} setAttachments
 * @property {(fn: (text: string) => void) => void} onSend
 * @property {(fn: (files: File[]) => void) => void} onPickFiles
 * @property {(fn: (id: string, item: object) => void) => void} onRemoveAttachment
 * @property {(fn: (audioBase64: string) => Promise<{ ok: boolean, text?: string, aborted?: boolean }>) => void} onTranscribe
 * @property {(text: string) => void} insertValue  把文字插入输入框光标处（语音识别回填用）
 * @property {(visible: boolean) => void} setVisible
 * @property {() => void} destroy
 *
 * @typedef {Object} Page  业务页面（由页面脚本或全局钩子提供）
 * @property {() => string} [getBizId]     每次提交前现取一个 biz_id
 * @property {() => unknown} [getContext]  发送前现抓页面上下文
 * @property {(data: unknown, meta: object) => (false|string|{ note?: string }|void)} [applyResult] 收尾回填
 */

export {}
