/**
 * 生图通用领域：请求预检、错误分类、人话文案。
 *
 * 为什么单独一层（架构 §7.3 / §7.4）：
 * - 能力降级必须在**发请求之前**判掉（超参考图上限还发一次，等于白烧额度）；
 * - 错误分类必须只有一份：三个协议族 + 队列 + 面板都按同一套 code 说话，否则「额度不足」会被
 *   面板标成「超时」并自动重试一次，白花钱。
 *
 * 零副作用：不联网、不读盘。
 */
import { assertOutfit } from './errors.js'

/** 错误分类（顺序即面板徽章顺序）。 */
export const ERROR_KINDS = Object.freeze(['auth', 'quota', 'unsupported', 'policy', 'timeout', 'upstream'])

/** 自动重试的分类（只这两类，各重试 1 次）。 */
export const RETRYABLE_KINDS = Object.freeze(['timeout', 'upstream'])

/** 分类的中文短名（面板徽章用）。 */
export const KIND_LABELS = Object.freeze({
  auth: '密钥',
  quota: '额度',
  unsupported: '不支持',
  policy: '内容审核',
  timeout: '超时',
  upstream: '上游',
})

/**
 * 带分类的生图错误（比 OutfitError 多带「建议」与「原响应正文」）。
 */
export class GenerationError extends Error {
  /**
   * @param {string} kind 分类（`auth` / `quota` / …）
   * @param {string} message 人话
   * @param {{ suggestion?: string, detail?: string, status?: number }} [options]
   */
  constructor(kind, message, options = {}) {
    super(message)
    this.name = 'GenerationError'
    this.kind = ERROR_KINDS.includes(kind) ? kind : 'upstream'
    this.suggestion = options.suggestion ?? ''
    if (options.detail !== undefined) this.detail = options.detail
    if (options.status !== undefined) this.status = options.status
  }

  /** 这次失败要不要自动重试。 */
  get retryable() {
    return RETRYABLE_KINDS.includes(this.kind)
  }

  /** 落进 `job.json` 的形态（原文保留，方便排错）。 */
  toJSON() {
    return {
      kind: this.kind,
      message: this.message,
      suggestion: this.suggestion,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      ...(this.status === undefined ? {} : { status: this.status }),
      retryable: this.retryable,
    }
  }
}

/** 每类错误的人话 + 建议（面板直接显示这两句，不显示上游原文）。 */
export const KIND_HINTS = Object.freeze({
  auth: {
    message: '密钥不对或没权限（上游回 401/403）',
    suggestion: '去「渠道」页签核对 api key 和 endpoint 是否配套；换对了 key 再试。',
  },
  quota: {
    message: '额度不足或余额用尽',
    suggestion: '这种错误不自动重试（重试也还是不够）。充值、换 key 或换渠道再试。',
  },
  unsupported: {
    message: '这个模型做不到这件事',
    suggestion: '按提示减少参考图、去掉 mask，或换一个支持多图编辑的模型。',
  },
  policy: {
    message: '上游内容审核拒绝了这次请求',
    suggestion: '换提示词或换参考图（把明显不合规的内容去掉）再试；这类错误不自动重试。',
  },
  timeout: {
    message: '上游超时',
    suggestion: '已经自动重试过 1 次。稍后再试、减少参考图张数，或换更快的渠道。',
  },
  upstream: {
    message: '上游服务出错',
    suggestion: '已经自动重试过 1 次。多数是上游抖动，过几分钟再试；持续出现就换渠道。',
  },
})

/**
 * 按 HTTP 状态与响应正文判分类。
 *
 * 判据说明（顺序有讲究）：
 * 1. 网络层的超时 / 连不上由调用方直接给 `code`，这里先认；
 * 2. 401/403 先看正文有没有审核词——有些网关把内容审核也塞进 403；
 * 3. 429 分两种：带额度词的是 `quota`（不重试），纯限流按 `upstream`（重试一次是合理的）；
 * 4. 400/422 里靠正文区分「参数不支持 / 额度 / 审核」，都认不出才算 `upstream`。
 * @param {{ status?: number, bodyText?: string, code?: string, message?: string }} input
 * @returns {string} 分类
 */
