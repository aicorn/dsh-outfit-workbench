/**
 * P4 评审：用设置里的「评审模型」（能看图的 chat 模型）给结果打分（架构 §7.5、流水线 §2）。
 *
 * 三条规矩：
 * 1. **没配就不假装通过**：返回 `available:false` + 一句人话，不产生任何「通过」结论；
 * 2. 模型回的不是 JSON → 只重试 1 次，仍不行同样标不可用（不猜分数、不默认放行）；
 * 3. 判定阈值集中在这里（与 `prompts/p4-review.md` 里写给模型看的规则保持一致），
 *    免得「模型说 pass」和「我们说 pass」两套标准。
 */
import { GenerationError, classifyFailure } from '../domain/generation.js'
import { normalizeReview } from '../domain/run.js'
import { renderTemplate } from './prompts.js'

/** 严重缺陷关键词（出现即判 fail，与模板里给模型的规则一致）。 */
export const SEVERE_ARTIFACTS = Object.freeze(['extra finger', 'extra fingers', 'extra limb', 'extra arm', 'extra leg', 'extra face', 'two faces', 'duplicate face', 'text', 'watermark', 'cropped feet'])

/** 判定阈值。 */
export const REVIEW_THRESHOLDS = Object.freeze({ faceMatch: 0.7, garmentFidelity: 0.65, poseMatch: 0.6 })

/**
 * 从模型回复里抠出 JSON（兼容 ```json 围栏、前后夹带解释的情况）。
 * @param {string} text
 * @returns {any}
 */
export function parseReviewJson(text) {
  const raw = String(text ?? '')
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)
  const candidate = fenced === null ? raw : fenced[1]
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) {
    throw new GenerationError('upstream', '评审模型没有返回 JSON 对象', {
      detail: raw.slice(0, 200),
      suggestion: '换一个更听话的视觉模型，或在「评审模型」里换模型名再试。',
    })
  }
  try {
    return JSON.parse(candidate.slice(start, end + 1))
  } catch (error) {
    throw new GenerationError('upstream', `评审模型返回的 JSON 解析不了：${/** @type {Error} */ (error).message}`, {
      detail: raw.slice(0, 200),
    })
  }
}

/**
 * 按阈值判 pass / fail，并指出该重跑哪一段（返工建议）。
 *
 * @param {{ face_match?: any, garment_fidelity?: any, pose_match?: any, artifacts?: any, verdict?: any, reason?: any }} scores
 * @param {{ garments?: Array<{ category: string, slot?: string }> }} [options]
 * @returns {ReturnType<typeof normalizeReview>}
 */
export function judgeReview(scores, options = {}) {
  const faceMatch = toScore(scores?.face_match)
  const poseMatch = toScore(scores?.pose_match)
  const garmentFidelity = Array.isArray(scores?.garment_fidelity)
    ? scores.garment_fidelity
        .filter((item) => item !== null && typeof item === 'object')
        .map((item) => ({ category: String(item.category ?? 'unknown'), score: toScore(item.score) ?? 0 }))
    : []
  const artifacts = Array.isArray(scores?.artifacts) ? scores.artifacts.map((item) => String(item)) : []

  const reasons = []
  let reworkStage = null
  let reworkSlot = null

  if (faceMatch !== null && faceMatch < REVIEW_THRESHOLDS.faceMatch) {
    reasons.push(`脸不像（${faceMatch.toFixed(2)} < ${REVIEW_THRESHOLDS.faceMatch}）`)
    reworkStage = 'P1'
  }
  if (poseMatch !== null && poseMatch < REVIEW_THRESHOLDS.poseMatch) {
    reasons.push(`姿势不对（${poseMatch.toFixed(2)} < ${REVIEW_THRESHOLDS.poseMatch}）`)
    reworkStage = reworkStage ?? 'P1'
  }
  for (const garment of garmentFidelity) {
    if (garment.score < REVIEW_THRESHOLDS.garmentFidelity) {
      reasons.push(`${garment.category} 不像（${garment.score.toFixed(2)} < ${REVIEW_THRESHOLDS.garmentFidelity}）`)
      const match = (options.garments ?? []).find((item) => item.category === garment.category)
      if (reworkStage === null || reworkStage === 'P2') {
        reworkStage = 'P2'
        reworkSlot = match?.slot ?? reworkSlot
      }
    }
  }
  const severe = artifacts.filter((item) => SEVERE_ARTIFACTS.some((pattern) => item.toLowerCase().includes(pattern)))
  if (severe.length > 0) {
    reasons.push(`检出严重缺陷：${severe.join('、')}`)
    reworkStage = reworkStage ?? 'P3'
  }

  // 模型自己说 fail 但没给具体原因时也认它（宁可多重跑一次，也不要放过坏图）。
  const modelVerdict = ['pass', 'fail'].includes(scores?.verdict) ? scores.verdict : 'unknown'
  const verdict = reasons.length > 0 ? 'fail' : modelVerdict === 'fail' ? 'fail' : modelVerdict === 'pass' ? 'pass' : 'unknown'
  if (verdict === 'fail' && reworkStage === null) reworkStage = 'P3'

  const note = reasons.length > 0
    ? reasons.join('；')
    : typeof scores?.reason === 'string' && scores.reason.trim() !== ''
      ? scores.reason.trim()
      : '评审模型未给出结论'

  return normalizeReview({
    available: true,
    reason: '',
    faceMatch,
    garmentFidelity,
    poseMatch,
    artifacts,
    verdict,
    note,
    reworkStage: verdict === 'fail' ? reworkStage : null,
    reworkSlot: verdict === 'fail' ? reworkSlot : null,
  })
}

