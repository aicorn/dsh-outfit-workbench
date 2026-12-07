/**
 * 出图的宿主接口（本机回环）。
 *
 * - `POST /api/outfit/generate`           提交一次出图（立刻回排队中的任务）
 * - `GET  /api/outfit/generate?id=`       查一个任务（状态 / 尝试记录 / 产出图 URL）
 * - `GET  /api/outfit/generations`        最近的出图任务列表
 * - `GET  /api/outfit/generation-file`    读产出图（同源 URL，面板 <img> 直接用）
 *
 * 设计要点：
 * - 参考图三种来源（图库素材 id / 本地绝对路径 / data URL）在这里统一解析成字节 + data URL，
 *   适配器只认 `{ bytes, mime }`；
 * - 能力预检在**提交时**就做一次：超参考图上限这类错误不该写一条任务记录、更不该花钱；
 * - 产出图只允许 `out-<序号>.<图片扩展名>`，别的名字一律拒绝（不给目录穿越留缝）。
 */
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { MOCK_CHANNEL_ID, findModel } from '../domain/channel.js'
import { GenerationError, preflight, describeFailure, ERROR_KINDS } from '../domain/generation.js'
import { IMAGE_POLICY, decodeDataUrl, extensionOfMime, sniffImageMime } from '../domain/image.js'
import {
  RequestError,
  allowMethod,
  bodyArray,
  bodyText,
  isLoopbackRequest,
  queryText,
  readJsonBody,
  requestUrl,
  respondError,
  sendError,
  writeJson,
} from '../http.js'

/** 提交出图。 */
export const GENERATE_PATH = '/api/outfit/generate'
/** 出图任务列表。 */
export const GENERATIONS_PATH = '/api/outfit/generations'
/** 产出图文件。 */
export const GENERATION_FILE_PATH = '/api/outfit/generation-file'

/** 产出图文件名白名单（队列只写这种名字）。 */
const OUTPUT_FILE_PATTERN = /^out-\d{1,2}\.(png|jpg|jpeg|webp|gif)$/

/** 扩展名 → MIME（读产出图时用；字节仍以文件头为准）。 */
const MIME_BY_EXT = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' })

/**
 * 把请求里的参考图统一解析成 `{ bytes, mime, dataUrl, fileName }`。
 * @param {any[]} rawRefs
 * @param {{ getStore: () => Promise<any> }} deps
 * @returns {Promise<{ refs: any[], summary: any[] }>}
 */
