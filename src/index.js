/**
 * 穿搭图工作室 · 宿主半（Node 侧）。
 *
 * 职责：
 * - 图库数据接口：素材导入 / 列表 / 改 / 删 / 三档文件读取（`src/routes/assets.js`）；
 * - 标签管理接口：新建 / 改名 / 合并 / 删除（`src/routes/tags.js`）；
 * - 渠道配置接口：多平台 + 多模型 + 密钥脱敏 + 连通性测试（`src/routes/channels.js`，T3）；
 * - 出图接口：提交 / 查状态 / 列表 / 同源预览（`src/routes/generate.js`，T3）；
 * - 生成记录接口：新建 / 列表 / 详情 / 重跑单段 / 整单重跑 / 取消 / 归档 / 产物图（`src/routes/runs.js`，T4）；
 * - 评审模型配置（`src/routes/settings.js`，T4）；
 * - 健康检查：面板状态条与验收都用它确认「插件真的装上了」；
 * - 把领域模型与本地存储出口透出去，供后续卡片（T5 工具、T7 工作台对接）复用。
 *
 * 图像缩放不在宿主做（零依赖，架构 §3.3）：面板生成 preview / thumb 后上传，
 * 宿主只按文件头校验、原子落盘。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { RunPipeline, createPipeline } from './pipeline/index.js'
import { GenerationQueue } from './providers/queue.js'
import { makeAssetRoutes } from './routes/assets.js'
import { makeChannelRoutes } from './routes/channels.js'
import { makeEvaluateRoutes, EVALUATE_PATH, BLIND_FILE_PATH } from './routes/evaluate.js'
import { makeGenerateRoutes } from './routes/generate.js'
import { makeRunRoutes } from './routes/runs.js'
import { makeSettingsRoutes } from './routes/settings.js'
import { makeTagRoutes } from './routes/tags.js'
import { openChannels } from './store/channels.js'
import { openStore } from './store/index.js'
import { SettingsStore, openSettings, publicReviewConfig } from './store/settings.js'
import { makeOutfitTools, registerOutfitTools } from './tools/dsh.js'

export { openStore, OutfitStore } from './store/index.js'
export { openChannels, ChannelStore, CHANNELS_FILE, GENERATIONS_DIR } from './store/channels.js'
export { openSettings, SettingsStore, SETTINGS_FILE, publicReviewConfig, mergeReviewConfig } from './store/settings.js'
export * from './domain/index.js'
export { makeAssetRoutes, GALLERY_PATH, ASSETS_PATH, ASSET_PATH, ASSET_FILE_PATH, ASSETS_BATCH_PATH } from './routes/assets.js'
export { makeTagRoutes, TAGS_PATH, TAG_PATH, TAG_MERGE_PATH } from './routes/tags.js'
export { makeChannelRoutes, CHANNELS_PATH, CHANNEL_PATH, CHANNEL_TEST_PATH } from './routes/channels.js'
export {
  makeGenerateRoutes,
  GENERATE_PATH,
  GENERATIONS_PATH,
  GENERATION_FILE_PATH,
  publicJob,
  resolveRefs,
} from './routes/generate.js'
export {
  makeRunRoutes,
  RUNS_PATH,
  RUN_PATH,
  RUN_ACTION_PATH,
  RUN_FILE_PATH,
  RUN_ACTIONS,
  publicRunDetail,
  summarizeRun,
} from './routes/runs.js'
export { makeSettingsRoutes, REVIEW_MODEL_PATH, REVIEW_MODEL_TEST_PATH, EVALUATE_CONFIG_PATH } from './routes/settings.js'
export {
  makeEvaluateRoutes,
  EVALUATE_PATH,
  BLIND_FILE_PATH,
  EVALUATE_ACTIONS,
  publicExperiment,
} from './routes/evaluate.js'
export {
  RunPipeline,
  createPipeline,
  GARMENT_ORDER,
  STAGE_LABELS,
  SLOT_LABELS,
  REWORK_LIMIT,
  RUNS_DIR,
  stepKeyOf,
  describeGarment,
} from './pipeline/index.js'
export { loadPromptSet, promptVersionOf, parsePromptTemplate, renderTemplate } from './pipeline/prompts.js'
export { ModelSheetCache, modelsheetKey, openModelSheetCache, MODELSHEET_FILE } from './pipeline/modelsheet.js'
export { requestReview, judgeReview, parseReviewJson, unavailableReview, REVIEW_THRESHOLDS } from './pipeline/review.js'
export { GenerationQueue, concurrencyFromEnv } from './providers/queue.js'
export { ADAPTERS, adapterFor, familyOptions, generateWithAdapter } from './providers/index.js'
export { createOutfitTools, toHostTool, TOOL_NAMES, DEFAULT_ASPECT, DEFAULT_COUNT, pickChannelAndModel, checkCapability } from './tools/index.js'
export { makeOutfitTools, registerOutfitTools, HOST_TOOLS_PACKAGE } from './tools/dsh.js'
export { resolveSlots, buildQuestion, tokenize, slotText, SLOT_TEXT, AUTO_SLOTS, OPTIONAL_SLOTS } from './tools/resolve.js'

/** 插件名（cordis.patch.yml 里的 id 与 package.json 的 name 之外，宿主日志用这个）。 */
export const name = 'outfit-studio'

