/**
 * 适配器共用的 HTTP 小工具（零依赖，只用 Node 自带的 fetch / Buffer）。
 *
 * 这里只做三件事：
 * 1. 拼 URL（`endpoint` 已经带 `/v1` 时不要拼出 `/v1/v1`）；
 * 2. 组 multipart（OpenAI Images 的 `/images/edits` 要传文件，Node 自带 FormData 也能用，
 *    但自己拼 Buffer 才能把「同一份字节同时用于请求和预览记录」做到确定）；
 * 3. 统一超时与网络错误 → `GenerationError('timeout' | 'upstream')`，
 *    让队列只认一种错误类型，重试逻辑不会散落在三个适配器里。
 */
import { GenerationError, classifyFailure, describeFailure } from '../domain/generation.js'

/** 单次请求默认超时（毫秒）：生图常见 20–90 秒，120 秒兜住慢渠道又不至于挂死面板。 */
export const DEFAULT_TIMEOUT_MS = 120_000

/**
 * 解析超时配置（`OUTFIT_GEN_TIMEOUT_MS` 可覆盖）。
 * @returns {number}
 */
export function timeoutFromEnv() {
  const raw = Number(process.env.OUTFIT_GEN_TIMEOUT_MS ?? 0)
  return Number.isFinite(raw) && raw >= 1000 ? Math.round(raw) : DEFAULT_TIMEOUT_MS
}

/**
 * 拼接口地址：`https://host/v1` + `/images/edits` → `https://host/v1/images/edits`；
 * endpoint 已经是 `.../v1/` 而 path 也带 `/v1/` 时只留一份。
 * @param {string} endpoint
 * @param {string} path
 * @returns {string}
 */
export function joinApiUrl(endpoint, path) {
  const base = String(endpoint ?? '').replace(/\/+$/, '')
  const tail = String(path ?? '').startsWith('/') ? String(path) : `/${path}`
  if (base.endsWith('/v1') && tail.startsWith('/v1/')) return `${base}${tail.slice(3)}`
  return `${base}${tail}`
}

/**
 * 组 multipart/form-data 请求体。
 * @param {Array<{ name: string, value?: string, filename?: string, contentType?: string, data?: Uint8Array }>} parts
 * @returns {{ body: Buffer, contentType: string }}
 */
