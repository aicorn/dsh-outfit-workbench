/**
 * 图片入库策略与校验：只认「真的是图片」的字节，尺寸从文件头读出来（不解码、不重编码）。
 *
 * 为什么不做缩放：仓库零运行时依赖（架构 §3.3），Node 端没有 JPEG/PNG 解码器。
 * 预览 / 缩略图由面板（浏览器 canvas）生成后一并上传；宿主只负责
 * 「按文件头判断是不是图 + 尺寸对不对 + 原子落盘」，这样越权与半截文件都能杜绝。
 *
 * 纯函数，零副作用：不读盘、不写盘。
 */
import { assertOutfit } from './errors.js'

/** 入库策略（面板会从 `/api/outfit/gallery` 读到同一份，避免两边常量漂移）。 */
export const IMAGE_POLICY = Object.freeze({
  /** 预览图长边上限（px）。 */
  previewMaxEdge: 1024,
  /** 缩略图长边上限（px）。 */
  thumbMaxEdge: 256,
  /** 单张上传上限（字节）：原图 24 MB，够放手机直出的大图。 */
  maxUploadBytes: 24 * 1024 * 1024,
  /** 允许的图片类型（按文件头判断，不看扩展名）。 */
  allowedMimes: Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
})

/** 扩展名 ↔ MIME（落盘文件名固定，扩展名只为了 Content-Type 好看）。 */
const EXT_BY_MIME = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
})

/**
 * 按文件头判断图片类型（不信任扩展名与 Content-Type）。
 * @param {Uint8Array|null|undefined} bytes
 * @returns {'image/png'|'image/jpeg'|'image/webp'|'image/gif'|null}
 */
export function sniffImageMime(bytes) {
  if (!bytes || bytes.length < 12) return null
  const b = bytes
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return 'image/png'
  }
  // JPEG: FF D8 FF
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  // GIF: "GIF8"
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif'
  // WebP: "RIFF" .... "WEBP"
  if (
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

/**
 * MIME → 落盘扩展名。
 * @param {string} mime
 * @returns {string}
 */
export function extensionOfMime(mime) {
  return EXT_BY_MIME[mime] ?? 'bin'
}

/**
 * 从文件头读像素尺寸（不懂就不要猜：返回 null，由调用方决定退路）。
 * 覆盖 PNG / GIF / JPEG（SOF 段）/ WebP（VP8 / VP8L / VP8X）。
 * @param {Uint8Array} bytes
 * @returns {{ width: number, height: number } | null}
 */
export function readImageSize(bytes) {
  const mime = sniffImageMime(bytes)
  if (mime === 'image/png') {
    if (bytes.length < 24) return null
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return { width: view.getUint32(16), height: view.getUint32(20) }
  }
  if (mime === 'image/gif') {
    if (bytes.length < 10) return null
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) }
  }
  if (mime === 'image/webp') {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const chunk = String.fromCharCode(...bytes.slice(12, 16))
    if (chunk === 'VP8 ') {
      const width = view.getUint16(26, true) & 0x3fff
      const height = view.getUint16(28, true) & 0x3fff
      return width > 0 && height > 0 ? { width, height } : null
    }
    if (chunk === 'VP8L') {
      const bits = view.getUint32(21, true)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    if (chunk === 'VP8X') {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16))
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16))
      return { width, height }
    }
    return null
  }
  if (mime === 'image/jpeg') {
    let offset = 2
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1
        continue
      }
      const marker = bytes[offset + 1]
      // SOF0–SOF15（跳过 DHT/JPG/DAC 这些非 SOF 的 0xC4/0xC8/0xCC）
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = (bytes[offset + 5] << 8) | bytes[offset + 6]
        const width = (bytes[offset + 7] << 8) | bytes[offset + 8]
        return width > 0 && height > 0 ? { width, height } : null
      }
      const length = (bytes[offset + 2] << 8) | bytes[offset + 3]
      if (length <= 0) return null
      offset += 2 + length
    }
    return null
  }
  return null
}

