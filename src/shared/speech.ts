/**
 * 语音转写的最小语音服务接口与音频校验（不依赖 DSH 实验包类型）。
 *
 * 对应 DSH 语音输入插件注册的 `ctx.speechToText`（实验性服务）：bridge 只依赖
 * `resolve(input) → spec` 与 `transcribe(spec, signal) → Transcript` 两个方法；
 * Provider 选择、模型准备、并发与取消策略由 DSH 语音服务自身负责。
 */

/** DSH 语音识别的稳定失败类别（SpeechFailureCode）。 */
export type SpeechFailureCode = 'sign-in-required' | 'api-key-invalid' | 'rate-limited' | 'quota-exceeded'
  | 'service-unavailable' | 'invalid-audio' | 'timeout' | 'service-error'

const SPEECH_FAILURE_CODES: ReadonlySet<string> = new Set<SpeechFailureCode>([
  'sign-in-required', 'api-key-invalid', 'rate-limited', 'quota-exceeded',
  'service-unavailable', 'invalid-audio', 'timeout', 'service-error',
])

/** 判断未知值是否为 DSH 的 SpeechFailureCode。 */
export function isSpeechFailureCode(value: unknown): value is SpeechFailureCode {
  return typeof value === 'string' && SPEECH_FAILURE_CODES.has(value)
}

/** DSH 语音转写的最终结果（Transcript）。 */
export interface SpeechTranscript {
  readonly text: string
  readonly audioSeconds: number
  readonly inferenceSeconds: number
}

/** 解析后的识别请求：绑定一个 Provider 实例与语言提示。 */
export interface SpeechSpecLike {
  /** 解析后的识别 Provider；bridge 只读取 id 用于回显与日志。 */
  readonly provider: { readonly info: { readonly id: string } }
}

/** DSH `ctx.speechToText` 的最小面（其余方法不参与转写）。 */
export interface SpeechToTextLike {
  /**
   * 校验语言提示并绑定一个识别 Provider。
   * @param request 完整 WAV 字节，可选的 Provider id 与语言提示。
   * @returns 固定的 Provider 实例。
   */
  resolve(request: {
    readonly audio: Uint8Array
    readonly providerId?: string
    readonly language?: string
  }): SpeechSpecLike
  /**
   * 执行一次整段录音的识别；失败按 SpeechTranscriptionError 的 code 分类。
   * @param spec resolve() 的结果。
   * @param signal 调用方取消或超时。
   * @returns 识别文本与耗时。
   */
  transcribe(spec: SpeechSpecLike, signal: AbortSignal): Promise<SpeechTranscript>
}

/** 16 kHz 单声道 PCM16 WAV 的每秒字节数（16000 采样 × 2 字节）。 */
export const SPEECH_WAV_BYTES_PER_SECOND = 32_000

/** 规范 WAV 的最短长度（44 字节头 + 至少一个 16-bit 采样）。 */
export const SPEECH_WAV_MIN_BYTES = 46

/** 解码后音频字节上限对应的 base64 字符数（向上取整，含填充）。 */
export function maxSpeechBase64Length(maxAudioBytes: number): number {
  return Math.ceil(maxAudioBytes / 3) * 4
}

/** 规范 WAV 校验结果。 */
export type SpeechWavCheck =
  | { readonly ok: true; readonly durationSeconds: number }
  | { readonly ok: false; readonly reason: 'format' | 'too-long'; readonly durationSeconds?: number }

/**
 * 校验一段 16 kHz 单声道 PCM16 规范 WAV（与 DSH 语音输入同一口径）。
 * 只接受固定 44 字节头 + `data` 块，拒绝不一致的长度与其它采样格式。
 * @param audio 待校验的音频字节。
 * @param maxDurationSeconds 允许的最长录音秒数。
 * @returns 合法时给出音频时长；否则给出失败原因。
 */
export function checkSpeechWav(audio: Uint8Array, maxDurationSeconds: number): SpeechWavCheck {
  if (audio.byteLength < SPEECH_WAV_MIN_BYTES) return { ok: false, reason: 'format' }
  const data = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength)
  if (data.toString('ascii', 0, 4) !== 'RIFF'
    || data.toString('ascii', 8, 12) !== 'WAVE' || data.toString('ascii', 12, 16) !== 'fmt '
    || data.readUInt32LE(16) !== 16 || data.readUInt16LE(20) !== 1 || data.readUInt16LE(22) !== 1
    || data.readUInt32LE(24) !== 16000 || data.readUInt32LE(28) !== SPEECH_WAV_BYTES_PER_SECOND
    || data.readUInt16LE(32) !== 2 || data.readUInt16LE(34) !== 16
    || data.toString('ascii', 36, 40) !== 'data' || data.readUInt32LE(4) !== data.length - 8
    || data.readUInt32LE(40) !== data.length - 44 || (data.length - 44) % 2 !== 0) {
    return { ok: false, reason: 'format' }
  }
  const durationSeconds = (data.length - 44) / SPEECH_WAV_BYTES_PER_SECOND
  if (durationSeconds > maxDurationSeconds) return { ok: false, reason: 'too-long', durationSeconds }
  return { ok: true, durationSeconds }
}

/** 标准 base64（RFC 4648 字母表，带 `=` 填充，不含空白与 data URI 前缀）。 */
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/**
 * 严格解码标准 base64；非法字符、缺填充或空串返回 undefined。
 * @param text 请求体 `audio` 字段原值。
 * @returns 解码后的字节，或 undefined 表示不是合法 base64。
 */
export function decodeSpeechBase64(text: string): Uint8Array | undefined {
  if (text === '' || text.length % 4 !== 0 || !BASE64_RE.test(text)) return undefined
  return new Uint8Array(Buffer.from(text, 'base64'))
}