export async function resolveRefs(rawRefs, deps) {
  const refs = []
  const summary = []
  for (const raw of rawRefs) {
    const spec = typeof raw === 'string' ? { assetId: raw } : raw
    if (spec === null || typeof spec !== 'object') {
      throw new RequestError('bad-field', 400, '参考图只认 assetId / path / dataUrl 三种写法')
    }
    if (typeof spec.assetId === 'string' && spec.assetId !== '') {
      const store = await deps.getStore()
      const asset = store.getAsset(spec.assetId)
      const fileName = asset?.files?.original
      if (typeof fileName !== 'string' || fileName === '') {
        throw new RequestError('bad-field', 400, `素材 ${spec.assetId} 没有原图文件，没法当参考图`)
      }
      const bytes = await readFile(`${store.assetDir(spec.assetId)}/${fileName}`)
      const mime = sniffImageMime(bytes)
      if (mime === null) throw new RequestError('not-an-image', 400, `素材 ${spec.assetId} 的原图不是能识别的图片`)
      const dataUrl = `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
      refs.push({ bytes, mime, dataUrl, fileName })
      summary.push({ source: 'asset', assetId: spec.assetId, label: asset.fileName ?? spec.assetId, bytes: bytes.length })
      continue
    }
    if (typeof spec.path === 'string' && spec.path !== '') {
      if (!isAbsolute(spec.path)) throw new RequestError('bad-field', 400, `参考图路径必须是绝对路径：${spec.path}`)
      const info = await stat(spec.path).catch(() => null)
      if (info === null || !info.isFile()) throw new RequestError('not-found', 404, `参考图不存在：${spec.path}`)
      if (info.size > IMAGE_POLICY.maxUploadBytes) {
        throw new RequestError('file-too-large', 413, `参考图超过 ${Math.round(IMAGE_POLICY.maxUploadBytes / (1024 * 1024))} MB 上限：${spec.path}`)
      }
      const bytes = await readFile(spec.path)
      const mime = sniffImageMime(bytes)
      if (mime === null) throw new RequestError('not-an-image', 400, `参考图不是能识别的图片（PNG / JPEG / WebP / GIF）：${spec.path}`)
      const dataUrl = `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
      refs.push({ bytes, mime, dataUrl, fileName: spec.path.split(/[\\/]/).pop() ?? 'ref.png' })
      summary.push({ source: 'path', label: spec.path, bytes: bytes.length })
      continue
    }
    if (typeof spec.dataUrl === 'string' && spec.dataUrl !== '') {
      const decoded = decodeDataUrl(spec.dataUrl, '参考图')
      if (decoded === null) throw new RequestError('bad-field', 400, '参考图 dataUrl 是空的')
      const mime = sniffImageMime(decoded.buffer)
      if (mime === null) throw new RequestError('not-an-image', 400, '参考图 dataUrl 里不是能识别的图片')
      refs.push({ bytes: decoded.buffer, mime, dataUrl: `data:${mime};base64,${decoded.buffer.toString('base64')}`, fileName: 'ref.png' })
      summary.push({ source: 'dataUrl', label: 'data URL', bytes: decoded.buffer.length })
      continue
    }
    throw new RequestError('bad-field', 400, '参考图只认 assetId / path / dataUrl 三种写法')
  }
  return { refs, summary }
}

/**
 * 给任务记录补上同源预览 URL（面板直接 <img src>）。
 * @param {any} job
 * @returns {any}
 */
export function publicJob(job) {
  if (job === null || job === undefined) return job
  return {
    ...job,
    files: (job.files ?? []).map((file) => ({
      ...file,
      url: `${GENERATION_FILE_PATH}?id=${encodeURIComponent(job.id)}&file=${encodeURIComponent(file.file)}`,
    })),
  }
}

/**
 * 造出图路由。
 * @param {{
 *   getChannels: () => Promise<any>,
 *   getStore: () => Promise<any>,
 *   getQueue: () => Promise<any>,
 * }} deps
 * @returns {Array<{ kind: 'exact', path: string, handler: (req: any, res: any) => Promise<void> }>}
 */
