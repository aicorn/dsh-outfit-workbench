/**
 * 素材图库的宿主接口（本机回环、只读写本机 data/）。
 *
 * - `GET  /api/outfit/gallery`        图库快照（素材 + 标签 + 分区分组 + 图片策略）
 * - `GET  /api/outfit/assets`         按条件列素材（槽位 / 分区 / 标签组合 / 文件名）
 * - `POST /api/outfit/assets`         入库一张（original + preview + thumb 一并给）
 * - `GET  /api/outfit/asset`          单条素材 + 它被哪些历史记录引用
 * - `PATCH /api/outfit/asset`         改槽位 / 标签 / 文件名 / 归档 / 重建缩略图
 * - `DELETE /api/outfit/asset`        删除（被引用 → 归档；没引用 → 连文件删）
 * - `GET  /api/outfit/asset-file`     读三档文件之一（面板 <img> 用）
 * - `POST /api/outfit/assets/batch`   批量：移动槽位 / 批量打标 / 归档 / 删除
 *
 * 图像缩放不在宿主做（零依赖，架构 §3.3）：面板用 canvas 生成 preview / thumb 后上传，
 * 宿主只按文件头校验、原子落盘，保证「不是图片就一个字节都不写」。
 */
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createAsset } from '../domain/asset.js'
import { IMAGE_POLICY, decodeDataUrl, extensionOfMime, inspectImageBytes } from '../domain/image.js'
import { SLOT_GROUPS } from '../domain/slots.js'
import { writeBinaryAtomic } from '../store/atomic.js'
import {
  RequestError,
  allowMethod,
  bodyArray,
  bodyText,
  isLoopbackRequest,
  makeId,
  queryFlag,
  queryList,
  queryText,
  readJsonBody,
  requestUrl,
  respondError,
  sendError,
  writeJson,
} from '../http.js'

/** 图库快照路径。 */
export const GALLERY_PATH = '/api/outfit/gallery'
/** 素材集合路径（列 / 新增）。 */
export const ASSETS_PATH = '/api/outfit/assets'
/** 单条素材路径（查 / 改 / 删），id 走 query。 */
export const ASSET_PATH = '/api/outfit/asset'
/** 三档文件路径（original / preview / thumb）。 */
export const ASSET_FILE_PATH = '/api/outfit/asset-file'
/** 批量操作路径。 */
export const ASSETS_BATCH_PATH = '/api/outfit/assets/batch'

/** 三档文件键名（顺序即生成顺序）。 */
const FILE_KEYS = Object.freeze(['original', 'preview', 'thumb'])

/** 扩展名 → Content-Type（只有自己写过的三种，别的按二进制发）。 */
const MIME_BY_EXT = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
})

/**
 * 把 query 解析成 store.listAssets 的过滤条件。
 * @param {URL} url
 * @returns {{ slots: string[], group?: string, tags: string[], q: string, includeArchived: boolean }}
 */
export function filtersFromUrl(url) {
  const group = queryText(url, 'group')
  return {
    slots: queryList(url, 'slot'),
    ...(group === '' ? {} : { group }),
    tags: queryList(url, 'tag'),
    q: queryText(url, 'q'),
    includeArchived: queryFlag(url, 'includeArchived'),
  }
}

/**
 * 把一次上传请求体变成「已经校验过、可以落盘」的三档文件 + 素材记录。
 * 纯函数（不做 IO），方便单测直接喂假字节。
 * @param {any} body
 * @param {{ id?: string, now?: string }} [options]
 * @returns {{ asset: any, files: Record<string, { bytes: Buffer, fileName: string }> }}
 */
export function prepareUpload(body, options = {}) {
  const fileName = bodyText(body, 'fileName', { max: 200 }) || null
  const slot = bodyText(body, 'slot', { required: true, max: 60 })
  const id = options.id ?? makeId('asset')

  const original = decodeDataUrl(body?.original, 'original')
  if (original === null) throw new RequestError('missing-field', 400, '缺少字段 original（原图 data URL）')
  const inspected = inspectImageBytes({ bytes: original.buffer, fileName: fileName ?? '原图' })

  // 预览 / 缩略图缺省时退回原图（脚本调用方便；面板总会给真的两档）。
  const extra = {}
  for (const key of ['preview', 'thumb']) {
    const decoded = decodeDataUrl(body?.[key], key)
    if (decoded === null) {
      extra[key] = { bytes: original.buffer, fileName: `${key}.${inspected.ext}` }
      continue
    }
    const checked = inspectImageBytes({ bytes: decoded.buffer, fileName: fileName ?? key })
    extra[key] = { bytes: decoded.buffer, fileName: `${key}.${checked.ext}` }
  }

  const tags = bodyArray(body, 'tags').map((tag) => String(tag))
  const asset = createAsset({
    id,
    slot,
    fileName: fileName ?? undefined,
    tags,
    files: {
      original: `original.${inspected.ext}`,
      preview: extra.preview.fileName,
      thumb: extra.thumb.fileName,
    },
    width: inspected.width,
    height: inspected.height,
    dominantColor: bodyText(body, 'dominantColor', { max: 32 }) || null,
    source: 'upload',
    createdAt: options.now ?? new Date().toISOString(),
  })

  return {
    asset,
    files: {
      original: { bytes: original.buffer, fileName: asset.files.original },
      preview: extra.preview,
      thumb: extra.thumb,
    },
  }
}