/** 本包版本：与 package.json 的 version 一致。 */
export const VERSION = '0.5.7'

/** 健康检查路径。 */
export const HEALTH_PATH = '/api/outfit/health'

/** 默认数据目录：用户目录下的稳定位置（`OUTFIT_DATA_DIR` 可覆盖，测试与多场景用）。
 *
 * 为什么不放包内：插件装进 profile 后位于 `node_modules/dsh-outfit-studio/`，
 * 升级 / 重装会把整目录换掉——素材会跟着一起消失。数据必须落在包外。
 */
export const DEFAULT_DATA_DIR = process.env.OUTFIT_DATA_DIR ?? join(homedir(), '.dsh', 'outfit-studio', 'data')

/** 没有 webServer 就不注册路由（插件挂起，不报 broken）。 */
export const inject = ['webServer']

/**
 * 只允许本机回环访问（本插件所有数据都只属于这台机器）。
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isLoopbackRequest(req) {
  const address = req?.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  const payload = `${JSON.stringify(body)}\n`
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/**
 * `GET /api/outfit/health`。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
export function healthHandler(req, res) {
  if (!isLoopbackRequest(req)) {
    sendJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
    return
  }
  const method = req.method ?? 'GET'
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'GET, HEAD' })
    res.end(JSON.stringify({ ok: false, error: 'method-not-allowed' }))
    return
  }
  sendJson(res, 200, { ok: true, name, version: VERSION })
}

/**
 * 打开一次、之后复用；每次使用前跟磁盘对齐（`refresh()`），
 * 别的进程（命令行脚本 / 验收脚本）写过索引也能看到，不会拿旧内存盖掉别人的记录。
 *
 * 注意：这里必须复用**同一个实例**——流水线握着它做累加记账，换对象会丢状态。
 * @param {{ dir?: string }} [options]
 * @returns {() => Promise<any>}
 */
export function createStoreProvider(options = {}) {
  const dir = options.dir ?? DEFAULT_DATA_DIR
  /** @type {Promise<any>|null} */
  let cached = null
  return async function getStore() {
    if (cached === null) cached = openStore({ dir })
    const store = await cached
    await store.refresh()
    return store
  }
}

/**
 * 本插件注册的全部路由（apply 与测试共用一份，避免两处漂移）。
 * @param {{
 *   getStore: () => Promise<any>,
 *   getChannels: () => Promise<any>,
 *   getQueue: () => Promise<any>,
 * }} deps
 */
export function createRoutes(deps) {
  return [
    { kind: 'exact', path: HEALTH_PATH, handler: healthHandler },
    ...makeAssetRoutes(deps),
    ...makeTagRoutes(deps),
    ...makeChannelRoutes(deps),
    ...makeGenerateRoutes(deps),
    ...makeRunRoutes(deps),
    ...makeEvaluateRoutes(deps),
    ...makeSettingsRoutes(deps),
  ]
}

/**
 * 渠道库只开一次（`channels.json` 里有内存态与写队列，反复 open 会丢状态）。
 * @param {{ dir?: string }} [options]
 * @returns {() => Promise<any>}
 */