/**
 * 分数收敛：数字直接认，字符串数字（"0.82"）也认，别的一律 null。
 * @param {any} value
 * @returns {number|null}
 */
function toScore(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return null
}

/**
 * 调一次评审模型（OpenAI 兼容 `/chat/completions`）。
 *
 * @param {{
 *   config: { endpoint: string, model: string, key: string },
 *   template: { body: string },
 *   images: Array<{ bytes: Buffer, mime: string, label?: string }>,
 *   garments?: Array<{ category: string, slot?: string }>,
 * }} input
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [deps]
 * @returns {Promise<{ scores: any, text: string, requestPreview: any }>}
 */
export async function requestReview(input, deps = {}) {
  const { config } = input
  if (!config?.endpoint || !config?.model || !config?.key) {
    throw new GenerationError('auth', '评审模型没配全（端点 / 模型名 / 密钥缺一个）', {
      suggestion: '去面板「任务中心 → 评审模型」把三项填齐；只想先跑图的话把评审留空，记录会标「未做质检」。',
    })
  }
  const fetchImpl = deps.fetchImpl ?? fetch
  const timeoutMs = deps.timeoutMs ?? 120_000
  const url = `${config.endpoint.replace(/\/+$/, '')}/chat/completions`

  const garmentLines = (input.garments ?? []).map((item, index) => `Image ${index + 4}: ${item.category}`).join('\n')
  const promptText = renderTemplate(input.template.body, { garments: garmentLines || '（无）' })

  /** @type {any[]} */
  const content = [{ type: 'text', text: promptText }]
  for (const image of input.images) {
    content.push({
      type: 'image_url',
      image_url: { url: `data:${image.mime};base64,${Buffer.from(image.bytes).toString('base64')}` },
    })
  }

  const body = {
    model: config.model,
    temperature: 0,
    messages: [{ role: 'user', content }],
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.key}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
  } catch (error) {
    const message = /** @type {Error} */ (error)?.message ?? String(error)
    const kind = controller.signal.aborted ? 'timeout' : classifyFailure({ code: /** @type {any} */ (error)?.code, message })
    throw new GenerationError(kind, `评审请求失败：${message}`, { suggestion: '检查端点是否可达、密钥是否对；评审失败不影响出图，记录会标「未做质检」。' })
  } finally {
    clearTimeout(timer)
  }

  const text = await response.text()
  if (!response.ok) {
    const kind = classifyFailure({ status: response.status, bodyText: text })
    throw new GenerationError(kind, `评审模型回 ${response.status}`, { status: response.status, detail: text.slice(0, 300) })
  }

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new GenerationError('upstream', '评审模型的响应不是 JSON（不是 OpenAI 兼容端点？）', { detail: text.slice(0, 200) })
  }
  const message = parsed?.choices?.[0]?.message?.content
  const answer = typeof message === 'string'
    ? message
    : Array.isArray(message)
      ? message.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
      : ''

  return {
    scores: parseReviewJson(answer),
    text: answer,
    requestPreview: {
      url,
      model: config.model,
      images: input.images.length,
      garments: (input.garments ?? []).map((item) => item.category),
    },
  }
}

/**
 * 把「没配评审模型」这件事包装成一段可直接显示的评审结果（不产生分数）。
 * @param {string} reason
 * @returns {ReturnType<typeof normalizeReview>}
 */
export function unavailableReview(reason) {
  return normalizeReview({
    available: false,
    reason,
    verdict: 'unknown',
    note: reason,
    faceMatch: null,
    poseMatch: null,
    garmentFidelity: [],
    artifacts: [],
  })
}