/**
 * 落盘三档文件 + 写索引：先写临时目录，整目录 rename 到位，最后写索引。
 * 任一步失败就把临时目录删掉，绝不留下半截文件或半个素材记录。
 * @param {{ store: any, asset: any, files: Record<string, { bytes: Buffer, fileName: string }> }} input
 */
export async function commitUpload(input) {
  const { store, asset, files } = input
  const finalDir = join(store.dataDir, 'assets', asset.id)
  const tempDir = join(store.dataDir, 'assets', `.upload-${asset.id}`)
  try {
    await mkdir(tempDir, { recursive: true })
    for (const key of FILE_KEYS) {
      const file = files[key]
      if (file === undefined) continue
      await writeBinaryAtomic(join(tempDir, file.fileName), file.bytes)
    }
    await rename(tempDir, finalDir)
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true })
    throw error
  }

  try {
    return await store.addAsset(asset)
  } catch (error) {
    await rm(finalDir, { recursive: true, force: true })
    throw error
  }
}

/**
 * 某个素材某档文件的完整路径（拒绝路径穿越：id 只允许安全字符）。
 * @param {any} store
 * @param {string} assetId
 * @param {string} which
 * @returns {Promise<{ path: string, mime: string, size: number }>}
 */
async function resolveAssetFile(store, assetId, which) {
  if (!/^[A-Za-z0-9._-]+$/.test(assetId)) {
    throw new RequestError('bad-field', 400, '素材 id 只能包含字母 / 数字 / . _ -')
  }
  const asset = store.getAsset(assetId)
  const fileName = asset.files?.[which]
  if (typeof fileName !== 'string' || fileName === '') {
    throw new RequestError('not-found', 404, `素材 ${assetId} 没有 ${which} 文件`)
  }
  const path = join(store.assetDir(assetId), fileName)
  const info = await stat(path)
  const ext = fileName.split('.').pop()?.toLowerCase() ?? ''
  return { path, mime: MIME_BY_EXT[ext] ?? 'application/octet-stream', size: info.size }
}

/**
 * 造素材路由（闭包持有 `getStore`，与插件生命周期无关，方便测试直接调）。
 * @param {{ getStore: () => Promise<any> }} deps
 * @returns {Array<{ kind: 'exact', path: string, handler: (req: any, res: any) => Promise<void> }>}
 */
