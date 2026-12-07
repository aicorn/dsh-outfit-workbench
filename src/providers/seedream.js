/**
 * Seedream 协议族（火山方舟 `doubao-seedream-*` 这类）。
 *
 * 要点（架构 §7.2）：**图生图也走 `/images/generations`**，参考图不是 multipart 文件，
 * 而是 JSON 里的 `image` 数组（URL 或 data URL 字符串），尺寸给 `宽x高` 或档位。
 * 不支持 mask，多图上限按方舟文档的 4 张（真实上限由实测能力表回填）。
 */
import { GenerationError } from '../domain/generation.js'
import { assertUpstreamOk, bytesToDataUrl, extractImages, joinApiUrl, redactHeaders, requestJson } from './http-client.js'

/** 尺寸：认 `宽x高`，也认 1K/2K/4K 档；比例（如 3:4）映射成像素；都不认就退回 1024x1024。 */
const SIZE_PATTERN = /^\d{3,4}x\d{3,4}$/
const SIZE_TIERS = new Set(['1K', '2K', '4K'])

/**
 * 比例 → 像素。方舟按像素收尺寸，**不认 `3:4` 这种比例串**：
 * 以前不认就默默退回 1024x1024，竖构图全变方图（T5 真机发现）。
 * 短边不小于 1024（1024x1024 已实测可用），长边不超过 4096。
 */
export const SIZE_ASPECTS = Object.freeze({
  '3:4': '1152x1536',
  '4:3': '1536x1152',
  '9:16': '1080x1920',
  '16:9': '1920x1080',
  '1:1': '1024x1024',
})

/**
 * @param {string|undefined} size
 * @returns {string}
 */
export function resolveSeedreamSize(size) {
  const text = String(size ?? '').trim().toUpperCase()
  if (SIZE_PATTERN.test(text.toLowerCase())) return text.toLowerCase()
  if (SIZE_TIERS.has(text)) return text
  const byAspect = SIZE_ASPECTS[text]
  if (byAspect !== undefined) return byAspect
  return '1024x1024'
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
  /** @type {Record<string, unknown>} */
  const payload = {
    model: ctx.model,
    prompt: ctx.prompt,
    n: ctx.count,
    size: resolveSeedreamSize(ctx.size),
    response_format: 'b64_json',
    watermark: false,
  }
  if (refs.length > 0) {
    payload.image = refs.map((ref) => (ref.dataUrl ?? bytesToDataUrl(ref.bytes, ref.mime ?? 'image/png')))
    // 不要发 `sequential_image_generation`：本机实测（2026-12-06，火山方舟 doubao-seedream-5-0-pro-260628）
    // 上游直接 400 `InvalidParameter ... is not supported by the current model`。
    // 想控制「一次出几张」只用 `n`；要组图能力得先确认该模型支持，再加回来。
  }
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
        size: payload.size,
        images: refs.length,
      },
    },
  }
}

/** Seedream 适配器。 */
export const seedreamAdapter = {
  family: 'seedream',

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
    try {
      assertUpstreamOk(response, `调用 ${request.url}`)
    } catch (error) {
      // 实测（2026-12-06）：方舟对部分 JPEG 编码变体会回
      // `The parameter image ... the image format is not supported by the API`，
      // 同一张图转成 PNG 就能过。上游的原文对人没用，换成一句能照做的。
      if (error instanceof GenerationError && /image format is not supported/i.test(String(error.detail ?? ''))) {
        throw new GenerationError('unsupported', '上游不接受这张参考图的格式（实测部分 JPEG 会被拒；转成 PNG 再试）', {
          suggestion: '把参考图另存为 PNG（或重新导出成标准 JPEG）再试；也可以换 OpenAI Images 之类的渠道。',
          detail: error.detail,
          status: error.status,
        })
      }
      throw error
    }
    const images = await extractImages(response.json, { timeoutMs: deps.timeoutMs, fetchImpl: deps.fetchImpl })
    if (images.length === 0) {
      throw new GenerationError('upstream', '上游返回成功，但里面没有图片', {
        detail: String(response.text ?? '').slice(0, 200),
        suggestion: '确认这个模型名属于本渠道的生图模型（不是聊天模型）。',
      })
    }
    return {
      files: images.map((image) => ({ ...image, width: null, height: null })),
      notes: [],
      preview: request.preview,
    }
  },
}
