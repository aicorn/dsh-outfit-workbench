/**
 * 标签管理接口（本机回环）。
 *
 * - `GET    /api/outfit/tags`       标签列表（带使用数）
 * - `POST   /api/outfit/tags`       新建；同维度同名已存在时直接复用（面板打标就靠这个）
 * - `PATCH  /api/outfit/tag`        改名 / 改色块（素材引用的是 id，改名自动同步到所有图片）
 * - `DELETE /api/outfit/tag`        删除（级联清掉素材上的引用，不留悬空 id）
 * - `POST   /api/outfit/tag-merge`  合并：把一个 / 多个并进另一个，使用数相加
 */
import { TAG_DIMENSION_LABELS, TAG_DIMENSIONS } from '../domain/tag.js'
import {
  RequestError,
  allowMethod,
  bodyArray,
  bodyText,
  isLoopbackRequest,
  makeId,
  queryText,
  readJsonBody,
  requestUrl,
  respondError,
  sendError,
  writeJson,
} from '../http.js'

/** 标签集合路径（列 / 新建）。 */
export const TAGS_PATH = '/api/outfit/tags'
/** 单个标签路径（改 / 删），id 走 query。 */
export const TAG_PATH = '/api/outfit/tag'
/** 合并路径。 */
export const TAG_MERGE_PATH = '/api/outfit/tag-merge'

/**
 * 造标签路由（闭包持有 `getStore`）。
 * @param {{ getStore: () => Promise<any> }} deps
 * @returns {Array<{ kind: 'exact', path: string, handler: (req: any, res: any) => Promise<void> }>}
 */
export function makeTagRoutes(deps) {
  const { getStore } = deps

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleTags(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    const method = req.method ?? 'GET'
    if (!allowMethod(res, method, ['GET', 'POST'])) return
    try {
      const store = await getStore()
      if (method === 'GET') {
        writeJson(res, 200, { ok: true, tags: store.listTags(), dimensions: TAG_DIMENSIONS, labels: TAG_DIMENSION_LABELS })
        return
      }

      const body = await readJsonBody(req)
      const name = bodyText(body, 'name', { required: true, max: 24 })
      const dimension = bodyText(body, 'dimension', { required: true, max: 16 })
      const color = bodyText(body, 'color', { max: 32 }) || null

      // 同维度同名 → 复用，不报错：用户在面板里连续打同一个词不该看到红字。
      const existing = store.listTags().find((tag) => tag.dimension === dimension && tag.name.toLowerCase() === name.toLowerCase())
      if (existing !== undefined) {
        writeJson(res, 200, { ok: true, tag: existing, reused: true })
        return
      }
      const tag = await store.addTag({ id: makeId('tag'), name, dimension, color })
      writeJson(res, 201, { ok: true, tag, reused: false })
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleTag(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    const method = req.method ?? 'GET'
    if (!allowMethod(res, method, ['GET', 'PATCH', 'DELETE'])) return
    try {
      const store = await getStore()
      const id = queryText(requestUrl(req), 'id')
      if (id === '') throw new RequestError('missing-field', 400, '缺少 id')

      if (method === 'GET') {
        writeJson(res, 200, { ok: true, tag: store.getTag(id) })
        return
      }
      if (method === 'DELETE') {
        await store.removeTag(id)
        writeJson(res, 200, { ok: true, removed: id })
        return
      }

      const body = await readJsonBody(req)
      const patch = {}
      if (typeof body?.name === 'string') patch.name = body.name
      if (body?.color !== undefined) patch.color = body.color === null ? null : String(body.color)
      if (Object.keys(patch).length === 0) throw new RequestError('empty-patch', 400, '没有要改的字段')
      const tag = await store.updateTag(id, patch)
      writeJson(res, 200, { ok: true, tag })
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleMerge(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    if (!allowMethod(res, req.method ?? 'POST', ['POST'])) return
    try {
      const store = await getStore()
      const body = await readJsonBody(req)
      const into = bodyText(body, 'into', { required: true, max: 120 })
      const from = bodyArray(body, 'from').map((id) => String(id))
      if (from.length === 0) throw new RequestError('missing-field', 400, '缺少 from（要并掉的标签 id 列表）')
      const result = await store.mergeTags(from, into)
      writeJson(res, 200, { ok: true, ...result })
    } catch (error) {
      respondError(res, error)
    }
  }

  return [
    { kind: 'exact', path: TAGS_PATH, handler: handleTags },
    { kind: 'exact', path: TAG_PATH, handler: handleTag },
    { kind: 'exact', path: TAG_MERGE_PATH, handler: handleMerge },
  ]
}
