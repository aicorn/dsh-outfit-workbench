/**
 * 素材图库的 HTTP 小工具：本机校验、JSON 读写、方法校验、统一错误体。
 *
 * 只依赖 Node 自带能力；不 import 工作台内部模块（插件包必须能独立安装）。
 */
import { randomUUID } from 'node:crypto'
import { OutfitError } from './domain/errors.js'
import { GenerationError } from './domain/generation.js'

/** 本机回环地址（本插件所有数据都只属于这台机器）。 */
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/**
 * JSON 请求体默认上限：上传走 base64，单次最多 6 张，给足 48 MB。
 * 超过就在读流阶段掐掉，不把内存吃满。
 */
export const BODY_LIMIT_BYTES = 48 * 1024 * 1024

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isLoopbackRequest(req) {
  const address = req?.socket?.remoteAddress
  return typeof address === 'string' && LOOPBACK_ADDRESSES.has(address)
}

/**
 * 带状态码与机器可读 code 的请求错误。
 */
export class RequestError extends Error {
  /**
   * @param {string} code 机器可读错误码（如 `not-an-image`）
   * @param {number} status HTTP 状态码
   * @param {string} message 人话说明
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, status, message, details) {
    super(message)
    this.name = 'RequestError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }
}

/**
 * 写一个 JSON 响应。
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
export function writeJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('content-length', Buffer.byteLength(payload))
  res.setHeader('cache-control', 'no-store')
  res.end(payload)
}

/**
 * 写一个统一失败响应：`{ ok:false, error:<code>, message:<人话> }`。
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 */
export function sendError(res, status, code, message, details) {
  writeJson(res, status, details === undefined ? { ok: false, error: code, message } : { ok: false, error: code, message, details })
}

/** 领域错误码 → HTTP 状态码（没列到的按 400，内部错误 500）。 */
const STATUS_BY_CODE = Object.freeze({
  'not-found': 404,
  'duplicate-id': 409,
  'duplicate-tag': 409,
  'index-corrupt': 500,
  'index-version': 500,
  'file-too-large': 413,
  'empty-body': 400,
  'invalid-json': 400,
  'invalid-channel': 400,
  'invalid-generation': 400,
  'invalid-job': 400,
  'channel-disabled': 400,
})

/** 生图分类错误 → HTTP 状态码（面板按状态码给不同颜色）。 */
const STATUS_BY_KIND = Object.freeze({
  auth: 401,
  quota: 402,
  unsupported: 400,
  policy: 400,
  timeout: 504,
  upstream: 502,
})

/**
 * 把 handler 里抛出的错误翻译成响应；非预期错误按 500 返回，不吞。
 * @param {import('node:http').ServerResponse} res
 * @param {unknown} error
 */
export function respondError(res, error) {
  if (error instanceof RequestError) {
    sendError(res, error.status, error.code, error.message, error.details)
    return
  }
  if (error instanceof GenerationError) {
    sendError(res, STATUS_BY_KIND[error.kind] ?? 400, error.kind, error.message, {
      suggestion: error.suggestion,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
      ...(error.status === undefined ? {} : { upstreamStatus: error.status }),
    })
    return
  }
  if (error instanceof OutfitError) {
    const status = STATUS_BY_CODE[error.code] ?? 400
    sendError(res, status, error.code, error.message, /** @type {any} */ (error).details)
    return
  }
  const message = error instanceof Error ? error.message : String(error)
  sendError(res, 500, 'internal-error', `服务内部错误：${message}`)
}

/**
 * 方法校验：不支持时写 405 + allow 头。
 * @param {import('node:http').ServerResponse} res
 * @param {string} method
 * @param {string[]} allowed
 * @returns {boolean} 放行返回 true
 */
export function allowMethod(res, method, allowed) {
  if (allowed.includes(method)) return true
  res.setHeader('allow', allowed.join(', '))
  sendError(res, 405, 'method-not-allowed', `只支持 ${allowed.join(' / ')}`)
  return false
}

/**
 * 读请求体并解析 JSON。
 *
 * 要求 `content-type: application/json`：浏览器跨站表单发不出这个类型，
 * 即使端口被本机其他页面猜到也写不进用户的素材库。
 * @param {import('node:http').IncomingMessage} req
 * @param {{ limit?: number }} [options]
 * @returns {Promise<any>}
 */
export async function readJsonBody(req, options = {}) {
  const limit = options.limit ?? BODY_LIMIT_BYTES
  const rawType = req?.headers?.['content-type']
  const type = String(Array.isArray(rawType) ? rawType[0] : rawType ?? '').toLowerCase()
  if (!type.includes('application/json')) {
    throw new RequestError('bad-content-type', 400, '请求体必须是 application/json')
  }
  const declared = Number(req.headers['content-length'] ?? 0)
  if (Number.isFinite(declared) && declared > limit) {
    throw new RequestError('body-too-large', 413, `请求体超过第 ${Math.round(limit / (1024 * 1024))} MB 上限`)
  }
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > limit) throw new RequestError('body-too-large', 413, `请求体超过 ${Math.round(limit / (1024 * 1024))} MB 上限`)
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') throw new RequestError('empty-body', 400, '请求体是空的')
  try {
    return JSON.parse(text)
  } catch {
    throw new RequestError('invalid-json', 400, '请求体不是合法 JSON')
  }
}

