/**
 * 渠道配置的宿主接口（本机回环）。
 *
 * - `GET    /api/outfit/channels`      渠道列表（密钥脱敏）+ 面板要用的枚举（协议族 / 尺寸档 / 并发与重试说明）
 * - `POST   /api/outfit/channels`      新建渠道
 * - `GET    /api/outfit/channel`       单个渠道（?id=）
 * - `PATCH  /api/outfit/channel`       改渠道（不给 key 就保持原值）
 * - `DELETE /api/outfit/channel`       删渠道（内置 mock 不能删）
 * - `POST   /api/outfit/channel-test`  连通性测试（真渠道打 /models；mock 直接 ok）
 *
 * 密钥永远只从请求体进、只以脱敏值出；接口不回显原文，也不把它写进日志。
 */
import { FAMILY_CAPABILITY_DEFAULTS, MOCK_CHANNEL_ID, SIZE_OPTIONS, publicChannel } from '../domain/channel.js'
import { GenerationError, RETRYABLE_KINDS } from '../domain/generation.js'
import {
  RequestError,
  allowMethod,
  isLoopbackRequest,
  makeId,
  queryText,
  readJsonBody,
  requestUrl,
  respondError,
  sendError,
  writeJson,
} from '../http.js'
import { listRemoteModels } from '../providers/http-client.js'
import { familyOptions } from '../providers/index.js'
import { concurrencyFromEnv } from '../providers/queue.js'

/** 渠道集合。 */
export const CHANNELS_PATH = '/api/outfit/channels'
/** 单个渠道。 */
export const CHANNEL_PATH = '/api/outfit/channel'
/** 连通性测试。 */
export const CHANNEL_TEST_PATH = '/api/outfit/channel-test'

/** `/models` 里明显是生图模型的过滤规则（其余大概率是聊天 / embedding）。 */
const IMAGE_MODEL_PATTERN = /image|imagen|seedream|nanobanana|banana|dall-e|flux|sd[-_]?xl|kolors|wanx|doubao-seedream|gpt-image/i

/**
 * 造渠道路由。
 * @param {{ getChannels: () => Promise<any>, timeoutMs?: number, fetchImpl?: typeof fetch }} deps
 * @returns {Array<{ kind: 'exact', path: string, handler: (req: any, res: any) => Promise<void> }>}
 */
export function makeChannelRoutes(deps) {
  const { getChannels } = deps

  /**
   * 面板要用的「枚举与口径」，跟渠道列表一起返回，前端就不写死常量。
   * @returns {any}
   */
  function meta() {
    return {
      families: familyOptions(),
      familyDefaults: FAMILY_CAPABILITY_DEFAULTS,
      sizeOptions: SIZE_OPTIONS,
      retryKinds: RETRYABLE_KINDS,
      retryNote: `只有 ${RETRYABLE_KINDS.join(' / ')} 自动重试 1 次；auth / quota / unsupported / policy 一律不重试`,
      concurrency: concurrencyFromEnv(),
      mockChannelId: MOCK_CHANNEL_ID,
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleChannels(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    const method = req.method ?? 'GET'
    if (!allowMethod(res, method, ['GET', 'POST'])) return
    try {
      const store = await getChannels()
      if (method === 'GET') {
        writeJson(res, 200, { ok: true, channels: store.listPublicChannels(), ...meta() })
        return
      }
      const body = await readJsonBody(req)
      const channel = await store.addChannel(
        {
          name: body?.name,
          endpoint: body?.endpoint,
          key: body?.key,
          models: body?.models,
          enabled: body?.enabled,
        },
        { id: makeId('channel'), now: new Date().toISOString() },
      )
      writeJson(res, 201, { ok: true, channel })
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleChannel(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    const method = req.method ?? 'GET'
    if (!allowMethod(res, method, ['GET', 'PATCH', 'DELETE'])) return
    try {
      const store = await getChannels()
      const id = queryText(requestUrl(req), 'id')
      if (id === '') throw new RequestError('missing-field', 400, '缺少 id')
      if (method === 'GET') {
        writeJson(res, 200, { ok: true, channel: publicChannel(store.getChannel(id)) })
        return
      }
      if (method === 'DELETE') {
        await store.removeChannel(id)
        writeJson(res, 200, { ok: true, removed: id })
        return
      }
      const body = await readJsonBody(req)
      const patch = {}
      for (const field of ['name', 'endpoint', 'key', 'models', 'enabled']) {
        if (body?.[field] !== undefined) patch[field] = body[field]
      }
      if (Object.keys(patch).length === 0) throw new RequestError('empty-patch', 400, '没有要改的字段')
      const channel = await store.updateChannel(id, patch, { now: new Date().toISOString() })
      writeJson(res, 200, { ok: true, channel })
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * 连通性测试：真渠道用 `GET /models` 探一次（不花生图的额度）。
   * 探不通也返回 200 + `ok:false`，让面板能显示「哪种不通」，而不是弹一个 500。
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleChannelTest(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    if (!allowMethod(res, req.method ?? 'POST', ['POST'])) return
    try {
      const store = await getChannels()
      const id = queryText(requestUrl(req), 'id')
      if (id === '') throw new RequestError('missing-field', 400, '缺少 id')
      const channel = store.getChannel(id)
      if (channel.isMock === true) {
        writeJson(res, 200, {
          ok: true,
          kind: 'mock',
          message: '内置 mock 不联网：永远「连通」，用来跑通流程与验收。',
          models: channel.models.map((model) => model.id),
        })
        return
      }
      if (typeof channel.key !== 'string' || channel.key.trim() === '') {
        writeJson(res, 200, {
          ok: false,
          kind: 'auth',
          message: '这个渠道还没配密钥',
          suggestion: '先填 api key 再测；空 key 一定连不通。',
        })
        return
      }
      try {
        const models = await listRemoteModels(channel, { timeoutMs: deps.timeoutMs, fetchImpl: deps.fetchImpl })
        const imageModels = models.filter((modelId) => IMAGE_MODEL_PATTERN.test(modelId))
        writeJson(res, 200, {
          ok: true,
          kind: 'http',
          message: `连通：/models 回了 ${models.length} 个模型（其中 ${imageModels.length} 个看着像生图模型）`,
          models,
          imageModels,
        })
      } catch (error) {
        const generationError =
          error instanceof GenerationError
            ? error
            : new GenerationError('upstream', `测试失败：${/** @type {Error} */ (error)?.message ?? String(error)}`)
        writeJson(res, 200, {
          ok: false,
          kind: generationError.kind,
          message: generationError.message,
          suggestion: generationError.suggestion,
          detail: generationError.detail ?? null,
        })
      }
    } catch (error) {
      respondError(res, error)
    }
  }

  return [
    { kind: 'exact', path: CHANNELS_PATH, handler: handleChannels },
    { kind: 'exact', path: CHANNEL_PATH, handler: handleChannel },
    { kind: 'exact', path: CHANNEL_TEST_PATH, handler: handleChannelTest },
  ]
}
