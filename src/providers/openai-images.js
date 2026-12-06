/**
 * OpenAI Images 协议族（`gpt-image-*` 这类）。
 *
 * - 有参考图 → `POST /images/edits`，multipart 传图（多图用重复的 `image[]` 字段），有 mask 就一起传；
 * - 没参考图 → `POST /images/generations`，JSON 只带提示词与尺寸；
 * - 尺寸走 `size` 档位（`1024x1024` / `1024x1536` / `1536x1024`）。
 *
 * 这是本机唯一「官方就支持多图 + mask」的族，其它族的能力声明默认更保守。
 */
import { sniffImageMime, extensionOfMime } from '../domain/image.js'
import { GenerationError } from '../domain/generation.js'
import {
  assertUpstreamOk,
  buildMultipartForm,
  bytesToDataUrl,
  extractImages,
  joinApiUrl,
  redactHeaders,
  requestJson,
} from './http-client.js'

/** 尺寸档（不在表里就退回 1024×1024，别让上游因为一个稀奇尺寸直接 400）。 */
const TIERS = new Set(['1024x1024', '1024x1536', '1536x1024'])

/**
 * @param {string|undefined} size
 * @returns {string}
 */
export function resolveTier(size) {
  const text = String(size ?? '').trim()
  return TIERS.has(text) ? text : '1024x1024'
}

/**
 * 按能力声明组请求（纯函数，测试可以直接看拼出来的东西）。
 * @param {any} ctx `{ channel, model, prompt, refs, mask, size, count, capability }`
 * @returns {{ url: string, method: string, headers: Record<string,string>, body: string|Buffer, preview: any }}
 */
export function buildRequest(ctx) {
  const key = String(ctx.channel?.key ?? '').trim()
  if (key === '') {
    throw new GenerationError('auth', `渠道「${ctx.channel?.name ?? ctx.channel?.id ?? '?'}」还没配密钥`, {
      suggestion: '去「渠道」页签填 api key 再试。',
    })
  }
  const headers = { authorization: `Bearer ${key}` }
  const refs = Array.isArray(ctx.refs) ? ctx.refs : []
  const size = resolveTier(ctx.size)

  if (refs.length === 0) {
    const body = JSON.stringify({
      model: ctx.model,
      prompt: ctx.prompt,
      n: ctx.count,
      size,
      response_format: 'b64_json',
    })
    const url = joinApiUrl(ctx.channel.endpoint, '/images/generations')
    return {
      url,
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body,
      preview: {
        url,
        method: 'POST',
        headers: redactHeaders({ ...headers, 'content-type': 'application/json' }),
        fields: { model: ctx.model, prompt: ctx.prompt, n: ctx.count, size, response_format: 'b64_json' },
      },
    }
  }

  /** @type {Array<{ name: string, value?: string, filename?: string, contentType?: string, data?: Uint8Array }>} */
  const parts = [
    { name: 'model', value: String(ctx.model) },
    { name: 'prompt', value: String(ctx.prompt ?? '') },
    { name: 'n', value: String(ctx.count) },
    { name: 'size', value: size },
    { name: 'response_format', value: 'b64_json' },
  ]
  refs.forEach((ref, index) => {
    const mime = ref.mime ?? sniffImageMime(ref.bytes) ?? 'image/png'
    parts.push({
      name: 'image[]',
      filename: ref.fileName ?? `ref-${index + 1}.${extensionOfMime(mime)}`,
      contentType: mime,
      data: ref.bytes,
    })
  })
  if (ctx.mask !== null && ctx.mask !== undefined) {
    const mime = ctx.mask.mime ?? sniffImageMime(ctx.mask.bytes) ?? 'image/png'
    parts.push({
      name: 'mask',
      filename: ctx.mask.fileName ?? `mask.${extensionOfMime(mime)}`,
      contentType: mime,
      data: ctx.mask.bytes,
    })
  }
  const form = buildMultipartForm(parts)
  const url = joinApiUrl(ctx.channel.endpoint, '/images/edits')
  return {
    url,
    method: 'POST',
    headers: { ...headers, 'content-type': form.contentType },
    body: form.body,
    preview: {
      url,
      method: 'POST',
      headers: redactHeaders(headers),
      fields: {
        model: ctx.model,
        prompt: ctx.prompt,
        n: ctx.count,
        size,
        images: refs.length,
        mask: ctx.mask !== null && ctx.mask !== undefined,
      },
    },
  }
}

/** OpenAI Images 适配器。 */
export const openaiImagesAdapter = {
  family: 'openai-images',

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
        suggestion: '换一个模型或渠道再试；持续这样说明这个端点不是生图端点。',
      })
    }
    const notes = []
    if (ctx.mask !== null && ctx.mask !== undefined && ctx.capability?.mask !== true) {
      notes.push('该模型不支持 mask：已去掉蒙版，按整图重绘')
    }
    // 参考图回显成 data URL 只是为了让 job.json 里能看出「发了几张什么图」，不参与请求。
    if (images.length > 0 && images[0].mime !== 'image/png') notes.push(`上游返回的是 ${images[0].mime}，已按原样落盘`)
    return {
      files: images.map((image) => ({ ...image, width: null, height: null })),
      notes,
      preview: request.preview,
    }
  },
}

/** 测试与文档用：把参考图转成 data URL（真请求用 multipart，不用这个）。 */
export function refsAsDataUrls(refs) {
  return (refs ?? []).map((ref) => bytesToDataUrl(ref.bytes, ref.mime ?? 'image/png'))
}