/**
 * 解析请求 URL（相对路径也能解析）。
 * @param {import('node:http').IncomingMessage} req
 * @returns {URL}
 */
export function requestUrl(req) {
  const raw = typeof req?.url === 'string' && req.url !== '' ? req.url : '/'
  return new URL(raw, 'http://127.0.0.1')
}

/**
 * 取 query 里的多值参数（`?tag=a&tag=b` 或 `?tag=a,b` 都认）。
 * @param {URL} url
 * @param {string} key
 * @returns {string[]}
 */
export function queryList(url, key) {
  const values = url.searchParams.getAll(key)
  return values
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter((value) => value !== '')
}

/**
 * 取 query 里的单值字符串（缺省给空串）。
 * @param {URL} url
 * @param {string} key
 * @returns {string}
 */
export function queryText(url, key) {
  return (url.searchParams.get(key) ?? '').trim()
}

/**
 * 取 query 里的布尔开关（`1` / `true` / `yes` 都算真）。
 * @param {URL} url
 * @param {string} key
 * @returns {boolean}
 */
export function queryFlag(url, key) {
  const value = (url.searchParams.get(key) ?? '').toLowerCase()
  return value === '1' || value === 'true' || value === 'yes'
}

/**
 * 取 body 里的字符串字段（可选字段缺省给空串）。
 * @param {any} body
 * @param {string} key
 * @param {{ required?: boolean, max?: number }} [options]
 * @returns {string}
 */
export function bodyText(body, key, options = {}) {
  const value = body?.[key]
  if (value === undefined || value === null) {
    if (options.required) throw new RequestError('missing-field', 400, `缺少字段 ${key}`)
    return ''
  }
  if (typeof value !== 'string') throw new RequestError('bad-field', 400, `字段 ${key} 必须是字符串`)
  const text = value.trim()
  if (text === '' && options.required) throw new RequestError('missing-field', 400, `字段 ${key} 不能为空`)
  const max = options.max ?? 2000
  if (text.length > max) throw new RequestError('field-too-long', 400, `字段 ${key} 超过 ${max} 字上限`)
  return text
}

/**
 * 取 body 里的数组字段（缺省给空数组）。
 * @param {any} body
 * @param {string} key
 * @returns {any[]}
 */
export function bodyArray(body, key) {
  const value = body?.[key]
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new RequestError('bad-field', 400, `字段 ${key} 必须是数组`)
  return value
}

/**
 * 生成一个素材 / 标签 id（带前缀，日志里一眼能认出来）。
 * @param {string} prefix
 * @returns {string}
 */
export function makeId(prefix) {
  return `${prefix}-${randomUUID()}`
}
