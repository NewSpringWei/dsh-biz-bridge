/**
 * 语音转写 HTTP 处理器（已验签 + body 解析完成）。
 *
 * POST /bizbridge/api/v1/speech/transcribe
 *   请求 `{ "audio": "<标准 base64 的 16 kHz 单声道 PCM16 WAV>" }`
 *   响应 `{ "text", "audioSeconds", "inferenceSeconds", "provider" }`
 *
 * 与 DSH 官方语音输入同语义：只返回文字，不建任务、不写会话、不落盘音频，也不触发模型。
 * 业务系统把 text 放回输入框，由用户确认后随文字与附件走现有 /stream、/callback。
 */

import type { ServerResponse } from 'node:http'
import type { Caller } from '../core/auth.ts'
import { ForbiddenError, InvalidRequestError, SpeechUnavailableError } from '../shared/errors.ts'
import type { BridgeRuntime } from '../shared/runtime.ts'
import { sendError, writeJson } from './http-util.ts'

/** 语音转写路由。 */
export const SPEECH_TRANSCRIBE_PATH = '/bizbridge/api/v1/speech/transcribe'

/**
 * 执行一次语音转写。
 * @param runtime 桥接运行时（其 `speech` 为转写内核）。
 * @param caller 已验签的业务客户端（需要 `stream` scope）。
 * @param body 请求体（`audio` 为 base64 WAV 字符串）。
 * @param res 响应对象；客户端断开时通过 `close` 事件取消识别。
 */
export async function handleSpeechTranscribe(
  runtime: BridgeRuntime,
  caller: Caller,
  body: Record<string, unknown>,
  res: ServerResponse,
): Promise<void> {
  if (!caller.scope.includes('stream')) {
    throw new ForbiddenError(`client "${caller.clientId}" lacks scope "stream"`)
  }
  if (runtime.speech === undefined) {
    throw new SpeechUnavailableError('speech transcription is not configured')
  }
  const audio = body.audio
  if (typeof audio !== 'string' || audio === '') {
    throw new InvalidRequestError('audio must be a non-empty standard base64 string')
  }
  const controller = new AbortController()
  const onClose = (): void => {
    if (!res.writableEnded) controller.abort()
  }
  res.on('close', onClose)
  try {
    const result = await runtime.speech.transcribe(audio, controller.signal)
    runtime.fileLogger.info('speech', `transcribed by ${caller.clientId}`, {
      provider: result.provider,
      audioSeconds: result.audioSeconds,
      inferenceSeconds: result.inferenceSeconds,
      chars: result.text.length,
    })
    writeJson(res, 200, result)
  } catch (error) {
    // 客户端已断开：识别已取消，响应无人接收，直接返回。
    if (controller.signal.aborted) return
    sendError(res, error)
  } finally {
    res.off('close', onClose)
  }
}
