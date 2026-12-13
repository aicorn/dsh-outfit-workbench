/**
 * 分阶段评分的「量表 / 缺陷类型 / 评分记录形状」（本任务 F1–F2 的单一事实来源）。
 *
 * 三条硬规矩，都从这里出发、别处不要再写一遍：
 * 1. 1–5 分的含义只有这一份（面板文案、Agent 提示词、周报都用它）；
 * 2. 「可用」= 分 ≥4 **且** 人工判可用——避免「5 分但我说不能用」和「2 分但我觉得能用」两套口径；
 * 3. 每份评价必须钉在「Run + 阶段 + 第几次尝试 + 具体产物（候选）」上，缺一不可。
 *
 * 纯函数：不读时钟、不写盘、不联网。
 */
import { assertOutfit } from './errors.js'

/** 1–5 分量表（面板下拉与提示词共用）。 */
export const SCORE_SCALE = Object.freeze([
  Object.freeze({ score: 1, label: '严重偏离', meaning: '换了个人 / 人体崩 / 场景无关' }),
  Object.freeze({ score: 2, label: '明显缺陷', meaning: '一眼能看出不对（脸不像、已有衣物被吃掉、背景跑偏）' }),
  Object.freeze({ score: 3, label: '需修改', meaning: '基本对但有明显跑偏，改一改能用' }),
  Object.freeze({ score: 4, label: '可用', meaning: '小差异不影响使用' }),
  Object.freeze({ score: 5, label: '高度符合', meaning: '几乎无差异' }),
])

/** 判「可用」的最低分（与人工裁决一起用，见 `isUsable`）。 */
export const USABLE_MIN_SCORE = 4

/** 缺陷类型（人工与 Agent 共用；一致率统计按它对齐）。 */
export const DEFECT_TYPES = Object.freeze({
  face_mismatch: '脸不像',
  pose_error: '姿势错',
  garment_gone: '已有衣物被吃掉',
  garment_wrong: '新件款式 / 颜色错',
  body_artifact: '人体崩',
  scene_drift: '背景或光照跑偏',
  subject_changed: '人物被改',
  none: '无缺陷',
})

/** 缺陷类型 id 列表（提示词里列给模型看）。 */
export const DEFECT_TYPE_IDS = Object.freeze(Object.keys(DEFECT_TYPES))

/** 诊断可能给出的「首次出现阶段」取值。 */
export const FINDING_STAGES = Object.freeze(['P1', 'P2', 'P3', 'unknown'])

/**
 * 每段的参照图与判据（写提示词与画面板卡片都用它）。
 * `refLabels` 与 `stageRun.inputAssetIds` 的顺序一一对应——产物永远是第一张，然后才是这些参照图。
 */
export const STAGE_RUBRIC = Object.freeze({
  P1: Object.freeze({
    stage: 'P1',
    title: '模特底图',
    refLabels: Object.freeze(['正脸', '姿势']),
    criteria: '看身份（是不是本人）、姿势（是否按姿势图）、人体完整（手指 / 四肢 / 比例有没有崩）。',
    focus: '人脸、姿势和人体',
  }),
  P2: Object.freeze({
    stage: 'P2',
    title: '换装',
    refLabels: Object.freeze(['上一轮穿搭', '本轮商品']),
    criteria: '逐件对照：新件的款式与颜色对不对；**之前已经穿上的衣物还在不在**；人物有没有被改。',
    focus: '款式颜色、原有衣物和人物保留',
  }),
  P3: Object.freeze({
    stage: 'P3',
    title: '场景',
    refLabels: Object.freeze(['换装结果', '环境图']),
    criteria: '环境与光照对不对；人物与已经穿好的衣物有没有被改（主体保留）。',
    focus: '环境、光照及主体保留',
  }),
})

/**
 * 把任意输入收敛成 1–5 的整数分。
 * @param {unknown} value
 * @param {string} [field]
 * @returns {number}
 */
export function assertScore(value, field = 'score') {
  const score = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  assertOutfit(
    Number.isInteger(score) && /** @type {number} */ (score) >= 1 && /** @type {number} */ (score) <= 5,
    'invalid-rating',
    `${field} 必须是 1–5 的整数，收到 ${JSON.stringify(value)}`,
    { field, value, allowed: [1, 2, 3, 4, 5] },
  )
  return /** @type {number} */ (score)
}

/**
 * 分数 → 量表条目（面板显示「2 · 明显缺陷」）。
 * @param {number} score
 * @returns {{ score: number, label: string, meaning: string }|null}
 */
export function scaleOf(score) {
  return SCORE_SCALE.find((item) => item.score === score) ?? null
}

/**
 * 「可用」的唯一判定：分 ≥4 **且** 裁决为可用。
 * @param {{ score?: number|null, verdict?: string|null }} [input]
 * @returns {boolean}
 */
export function isUsable(input) {
  const score = typeof input?.score === 'number' ? input.score : null
  return score !== null && score >= USABLE_MIN_SCORE && input?.verdict === 'usable'
}

/**
 * 产物级 id：一段可能有多个候选（P3 出 count 张），评价要钉到具体一张。
 * @param {string} stageId
 * @param {number} index 候选序号，从 1 开始
 * @returns {string}
 */
