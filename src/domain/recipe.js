/**
 * Recipe（配方）：一次出图的不可变快照。
 * 建 Run 时把「槽位素材 id、模型、比例、promptVersion」固化进来；
 * 素材之后被改名 / 换图 / 删除，都不影响历史 Run（架构 §5.4）。
 */
import { assertOutfit } from './errors.js'
import { assertSlot, inspectSlotSet } from './slots.js'

/** 四段流水线（顺序固定）。 */
export const STAGES = Object.freeze(['P1', 'P2', 'P3', 'P4'])

/** 比例白名单（第三方渠道支持的那几种）。 */
export const ASPECTS = Object.freeze(['1:1', '3:4', '4:3', '9:16', '16:9'])

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isStage(value) {
  return typeof value === 'string' && STAGES.includes(value)
}

/**
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string}
 */
export function assertStage(value, field = 'stage') {
  assertOutfit(
    isStage(value),
    'invalid-stage',
    `${field} 只接受 ${STAGES.join(' / ')}，收到 ${JSON.stringify(value)}`,
    { field, value, allowed: STAGES },
  )
  return /** @type {string} */ (value)
}

/**
 * @typedef {object} Recipe
 * @property {string} id
 * @property {Record<string, string>} slots 槽位 → 素材 id（不可变快照）
 * @property {string} styleHint
 * @property {string} aspect
 * @property {number} count 出几张候选
 * @property {string[]} stages 这一段要跑哪些段
 * @property {string|null} providerId
 * @property {string|null} model
 * @property {string} promptVersion 模板版本，变了就缓存失效
 * @property {string} createdAt
 */

/**
 * 造一份配方快照，并检查槽位够不够开一次出图。
 * @param {Partial<Recipe> & { id?: string, slots?: Record<string, string> }} input
 * @returns {Recipe}
 */
export function createRecipe(input) {
  assertOutfit(input !== null && typeof input === 'object', 'invalid-recipe', 'createRecipe 需要一个对象')
  const raw = /** @type {Record<string, any>} */ (input)

  assertOutfit(typeof raw.id === 'string' && raw.id.length > 0, 'invalid-recipe', '配方必须有非空 id', { field: 'id' })

  const slots = raw.slots
  assertOutfit(
    slots !== null && typeof slots === 'object' && !Array.isArray(slots),
    'invalid-recipe',
    'slots 必须是「槽位 → 素材 id」的对象',
    { field: 'slots' },
  )
  for (const [slot, assetId] of Object.entries(slots)) {
    assertSlot(slot, 'recipe.slots 的键')
    assertOutfit(
      typeof assetId === 'string' && assetId.length > 0,
      'invalid-recipe',
      `槽位 ${slot} 的素材 id 必须是非空字符串`,
      { field: `slots.${slot}` },
    )
  }

  const coverage = inspectSlotSet(Object.keys(slots))
  assertOutfit(
    coverage.ok,
    'invalid-recipe',
    `配方缺少必需槽位：${[...coverage.missing, ...(coverage.hasGarment ? [] : ['product.top 或 product.bottom'])].join(', ')}`,
    { missing: coverage.missing, hasGarment: coverage.hasGarment },
  )

  const aspect = raw.aspect ?? '3:4'
  assertOutfit(ASPECTS.includes(aspect), 'invalid-recipe', `aspect 只接受 ${ASPECTS.join(' / ')}，收到 ${aspect}`, {
    field: 'aspect',
    value: aspect,
  })

  const count = raw.count ?? 2
  assertOutfit(
    Number.isInteger(count) && count >= 1 && count <= 4,
    'invalid-recipe',
    `count 必须是 1–4 的整数，收到 ${count}`,
    { field: 'count', value: count },
  )

  const stages = raw.stages ?? [...STAGES]
  assertOutfit(Array.isArray(stages) && stages.length > 0, 'invalid-recipe', 'stages 必须是非空数组', { field: 'stages' })
  for (const stage of stages) assertStage(stage, 'recipe.stages 的元素')

  return {
    id: raw.id,
    slots: { ...slots },
    styleHint: typeof raw.styleHint === 'string' ? raw.styleHint : '',
    aspect,
    count,
    stages: [...new Set(stages)],
    providerId: typeof raw.providerId === 'string' && raw.providerId.length > 0 ? raw.providerId : null,
    model: typeof raw.model === 'string' && raw.model.length > 0 ? raw.model : null,
    promptVersion: typeof raw.promptVersion === 'string' && raw.promptVersion.length > 0 ? raw.promptVersion : 'v0',
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt.length > 0 ? raw.createdAt : new Date(0).toISOString(),
  }
}
