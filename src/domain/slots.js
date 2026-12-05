/**
 * 槽位（Slot）：这张图用来干什么。图库按它分区，出图按它取图。
 * 定义见 docs/ARCHITECTURE.md §3.1。
 */
import { assertOutfit } from './errors.js'

/** 全部合法槽位（顺序即 UI 分区顺序，避免各处自己排）。 */
export const SLOTS = Object.freeze([
  'product.top',
  'product.bottom',
  'product.outer',
  'product.hat',
  'product.socks',
  'product.shoes',
  'product.bag',
  'product.accessory',
  'person.face',
  'person.pose',
  'scene.env',
  'style.ref',
  'output',
])

/** 商品类槽位（P2 逐件换装的对象）。 */
export const PRODUCT_SLOTS = Object.freeze(SLOTS.filter((slot) => slot.startsWith('product.')))

/** 人物类槽位（P1 的输入）。 */
export const PERSON_SLOTS = Object.freeze(SLOTS.filter((slot) => slot.startsWith('person.')))

/** 至少要有一件的槽位：上装或下装。 */
export const GARMENT_SLOTS = Object.freeze(['product.top', 'product.bottom'])

/** 出图必需槽位（姿势缺失时按预设姿势库兜底，见架构 §3.1）。 */
export const REQUIRED_SLOTS = Object.freeze(['person.face', 'person.pose'])

/** 生成结果槽位。 */
export const OUTPUT_SLOT = 'output'

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSlot(value) {
  return typeof value === 'string' && SLOTS.includes(value)
}

/**
 * 校验槽位，不合法就抛 `invalid-slot`（这是三条硬验收之一）。
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string} 合法槽位原样返回
 */
export function assertSlot(value, field = 'slot') {
  assertOutfit(
    isSlot(value),
    'invalid-slot',
    `${field} 不是合法槽位：${JSON.stringify(value)}（可选：${SLOTS.join(', ')}）`,
    { field, value, allowed: SLOTS },
  )
  return /** @type {string} */ (value)
}

/**
 * 判断一组槽位够不够开一次出图。
 * @param {Iterable<string>} slots
 * @returns {{ ok: boolean, missing: string[], hasGarment: boolean }}
 */
export function inspectSlotSet(slots) {
  const present = new Set(slots)
  const missing = REQUIRED_SLOTS.filter((slot) => !present.has(slot))
  const hasGarment = GARMENT_SLOTS.some((slot) => present.has(slot))
  return { ok: missing.length === 0 && hasGarment, missing, hasGarment }
}
