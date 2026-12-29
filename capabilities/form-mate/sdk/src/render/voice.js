/**
 * 浏览器录音（MediaRecorder）与解码为规范 WAV 的适配（仅渲染层使用）。
 *
 * 依赖浏览器环境：navigator.mediaDevices.getUserMedia、MediaRecorder、AudioContext。
 * 安全上下文要求：HTTPS 或 localhost（由浏览器强制），其余页面会报不支持。
 */

import { bytesToBase64, encodeWav16kMono } from '../shared/audio.js'

/** 当前页面是否能录音。 */
export function canRecordAudio() {
  return typeof navigator !== 'undefined'
    && typeof navigator.mediaDevices?.getUserMedia === 'function'
    && typeof window.MediaRecorder === 'function'
    && typeof (window.AudioContext || window.webkitAudioContext) === 'function'
}

function stopTracks(stream) {
  try {
    for (const track of stream.getTracks?.() ?? []) track.stop()
  } catch {
    // 已停止的轨道忽略
  }
}

/**
 * 开始录音；返回 { stop(): Promise<Blob>, cancel(): void }。
 * 权限或设备错误会从 getUserMedia 抛出（调用方按 error.name 提示）。
 * @returns {Promise<{ stop: () => Promise<Blob>, cancel: () => void }>}
 */
export async function createVoiceRecorder() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    video: false,
  })
  let recorder
  try {
    const preferred = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4']
      .find((type) => typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(type))
    recorder = preferred ? new MediaRecorder(stream, { mimeType: preferred }) : new MediaRecorder(stream)
  } catch {
    stopTracks(stream)
    throw new Error('MediaRecorder unsupported')
  }
  const chunks = []
  recorder.addEventListener('dataavailable', (event) => {
    if (event.data && event.data.size > 0) chunks.push(event.data)
  })
  const stopped = new Promise((resolve, reject) => {
    recorder.addEventListener('stop', () => {
      resolve(new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }))
    }, { once: true })
    recorder.addEventListener('error', (event) => {
      reject(event?.error ?? new Error('MediaRecorder error'))
    }, { once: true })
  })
  try {
    recorder.start()
  } catch (error) {
    stopTracks(stream)
    throw error
  }
  return {
    stop() {
      try {
        if (recorder.state !== 'inactive') recorder.stop()
      } catch {
        // stop 竞态忽略
      }
      return stopped.finally(() => stopTracks(stream))
    },
    cancel() {
      try {
        if (recorder.state !== 'inactive') recorder.stop()
      } catch {
        // 忽略
      }
      stopTracks(stream)
    },
  }
}

/**
 * 把录音 Blob 解码并转成规范 WAV 的 base64（16 kHz 单声道 PCM16）。
 * @param {Blob} blob
 * @returns {Promise<string>}
 */
export async function blobToWavBase64(blob) {
  const AudioContextCtor = window.AudioContext || window.webkitAudioContext
  if (typeof AudioContextCtor !== 'function') throw new Error('AudioContext unsupported')
  const context = new AudioContextCtor()
  try {
    const encoded = await blob.arrayBuffer()
    const buffer = await context.decodeAudioData(encoded)
    const channels = []
    for (let i = 0; i < buffer.numberOfChannels; i += 1) channels.push(buffer.getChannelData(i))
    return bytesToBase64(encodeWav16kMono(channels, buffer.sampleRate))
  } finally {
    try {
      await context.close()
    } catch {
      // 已关闭时忽略
    }
  }
}