export function buildMultipartForm(parts) {
  const boundary = `----outfit${Date.now().toString(16)}${Math.floor(Math.random() * 1e9).toString(16)}`
  /** @type {Buffer[]} */
  const chunks = []
  for (const part of parts) {
    if (part.data !== undefined) {
      const mime = part.contentType ?? 'application/octet-stream'
      const filename = part.filename ?? 'file.bin'
      chunks.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),
        Buffer.from(part.data),
        Buffer.from('\r\n'),
      )
    } else {
      chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value ?? ''}\r\n`))
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`))
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` }
}

/**
 * 记进 `job.json` 的请求摘要：密钥永远不落盘原文。
 * @param {Record<string, string>} headers
 * @returns {Record<string, string>}
 */
export function redactHeaders(headers) {
  /** @type {Record<string, string>} */
  const out = {}
  for (const [key, value] of Object.entries(headers ?? {})) {
    out[key.toLowerCase() === 'authorization' ? 'authorization' : key] =
      key.toLowerCase() === 'authorization' ? 'Bearer ****' : String(value)
  }
  return out
}

/**
 * 发请求并把网络层错误翻译成分类错误。
 * @param {{
 *   url: string,
 *   method?: string,
 *   headers?: Record<string, string>,
 *   body?: string|Buffer,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} options
 * @returns {Promise<{ status: number, ok: boolean, text: string, json: any }>}
 */
export async function requestJson(options) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new GenerationError('upstream', '当前 Node 没有 fetch（需要 Node 18+），无法调用上游接口')
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    response = await fetchImpl(options.url, {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
      redirect: 'follow',
    })
  } catch (error) {
    const code = String(/** @type {any} */ (error)?.code ?? '')
    const name = String(/** @type {any} */ (error)?.name ?? '')
    const detail = /** @type {Error} */ (error)?.message ?? String(error)
    if (name === 'AbortError' || name === 'TimeoutError' || code === 'ETIMEDOUT' || controller.signal.aborted) {
      throw new GenerationError('timeout', `上游 ${Math.round(timeoutMs / 1000)} 秒内没有响应`, {
        suggestion: '已经自动重试过 1 次。稍后再试、减少参考图张数，或换更快的渠道。',
        detail,
      })
    }
    throw new GenerationError('upstream', `连不上上游（${code || name || '网络错误'}）`, {
      suggestion: '检查 endpoint 是否正确、能不能出网；这种错误会自动重试 1 次。',
      detail,
    })
  } finally {
    clearTimeout(timer)
  }

  const text = await response.text()
  let json = null
  if (text.trim() !== '') {
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
  }
  return { status: response.status, ok: response.ok, text, json }
}

/**
 * 取回上游给的图片字节（有的渠道只回 URL，不回 base64）。
 * @param {string} url
 * @param {{ timeoutMs?: number, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<{ bytes: Buffer, mime: string }>}
 */
export async function fetchImageBytes(url, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, { method: 'GET', signal: controller.signal, redirect: 'follow' })
    if (!response.ok) {
      throw new GenerationError('upstream', `上游返回了图片地址，但取图失败（HTTP ${response.status}）`, {
        status: response.status,
        suggestion: '图片链接可能已过期。稍后重试，或换一个直接回 base64 的渠道。',
      })
    }
    const bytes = Buffer.from(await response.arrayBuffer())
    const headerMime = String(response.headers?.get?.('content-type') ?? '').split(';')[0].trim()
    return { bytes, mime: headerMime !== '' ? headerMime : 'image/png' }
  } catch (error) {
    if (error instanceof GenerationError) throw error
    const name = String(/** @type {any} */ (error)?.name ?? '')
    throw new GenerationError(name === 'AbortError' || controller.signal.aborted ? 'timeout' : 'upstream', '取上游图片超时/失败', {
      detail: /** @type {Error} */ (error)?.message,
    })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 上游非 2xx：按统一分类抛错，正文保留前 300 字（排错要看原文，但不能把整页 HTML 塞进 job.json）。
 * @param {{ status: number, ok: boolean, text: string, json: any }} response
 * @param {string} what 做什么时失败的（用于人话）
 * @returns {{ status: number, ok: boolean, text: string, json: any }}
 */
export function assertUpstreamOk(response, what) {
  if (response.ok) return response
  const excerpt = String(response.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
  const kind = classifyFailure({ status: response.status, bodyText: excerpt })
  const hint = describeFailure(kind, { detail: excerpt })
  throw new GenerationError(kind, `${what}：${hint.message}`, {
    suggestion: hint.suggestion,
    detail: excerpt === '' ? undefined : excerpt,
    status: response.status,
  })
}

/**
 * 从各家「看起来像 OpenAI」的响应里把图片挖出来。
 * 认这些形态：`data[{b64_json}]`、`data[{url}]`、`data["data:image..."]`、`images[...]`、`output[...]`。
 * @param {any} payload 已解析的 JSON
 * @param {{ timeoutMs?: number, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<Array<{ bytes: Buffer, mime: string }>>}
 */
export async function extractImages(payload, options = {}) {
  /** @type {any[]} */
  let items = []
  if (Array.isArray(payload?.data)) items = payload.data
  else if (Array.isArray(payload?.images)) items = payload.images
  else if (Array.isArray(payload?.output)) items = payload.output
  else if (Array.isArray(payload)) items = payload

  /** @type {Array<{ bytes: Buffer, mime: string }>} */
  const out = []
  for (const item of items) {
    if (typeof item === 'string') {
      if (item.startsWith('data:')) out.push(dataUrlToBytes(item))
      else if (/^https?:\/\//i.test(item)) out.push(await fetchImageBytes(item, options))
      continue
    }
    const base64 = item?.b64_json ?? item?.b64 ?? item?.image_bytes ?? item?.image_base64
    if (typeof base64 === 'string' && base64 !== '') {
      out.push({ bytes: Buffer.from(base64, 'base64'), mime: 'image/png' })
      continue
    }
    const url = item?.url ?? item?.image_url
    if (typeof url === 'string' && url !== '') {
      if (url.startsWith('data:')) out.push(dataUrlToBytes(url))
      else if (/^https?:\/\//i.test(url)) out.push(await fetchImageBytes(url, options))
    }
  }
  return out
}

/**
 * 拉上游 `/models`（连通性测试用；拉不到不算失败，交给调用方判断「未知」）。
 * @param {any} channel
 * @param {{ timeoutMs?: number, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<string[]>}
 */
export async function listRemoteModels(channel, options = {}) {
  const response = await requestJson({
    url: joinApiUrl(channel.endpoint, '/models'),
    method: 'GET',
    headers: { authorization: `Bearer ${channel.key ?? ''}` },
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  })
  assertUpstreamOk(response, '列模型')
  const raw = response.json?.data ?? response.json?.models ?? []
  return (Array.isArray(raw) ? raw : []).map((item) => (typeof item === 'string' ? item : item?.id ?? item?.name ?? '')).filter((id) => id !== '')
}

/**
 * 二进制 → data URL（参考图上传给上游用，架构约定的标准形态）。
 * @param {Uint8Array|Buffer} bytes
 * @param {string} mime
 * @returns {string}
 */
export function bytesToDataUrl(bytes, mime) {
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
}

/**
 * data URL → `{ bytes, mime }`（面板 / 本地路径解析后统一走这里）。
 * @param {string} dataUrl
 * @returns {{ bytes: Buffer, mime: string }}
 */
export function dataUrlToBytes(dataUrl) {
  const text = String(dataUrl ?? '').trim()
  const match = /^data:([a-z0-9.+/-]+);base64,(.*)$/i.exec(text)
  if (match === null) {
    throw new GenerationError('unsupported', '参考图不是 base64 data URL，没法发给上游')
  }
  return { mime: match[1].toLowerCase(), bytes: Buffer.from(match[2], 'base64') }
}