export function createChannelProvider(options = {}) {
  const dir = options.dir ?? DEFAULT_DATA_DIR
  /** @type {Promise<any>|null} */
  let cached = null
  return async function getChannels() {
    if (cached === null) cached = openChannels({ dir })
    return cached
  }
}

/**
 * 出图队列也只开一次（它持有并发窗口与等待者表）。
 * @param {{ getChannels: () => Promise<any>, concurrency?: number, timeoutMs?: number, fetchImpl?: typeof fetch }} deps
 * @returns {() => Promise<any>}
 */
export function createQueueProvider(deps) {
  /** @type {Promise<any>|null} */
  let cached = null
  return async function getQueue() {
    if (cached === null) {
      cached = deps.getChannels().then(
        (store) =>
          new GenerationQueue({
            store,
            concurrency: deps.concurrency,
            timeoutMs: deps.timeoutMs,
            fetchImpl: deps.fetchImpl,
          }),
      )
    }
    return cached
  }
}

/**
 * 设置库也只开一次（它持有写队列）。
 * @param {{ dir?: string }} [options]
 * @returns {() => Promise<any>}
 */
export function createSettingsProvider(options = {}) {
  const dir = options.dir ?? DEFAULT_DATA_DIR
  /** @type {Promise<any>|null} */
  let cached = null
  return async function getSettings() {
    if (cached === null) cached = openSettings({ dir })
    return cached
  }
}

/**
 * 流水线也只开一次（它持有「正在跑哪几条」与取消标记）。
 * @param {{ getStore: () => Promise<any>, getChannels: () => Promise<any>, getSettings: () => Promise<any>, getQueue: () => Promise<any>, dataDir?: string, promptsDir?: string, fetchImpl?: typeof fetch }} deps
 * @returns {() => Promise<any>}
 */
export function createPipelineProvider(deps) {
  /** @type {Promise<RunPipeline>|null} */
  let cached = null
  return async function getPipeline() {
    if (cached === null) {
      cached = (async () => {
        const [store, channels, settings, queue] = await Promise.all([
          deps.getStore(),
          deps.getChannels(),
          deps.getSettings(),
          deps.getQueue(),
        ])
        return createPipeline({
          store,
          channels,
          settings,
          queue,
          dataDir: deps.dataDir,
          promptsDir: deps.promptsDir,
          fetchImpl: deps.fetchImpl,
        })
      })()
    }
    return cached
  }
}

/**
 * 插件体：注册数据路由 + agent 工具，随插件卸载自动摘掉。
 *
 * 工具注册（T5）：`@deepseek-ai/dsh-tools` 由宿主提供，仓库不装依赖，所以走动态 import；
 * 加载不到就只记一条日志——面板与 `/api/outfit/*` 照常能用，不会因为工具没注册而整插件挂掉。
 * `config.defineTool` 只给测试用（注入假 defineTool，见 `test/plugin.test.js`）。
 *
 * @param {any} ctx cordis 上下文
 * @param {{ defineTool?: (definition: any) => any }} [config]
 */
export function apply(ctx, config = {}) {
  const dataDir = DEFAULT_DATA_DIR
  const getStore = createStoreProvider({ dir: dataDir })
  const getChannels = createChannelProvider({ dir: dataDir })
  const getSettings = createSettingsProvider({ dir: dataDir })
  const getQueue = createQueueProvider({ getChannels })
  const getPipeline = createPipelineProvider({ getStore, getChannels, getSettings, getQueue, dataDir })
  const routes = createRoutes({ getStore, getChannels, getQueue, getSettings, getPipeline })
  ctx.effect(
    () => {
      const disposers = routes.map((route) => ctx.webServer.register(route))
      return () => {
        for (const dispose of disposers) dispose?.()
      }
    },
    'outfit-studio: data routes',
  )

  const toolDeps = { getStore, getPipeline, getChannels, dataDir }
  const warn = (message) => ctx?.logger?.warn?.(message)
  if (typeof config?.defineTool === 'function') {
    // 测试注入：同步注册，方便断言「六个工具都挂上了」。
    for (const tool of makeOutfitTools(config.defineTool, toolDeps)) ctx.tools.register(tool)
    return
  }
  void registerOutfitTools(ctx, toolDeps, { warn }).catch((error) => {
    warn(`穿搭 agent 工具注册失败：${String(error?.message ?? error)}`)
  })
}