export function classifyFailure(input = {}) {
  const status = Number(input.status ?? 0)
  const text = `${input.bodyText ?? ''} ${input.code ?? ''} ${input.message ?? ''}`.toLowerCase()
  const has = (pattern) => pattern.test(text)

  const TIMEOUT_CODES = /^(etimedout|timeout|aborterror|err_canceled|und_err_connect_timeout)$/
  const NETWORK_CODES = /^(econnrefused|econnreset|enotfound|eai_again|socket hang up|und_err_socket|und_err_tls)$/
  if (TIMEOUT_CODES.test(`${input.code ?? ''}`.toLowerCase().trim()) || has(/\btimed out\b|\btimeout\b/)) return 'timeout'
  if (NETWORK_CODES.test(`${input.code ?? ''}`.toLowerCase().trim()) || /socket hang up|econnreset|enotfound|econnrefused/.test(text)) {
    return 'upstream'
  }

  const policyText = /safety|moderation|content[_ ]?policy|policy violation|nsfw|sensitive|审核|违规/
  const quotaText = /insufficient[_ ]?quota|quota|billing|balance|credit|payment required|额度|余额|欠费/
  const unsupportedText =
    /unsupported|not supported|does not support|maximum|too many|exceed|invalid[_ ]?(image|images|mask)|unknown[_ ]?parameter|mask|reference|参考图/

  if (status === 401 || status === 403) {
    if (policyText.test(text)) return 'policy'
    return 'auth'
  }
  if (status === 402) return 'quota'
  if (status === 429) {
    if (quotaText.test(text)) return 'quota'
    if (unsupportedText.test(text)) return 'unsupported'
    return 'upstream'
  }
  if (status === 400 || status === 413 || status === 422) {
    if (quotaText.test(text)) return 'quota'
    if (policyText.test(text)) return 'policy'
    if (unsupportedText.test(text)) return 'unsupported'
    return 'upstream'
  }
  if (has(/\bquota\b|insufficient/) && !Number.isFinite(status)) return 'quota'
  if (status >= 500) return 'upstream'
  return 'upstream'
}

/**
 * 把分类变成给人看的两句话（面板与 job.json 共用）。
 * @param {string} kind
 * @param {{ detail?: string }} [options]
 * @returns {{ kind: string, message: string, suggestion: string }}
 */
export function describeFailure(kind, options = {}) {
  const hint = KIND_HINTS[ERROR_KINDS.includes(kind) ? kind : 'upstream']
  const message = typeof options.detail === 'string' && options.detail.trim() !== ''
    ? `${hint.message}：${options.detail.trim().slice(0, 300)}`
    : hint.message
  return { kind: ERROR_KINDS.includes(kind) ? kind : 'upstream', message, suggestion: hint.suggestion }
}

/**
 * 请求预检：把「模型做不到」的情况在发请求前判掉，并返回必须明说的降级提示。
 *
 * 返回的 `notes` 是**已经生效的降级**（例如 mask 被丢掉），调用方必须写进结果里给用户看。
 * @param {{
 *   capability: any,
 *   modelId: string,
 *   prompt?: string,
 *   refs?: any[],
 *   mask?: any|null,
 *   count?: number,
 * }} input
 * @returns {{ notes: string[] }}
 */
export function preflight(input) {
  const capability = input?.capability
  assertOutfit(capability !== undefined && capability !== null, 'invalid-generation', '模型缺少能力声明，无法判断能不能这么用')
  const refs = Array.isArray(input.refs) ? input.refs : []
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
  const mask = input.mask ?? null
  const count = Number(input.count ?? 1)
  const notes = []
  const modelId = input.modelId ?? '这个模型'

  // 什么都没给 = 没法出图（不是渠道问题，是请求问题）。
  assertOutfit(prompt !== '' || refs.length > 0, 'invalid-generation', '提示词和参考图至少要给一样')

  if (capability.text2img !== true && refs.length === 0) {
    throw new GenerationError('unsupported', `${modelId} 只能图生图：至少给 1 张参考图`, {
      suggestion: '补一张参考图，或换一个能文生图的模型。',
    })
  }
  if (refs.length > 0 && capability.refMax === 0) {
    throw new GenerationError('unsupported', `${modelId} 只能文生图，不吃参考图（你给了 ${refs.length} 张）`, {
      suggestion: '去掉参考图只用提示词，或换一个支持多图编辑的模型。',
    })
  }
  if (refs.length > capability.refMax) {
    throw new GenerationError('unsupported', `${modelId} 一次最多 ${capability.refMax} 张参考图，你给了 ${refs.length} 张`, {
      suggestion: `减到 ${capability.refMax} 张以内再试；要同时给多件商品，先合成一张或换渠道。`,
    })
  }
  if (refs.length > 1 && capability.multiRef !== true) {
    throw new GenerationError('unsupported', `${modelId} 不支持多图参考，一次只能吃 1 张`, {
      suggestion: '只留最关键的 1 张参考图，或换一个支持多图编辑的模型。',
    })
  }
  if (mask !== null && capability.mask !== true) {
    notes.push(`${modelId} 不支持 mask：已丢掉蒙版，按整图重绘`)
  }
  assertOutfit(
    Number.isInteger(count) && count >= 1 && count <= (capability.maxCount ?? 1),
    'invalid-generation',
    `一次最多出 ${capability.maxCount ?? 1} 张，收到 ${input.count}`,
    { count: input.count, maxCount: capability.maxCount },
  )
  if (capability.text2img !== true) notes.push(`${modelId} 只能图生图（本次给了 ${refs.length} 张参考图）`)
  return { notes }
}

/**
 * 渠道「这次调用会不会花钱」的粗判：mock 不花钱，其余都算真实调用。
 * @param {any} channel
 * @returns {boolean}
 */
export function isPaidChannel(channel) {
  return channel?.isMock !== true
}