/**
 * 长边缩到 `maxEdge` 以内，保持宽高比；已经够小就原样返回。
 * （面板与宿主共用这一份算法口径，面板侧有同构实现并有单测守着。）
 * @param {number} width
 * @param {number} height
 * @param {number} maxEdge
 * @returns {{ width: number, height: number }}
 */
export function fitWithin(width, height, maxEdge) {
  assertOutfit(
    Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0,
    'invalid-image',
    `尺寸必须是正数，收到 ${width}×${height}`,
    { width, height },
  )
  assertOutfit(Number.isFinite(maxEdge) && maxEdge > 0, 'invalid-image', `maxEdge 必须是正数，收到 ${maxEdge}`, { maxEdge })
  const longEdge = Math.max(width, height)
  if (longEdge <= maxEdge) return { width: Math.round(width), height: Math.round(height) }
  const scale = maxEdge / longEdge
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

/**
 * 校验一段上传字节：非空、是受支持的图片、没超上限。
 * @param {{ bytes: Uint8Array|Buffer|null|undefined, fileName?: string, expected?: ('original'|'preview'|'thumb') }} input
 * @returns {{ mime: string, ext: string, size: number, width: number, height: number }}
 */
export function inspectImageBytes(input) {
  const bytes = input.bytes
  const label = input.fileName ?? '文件'
  assertOutfit(
    bytes !== null && bytes !== undefined && bytes.length > 0,
    'empty-file',
    `${label} 是空文件（0 字节）`,
    { fileName: input.fileName ?? null },
  )
  const data = /** @type {Uint8Array} */ (bytes)
  assertOutfit(
    data.length <= IMAGE_POLICY.maxUploadBytes,
    'file-too-large',
    `${label} 超过 ${Math.round(IMAGE_POLICY.maxUploadBytes / (1024 * 1024))} MB 上限`,
    { size: data.length, limit: IMAGE_POLICY.maxUploadBytes },
  )
  const mime = sniffImageMime(data)
  assertOutfit(
    mime !== null,
    'not-an-image',
    `${label} 不是图片（只认 PNG / JPEG / WebP / GIF）`,
    { fileName: input.fileName ?? null, size: data.length },
  )
  const size = readImageSize(data)
  assertOutfit(size !== null, 'invalid-image', `${label} 的文件头读不出宽高，可能是损坏的图片`, { fileName: input.fileName ?? null })
  return { mime: /** @type {string} */ (mime), ext: extensionOfMime(mime), size: data.length, width: size.width, height: size.height }
}

/**
 * 解析 `data:image/png;base64,...` 形式的上传体（面板就是这么发的，避免 multipart 解析）。
 * @param {unknown} value
 * @param {string} label
 * @returns {Buffer|null} 没给就返回 null；格式不对抛 `bad-field`
 */
export function decodeDataUrl(value, label) {
  if (value === undefined || value === null || value === '') return null
  assertOutfit(typeof value === 'string', 'bad-field', `${label} 必须是 data URL 字符串`, { field: label })
  const text = value.trim()
  const prefix = /^data:([a-z0-9.+/-]+);base64,/i.exec(text)
  assertOutfit(prefix !== null, 'bad-field', `${label} 不是合法的 data URL`, { field: label })
  const base64 = text.slice(/** @type {RegExpExecArray} */ (prefix)[0].length).replace(/\s+/g, '')
  assertOutfit(
    base64.length > 0 && base64.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(base64),
    base64.length === 0 ? 'empty-file' : 'bad-field',
    base64.length === 0 ? `${label} 是空文件（0 字节）` : `${label} 的 base64 内容不合法`,
    { field: label },
  )
  const buffer = Buffer.from(base64, 'base64')
  assertOutfit(buffer.length > 0, 'empty-file', `${label} 是空文件（0 字节）`, { field: label })
  return { mime: /** @type {RegExpExecArray} */ (prefix)[1].toLowerCase(), buffer }
}
