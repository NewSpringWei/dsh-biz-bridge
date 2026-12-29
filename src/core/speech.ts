/**
 * 语音转写内核：把业务侧提交的 base64 WAV 交给 DSH 语音识别服务（`ctx.speechToText`）。
 *
 * 语义与 DSH 官方语音输入一致：转写只产生文字，不写会话、不触发模型、不落盘音频。
 * 识别 Provider（云端 DeepSeek ASR / 本地 SenseVoice）、模型准备与并发由 DSH 语音服务决定；
 * 未配置显式 providerId / language 时沿用 DSH 语音输入当前的保存选择。
 */

import {
  SpeechFailedError, SpeechInvalidAudioError, SpeechRateLimitedError,
  SpeechTimeoutError, SpeechUnavailableError, PayloadTooLargeError,
} from '../shared/errors.ts'
import {
  checkSpeechWav, decodeSpeechBase64, isSpeechFailureCode,
  type SpeechFailureCode, type SpeechToTextLike,
} from '../shared/speech.ts'
import type { SpeechConfig } from '../config/config.ts'

/** 一次成功转写的对外结果。 */
export interface SpeechResult {
  /** 识别出的纯文本（可能为空串：没有识别到语音）。 */
  text: string
  /** 录音时长（秒，由规范 WAV 长度得出）。 */
  audioSeconds: number
  /** 识别推理耗时（秒，来自识别服务）。 */
  inferenceSeconds: number
  /** 实际执行识别的 Provider id（如 sensevoice-local / deepseek-asr）。 */
  provider: string
}

/** 结构化日志回调（不记录音频与识别文本）。 */
export type SpeechLog = (message: string, detail?: Record<string, unknown>) => void

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failureCodeOf(error: unknown): SpeechFailureCode | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return isSpeechFailureCode(code) ? code : undefined
}

/** DSH 语音失败类别 → bridge 对外错误码（固定文案，不透传 Host 诊断信息）。 */
function errorForFailure(code: SpeechFailureCode): Error {
  switch (code) {
    case 'invalid-audio':
      return new SpeechInvalidAudioError('speech audio was rejected by the recognizer')
    case 'rate-limited':
    case 'quota-exceeded':
      return new SpeechRateLimitedError()
    case 'timeout':
      return new SpeechTimeoutError()
    case 'sign-in-required':
    case 'api-key-invalid':
    case 'service-unavailable':
      return new SpeechUnavailableError('speech recognition service is unavailable')
    case 'service-error':
      return new SpeechFailedError()
  }
}

/** 每次请求实时读取语音服务、执行一次转写的适配器。 */
export class SpeechTranscriber {
  private readonly getService: () => SpeechToTextLike | undefined
  private readonly config: SpeechConfig
  private readonly log: SpeechLog

  constructor(
    getService: () => SpeechToTextLike | undefined,
    config: SpeechConfig,
    log: SpeechLog = () => {},
  ) {
    this.getService = getService
    this.config = config
    this.log = log
  }

  /**
   * 把一段 base64 WAV 转为文字。
   * @param audioBase64 请求体 `audio` 原值：标准 base64 的 16 kHz 单声道 PCM16 WAV。
   * @param signal 客户端断开或调用方取消信号；触发后识别被取消。
   * @returns 识别文本、耗时与实际 Provider。
   * @throws SpeechUnavailableError 开关关闭、语音服务未启用或 Provider 不可用。
   * @throws SpeechInvalidAudioError 音频不是合法 base64 / 规范 WAV，或超时长、被识别器拒绝。
   * @throws PayloadTooLargeError 解码后的音频超过 `maxAudioBytes`。
   * @throws SpeechTimeoutError 超过 `timeoutMs`。
   * @throws SpeechRateLimitedError / SpeechFailedError 其余识别失败。
   */
  async transcribe(audioBase64: string, signal: AbortSignal): Promise<SpeechResult> {
    if (!this.config.enabled) {
      throw new SpeechUnavailableError('speech transcription is disabled (biz.speech.enabled=false)')
    }
    const service = this.getService()
    if (service === undefined) {
      throw new SpeechUnavailableError('speech service is not available (enable the DSH voice input plugin)')
    }

    const audio = decodeSpeechBase64(audioBase64)
    if (audio === undefined) {
      throw new SpeechInvalidAudioError('audio must be a non-empty standard base64 string')
    }
    if (audio.byteLength > this.config.maxAudioBytes) {
      throw new PayloadTooLargeError(
        `audio is ${audio.byteLength} bytes; limit is ${this.config.maxAudioBytes} bytes`,
      )
    }
    const wav = checkSpeechWav(audio, this.config.maxDurationSeconds)
    if (!wav.ok) {
      throw new SpeechInvalidAudioError(
        wav.reason === 'too-long'
          ? `audio duration ${wav.durationSeconds} seconds exceeds ${this.config.maxDurationSeconds} seconds`
          : 'audio must be a canonical 16 kHz mono PCM16 WAV recording',
      )
    }

    signal.throwIfAborted()
    let spec: ReturnType<SpeechToTextLike['resolve']>
    try {
      spec = service.resolve({
        audio,
        ...(this.config.providerId === '' ? {} : { providerId: this.config.providerId }),
        ...(this.config.language === '' ? {} : { language: this.config.language }),
      })
    } catch (error) {
      this.log('resolve failed', { configProvider: this.config.providerId, error: messageOf(error) })
      throw new SpeechUnavailableError('speech provider is unavailable or misconfigured')
    }
    const provider = typeof spec.provider?.info?.id === 'string' ? spec.provider.info.id : 'unknown'

    const timeout = AbortSignal.timeout(this.config.timeoutMs)
    const combined = AbortSignal.any([signal, timeout])
    let transcript: { text: string; audioSeconds: number; inferenceSeconds: number }
    try {
      transcript = await service.transcribe(spec, combined)
    } catch (error) {
      if (signal.aborted) throw error
      if (timeout.aborted) {
        this.log('transcribe timed out', { provider, timeoutMs: this.config.timeoutMs })
        throw new SpeechTimeoutError(`speech transcription timed out after ${this.config.timeoutMs} ms`)
      }
      const failure = failureCodeOf(error)
      if (failure !== undefined) {
        this.log('transcribe failed', { provider, code: failure, error: messageOf(error) })
        throw errorForFailure(failure)
      }
      this.log('transcribe error', { provider, error: messageOf(error) })
      throw new SpeechFailedError('speech transcription failed')
    }
    if (typeof transcript?.text !== 'string') {
      this.log('transcribe returned no text', { provider })
      throw new SpeechFailedError('speech transcription returned an invalid result')
    }
    return {
      text: transcript.text,
      audioSeconds: transcript.audioSeconds,
      inferenceSeconds: transcript.inferenceSeconds,
      provider,
    }
  }
}
