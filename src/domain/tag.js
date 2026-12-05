/**
 * Tag（标签）：商品图不会说话，P2 的服装描述只能来自标签（架构 §6、§7）。
 * 受控维度固定措辞，自由标签给用户随手用。纯函数，零副作用。
 */
import { assertOutfit } from './errors.js'

/** 受控维度（顺序即 UI 下拉顺序）。 */
export const TAG_DIMENSIONS = Object.freeze([
  'season',
  'style',
  'occasion',
  'gender',
  'color',
  'material',
  'brand',
  'free',
])

/** 维度的人话名（面板 / 错误提示用）。 */
export const TAG_DIMENSION_LABELS = Object.freeze({
  season: '季节',
  style: '风格',
  occasion: '场合',
  gender: '性别',
  color: '颜色',
  material: '材质',
  brand: '品牌',
  free: '自由',
})

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTagDimension(value) {
  return typeof value === 'string' && TAG_DIMENSIONS.includes(value)
}

/**
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string}
 */
export function assertTagDimension(value, field = 'dimension') {
  assertOutfit(
    isTagDimension(value),
    'invalid-tag',
    `${field} 只接受 ${TAG_DIMENSIONS.join(' / ')}，收到 ${JSON.stringify(value)}`,
    { field, value, allowed: TAG_DIMENSIONS },
  )
  return /** @type {string} */ (value)
}

/** 标签名长度上限（展示用的小片，太长会撑坏布局）。 */
export const TAG_NAME_MAX = 24

/**
 * 把用户输入收敛成标签名：去首尾空白、把连续空白压成一个、限长。
 * @param {unknown} value
 * @returns {string} 收敛后的名字（可能为空串，由调用方判定非法）
 */
export function normalizeTagName(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, TAG_NAME_MAX)
}

/**
 * 校验标签名：非空且不超长，否则抛 `invalid-tag`。
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string}
 */
export function assertTagName(value, field = 'tag.name') {
  const name = normalizeTagName(value)
  assertOutfit(name.length > 0, 'invalid-tag', `${field} 不能为空`, { field })
  return name
}

/**
 * @typedef {object} Tag
 * @property {string} id
 * @property {string} name 展示名（可重命名，T2）
 * @property {string} dimension 受控维度
 * @property {string|null} color 面板色块（可选）
 * @property {number} count 被多少条素材使用（由重算写入）
 */

/**
 * 造一条标签记录。
 * @param {Partial<Tag> & { id?: string, name?: string }} input
 * @returns {Tag}
 */
export function createTag(input) {
  assertOutfit(input !== null && typeof input === 'object', 'invalid-tag', 'createTag 需要一个对象')
  const raw = /** @type {Record<string, any>} */ (input)

  assertOutfit(typeof raw.id === 'string' && raw.id.length > 0, 'invalid-tag', '标签必须有非空 id', { field: 'id' })
  const name = assertTagName(raw.name, 'tag.name')
  const dimension = assertTagDimension(raw.dimension ?? 'free', 'tag.dimension')

  return {
    id: raw.id,
    name,
    dimension,
    color: typeof raw.color === 'string' && raw.color.length > 0 ? raw.color : null,
    count: Number.isFinite(raw.count) && raw.count >= 0 ? Math.round(raw.count) : 0,
  }
}

/**
 * 同一维度里是否有别的标签占用了这个名字（改名 / 新建都要查，避免用户打错标）。
 * @param {Iterable<{ id: string, name: string, dimension: string }>} tags
 * @param {string} name
 * @param {string} dimension
 * @param {string} [exceptId]
 * @returns {boolean}
 */
export function hasSameNameTag(tags, name, dimension, exceptId) {
  const target = name.trim().toLowerCase()
  for (const tag of tags) {
    if (tag.id === exceptId) continue
    if (tag.dimension !== dimension) continue
    if (tag.name.trim().toLowerCase() === target) return true
  }
  return false
}

/**
 * 按素材列表重算每个标签的使用数（不依赖存下来的 count，避免引用悬空）。
 * @param {Iterable<{ tags?: string[] }>} assets
 * @returns {Map<string, number>}
 */
export function countTagUsage(assets) {
  const counts = new Map()
  for (const asset of assets) {
    for (const tagId of asset.tags ?? []) {
      counts.set(tagId, (counts.get(tagId) ?? 0) + 1)
    }
  }
  return counts
}
