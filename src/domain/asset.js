/**
 * Asset（素材）：一张图 + 它的槽位、标签、文件三档、来源。
 * 定义见 docs/ARCHITECTURE.md §3.2。纯函数，零副作用。
 */
import { assertOutfit } from './errors.js'
import { assertSlot } from './slots.js'

/** 素材来源：上传 / 种子 / 生成结果。 */
export const ASSET_SOURCES = Object.freeze(['upload', 'seed', 'generated'])

/** 文件三档键名：原图、预览(1024)、缩略图(256)。 */
export const ASSET_FILE_KEYS = Object.freeze(['original', 'preview', 'thumb'])

/**
 * @typedef {object} Asset
 * @property {string} id
 * @property {string} slot
 * @property {string[]} tags 标签 id 列表
 * @property {{ original?: string, preview?: string, thumb?: string }} files 相对 data/assets/<id>/ 的文件名
 * @property {number|null} width
 * @property {number|null} height
 * @property {string|null} aspect 宽高比（如 "3:4"），宽高都有时自动算
 * @property {string|null} dominantColor
 * @property {string|null} fileName 用户上传时的原始文件名（只用于搜索与展示，绝不参与路径拼接）
 * @property {{ brand?: string, sku?: string, season?: string, fit?: string, material?: string, note?: string }} meta 商品图专用，其余可空
 * @property {'upload'|'seed'|'generated'} source
 * @property {string} createdAt ISO 时间
 * @property {number} usageCount
 * @property {boolean} archived 软删除标记（列表默认隐藏，T2 使用）
 */

/** 文件名字段上限：够长（含中文与时间戳），又不至于把页面撑爆。 */
export const FILE_NAME_MAX = 200

/**
 * 把用户给的文件名收敛成「可以安全展示」的字符串：去掉目录分隔符与控制字符。
 * 只影响展示与搜索；落盘文件名一律用固定的 original / preview / thumb。
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeFileName(value) {
  if (typeof value !== 'string') return null
  const cleaned = value
    .replace(/[\\/]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, FILE_NAME_MAX)
  return cleaned === '' ? null : cleaned
}

/**
 * @param {number} width
 * @param {number} height
 * @returns {string}
 */
export function aspectOf(width, height) {
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b))
  const divisor = gcd(width, height) || 1
  return `${Math.round(width / divisor)}:${Math.round(height / divisor)}`
}

/**
 * 造一条素材记录（校验后返回新对象，不写盘）。
 * @param {Partial<Asset> & { id?: string, slot?: string }} input
 * @returns {Asset}
 */
export function createAsset(input) {
  assertOutfit(input !== null && typeof input === 'object', 'invalid-asset', 'createAsset 需要一个对象')
  const raw = /** @type {Record<string, any>} */ (input)

  assertOutfit(
    typeof raw.id === 'string' && raw.id.length > 0,
    'invalid-asset',
    '素材必须有非空 id',
    { field: 'id' },
  )
  const slot = assertSlot(raw.slot, 'asset.slot')

  const tags = Array.isArray(raw.tags) ? raw.tags.map((tag) => String(tag)) : []
  assertOutfit(
    tags.every((tag) => tag.length > 0),
    'invalid-asset',
    '素材标签必须是非空字符串 id',
    { field: 'tags' },
  )

  const files = raw.files ?? {}
  assertOutfit(typeof files === 'object' && files !== null && !Array.isArray(files), 'invalid-asset', 'files 必须是对象')
  for (const key of Object.keys(files)) {
    assertOutfit(
      ASSET_FILE_KEYS.includes(key),
      'invalid-asset',
      `files 只接受 ${ASSET_FILE_KEYS.join(' / ')}，收到 ${key}`,
      { field: 'files', key },
    )
    assertOutfit(typeof files[key] === 'string' && files[key].length > 0, 'invalid-asset', `files.${key} 必须是非空文件名`)
  }

  const source = raw.source ?? 'upload'
  assertOutfit(
    ASSET_SOURCES.includes(source),
    'invalid-asset',
    `source 只接受 ${ASSET_SOURCES.join(' / ')}，收到 ${source}`,
    { field: 'source', value: source },
  )

  const width = Number.isFinite(raw.width) && raw.width > 0 ? Math.round(raw.width) : null
  const height = Number.isFinite(raw.height) && raw.height > 0 ? Math.round(raw.height) : null
  const aspect = typeof raw.aspect === 'string' && raw.aspect.length > 0
    ? raw.aspect
    : width !== null && height !== null
      ? aspectOf(width, height)
      : null

  const usageCount = Number.isFinite(raw.usageCount) && raw.usageCount >= 0 ? Math.round(raw.usageCount) : 0

  return {
    id: raw.id,
    slot,
    tags: [...new Set(tags)],
    files: { ...files },
    width,
    height,
    aspect,
    dominantColor: typeof raw.dominantColor === 'string' ? raw.dominantColor : null,
    fileName: normalizeFileName(raw.fileName),
    meta: raw.meta !== null && typeof raw.meta === 'object' ? { ...raw.meta } : {},
    source,
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt.length > 0 ? raw.createdAt : new Date(0).toISOString(),
    usageCount,
    archived: raw.archived === true,
  }
}

/**
 * 改一条素材的可改字段（同样会全量再校验一遍）。
 * @param {Asset} asset
 * @param {Partial<Asset>} patch
 * @returns {Asset}
 */
export function updateAssetRecord(asset, patch) {
  const next = { ...asset, ...patch, id: asset.id }
  return createAsset(next)
}