export function makeAssetRoutes(deps) {
  const { getStore } = deps

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleGallery(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    if (!allowMethod(res, req.method ?? 'GET', ['GET'])) return
    try {
      const store = await getStore()
      const url = requestUrl(req)
      const filters = filtersFromUrl(url)
      const assets = store.listAssets(filters)
      writeJson(res, 200, {
        ok: true,
        assets,
        tags: store.listTags(),
        groups: SLOT_GROUPS,
        policy: IMAGE_POLICY,
        stats: store.stats(),
      })
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleAssets(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    const method = req.method ?? 'GET'
    if (!allowMethod(res, method, ['GET', 'POST'])) return
    try {
      const store = await getStore()
      if (method === 'GET') {
        const filters = filtersFromUrl(requestUrl(req))
        writeJson(res, 200, { ok: true, assets: store.listAssets(filters) })
        return
      }
      const body = await readJsonBody(req)
      const { asset, files } = prepareUpload(body)
      // 标签 id 必须真实存在，否则宁可整单拒绝，也不留悬空引用。
      for (const tagId of asset.tags) store.getTag(tagId)
      const saved = await commitUpload({ store, asset, files })
      writeJson(res, 201, { ok: true, asset: saved })
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleAsset(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    const method = req.method ?? 'GET'
    if (!allowMethod(res, method, ['GET', 'PATCH', 'DELETE'])) return
    try {
      const store = await getStore()
      const url = requestUrl(req)
      const id = queryText(url, 'id')
      if (id === '') throw new RequestError('missing-field', 400, '缺少 id')

      if (method === 'GET') {
        writeJson(res, 200, { ok: true, asset: store.getAsset(id), references: store.assetReferences(id) })
        return
      }

      if (method === 'DELETE') {
        const result = await store.deleteAsset(id, { force: queryFlag(url, 'force') })
        writeJson(res, 200, { ok: true, ...result })
        return
      }

      const body = await readJsonBody(req)
      const patch = {}
      if (typeof body?.slot === 'string') patch.slot = body.slot
      if (typeof body?.fileName === 'string') patch.fileName = body.fileName
      if (body?.archived !== undefined) patch.archived = body.archived === true
      if (Array.isArray(body?.tags)) {
        const tags = body.tags.map((tag) => String(tag))
        for (const tagId of tags) store.getTag(tagId)
        patch.tags = [...new Set(tags)]
      }

      // 重建缩略图：只覆盖 preview / thumb，原图字节永远不动。
      const rebuilt = {}
      for (const key of ['preview', 'thumb']) {
        const decoded = decodeDataUrl(body?.[key], key)
        if (decoded === null) continue
        const checked = inspectImageBytes({ bytes: decoded.buffer, fileName: key })
        const fileName = `${key}.${checked.ext}`
        await writeBinaryAtomic(join(store.assetDir(id), fileName), decoded.buffer)
        rebuilt[key] = fileName
      }
      if (Object.keys(rebuilt).length > 0) {
        const current = store.getAsset(id)
        patch.files = { ...current.files, ...rebuilt }
      }

      if (Object.keys(patch).length === 0) throw new RequestError('empty-patch', 400, '没有要改的字段')
      const asset = await store.updateAsset(id, patch)
      writeJson(res, 200, { ok: true, asset })
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleAssetFile(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    if (!allowMethod(res, req.method ?? 'GET', ['GET', 'HEAD'])) return
    try {
      const store = await getStore()
      const url = requestUrl(req)
      const id = queryText(url, 'id')
      const which = queryText(url, 'which') || 'thumb'
      if (!FILE_KEYS.includes(which)) throw new RequestError('bad-field', 400, `which 只接受 ${FILE_KEYS.join(' / ')}`)
      const file = await resolveAssetFile(store, id, which)
      const bytes = await readFile(file.path)
      res.writeHead(200, {
        'content-type': file.mime,
        'content-length': bytes.length,
        // 素材可能被「重建缩略图」覆盖，让浏览器每次校验一下再复用。
        'cache-control': 'private, max-age=0, must-revalidate',
      })
      if ((req.method ?? 'GET') === 'HEAD') res.end()
      else res.end(bytes)
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleBatch(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    if (!allowMethod(res, req.method ?? 'POST', ['POST'])) return
    try {
      const store = await getStore()
      const body = await readJsonBody(req)
      const ids = bodyArray(body, 'ids').map((id) => String(id))
      const op = bodyText(body, 'op', { required: true, max: 24 })
      if (op === 'delete') {
        const results = []
        for (const id of ids) results.push(await store.deleteAsset(id, { force: body?.force === true }))
        const archived = results.filter((item) => item.mode === 'archived').map((item) => item.id)
        const purged = results.filter((item) => item.mode === 'purged').map((item) => item.id)
        writeJson(res, 200, { ok: true, archived, purged })
        return
      }
      if (op === 'slot') {
        const updated = await store.updateAssets(ids, { slot: bodyText(body, 'slot', { required: true, max: 60 }) })
        writeJson(res, 200, { ok: true, ...updated })
        return
      }
      if (op === 'tags') {
        const updated = await store.updateAssets(ids, {
          addTags: bodyArray(body, 'addTagIds').map((tag) => String(tag)),
          removeTags: bodyArray(body, 'removeTagIds').map((tag) => String(tag)),
        })
        writeJson(res, 200, { ok: true, ...updated })
        return
      }
      if (op === 'archive' || op === 'restore') {
        const updated = await store.updateAssets(ids, { archived: op === 'archive' })
        writeJson(res, 200, { ok: true, ...updated })
        return
      }
      throw new RequestError('bad-op', 400, `不认识的批量操作：${op}`)
    } catch (error) {
      respondError(res, error)
    }
  }

  return [
    { kind: 'exact', path: GALLERY_PATH, handler: handleGallery },
    { kind: 'exact', path: ASSETS_PATH, handler: handleAssets },
    { kind: 'exact', path: ASSET_PATH, handler: handleAsset },
    { kind: 'exact', path: ASSET_FILE_PATH, handler: handleAssetFile },
    { kind: 'exact', path: ASSETS_BATCH_PATH, handler: handleBatch },
  ]
}

/** 上面用到的扩展名工具，测试里会直接引用。 */
export { extensionOfMime }
