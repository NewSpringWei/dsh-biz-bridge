/**
 * DSH 语音识别服务（`ctx.speechToText`）的可选读取。
 *
 * 该服务由 DSH 的可选「语音输入」插件注册，属于实验性能力：
 * - 未启用 / 已卸载时服务不存在，bridge 照常启动，语音端点返回明确错误；
 * - 插件可在 bridge 运行期间动态启用，故这里每次实时读取而不是启动时缓存。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SpeechToTextLike } from '../shared/speech.ts'

/** 只做最小方法存在性检查，避免把非语音服务误当识别器。 */
function isSpeechToTextLike(value: unknown): value is SpeechToTextLike {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { resolve?: unknown; transcribe?: unknown }
  return typeof candidate.resolve === 'function' && typeof candidate.transcribe === 'function'
}

/**
 * 读取宿主当前的语音识别服务。
 * @param ctx 插件上下文（每次调用时读取全局服务）。
 * @returns 服务实例；未启用语音输入插件时为 undefined。
 */
export function readSpeechToText(ctx: Context): SpeechToTextLike | undefined {
  const raw = (ctx as unknown as { get(name: string): unknown }).get('speechToText')
  return isSpeechToTextLike(raw) ? raw : undefined
}