export function makeGenerateRoutes(deps) {
  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleGenerate(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    const method = req.method ?? 'GET'
    if (!allowMethod(res, method, ['GET', 'POST'])) return
    try {
      const channels = await deps.getChannels()
      const queue = await deps.getQueue()

      if (method === 'GET') {
        const id = queryText(requestUrl(req), 'id')
        if (id === '') throw new RequestError('missing-field', 400, '缺少 id')
        const job = await channels.readJob(id)
        writeJson(res, 200, { ok: true, job: publicJob(job) })
        return
      }

      const body = await readJsonBody(req)
      const channelId = bodyText(body, 'channelId', { required: true, max: 120 })
      const modelId = bodyText(body, 'modelId', { required: true, max: 200 })
      const prompt = bodyText(body, 'prompt', { max: 4000 })
      const channel = channels.getChannel(channelId)
      const model = findModel(channel, modelId)
      if (channel.isMock !== true && channel.enabled === false) {
        throw new RequestError('channel-disabled', 400, `渠道「${channel.name}」已被停用`)
      }
      const countRaw = body?.count === undefined ? 1 : Number(body.count)
      const count = Number.isInteger(countRaw) && countRaw >= 1 ? countRaw : 1
      const { refs, summary } = await resolveRefs(bodyArray(body, 'refs'), deps)

      // 提交时先预检一次：能力做不到、张数越界都在这里拦，不写任务记录、更不发请求。
      preflight({
        capability: model.capability,
        modelId: model.id,
        prompt,
        refs,
        mask: body?.mask ?? null,
        count,
      })

      const isMock = channel.id === MOCK_CHANNEL_ID || channel.isMock === true
      const job = await queue.submit({
        channel,
        model,
        prompt,
        refs,
        mask: body?.mask ? await resolveMask(body.mask, deps) : null,
        size: typeof body?.size === 'string' ? body.size : undefined,
        count,
        // 只有 mock 渠道允许注入失败 / 时延（验收要「auth / quota / timeout」可复现）。
        simulate: isMock && typeof body?.simulate === 'string' ? body.simulate : undefined,
        latencyMs: isMock && Number.isFinite(Number(body?.latencyMs)) ? Number(body.latencyMs) : undefined,
        refSummary: summary,
      })
      writeJson(res, 202, { ok: true, job: publicJob(job) })
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * mask 和参考图一样解析（只支持 assetId / dataUrl；mask 用本地路径的情况罕见，不做）。
   * @param {any} raw
   * @param {{ getStore: () => Promise<any> }} deps
   * @returns {Promise<any>}
   */
  async function resolveMask(raw, deps) {
    const { refs } = await resolveRefs([raw], deps)
    return refs[0] ?? null
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleGenerations(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    if (!allowMethod(res, req.method ?? 'GET', ['GET'])) return
    try {
      const channels = await deps.getChannels()
      const queue = await deps.getQueue()
      const limit = Number(queryText(requestUrl(req), 'limit') || 20)
      const jobs = await channels.listJobs({ limit: Number.isFinite(limit) && limit > 0 ? Math.min(100, limit) : 20 })
      writeJson(res, 200, {
        ok: true,
        jobs: jobs.map(publicJob),
        queue: queue.stats(),
        kinds: ERROR_KINDS,
      })
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleGenerationFile(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    if (!allowMethod(res, req.method ?? 'GET', ['GET', 'HEAD'])) return
    try {
      const channels = await deps.getChannels()
      const url = requestUrl(req)
      const id = queryText(url, 'id')
      const file = queryText(url, 'file')
      if (id === '') throw new RequestError('missing-field', 400, '缺少 id')
      if (!OUTPUT_FILE_PATTERN.test(file)) throw new RequestError('bad-field', 400, `file 只接受 out-<序号>.png|jpg|webp|gif，收到 ${file}`)
      const path = `${channels.jobDir(id)}/${file}`
      const info = await stat(path).catch(() => null)
      if (info === null) throw new RequestError('not-found', 404, `取不到产出图：${file}`)
      const bytes = await readFile(path)
      const ext = file.split('.').pop() ?? 'png'
      res.writeHead(200, {
        'content-type': sniffImageMime(bytes) ?? MIME_BY_EXT[ext] ?? 'application/octet-stream',
        'content-length': bytes.length,
        // 产出图不会再改，但同名重建时不该看到旧图：让浏览器每次校验。
        'cache-control': 'private, max-age=0, must-revalidate',
      })
      if ((req.method ?? 'GET') === 'HEAD') res.end()
      else res.end(bytes)
    } catch (error) {
      respondError(res, error)
    }
  }

  return [
    { kind: 'exact', path: GENERATE_PATH, handler: handleGenerate },
    { kind: 'exact', path: GENERATIONS_PATH, handler: handleGenerations },
    { kind: 'exact', path: GENERATION_FILE_PATH, handler: handleGenerationFile },
  ]
}

/** 给面板用的「错误分类 → 徽章 + 人话」表（避免前端各写一套）。 */
export function kindHints() {
  return ERROR_KINDS.map((kind) => ({ kind, ...describeFailure(kind) }))
}

/** 产出图扩展名（测试用）。 */
export function outputExtensionOf(mime) {
  return extensionOfMime(mime)
}