export function artifactIdOf(stageId, index = 1) {
  assertOutfit(typeof stageId === 'string' && stageId.length > 0, 'invalid-stage', 'artifactId 需要段 id')
  assertOutfit(Number.isInteger(index) && index >= 1, 'invalid-stage', `候选序号必须是 ≥1 的整数，收到 ${JSON.stringify(index)}`)
  return `${stageId}#${index}`
}

/**
 * 从产物 id 里拆回段 id 与序号。
 * @param {string} artifactId
 * @returns {{ stageId: string, index: number }}
 */
export function parseArtifactId(artifactId) {
  const raw = String(artifactId ?? '')
  const match = /^(.+)#(\d+)$/.exec(raw)
  assertOutfit(match !== null, 'invalid-artifact', `产物 id 形状应为「段id#序号」，收到 ${JSON.stringify(artifactId)}`)
  return { stageId: /** @type {string} */ (match?.[1]), index: Number(/** @type {string} */ (match?.[2])) }
}

/**
 * 收敛「缺陷定位」四要素（类型 / 首次出现阶段 / 依据 / 返工建议）。
 * 缺任一必修字段就抛错——不填空、不猜，避免把「模型没说」记成「没有缺陷」。
 * @param {any} raw
 * @param {{ requireAll?: boolean }} [options]
 * @returns {{ defectType: string, defectStage: string, evidence: string, reworkSuggestion: string, confidence: string }|null}
 */
export function normalizeFinding(raw, options = {}) {
  if (raw === null || raw === undefined) return null
  assertOutfit(typeof raw === 'object', 'invalid-finding', '缺陷定位必须是一个对象')
  const defectType = DEFECT_TYPE_IDS.includes(raw.defectType) ? raw.defectType : null
  const defectStage = FINDING_STAGES.includes(raw.defectStage) ? raw.defectStage : null
  const evidence = typeof raw.evidence === 'string' ? raw.evidence.trim() : ''
  const reworkSuggestion = typeof raw.reworkSuggestion === 'string' ? raw.reworkSuggestion.trim() : ''
  const confidence = raw.confidence === 'uncertain' ? 'uncertain' : 'certain'

  if (options.requireAll === true) {
    assertOutfit(defectType !== null, 'invalid-finding', `缺陷类型只接受 ${DEFECT_TYPE_IDS.join(' / ')}，收到 ${JSON.stringify(raw.defectType)}`)
    assertOutfit(defectStage !== null, 'invalid-finding', `首次出现阶段只接受 ${FINDING_STAGES.join(' / ')}，收到 ${JSON.stringify(raw.defectStage)}`)
    assertOutfit(evidence.length > 0, 'invalid-finding', '缺陷定位必须给出依据（evidence）')
    assertOutfit(reworkSuggestion.length > 0, 'invalid-finding', '缺陷定位必须给出返工建议（reworkSuggestion）')
  }

  if (defectType === null && defectStage === null && evidence === '' && reworkSuggestion === '') return null
  return {
    defectType: defectType ?? 'none',
    defectStage: defectStage ?? 'unknown',
    evidence: evidence.slice(0, 1000),
    reworkSuggestion: reworkSuggestion.slice(0, 1000),
    confidence,
  }
}

/**
 * 把一段的评分配置成「谁、哪个产物、第几次尝试」都可追溯的形状。
 * @param {{
 *   source: 'human'|'agent',
 *   score: number,
 *   note?: string,
 *   model?: string|null,
 *   artifactId: string,
 *   attemptNo: number,
 *   finding?: any,
 *   at: string,
 * }} input
 * @returns {any}
 */
export function createRating(input) {
  assertOutfit(input?.source === 'human' || input?.source === 'agent', 'invalid-rating', '评分来源只接受 human / agent')
  const score = assertScore(input.score)
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 500) : ''
  assertOutfit(note.length <= 500, 'invalid-rating', '评语最多 500 字')
  assertOutfit(typeof input.artifactId === 'string' && input.artifactId.length > 0, 'invalid-rating', '评分必须钉到具体产物（artifactId）')
  assertOutfit(Number.isInteger(input.attemptNo) && input.attemptNo >= 1, 'invalid-rating', '评分必须记录第几次尝试（attemptNo）')
  return {
    source: input.source,
    score,
    note,
    model: typeof input.model === 'string' && input.model.length > 0 ? input.model : null,
    artifactId: input.artifactId,
    attemptNo: input.attemptNo,
    finding: normalizeFinding(input.finding),
    at: typeof input.at === 'string' && input.at.length > 0 ? input.at : new Date(0).toISOString(),
    firstHuman: false,
  }
}

/**
 * 某段某产物的「首评」（人工第一条）——一致率、可用率只用它。
 * @param {any[]} ratings
 * @param {string} artifactId
 * @returns {any|null}
 */
export function firstHumanRating(ratings, artifactId) {
  return (ratings ?? []).find((rating) => rating?.source === 'human' && rating?.artifactId === artifactId && rating?.firstHuman === true) ?? null
}

/**
 * 某段某产物最新的「当前判定」（人工优先，其次 agent）。
 * @param {any[]} ratings
 * @param {string} artifactId
 * @returns {any|null}
 */
export function latestRating(ratings, artifactId) {
  const matched = (ratings ?? []).filter((rating) => rating?.artifactId === artifactId)
  const human = matched.filter((rating) => rating?.source === 'human')
  const pool = human.length > 0 ? human : matched
  return pool.length === 0 ? null : pool[pool.length - 1]
}
