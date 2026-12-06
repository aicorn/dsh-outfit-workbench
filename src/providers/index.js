/**
 * 适配层入口：协议族注册表 + 一次调用的完整流程（预检 → 组请求 → 发 → 读响应 → 攒 notes）。
 *
 * 上层（队列 / 路由 / T4 流水线）只认这个文件导出的东西，不 import 具体族：
 * 想加一个渠道，就加一个适配器并在 `ADAPTERS` 里登记，别的地方一行都不用改。
 */
import { FAMILY_LABELS, PROVIDER_FAMILIES } from '../domain/channel.js'
import { GenerationError, preflight } from '../domain/generation.js'
import { sniffImageMime } from '../domain/image.js'
import { mockAdapter } from './mock.js'
import { nanobananaAdapter } from './nanobanana.js'
import { openaiImagesAdapter } from './openai-images.js'
import { seedreamAdapter } from './seedream.js'

/**
 * 协议族注册表。
 *
 * `openai-compatible` 是「其它家」的兜底：请求形态跟 OpenAI Images 一样（有图走 edits），
 * 但能力声明保守到 `refMax: 1 / 无 mask`——宁可先降级，也不要让上层误以为能多图。
 */
export const ADAPTERS = Object.freeze({
  mock: mockAdapter,
  'openai-images': openaiImagesAdapter,
  seedream: seedreamAdapter,
  nanobanana: nanobananaAdapter,
  'openai-compatible': Object.freeze({ ...openaiImagesAdapter, family: 'openai-compatible' }),
})

/**
 * 取适配器；不认识的族按 `unsupported` 抛（不是崩）。
 * @param {string} family
 * @returns {any}
 */
export function adapterFor(family) {
  const adapter = ADAPTERS[family]
  if (adapter === undefined) {
    throw new GenerationError('unsupported', `不认识的协议族：${family}`, {
      suggestion: `可用：${PROVIDER_FAMILIES.join(' / ')}；去「渠道」页签改这个模型的协议族。`,
    })
  }
  return adapter
}

/**
 * 面板能选的协议族列表（带中文名，避免前端再写一遍）。
 * @returns {Array<{ id: string, label: string }>}
 */
export function familyOptions() {
  return PROVIDER_FAMILIES.map((id) => ({ id, label: FAMILY_LABELS[id] ?? id }))
}

/**
 * 跑一次生图（不重试、不落盘、不管队列——那些是 `queue.js` 的事）。
 *
 * @param {{
 *   channel: any,
 *   model: any,
 *   prompt?: string,
 *   refs?: any[],
 *   mask?: any|null,
 *   size?: string,
 *   count?: number,
 *   jobId?: string,
 *   simulate?: string,
 *   latencyMs?: number,
 * }} input
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [deps]
 * @returns {Promise<{ files: Array<{ bytes: Buffer, mime: string, width: number|null, height: number|null }>, notes: string[], preview: any }>}
 */
export async function generateWithAdapter(input, deps = {}) {
  const { channel, model } = input
  const capability = model?.capability
  const refs = Array.isArray(input.refs) ? input.refs : []
  const prompt = typeof input.prompt === 'string' ? input.prompt : ''
  const count = Number.isInteger(input.count) && input.count > 0 ? input.count : 1
  const mask = input.mask ?? null

  // 1) 预检：做不到的事在这里就判掉，绝不发出去白烧额度。
  const { notes: preflightNotes } = preflight({ capability, modelId: model?.id, prompt, refs, mask, count })
  const capabilityForAdapter = mask !== null && capability?.mask !== true ? capability : capability

  // 2) 交给具体族。
  const adapter = adapterFor(model?.family ?? 'openai-compatible')
  const result = await adapter.execute(
    {
      channel,
      model: model.id,
      prompt,
      refs,
      // mask 该丢就丢（预检已经记了「降级」这句，别让上游 400）。
      mask: capability?.mask === true ? mask : null,
      size: input.size,
      count,
      capability: capabilityForAdapter,
      jobId: input.jobId,
      simulate: input.simulate,
      latencyMs: input.latencyMs,
    },
    deps,
  )

  // 3) 结果校验：上游说成功但回来的不是图，这一单就算 upstream 错，不落半截文件。
  const files = []
  for (const file of result.files ?? []) {
    const mime = sniffImageMime(file.bytes) ?? (String(file.mime ?? '').startsWith('image/') ? file.mime : null)
    if (mime === null) {
      throw new GenerationError('upstream', '上游返回的不是能识别的图片（PNG / JPEG / WebP / GIF）', {
        suggestion: '换一个生图模型再试；如果一直这样，说明这个端点回来的是文本或其他格式。',
      })
    }
    files.push({ bytes: file.bytes, mime, width: file.width ?? null, height: file.height ?? null })
  }
  if (files.length === 0) {
    throw new GenerationError('upstream', '上游一次图都没给回来', {
      suggestion: '换模型或渠道再试；持续这样的话把这个模型从渠道里去掉。',
    })
  }

  return {
    files,
    notes: [...preflightNotes, ...(result.notes ?? [])],
    preview: result.preview ?? null,
  }
}
