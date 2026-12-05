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
 * 图库的 8 个分区（顺序即页面顺序）。一个分区可以收多个槽位
 * （帽 / 袜 / 鞋 / 包 / 配饰同属「帽袜鞋」，风格参考并入「环境」），
 * 这样页面上的分区数不随槽位数量增加而膨胀。
 */
export const SLOT_GROUPS = Object.freeze([
  { id: 'top', label: '上装', slots: Object.freeze(['product.top']), empty: '还没有上装商品图' },
  { id: 'bottom', label: '下装', slots: Object.freeze(['product.bottom']), empty: '还没有下装商品图' },
  { id: 'outer', label: '外套', slots: Object.freeze(['product.outer']), empty: '还没有外套' },
  {
    id: 'accessories',
    label: '帽袜鞋',
    slots: Object.freeze(['product.hat', 'product.socks', 'product.shoes', 'product.bag', 'product.accessory']),
    empty: '还没有帽子 / 袜子 / 鞋 / 包',
  },
  { id: 'face', label: '脸', slots: Object.freeze(['person.face']), empty: '还没有模特正脸' },
  { id: 'pose', label: '姿势', slots: Object.freeze(['person.pose']), empty: '还没有全身姿势参考' },
  { id: 'env', label: '环境', slots: Object.freeze(['scene.env', 'style.ref']), empty: '还没有环境 / 风格参考图' },
  { id: 'output', label: '结果', slots: Object.freeze(['output']), empty: '还没有生成结果（等 T4）' },
])

/** 槽位 → 分区 id（每个槽位恰好属于一个分区）。 */
export const SLOT_GROUP_OF = Object.freeze(
  Object.fromEntries(SLOT_GROUPS.flatMap((group) => group.slots.map((slot) => [slot, group.id]))),
)

/**
 * 取槽位所属分区（非法槽位返回 null，不抛错——列表渲染不该因一条脏数据整页崩）。
 * @param {unknown} slot
 * @returns {string|null}
 */
export function groupOfSlot(slot) {
  return typeof slot === 'string' ? (SLOT_GROUP_OF[slot] ?? null) : null
}

/**
 * 把分区 id 展开成槽位列表（筛选时用）。
 * @param {string} groupId
 * @returns {string[]}
 */
export function slotsOfGroup(groupId) {
  const group = SLOT_GROUPS.find((item) => item.id === groupId)
  return group === undefined ? [] : [...group.slots]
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
