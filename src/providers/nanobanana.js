/**
 * nanobanana 协议族（`gemini-*-image` 这类走 OpenAI 兼容外壳、但尺寸靠额外字段的渠道）。
 *
 * 要点（架构 §7.2）：尺寸不是 `size: "1024x1024"`，而是
 * `aspect_ratio: "3:4"` + `image_size: "1K" | "2K"` 两个额外字段；
 * 参考图同样放进 `image` 数组（data URL）。
 *
 * 注意：这个族的具体字段各家代理略有差异（有的要放 `extra_body`），
 * 所以这里按最常见的顶层字段发，真实可用性写进 `docs/CHANNELS.md` 的实测表，不承诺。
 */
import { GenerationError } from '../domain/generation.js'
import { assertUpstreamOk, bytesToDataUrl, extractImages, joinApiUrl, redactHeaders, requestJson } from './http-client.js'

/** 宽高比白名单：不在表里就当 1:1（上游对奇怪比例很敏感）。 */
const ASPECTS = new Set(['1:1', '3:4', '4:3', '9:16', '16:9'])
/** 尺寸档。 */
const SIZE_TIERS = new Set(['1K', '2K', '4K'])

/**
 * 把面板选的尺寸拆成 `{ aspectRatio, imageSize }`：
 * 认 `3:4` 这种比例，也认 `1024x1536` 这种像素（按像素比例近似到最近的档）。
 * @param {string|undefined} size
 * @returns {{ aspectRatio: string, imageSize: string }}
 */
export function resolveNanobananaSize(size) {
  const text = String(size ?? '').trim()
  if (SIZE_TIERS.has(text.toUpperCase())) return { aspectRatio: '1:1', imageSize: text.toUpperCase() }
  if (ASPECTS.has(text)) return { aspectRatio: text, imageSize: '1K' }
  const match = /^(\d{3,4})x(\d{3,4})$/i.exec(text)
  if (match !== null) {
    const width = Number(match[1])
    const height = Number(match[2])
    const ratio = width / height
    const candidates = [
      { ratio: 1, aspect: '1:1' },
      { ratio: 3 / 4, aspect: '3:4' },
      { ratio: 4 / 3, aspect: '4:3' },
      { ratio: 9 / 16, aspect: '9:16' },
      { ratio: 16 / 9, aspect: '16:9' },
    ]
    let best = candidates[0]
    for (const candidate of candidates) {
      if (Math.abs(candidate.ratio - ratio) < Math.abs(best.ratio - ratio)) best = candidate
    }
    return { aspectRatio: best.aspect, imageSize: Math.max(width, height) >= 1536 ? '2K' : '1K' }
  }
  return { aspectRatio: '1:1', imageSize: '1K' }
}

/**
 * @param {any} ctx
 * @returns {{ url: string, method: string, headers: Record<string,string>, body: string, preview: any }}
 */
export function buildRequest(ctx) {
  const key = String(ctx.channel?.key ?? '').trim()
  if (key === '') {
    throw new GenerationError('auth', `渠道「${ctx.channel?.name ?? ctx.channel?.id ?? '?'}」还没配密钥`, {
      suggestion: '去「渠道」页签填 api key 再试。',
    })
  }
  const refs = Array.isArray(ctx.refs) ? ctx.refs : []
  const size = resolveNanobananaSize(ctx.size)
  /** @type {Record<string, unknown>} */
  const payload = {
    model: ctx.model,
    prompt: ctx.prompt,
    n: ctx.count,
    aspect_ratio: size.aspectRatio,
    image_size: size.imageSize,
    response_format: 'b64_json',
  }
  if (refs.length > 0) payload.image = refs.map((ref) => (ref.dataUrl ?? bytesToDataUrl(ref.bytes, ref.mime ?? 'image/png')))
  const url = joinApiUrl(ctx.channel.endpoint, '/images/generations')
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
  return {
    url,
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    preview: {
      url,
      method: 'POST',
      headers: redactHeaders(headers),
      fields: {
        model: ctx.model,
        prompt: ctx.prompt,
        n: ctx.count,
        aspect_ratio: size.aspectRatio,
        image_size: size.imageSize,
        images: refs.length,
      },
    },
  }
}

/** nanobanana 适配器。 */
export const nanobananaAdapter = {
  family: 'nanobanana',

  buildRequest,

  /**
   * @param {any} ctx
   * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [deps]
   * @returns {Promise<{ files: any[], notes: string[], preview: any }>}
   */
  async execute(ctx, deps = {}) {
    const request = buildRequest(ctx)
    const response = await requestJson({
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: request.body,
      timeoutMs: deps.timeoutMs,
      fetchImpl: deps.fetchImpl,
    })
    assertUpstreamOk(response, `调用 ${request.url}`)
    const images = await extractImages(response.json, { timeoutMs: deps.timeoutMs, fetchImpl: deps.fetchImpl })
    if (images.length === 0) {
      throw new GenerationError('upstream', '上游返回成功，但里面没有图片', {
        detail: String(response.text ?? '').slice(0, 200),
        suggestion: '这个代理可能要求把尺寸放进 extra_body；先把结论记进实测能力表，再决定是否换族。',
      })
    }
    return {
      files: images.map((image) => ({ ...image, width: null, height: null })),
      notes: [`尺寸按 aspect_ratio=${request.preview.fields.aspect_ratio} / image_size=${request.preview.fields.image_size} 发送`],
      preview: request.preview,
    }
  },
}
