/**
 * 录音 → 规范 WAV 的纯函数工具（浏览器能力层/渲染层共用，可在 Node 单测）。
 *
 * 输出口径与 DSH 语音输入一致：16 kHz、单声道、PCM16、固定 44 字节头 + data 块。
 */

/**
 * 把若干声道混成单声道。
 * @param {readonly Float32Array[]} channels
 * @returns {Float32Array}
 */
function mixDown(channels) {
  const list = Array.from(channels ?? [])
  if (list.length === 0) return new Float32Array(0)
  if (list.length === 1) return list[0]
  const length = Math.min(...list.map((channel) => channel.length))
  const out = new Float32Array(length)
  for (let i = 0; i < length; i += 1) {
    let sum = 0
    for (const channel of list) sum += channel[i] ?? 0
    out[i] = sum / list.length
  }
  return out
}

/**
 * 线性插值重采样到 16 kHz（对语音识别足够；不引入外部依赖）。
 * @param {Float32Array} samples
 * @param {number} inputRate
 * @returns {Float32Array}
 */
function resampleTo16k(samples, inputRate) {
  const rate = Number(inputRate)
  if (!Number.isFinite(rate) || rate <= 0) throw new Error('invalid audio sample rate')
  if (rate === 16000) return samples
  const ratio = rate / 16000
  const length = Math.max(0, Math.floor(samples.length / ratio))
  const out = new Float32Array(length)
  for (let i = 0; i < length; i += 1) {
    const position = i * ratio
    const index = Math.floor(position)
    const fraction = position - index
    const a = samples[index] ?? 0
    const b = samples[Math.min(index + 1, samples.length - 1)] ?? a
    out[i] = a + (b - a) * fraction
  }
  return out
}

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
}

/**
 * 把解码后的 PCM 编码为 16 kHz 单声道 16-bit WAV。
 * @param {readonly Float32Array[]} channels 每个声道一份 Float32 采样（[-1, 1]）
 * @param {number} inputRate 输入采样率
 * @returns {Uint8Array}
 */
export function encodeWav16kMono(channels, inputRate) {
  const resampled = resampleTo16k(mixDown(channels), inputRate)
  const dataBytes = resampled.length * 2
  const bytes = new Uint8Array(44 + dataBytes)
  const view = new DataView(bytes.buffer)
  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  writeAscii(view, 8, 'WAVE')
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, 16000, true)
  view.setUint32(28, 32000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(view, 36, 'data')
  view.setUint32(40, dataBytes, true)
  for (let i = 0; i < resampled.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, resampled[i] ?? 0))
    view.setInt16(44 + i * 2, sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff), true)
  }
  return bytes
}

/**
 * 字节转标准 base64（分块避免参数栈溢出；浏览器 btoa 与 Node 全局 btoa 均可用）。
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}
