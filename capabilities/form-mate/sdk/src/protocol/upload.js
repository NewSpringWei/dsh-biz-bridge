/**
 * 附件上传适配：business（业务系统上传接口）与 bridge（直传桥接）两种模式。
 *
 * 只负责把文件送出去并换成桥接可回拉的元数据；提示文案与大小校验由能力层决定。
 * 返回统一形状：{ ok: true, attachment } | { ok: false, message }。
 */

import { SDK_VERSION } from '../shared/version.js'

export function createUploader(options) {
  const { origin, client, slug, fingerprint, uploadUrl, uploadMode } = options
  /** bridge 模式的上传端点：路径 client 段由桥接识别，归属地由服务端校验。 */
  const bridgeEndpoint = `${origin}/bizbridge/cap/${encodeURIComponent(client)}/${encodeURIComponent(slug)}/upload`

  async function post(url, file, headers) {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: file,
      credentials: 'same-origin',
    })
    const data = await response.json().catch(() => null)
    if (!response.ok || !data || data.ok !== true) {
      const reason = data?.error?.message ?? data?.message
      return {
        ok: false,
        message: typeof reason === 'string' ? reason : `附件上传失败（HTTP ${response.status}）`,
      }
    }
    return { ok: true, data }
  }

  return {
    /**
     * 上传一个 File/Blob。
     * @param {File} file
     * @returns {Promise<{ ok: true, attachment: object } | { ok: false, message: string }>}
     */
    async uploadFile(file) {
      if (uploadMode === 'bridge') {
        const endpoint = new URL(bridgeEndpoint)
        endpoint.searchParams.set('name', file.name || 'file')
        try {
          const result = await post(endpoint.toString(), file, {
            'Content-Type': file.type || 'application/octet-stream',
            'x-sdk-fingerprint': fingerprint,
            'x-sdk-version': SDK_VERSION,
          })
          if (!result.ok) return result
          const data = result.data
          return {
            ok: true,
            attachment: {
              id: data.id,
              name: data.name ?? file.name ?? '附件',
              bytes: data.bytes ?? file.size,
              mime: data.mime ?? file.type ?? '',
            },
          }
        } catch (error) {
          return { ok: false, message: `附件上传失败：${error?.message ?? error}` }
        }
      }

      if (!uploadUrl) return { ok: false, message: '页面没有配置附件上传地址，暂时无法添加附件。' }
      let endpoint
      try {
        endpoint = new URL(uploadUrl, document.baseURI)
      } catch {
        return { ok: false, message: '附件上传地址不合法。' }
      }
      endpoint.searchParams.set('name', file.name || 'file')
      try {
        const result = await post(endpoint.toString(), file, {
          'Content-Type': file.type || 'application/octet-stream',
        })
        if (!result.ok) return result
        const data = result.data
        return {
          ok: true,
          attachment: {
            id: data.id,
            name: data.name ?? file.name ?? '附件',
            bytes: data.bytes ?? file.size,
            mime: data.mime ?? file.type ?? '',
            uri: data.uri,
          },
        }
      } catch (error) {
        return { ok: false, message: `附件上传失败：${error?.message ?? error}` }
      }
    },
  }
}
