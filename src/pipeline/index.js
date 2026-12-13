/**
 * 流水线编排（T4）：把一次出图变成「生成记录（Run）」——P1 模特底图 → P2 逐件换装 → P3 场景 → P4 评审。
 *
 * 三件事只在这里做，别处不许重写：
 * 1. **顺序**：固定 P1 → P2（外套→上装→下装→鞋→帽→袜→包→配饰）→ P3 → P4（架构 §4.2）；
 * 2. **记账**：每段一条 StageRun，每次真实调用一条 Attempt；命中缓存记 `cacheHit=true`、调用 0 次；
 * 3. **可控**：只重跑某一段（后面各段自动重算）、取消（不再发新调用）、预算上限（`1 + 件数 + 1 + 2`）。
 *
 * 调用本身复用 T3 的 `GenerationQueue`（重试 1 次、六类错误分类、mock 注入），
 * 这样「额度不足」不会被流水线当成「超时」再试一次。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MOCK_CHANNEL_ID, findModel } from '../domain/channel.js'
import { OutfitError, assertOutfit } from '../domain/errors.js'
import { ERROR_KINDS, GenerationError, describeFailure } from '../domain/generation.js'
import { extensionOfMime, sniffImageMime } from '../domain/image.js'
import { ASPECTS } from '../domain/recipe.js'
import { patchRunRecord, transitionRun } from '../domain/run.js'
import { DEFECT_TYPES, DEFECT_TYPE_IDS, FINDING_STAGES, STAGE_RUBRIC, SCORE_SCALE, artifactIdOf, assertScore, normalizeFinding } from '../domain/rubric.js'
import {
  batchAssetOf,
  batchFingerprint,
  ensureFlowVersion,
  flowSnapshotOf,
  sha256Hex,
} from '../domain/flow.js'
import { GARMENT_SLOTS, PRODUCT_SLOTS } from '../domain/slots.js'
import { writeBinaryAtomic } from '../store/atomic.js'
import { BudgetPool, RequestBudget } from '../providers/queue.js'
import { loadPromptSet, promptVersionOf, renderTemplate, stagePromptVersion } from './prompts.js'
import { modelsheetKey, openModelSheetCache } from './modelsheet.js'
import { judgeReview, requestReview, unavailableReview, REVIEW_THRESHOLDS } from './review.js'

/** P2 的换装顺序（架构 §4.2；写死在代码里 = 业务约定，不是可调项）。 */
export const GARMENT_ORDER = Object.freeze([
  'product.outer',
  'product.top',
  'product.bottom',
  'product.shoes',
  'product.hat',
  'product.socks',
  'product.bag',
  'product.accessory',
])

/** 段的中文名（面板与错误文案共用）。 */
export const STAGE_LABELS = Object.freeze({
  P1: '模特底图',
  P2: '换装',
  P3: '场景',
  P4: '评审',
})

/** 槽位的中文名（P2 文案用）。 */
export const SLOT_LABELS = Object.freeze({
  'product.outer': '外套',
  'product.top': '上装',
  'product.bottom': '下装',
  'product.shoes': '鞋',
  'product.hat': '帽',
  'product.socks': '袜',
  'product.bag': '包',
  'product.accessory': '配饰',
})

/** 返工上限（流水线 §4：QA 判 fail 最多返工 2 次）。 */
export const REWORK_LIMIT = 2

/** 评审失败时自动重试次数（只重试「拿不到 JSON」这种上游问题）。 */
export const REVIEW_ATTEMPTS = 2

/** 候选张数上限（评审只看第一张，其余作为备选，T6 再做逐张评审）。 */
export const MAX_CANDIDATES = 4

/** 默认模板目录（仓库根 / 安装包内的 `prompts/`）。 */
export const DEFAULT_PROMPTS_DIR = fileURLToPath(new URL('../../prompts', import.meta.url))

/** 生成记录的产物目录名（相对数据目录）。 */
export const RUNS_DIR = 'runs'

/** 一段产物的文件名白名单（防目录穿越）。 */
const RUN_FILE_PATTERN = /^[a-z0-9][a-z0-9-]{0,40}\.(png|jpg|jpeg|webp|gif)$/

/**
 * 取消信号：不是「失败」，上层要能分开处理（取消不写错误、不重试）。
 */
class CanceledError extends Error {
  constructor() {
    super('已取消')
    this.name = 'CanceledError'
  }
}

/**
 * 流水线编排器。
 */
export class RunPipeline {
  /**
   * @param {{
   *   store: any,
   *   channels: any,
   *   settings: any,
   *   queue: any,
   *   dataDir?: string,
   *   promptsDir?: string,
   *   fetchImpl?: typeof fetch,
   *   now?: () => string,
   *   newId?: (prefix: string) => string,
   * }} input
   */
  constructor(input) {
    assertOutfit(input?.store !== undefined, 'invalid-pipeline', '流水线需要 store')
    this.store = input.store
    this.channels = input.channels
    this.settings = input.settings
    this.queue = input.queue
    this.dataDir = input.dataDir ?? input.store.dataDir
    this.promptsDir = input.promptsDir ?? DEFAULT_PROMPTS_DIR
    this.fetchImpl = input.fetchImpl
    this.now = input.now ?? (() => new Date().toISOString())
    this.newId = input.newId ?? ((prefix) => `${prefix}-${randomUUID()}`)

    /** @type {Promise<Record<string, any>>|null} */
    this.promptSet = null
    /** @type {Promise<any>|null} */
    this.cache = null
    /** 正在跑的记录（runId → promise），用于「取消后等它收尾」。 */
    this.active = new Map()
    /** 已请求取消的记录。 */
    this.cancels = new Set()
    /** mock 专用：注入失败 / 时延（只活在内存里，重启即失效）。 */
    this.mockOptions = new Map()
    /** 每条记录的评审请求预算池（生图预算另在每次执行里建）。 */
    this.reviewPools = new Map()
  }

  // ─── 模板与缓存 ─────────────────────────────────────────────────────────

  /** 模板只读一次；改 md 后调用 `reloadPrompts()`。 */
  async prompts() {
    if (this.promptSet === null) this.promptSet = loadPromptSet(this.promptsDir)
    return this.promptSet
  }

  /** 丢掉模板缓存（测试与「改完模板立刻重跑」用）。 */
  reloadPrompts() {
    this.promptSet = null
  }

  /** 模特底图缓存库（惰性打开）。 */
  async modelSheet() {
    if (this.cache === null) this.cache = openModelSheetCache({ dir: this.dataDir })
    return this.cache
  }

  /**
   * 某条记录绑定的流程快照（老记录没有 → null）。
   * @param {any} run
   * @returns {any|null}
   */
  #flowSnapshotOf(run) {
    if (typeof run?.flowVersionId !== 'string' || run.flowVersionId === '') return null
    try {
      return this.store.getFlowVersion(run.flowVersionId)?.snapshot ?? null
    } catch {
      return null
    }
  }

  /**
   * 这条记录该用的提示词：**优先取流程快照里的正文**。
   *
   * 为什么不能直接读 `prompts/*.md`：快照的意义就是「半年后原样重跑」——
   * 有人改了模板文件，历史版本重跑必须还用当时那份正文，否则「可比性」是假的。
   *
   * @param {any} run
   * @returns {Promise<Record<string, { model: string, version: string, body: string }>>}
   */
  async #promptsForRun(run) {
    const snapshot = this.#flowSnapshotOf(run)
    if (snapshot !== null && snapshot.prompts !== undefined) {
      /** @type {Record<string, any>} */
      const out = {}
      for (const stage of ['P1', 'P2', 'P3', 'P4']) {
        const item = snapshot.prompts[stage] ?? {}
        out[stage] = { model: stage, version: String(item.version ?? '?'), body: String(item.body ?? '') }
      }
      return out
    }
    return this.prompts()
  }

  // ─── 建记录 ─────────────────────────────────────────────────────────────

  /**
   * 建一条生成记录（不执行）。
   *
   * @param {{
   *   title?: string,
   *   slots: Record<string, string>,
   *   channelId: string,
   *   modelId: string,
   *   aspect?: string,
   *   count?: number,
   *   styleHint?: string,
   * }} input
   * @returns {Promise<{ run: any, recipe: any, steps: any[] }>}
   */
  async createRun(input) {
    await this.store.refresh?.()
    const forcedFlow = typeof input?.flowVersionId === 'string' && input.flowVersionId !== ''
      ? this.store.getFlowVersion(input.flowVersionId)
      : null
    const inputSlots = input?.slots
    assertOutfit(inputSlots !== null && typeof inputSlots === 'object' && !Array.isArray(inputSlots), 'invalid-run', 'slots 必须给「槽位 → 素材 id」的对象', { field: 'slots' })
    const slots = inputSlots

    const channel = forcedFlow === null
      ? this.channels.getChannel(input?.channelId)
      : this.channels.getChannel(forcedFlow.snapshot.model.channelId)
    const model = forcedFlow === null
      ? findModel(channel, input?.modelId)
      : findModel(channel, forcedFlow.snapshot.model.id)
    if (channel.isMock !== true && channel.enabled === false) {
      throw new OutfitError('channel-disabled', `渠道「${channel.name}」已被停用`, { channelId: channel.id })
    }

    // 素材必须真实存在且没被归档：拿一张不存在的图去跑，只会白烧一次额度。
    const resolvedSlots = {}
    for (const [slot, assetId] of Object.entries(slots)) {
      if (typeof assetId !== 'string' || assetId === '') continue
      const asset = this.store.getAsset(assetId)
      if (asset.archived === true) {
        throw new OutfitError('asset-archived', `素材「${asset.fileName ?? assetId}」已归档，不能拿来新建生成记录`, { assetId })
      }
      if (asset.slot !== slot) {
        throw new OutfitError('slot-mismatch', `素材「${asset.fileName ?? assetId}」的槽位是 ${asset.slot}，不能放进 ${slot}`, { assetId, slot, actual: asset.slot })
      }
      resolvedSlots[slot] = assetId
    }

    const missing = []
    if (resolvedSlots['person.face'] === undefined) missing.push('正脸（person.face）')
    if (resolvedSlots['person.pose'] === undefined) missing.push('姿势（person.pose）')
    if (resolvedSlots['product.top'] === undefined && resolvedSlots['product.bottom'] === undefined) {
      missing.push('至少一件商品（上装或下装）')
    }
    assertOutfit(missing.length === 0, 'invalid-run', `还不能开始：缺 ${missing.join('、')}`, { missing })

    const aspect = forcedFlow === null ? (input?.aspect ?? '3:4') : forcedFlow.snapshot.params.aspect
    assertOutfit(ASPECTS.includes(aspect), 'invalid-run', `aspect 只接受 ${ASPECTS.join(' / ')}，收到 ${aspect}`, { field: 'aspect', value: aspect })
    const count = forcedFlow === null ? (input?.count ?? 1) : forcedFlow.snapshot.params.count
    assertOutfit(Number.isInteger(count) && count >= 1 && count <= MAX_CANDIDATES, 'invalid-run', `候选张数必须是 1–${MAX_CANDIDATES} 的整数，收到 ${input?.count}`, { field: 'count' })

    const hasForcedBatch = typeof input?.batchId === 'string' && input.batchId !== ''
    // 原样重跑（旧版本 + 旧批次）不需要读当前 prompts/：连模板文件被改坏也不影响历史重跑。
    const prompts = forcedFlow === null || !hasForcedBatch ? await this.prompts() : {}
    // **先核素材、再写配方**：历史批次里的原图被换过 / 归档 / 缺失时要立刻拒绝，
    // 不能在库里留下一条没人用的孤儿配方（复审第 10 轮抓到的残留）。
    const forcedBatch = forcedFlow !== null && hasForcedBatch ? this.store.getBatch(input.batchId) : null
    if (forcedBatch !== null) await this.#verifyBatchAssets(forcedBatch)
    // 只给流程版本（不指定历史批次）时，也要在建任何东西之前确认所选原图能读。
    if (forcedFlow !== null && forcedBatch === null) await this.#verifySelectedAssets(resolvedSlots)
    const recipe = await this.store.addRecipe({
      id: this.newId('recipe'),
      slots: resolvedSlots,
      styleHint: forcedFlow === null ? (typeof input?.styleHint === 'string' ? input.styleHint : '') : forcedFlow.snapshot.params.styleHint,
      aspect,
      count,
      stages: ['P1', 'P2', 'P3', 'P4'],
      providerId: channel.id,
      model: model.id,
      promptVersion: forcedFlow === null
        ? promptVersionOf(prompts)
        : ['P1', 'P2', 'P3', 'P4'].map((stage) => forcedFlow.snapshot.prompts?.[stage]?.version ?? '?').join('+'),
      createdAt: this.now(),
    })

    // 流程版本 + 素材批次：指定了旧版本就沿用它（并核对素材没被换过 / 归档）。
    let flowVersion
    let batch
    if (forcedFlow === null) {
      ({ flowVersion, batch } = await this.#snapshotOf({ channel, model, prompts, recipe, resolvedSlots }))
    } else {
      flowVersion = forcedFlow
      batch = forcedBatch ?? (await this.#snapshotOf({ channel, model, prompts, recipe, resolvedSlots })).batch
    }

    const run = await this.store.addRun({
      id: this.newId('run'),
      title: typeof input?.title === 'string' && input.title.trim() !== '' ? input.title.trim() : defaultTitle(resolvedSlots),
      recipeId: recipe.id,
      status: 'queued',
      stage: 'P1',
      createdAt: this.now(),
      costNote: '还没开始',
      flowVersionId: flowVersion.id,
      batchId: batch.id,
      assets: batch.assets,
    })
    return { run, recipe, steps: this.stepsFor(recipe), flowVersion, batch }
  }

  /**
   * 只指定流程版本（不带历史批次）时的素材前置校验：写配方 / 建批次 / 建 Run **之前**确认原图能读。
   *
   * 为什么不能等 `#snapshotOf`：那里读不到文件会退化成「元信息指纹」继续建单，
   * 于是「原图被移走」这种情况会悄悄生成一条 queued 记录（复审第 11 轮抓到的差异）。
   * @param {Record<string, string>} resolvedSlots
   * @returns {Promise<void>}
   */
  async #verifySelectedAssets(resolvedSlots) {
    for (const [slot, assetId] of Object.entries(resolvedSlots)) {
      const asset = this.store.getAsset(assetId)
      if (asset.archived === true) {
        throw new OutfitError('asset-archived', `素材「${asset.fileName ?? assetId}」已归档，不能拿来建记录`, { assetId, slot })
      }
      const fileName = asset.files?.original
      if (typeof fileName !== 'string' || fileName === '') {
        throw new OutfitError('asset-missing', `素材「${asset.fileName ?? assetId}」没有原图文件`, { assetId, slot })
      }
      const bytes = await readFile(join(this.store.assetDir(assetId), fileName)).catch(() => null)
      if (bytes === null) {
        throw new OutfitError(
          'asset-missing',
          `素材「${asset.fileName ?? assetId}」的原图读不到（可能被移走或删了），先恢复它再重跑`,
          { assetId, slot },
        )
      }
    }
  }

  /**
   * 旧版本重跑前核对素材：归档了或内容变了就拒绝（不静默换图）。
   * @param {any} batch
   * @returns {Promise<void>}
   */
  async #verifyBatchAssets(batch) {
    for (const entry of batch?.assets ?? []) {
      const asset = this.store.getAsset(entry.assetId)
      if (asset.archived === true) {
        throw new OutfitError('asset-archived', `这个流程版本需要「${entry.fileName || entry.assetId}」，但它已归档；先恢复素材再重跑`, { assetId: entry.assetId, slot: entry.slot })
      }
      const fileName = asset.files?.original
      const bytes = typeof fileName === 'string' && fileName !== ''
        ? await readFile(join(this.store.assetDir(entry.assetId), fileName)).catch(() => null)
        : null
      if (bytes === null) {
        throw new OutfitError('asset-missing', `这个流程版本需要「${entry.fileName || entry.assetId}」，但原图读不到`, { assetId: entry.assetId, slot: entry.slot })
      }
      const actual = sha256Hex(bytes)
      if (actual !== entry.sha256) {
        throw new OutfitError(
          'asset-mismatch',
          `「${entry.fileName || entry.assetId}」内容变了（期望 sha256 ${entry.sha256.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）；为了可比性不换图重跑`,
          { assetId: entry.assetId, slot: entry.slot, expected: entry.sha256, actual },
        )
      }
    }
  }

  /**
   * 建单时把流程与素材各拍一次快照（本任务 F5 / F7）：
   * - 流程快照 = 模型 / 参数 / 四段提示词正文 / 换装顺序 / 评审规则 / 返工策略（**不含素材**）；
   * - 素材批次 = 每槽 assetId + 文件名 + 内容 sha256 + 标签 + 属性（**不含流程**）。
   *
   * 这样「换 100 件商品」只会多出批次，不会多出流程版本——否则「流程变好没有」永远算不清。
   *
   * @param {{ channel: any, model: any, prompts: Record<string, any>, recipe: any, resolvedSlots: Record<string, string> }} input
   * @returns {Promise<{ flowVersion: any, batch: any }>}
   */
  async #snapshotOf(input) {
    const reviewConfig = this.settings.getReview()
    const evaluate = typeof this.settings.getEvaluate === 'function'
      ? this.settings.getEvaluate()
      : { reworkMode: 'manual', reviewBudgetPerRun: 20 }
    const snapshot = flowSnapshotOf({
      channelId: input.channel.id,
      model: input.model,
      params: { aspect: input.recipe.aspect, count: input.recipe.count, styleHint: input.recipe.styleHint },
      prompts: input.prompts,
      // 顺序是**流程**的属性，与这一单选了哪几件无关；否则多加一件商品就会「变成新流程」，
      // 「同一流程跨 100 件商品」就统计不出来了（本任务 F5 的硬约束）。
      garmentOrder: [...GARMENT_ORDER],
      review: { model: reviewConfig.model, template: input.prompts?.P4?.body ?? '', thresholds: { ...REVIEW_THRESHOLDS } },
      rework: { mode: evaluate.reworkMode, limit: REWORK_LIMIT, bypassCacheOnReject: true },
    })
    const flowVersion = await ensureFlowVersion(this.store, snapshot, { at: this.now(), source: 'auto' })

    const assets = []
    for (const [slot, assetId] of Object.entries(input.resolvedSlots)) {
      const asset = this.store.getAsset(assetId)
      const fileName = asset.files?.original
      const bytes = typeof fileName === 'string' && fileName !== ''
        ? await readFile(join(this.store.assetDir(assetId), fileName)).catch(() => null)
        : null
      assets.push(batchAssetOf({
        slot,
        assetId,
        fileName: asset.fileName ?? fileName ?? assetId,
        // 读不到原图时退化成元信息指纹：不阻断建单，但同一张图仍得到同一个批次指纹。
        sha256: bytes === null ? sha256Hex(`${assetId}:${asset.createdAt ?? ''}`) : sha256Hex(bytes),
        tags: asset.tags ?? [],
        attrs: { slot: asset.slot, width: asset.width ?? null, height: asset.height ?? null },
      }))
    }
    const fingerprint = batchFingerprint(assets)
    const existing = this.store.findBatchByFingerprint?.(fingerprint) ?? null
    const batch = existing !== null
      ? existing
      : await this.store.addBatch({ id: `batch-${fingerprint.slice(0, 10)}`, fingerprint, assets, createdAt: this.now() })
    return { flowVersion, batch }
  }

  /**
   * 把所有还停在 running 的段收口成失败（取消 / 收尾）。
   * @param {string} runId
   * @param {string} message
   * @returns {Promise<void>}
   */
  async #closeRunningStages(runId, message) {
    for (const stageRun of this.store.listStageRuns(runId)) {
      if (stageRun.status !== 'running') continue
      await this.store
        .transitionStageRun(stageRun.id, 'failed', { at: this.now(), error: { kind: 'canceled', message } })
        .catch(() => {})
    }
  }

  /**
   * 一次记录要走的步骤（含 P2 每件一轮）。取消 / 重跑顺序都靠它，只有一份。
   * @param {any} recipe
   * @param {string[]} [order] 换装顺序（默认取全局 GARMENT_ORDER；旧流程版本按自己快照的顺序）
   * @returns {Array<{ key: string, kind: string, slot: string|null, label: string }>}
   */
  stepsFor(recipe, order = GARMENT_ORDER) {
    const steps = [{ key: 'P1', kind: 'P1', slot: null, label: `P1 ${STAGE_LABELS.P1}` }]
    for (const slot of order) {
      if (recipe.slots[slot] === undefined) continue
      const ordinal = steps.filter((step) => step.kind === 'P2').length + 1
      steps.push({ key: `P2:${slot}`, kind: 'P2', slot, label: `P2 第 ${ordinal} 件 · ${SLOT_LABELS[slot] ?? slot}` })
    }
    steps.push({ key: 'P3', kind: 'P3', slot: null, label: `P3 ${STAGE_LABELS.P3}` })
    steps.push({ key: 'P4', kind: 'P4', slot: null, label: `P4 ${STAGE_LABELS.P4}` })
    return steps
  }

  // ─── 执行 ───────────────────────────────────────────────────────────────

  /**
   * 开始跑一条记录（后台跑，立刻返回；测试用 `whenSettled` 等它）。
   * @param {string} runId
   * @param {{ simulate?: string, latencyMs?: number }} [options] 只有 mock 渠道认这两个
   * @returns {Promise<any>} 刚刚进入 running 的记录
   */
  async start(runId, options = {}) {
    await this.store.refresh?.()
    const run = this.store.getRun(runId)
    if (run.status === 'running') throw new OutfitError('run-busy', '这条生成记录正在跑，等它结束或先取消', { runId })
    if (run.status === 'succeeded') throw new OutfitError('run-finished', '已经成功的记录不能再跑；要换参数请整单重跑（会新建一条）', { runId })
    if (run.status === 'canceled') throw new OutfitError('run-canceled', '已取消的记录不能继续；请整单重跑', { runId })

    if (options.simulate !== undefined || options.latencyMs !== undefined) {
      this.mockOptions.set(runId, { simulate: options.simulate, latencyMs: options.latencyMs })
    }
    this.cancels.delete(runId)

    const running = await this.store.transitionRun(runId, 'running', { stage: 'P1', at: this.now() })

    const promise = this.#executeSafely(runId)
    this.active.set(runId, promise)
    void promise
    return running
  }

  /**
   * 等某条记录结束（跑完 / 失败 / 取消）。
   * @param {string} runId
   * @returns {Promise<any>}
   */
  async whenSettled(runId) {
    const promise = this.active.get(runId)
    if (promise !== undefined) await promise.catch(() => {})
    return this.store.getRun(runId)
  }

  /**
   * 只重跑某一段：这一段及其后面各段全部重算，前面的复用（架构 §5.3）。
   * @param {string} runId
   * @param {{ stage: string, slot?: string }} target
   * @param {{ bypassCache?: boolean }} [options] `bypassCache` 只给「P1 被判重做」用
   * @returns {Promise<any>}
   */
  async rerunStage(runId, target, options = {}) {
    await this.store.refresh?.()
    const run = this.store.getRun(runId)
    if (run.status === 'running') throw new OutfitError('run-busy', '这条记录正在跑，等它结束或先取消', { runId })
    const recipe = this.store.getRecipe(run.recipeId)
    const step = this.#resolveStep(recipe, target)

    // 前面必须真有产物，否则「复用」是空话。
    const latest = this.#latestOutputs(runId)
    const steps = this.stepsFor(recipe)
    const index = steps.findIndex((item) => item.key === step.key)
    if (index > 0) {
      const previous = steps[index - 1]
      const output = latest.get(previous.key)
      if (output === undefined || output.path === null) {
        throw new OutfitError('stage-not-ready', `「${previous.label}」还没有产物，不能从「${step.label}」重跑`, { runId, step: previous.key })
      }
    }

    this.cancels.delete(runId)
    if (run.status !== 'running') await this.store.transitionRun(runId, 'running', { stage: step.kind, at: this.now() })
    const promise = this.#executeSafely(runId, { fromStepKey: step.key, bypassCache: options.bypassCache === true })
    this.active.set(runId, promise)
    void promise
    return { step, runId }
  }

  /**
   * 整单重跑：新建一条记录（配方快照复制），历史记录不动。
   * @param {string} runId
   * @returns {Promise<{ run: any, recipe: any }>}
   */
  async rerunRun(runId) {
    await this.store.refresh?.()
    const source = this.store.getRun(runId)
    const recipe = this.store.getRecipe(source.recipeId)
    const response = await this.createRun({
      title: `${source.title}（重跑）`,
      slots: { ...recipe.slots },
      channelId: recipe.providerId,
      modelId: recipe.model,
      aspect: recipe.aspect,
      count: recipe.count,
      styleHint: recipe.styleHint,
    })
    return response
  }

  /**
   * 取消：立刻把状态改成 canceled，并让执行循环在下一个检查点停下（不再发新调用）。
   * @param {string} runId
   * @returns {Promise<any>}
   */
  async cancel(runId) {
    await this.store.refresh?.()
    const run = this.store.getRun(runId)
    if (run.status === 'succeeded' || run.status === 'canceled') {
      throw new OutfitError('run-finished', `这条记录已经是「${run.status === 'succeeded' ? '成功' : '已取消'}」，不用取消`, { runId, status: run.status })
    }
    this.cancels.add(runId)
    const next = await this.store.transitionRun(runId, 'canceled', { at: this.now() })
    // 正在跑的那段标成失败（原因写「已取消」），已产出的段保持原样可查。
    for (const stageRun of this.store.listStageRuns(runId)) {
      if (stageRun.status === 'running') {
        await this.store.transitionStageRun(stageRun.id, 'failed', {
          at: this.now(),
          error: { kind: 'canceled', message: '已取消：在途请求的结果被丢弃' },
        })
      }
    }
    return next
  }

  /**
   * 归档结果到图库（生成 → 素材，槽位 `output`，带 provenance）。
   * @param {string} runId
   * @returns {Promise<{ run: any, assetIds: string[] }>}
   */
  async archive(runId) {
    await this.store.refresh?.()
    const run = this.store.getRun(runId)
    if (run.status !== 'succeeded') throw new OutfitError('run-not-succeeded', '只有成功的记录才能归档结果', { runId, status: run.status })
    const recipe = this.store.getRecipe(run.recipeId)
    if (run.outputs.length === 0) throw new OutfitError('run-no-output', '这条记录没有可归档的产出图', { runId })

    /** @type {string[]} */
    const assetIds = []
    for (const [index, relPath] of run.outputs.entries()) {
      const bytes = await this.#readOutput(relPath)
      const mime = sniffImageMime(bytes)
      if (mime === null) continue
      const ext = extensionOfMime(mime)
      const assetId = this.newId('asset')
      await this.store.addAsset({
        id: assetId,
        slot: 'output',
        tags: [],
        files: { original: `original.${ext}`, preview: `preview.${ext}`, thumb: `thumb.${ext}` },
        width: null,
        height: null,
        fileName: `${run.title}-${index + 1}.${ext}`,
        meta: {
          note: `来自生成记录「${run.title}」的第 ${index + 1} 张`,
          provenance: {
            runId: run.id,
            recipeId: run.recipeId,
            stage: 'P3',
            providerId: recipe.providerId,
            model: recipe.model,
            promptVersion: recipe.promptVersion,
            slots: { ...recipe.slots },
            createdAt: this.now(),
          },
        },
        source: 'generated',
        createdAt: this.now(),
      })
      // 三档文件用同一份字节：面板缩略图能显示，宿主不在这里做缩放（零依赖，架构 §3.3）。
      for (const key of ['original', 'preview', 'thumb']) {
        await this.store.putAssetFile(assetId, `${key}.${ext}`, bytes)
      }
      assetIds.push(assetId)
    }
    const patched = await this.store.patchRun(runId, {
      archived: true,
      outputs: assetIds,
      costNote: `${run.costNote}${run.costNote === '' ? '' : '；'}已归档 ${assetIds.length} 张到图库`,
    })
    return { run: patched, assetIds }
  }

  /**
   * 一段的全部候选产物（P3 一次可能出 count 张）。
   * 评价必须按候选独立归属，否则「一张好一张坏」会被平均成一个假分。
   * @param {any} stage
   * @returns {Array<{ artifactId: string, index: number, path: string }>}
   */
  artifactsOf(stage) {
    const list = Array.isArray(stage?.outputs) && stage.outputs.length > 0
      ? stage.outputs.map((item) => String(item))
      : stage?.outputPath === null || stage?.outputPath === undefined
        ? []
        : [String(stage.outputPath)]
    return list.map((path, index) => ({ artifactId: artifactIdOf(stage.id, index + 1), index: index + 1, path }))
  }

  /**
   * 评审请求预算池（每条记录一个；执行期间与事后补评共用同一个池）。
   * @param {string} runId
   * @returns {any}
   */
  #reviewPool(runId) {
    const evaluate = typeof this.settings.getEvaluate === 'function'
      ? this.settings.getEvaluate()
      : { reviewBudgetPerRun: 20 }
    let pool = this.reviewPools.get(runId)
    if (pool === undefined) {
      pool = new BudgetPool({ limit: evaluate.reviewBudgetPerRun })
      this.reviewPools.set(runId, pool)
    }
    return pool
  }

  /**
   * 预扣一次评审请求；用完就拒（人工评分不受影响）。
   * @param {string} runId
   */
  async #reserveReview(runId) {
    const pool = this.#reviewPool(runId)
    assertOutfit(
      pool.reserve() && await this.store.reserveExperimentRequest(runId, 'review'),
      'review_budget_exhausted',
      `评审请求预算用完（上限 ${pool.limit ?? '不限'} 次）；人工评分照常可以提交`,
      { runId, limit: pool.limit },
    )
  }

  /**
   * 请 Agent 给某个候选打分 + 缺陷定位（四要素缺一不可）。
   * @param {string} runId
   * @param {any} stage
   * @param {{ artifactId: string, path: string }} target
   * @returns {Promise<{ score: number, note: string, model: string, finding: any }>}
   */
  async #agentRate(runId, stage, target) {
    const config = this.settings.getReview()
    assertOutfit(
      Boolean(config.enabled && config.endpoint && config.model && config.key),
      'invalid-stage',
      '请先配置并启用视觉评审模型（任务中心 → 评审模型）',
    )
    const rubric = STAGE_RUBRIC[stage.stage]
    assertOutfit(rubric !== undefined, 'invalid-stage', `这一阶段不支持逐段评分：${stage.stage}`)
    const inputs = stage.inputAssetIds.map((id) => (String(id).startsWith(RUNS_DIR + '/') ? { path: String(id) } : String(id)))
    const refs = await this.#refsOf([{ path: target.path }, ...inputs])
    const body = [
      `第一张是本阶段产物；后面依次是参照图：${rubric.refLabels.join('、')}。`,
      stage.stage === 'P2' ? `本段换的是：${SLOT_LABELS[stage.slot] ?? stage.slot}（只评这一件，同时看已有衣物与人物有没有被改）。` : '',
      `本阶段只看：${rubric.focus}。判据：${rubric.criteria}`,
      `按 1–5 打分：${SCORE_SCALE.map((item) => `${item.score}=${item.label}（${item.meaning}）`).join('；')}。`,
      '另外给出缺陷定位（四要素缺一不可，判不准把 confidence 写 uncertain，但四个字段仍要填）：',
      `- defectType：${DEFECT_TYPE_IDS.join(' / ')}`,
      `- defectStage：${FINDING_STAGES.join(' / ')}`,
      '- evidence：你在图上看到的依据，最多 200 字',
      '- reworkSuggestion：建议从哪一段返工、怎么改',
      '- confidence：certain 或 uncertain',
      '只返回 JSON：{"score":整数,"note":"最多500字","defectType":"...","defectStage":"...","evidence":"...","reworkSuggestion":"...","confidence":"certain"}',
    ].join('\n')
    await this.#reserveReview(runId)
    let result
    try {
      result = await requestReview({ config, template: { body }, images: refs.map((ref) => ({ bytes: ref.bytes, mime: ref.mime })) }, { fetchImpl: this.fetchImpl, timeoutMs: config.timeoutMs })
      this.#reviewPool(runId).settle(true)
    } catch (error) {
      this.#reviewPool(runId).settle(false)
      throw error
    }
    const score = assertScore(result.scores?.score)
    const note = typeof result.scores?.note === 'string' ? result.scores.note.trim() : ''
    assertOutfit(note.length > 0, 'invalid-stage', '模型没有返回评分依据（note）')
    const finding = normalizeFinding(result.scores, { requireAll: true })
    return { score, note, model: config.model, finding }
  }

  /**
   * 给某一段的某个候选打分（人工或 Agent）。
   *
   * - 人工：可以指明是哪个候选；不传就走第一个。
   * - Agent：一次请求同时产出分数与缺陷定位；**返回值由出口层脱敏**，路由不要直接吐出去。
   *
   * @param {string} runId
   * @param {string} stageId
   * @param {{ source: 'human'|'agent', score?: any, note?: string, artifactId?: string, finding?: any }} [input]
   * @returns {Promise<any>}
   */
  async rateStage(runId, stageId, input = {}) {
    await this.store.refresh?.()
    const stage = this.store.getStageRun(stageId)
    assertOutfit(stage.runId === runId, 'not-found', '找不到本次生成中的阶段记录')
    assertOutfit(stage.status === 'succeeded' && Boolean(stage.outputPath), 'invalid-stage', '该阶段没有可评分的产物')
    assertOutfit(input.source === 'human' || input.source === 'agent', 'invalid-rating', '评分来源只接受 human / agent')

    const artifacts = this.artifactsOf(stage)
    const target = typeof input.artifactId === 'string' && input.artifactId !== ''
      ? artifacts.find((item) => item.artifactId === input.artifactId)
      : artifacts[0]
    assertOutfit(
      target !== undefined,
      'invalid-artifact',
      `这一段没有产物 ${JSON.stringify(input.artifactId)}（可选：${artifacts.map((item) => item.artifactId).join(' / ')}）`,
      { artifacts: artifacts.map((item) => item.artifactId) },
    )

    if (input.source === 'agent') {
      const rated = await this.#agentRate(runId, stage, target)
      return this.store.appendStageRating(runId, stageId, {
        source: 'agent',
        score: rated.score,
        note: rated.note,
        model: rated.model,
        artifactId: target.artifactId,
        attemptNo: stage.attemptNo,
        finding: rated.finding,
        at: this.now(),
      })
    }

    return this.store.appendStageRating(runId, stageId, {
      source: 'human',
      score: input.score,
      note: input.note ?? '',
      model: null,
      artifactId: target.artifactId,
      attemptNo: stage.attemptNo,
      finding: input.finding ?? null,
      at: this.now(),
    })
  }

  /**
   * 人工裁决（可用 / 需返工 + 缺陷定位）。
   * @param {string} runId
   * @param {string} stageId
   * @param {{ artifactId: string, verdict: 'usable'|'rework', finding?: any, note?: string }} input
   * @returns {Promise<any>}
   */
  async verdict(runId, stageId, input = {}) {
    await this.store.refresh?.()
    const stage = this.store.getStageRun(stageId)
    assertOutfit(stage.runId === runId, 'not-found', '找不到本次生成中的阶段记录')
    return this.store.appendStageDecision(runId, stageId, { ...input, at: this.now() })
  }

  /**
   * 从「缺陷首次出现的阶段」定向返工：前面复用、当前及后续重算、历史全留。
   * P1 被判重做时强制绕过缓存，不复用被否决的底图。
   *
   * @param {string} runId
   * @param {{ stage?: string, slot?: string }} target
   * @returns {Promise<any>}
   */
  async reworkFrom(runId, target = {}) {
    await this.store.refresh?.()
    const run = this.store.getRun(runId)
    const stages = this.store.listStageRuns(runId)
    const decisions = [...stages]
      .reverse()
      .flatMap((stage) => (stage.decisions ?? []).map((item) => ({ ...item, stage })))
    const decision = decisions.find((item) => item.verdict === 'rework'
      && item.stage.status === 'succeeded'
      && (target.stage === undefined || item.stage.stage === target.stage || stepKeyOf(item.stage) === target.stage)
      && (target.slot === undefined || item.stage.slot === target.slot))
    assertOutfit(
      decision !== undefined,
      'decision-required',
      '要先人工裁决「需返工」才能返工（返工是花钱动作，不接受口头指令）',
      { runId, stage: target.stage ?? null },
    )
    const stage = String(target.stage ?? decision.stage.stage)
    const slot = target.slot ?? decision.stage.slot ?? undefined
    const result = await this.rerunStage(runId, { stage, ...(slot === undefined ? {} : { slot }) }, { bypassCache: stage === 'P1' })
    return { ...result, run, from: { stage, slot: slot ?? null } }
  }

  /**
   * 全流程诊断：按顺序看完 P1→P2 每件→P3 的产物，给出缺陷首次出现的阶段与依据。
   * 结论存 Run；**出口受两级揭晓约束**（所有段每个候选都首评 + 裁决后才揭晓）。
   *
   * @param {string} runId
   * @returns {Promise<any>}
   */
  async diagnose(runId) {
    await this.store.refresh?.()
    const run = this.store.getRun(runId)
    const recipe = this.store.getRecipe(run.recipeId)
    const steps = this.stepsFor(recipe)
    const stageRuns = this.store.listStageRuns(runId).filter((item) => item.status === 'succeeded' && item.outputPath !== null)
    assertOutfit(stageRuns.length > 0, 'invalid-stage', '这条记录还没有可诊断的产物')

    const ordered = []
    for (const step of steps) {
      const candidates = stageRuns.filter((item) => stepKeyOf(item) === step.key)
      const latest = candidates.reduce((best, item) => (best === null || item.attemptNo >= best.attemptNo ? item : best), null)
      if (latest === null) continue
      ordered.push({ step, stage: latest, artifacts: this.artifactsOf(latest) })
    }
    const gallery = []
    for (const entry of ordered) {
      for (const artifact of entry.artifacts) {
        if (gallery.length >= 8) break
        gallery.push(artifact.path)
      }
    }
    const config = this.settings.getReview()
    assertOutfit(
      Boolean(config.enabled && config.endpoint && config.model && config.key),
      'invalid-stage',
      '请先配置并启用视觉评审模型（任务中心 → 评审模型）',
    )
    const refs = await this.#refsOf(gallery.map((path) => ({ path })))
    const timeline = ordered
      .map((entry) => `${entry.step.label}：第 ${entry.stage.attemptNo} 次，产物 ${entry.artifacts.map((item) => item.artifactId).join('、')}`)
      .join('\n')
    const body = [
      '你在看一条穿搭生成记录的完整过程，图片按时间顺序排列（P1 模特底图 → 每件换装 → 场景）。',
      '时间线：',
      timeline,
      '请找出「缺陷第一次出现」的位置并说明证据；判不准就写 unknown，不要硬猜。',
      `只返回 JSON：{"defectType":"${DEFECT_TYPE_IDS.join('|')}","defectStage":"${FINDING_STAGES.join('|')}","evidence":"最多300字","likelyCause":"可能原因","reworkSuggestion":"建议怎么返工","confidence":"certain|uncertain"}`,
    ].join('\n')
    await this.#reserveReview(runId)
    let result
    try {
      result = await requestReview({ config, template: { body }, images: refs.map((ref) => ({ bytes: ref.bytes, mime: ref.mime })) }, { fetchImpl: this.fetchImpl, timeoutMs: config.timeoutMs })
      this.#reviewPool(runId).settle(true)
    } catch (error) {
      this.#reviewPool(runId).settle(false)
      throw error
    }
    const raw = result.scores ?? {}
    const defectType = DEFECT_TYPE_IDS.includes(raw.defectType) ? raw.defectType : 'unknown'
    const defectStage = FINDING_STAGES.includes(raw.defectStage) ? raw.defectStage : 'unknown'
    const confidence = raw.confidence === 'uncertain' || defectStage === 'unknown' ? 'uncertain' : 'certain'
    const diagnosis = {
      available: true,
      defectType,
      defectTypeLabel: DEFECT_TYPES[defectType] ?? '未知',
      defectStage,
      evidence: typeof raw.evidence === 'string' ? raw.evidence.slice(0, 1000) : '',
      likelyCause: typeof raw.likelyCause === 'string' ? raw.likelyCause.slice(0, 1000) : '',
      reworkSuggestion: typeof raw.reworkSuggestion === 'string' ? raw.reworkSuggestion.slice(0, 1000) : '',
      confidence,
      model: config.model,
      at: this.now(),
      // 诊断覆盖了哪些段（揭晓条件要用：全部段每个候选都首评 + 裁决）。
      covers: ordered.map((entry) => ({
        stageId: entry.stage.id,
        key: entry.step.key,
        artifacts: entry.artifacts.map((item) => item.artifactId),
      })),
    }
    await this.store.setRunDiagnosis(runId, diagnosis)
    return diagnosis
  }

  /**
   * Agent 提优化方案（只读指标，不建实验、不改版本）。
   * 人点了「采纳为实验」才会真的花钱跑对照。
   *
   * @param {any} report 周报（含九项指标与高频问题）
   * @returns {Promise<any>}
   */
  async proposeOptimization(report) {
    const config = this.settings.getReview()
    assertOutfit(
      Boolean(config.enabled && config.endpoint && config.model && config.key),
      'invalid-stage',
      '请先配置并启用评审模型（它同时负责提方案）',
    )
    const summary = [
      `样本：${report?.runs ?? 0} 套；整套可用率 ${pct(report?.metrics?.setUsable?.rate)}；候选可用率 ${pct(report?.metrics?.artifactUsable?.rate)}`,
      `人机一致率 ${pct(report?.metrics?.agreement?.rate)}；定位一致率 ${pct(report?.metrics?.defectAgreement?.rate)}`,
      `返工改善率 ${pct(report?.metrics?.reworkImprove?.rate)}；返工挽回率 ${pct(report?.metrics?.reworkRecover?.rate)}`,
      `高频问题：${(report?.problems ?? []).map((item) => `${item.stage}${item.slot === null ? '' : `·${item.slot}`} ${item.defectTypeLabel ?? item.defectType} ×${item.count}`).join('；') || '（本周没有）'}`,
    ].join('\n')
    const body = [
      '你在做穿搭生成流程的优化提案。下面是本周的评分与缺陷统计：',
      summary,
      '请给一个**只改一处**的具体方案，并说明为什么它能改善最贵的那类问题。',
      `只返回 JSON：{"problem":"要解决的问题","hypothesis":"假设","field":"${'model.id|params.aspect|params.count|params.styleHint|prompts.P1|prompts.P2|prompts.P3|prompts.P4|garmentOrder|review.model|review.template|review.thresholds|rework.mode'}","change":"具体怎么改（一句话）","targetMetric":"预期改善哪个指标","reps":整数,"budgetRequests":{"image":整数,"review":整数}}`,
    ].join('\n')
    await this.#reserveReview('proposal')
    let result
    try {
      result = await requestReview({ config, template: { body }, images: [] }, { fetchImpl: this.fetchImpl, timeoutMs: config.timeoutMs })
      this.#reviewPool('proposal').settle(true)
    } catch (error) {
      this.#reviewPool('proposal').settle(false)
      throw error
    }
    const raw = result.scores ?? {}
    return {
      problem: String(raw.problem ?? ''),
      hypothesis: String(raw.hypothesis ?? ''),
      field: String(raw.field ?? ''),
      change: String(raw.change ?? ''),
      targetMetric: String(raw.targetMetric ?? ''),
      reps: Number.isInteger(Number(raw.reps)) && Number(raw.reps) >= 1 ? Math.min(20, Number(raw.reps)) : 3,
      budgetRequests: {
        image: Number.isFinite(Number(raw?.budgetRequests?.image)) ? Number(raw.budgetRequests.image) : null,
        review: Number.isFinite(Number(raw?.budgetRequests?.review)) ? Number(raw.budgetRequests.review) : null,
      },
      model: config.model,
      at: this.now(),
      // 只是草稿：必须人确认后才建实验。
      draft: true,
    }
  }

  /**
   * 详情：记录 + 每段（含历史尝试）+ 汇总。
   * @param {string} runId
   * @returns {any}
   */
  detail(runId) {
    const run = this.store.getRun(runId)
    const recipe = this.store.getRecipe(run.recipeId)
    const stageRuns = this.store.listStageRuns(runId)
    const steps = this.stepsFor(recipe)
    const latest = new Map()
    for (const stageRun of stageRuns) {
      const key = stepKeyOf(stageRun)
      const current = latest.get(key)
      if (current === undefined || stageRun.attemptNo >= current.attemptNo) latest.set(key, stageRun)
    }
    const rows = steps.map((step) => {
      const stage = latest.get(step.key) ?? null
      return {
        key: step.key,
        kind: step.kind,
        slot: step.slot,
        label: step.label,
        status: stage?.status ?? 'pending',
        attemptNo: stage?.attemptNo ?? 0,
        outputPath: stage?.outputPath ?? null,
        cacheHit: stage?.cacheHit === true,
        calls: stage?.attempts?.length ?? 0,
        durationMs: stage?.durationMs ?? null,
        inputAssetIds: stage?.inputAssetIds ?? [],
        notes: stage?.notes ?? [],
        review: stage?.review ?? null,
        error: stage?.error ?? null,
        providerId: stage?.providerId ?? null,
        model: stage?.model ?? null,
        // 评分与裁决按**候选**归属：一张好一张坏不能被平均。
        stageId: stage?.id ?? null,
        artifacts: stage === null ? [] : this.artifactsOf(stage).map((artifact) => ({
          ...artifact,
          ratings: (stage.ratings ?? []).filter((rating) => rating.artifactId === artifact.artifactId),
          decisions: (stage.decisions ?? []).filter((decision) => decision.artifactId === artifact.artifactId),
        })),
      }
    })
    const failStages = stageRuns.filter((item) => item.review !== null && item.review.verdict === 'fail')
    const needsDecision = failStages.some((item) => (item.decisions ?? []).length === 0)
    let flowVersion = null
    if (run.flowVersionId !== null) {
      try {
        flowVersion = this.store.getFlowVersion(run.flowVersionId)
      } catch {
        flowVersion = null
      }
    }
    let batch = null
    if (run.batchId !== null) {
      try {
        batch = this.store.getBatch(run.batchId)
      } catch {
        batch = null
      }
    }
    return {
      run,
      recipe,
      steps: rows,
      history: stageRuns,
      // 「待裁决」是派生标记：有 fail 评审且还没人裁决 → true（Run 状态仍是 succeeded，不改状态机）。
      needsDecision,
      flowVersion,
      batch,
      diagnosis: run.diagnosis ?? null,
      summary: {
        calls: stageRuns.reduce((sum, item) => sum + (item.attempts?.length ?? 0), 0),
        cacheHits: stageRuns.filter((item) => item.cacheHit === true).length,
        durationMs: stageRuns.reduce((sum, item) => sum + (item.durationMs ?? 0), 0),
        outputs: run.outputs.length,
        ratings: stageRuns.reduce((sum, item) => sum + (item.ratings?.length ?? 0), 0),
        decisions: stageRuns.reduce((sum, item) => sum + (item.decisions?.length ?? 0), 0),
      },
    }
  }

  /**
   * 列表（默认不含归档）。
   * @param {{ status?: string, includeArchived?: boolean, limit?: number }} [filter]
   * @returns {any[]}
   */
  list(filter = {}) {
    return this.store.listRuns(filter)
  }

  /**
   * 产物文件绝对路径（路由读图用；只认白名单文件名）。
   * @param {string} runId
   * @param {string} file
   * @returns {string}
   */
  filePathOf(runId, file) {
    assertOutfit(RUN_FILE_PATTERN.test(file), 'invalid-file', `产物文件名只接受小写字母数字与 .png|jpg|webp|gif，收到 ${file}`, { file })
    return join(this.dataDir, RUNS_DIR, runId, file)
  }

  // ─── 内部：执行主循环 ───────────────────────────────────────────────────

  /**
   * 跑一次并把结果落进记录（异常在这里收口：取消 / 黑名单 / 失败）。
   * @param {string} runId
   * @param {{ fromStepKey?: string|null }} [options]
   * @returns {Promise<any>}
   */
  async #executeSafely(runId, options = {}) {
    /** @type {any} */
    let ctx
    try {
      ctx = await this.#execute(runId, options)
      if (this.cancels.has(runId)) return this.store.getRun(runId)
      return await this.store.transitionRun(runId, 'succeeded', { at: this.now() })
    } catch (error) {
      if (error instanceof CanceledError || this.cancels.has(runId)) {
        // 取消发生在「段已置 running、请求还没发」的缝里：把在途段收口成失败，
        // 否则面板会看到一段永远停在 running（实测取消测试偶发）。
        await this.#closeRunningStages(runId, '已取消：这一段没有产出')
        return this.store.getRun(runId)
      }
      const failure = this.#failureOf(error)
      const run = this.store.getRun(runId)
      if (run.status === 'canceled') return run
      // 已经落定的记录不要再改成 failed：后台收尾与「成功后重跑某段」可能交错，
      // 这里硬改会撞非法状态迁移（真机偶发 `生成记录不能从 succeeded 跳到 failed`）。
      if (run.status === 'succeeded') return run
      return this.store.transitionRun(runId, 'failed', { at: this.now(), error: failure })
    } finally {
      this.active.delete(runId)
      this.cancels.delete(runId)
      this.mockOptions.delete(runId)
    }
  }

  /**
   * 主循环：按步骤顺序推进；P4 判 fail 时把「该重跑的那段及之后」重新排进队列。
   * @param {string} runId
   * @param {{ fromStepKey?: string|null }} [options]
   * @returns {Promise<any>}
   */
  async #execute(runId, options = {}) {
    const run = this.store.getRun(runId)
    const recipe = this.store.getRecipe(run.recipeId)
    const channel = this.channels.getChannel(recipe.providerId)
    const model = findModel(channel, recipe.model)
    const prompts = await this.#promptsForRun(run)
    const flowSnapshot = this.#flowSnapshotOf(run)
    const order = Array.isArray(flowSnapshot?.garmentOrder) && flowSnapshot.garmentOrder.length > 0
      ? flowSnapshot.garmentOrder
      : GARMENT_ORDER
    const steps = this.stepsFor(recipe, order)
    const evaluate = typeof this.settings.getEvaluate === 'function'
      ? this.settings.getEvaluate()
      : { reworkMode: 'manual', reviewBudgetPerRun: 20 }
    const garmentCount = steps.filter((step) => step.kind === 'P2').length
    // 预算：P1 一次 + 「换装 + 候选」×（1 次原始 + 返工上限次）。
    // 为什么不是老的 `1 + 件数 + 1 + 2`：返工是从坏的那一段起重算的——脸不像要重跑 P1，
    // 后面每件换装与每个候选都得重来，一次返工就要 `件数 + 候选张数` 次调用。
    // 老公式只预留 2 次，T5 真机上「判 fail → 返工」直接撞预算（记录变 failed、P3 还停在 running）。
    const candidateCount = Math.max(1, Number(recipe.count ?? 1))
    const perAttempt = garmentCount + candidateCount
    const maxCalls = 1 + perAttempt * (1 + REWORK_LIMIT)

    /** @type {any} */
    const ctx = {
      runId,
      run,
      recipe,
      channel,
      model,
      prompts,
      calls: 0,
      cacheHits: 0,
      maxCalls,
      startedAt: Date.now(),
      finalOutputs: [],
      reviews: 0,
      reworks: 0,
      mock: this.mockOptions.get(runId) ?? null,
      // 返工方式（manual = 判 fail 只记「待裁决」，不自动再花钱）与双池预算（生图 / 评审各记各的）。
      reworkMode: evaluate.reworkMode,
      budget: new RequestBudget({ image: maxCalls, review: evaluate.reviewBudgetPerRun }),
      bypassCache: options.bypassCache === true,
    }
    // 事后补评（rateStage / diagnose）与执行期间的 P4 共用一个评审池。
    this.reviewPools.set(runId, ctx.budget.pools.review)

    const fromKey = options.fromStepKey ?? null
    const startIndex = fromKey === null ? 0 : steps.findIndex((step) => step.key === fromKey)
    if (startIndex < 0) throw new OutfitError('invalid-stage', `找不到要重跑的段：${fromKey}`, { fromStepKey: fromKey })

    // 前面的段复用：拿每段最新一次成功的产物。
    const latest = this.#latestOutputs(runId)
    let currentPath = null
    if (startIndex > 0) {
      const previous = steps[startIndex - 1]
      const found = latest.get(previous.key)
      currentPath = found?.path ?? null
      assertOutfit(currentPath !== null, 'stage-not-ready', `「${previous.label}」还没有产物，不能从「${steps[startIndex].label}」重跑`, { step: previous.key })
    }

    const queue = steps.slice(startIndex)
    while (queue.length > 0) {
      this.#assertNotCanceled(ctx)
      const step = queue.shift()
      await this.#markStage(ctx, step.kind)
      if (step.kind === 'P1') {
        currentPath = await this.#runP1(ctx, step)
        await this.#touchRun(ctx)
        continue
      }
      if (step.kind === 'P2') {
        currentPath = await this.#runP2(ctx, step, currentPath)
        await this.#touchRun(ctx)
        continue
      }
      if (step.kind === 'P3') {
        const result = await this.#runP3(ctx, step, currentPath)
        currentPath = result.path
        ctx.finalOutputs = result.outputs.length > 0 ? result.outputs : [result.path].filter(Boolean)
        await this.#touchRun(ctx)
        continue
      }
      // P4
      const review = await this.#runP4(ctx, step, currentPath)
      await this.#touchRun(ctx)
      if (review !== null && review.verdict === 'fail' && review.reworkStage !== null && ctx.reworks < REWORK_LIMIT) {
        if (ctx.reworkMode !== 'auto') {
          // 人工评估模式（默认）：只记「待裁决」，不自动再花钱；人点「从这里返工」才跑。
          ctx.pendingDecision = {
            stage: review.reworkStage,
            slot: review.reworkSlot,
            note: `评审判 fail，等人工裁决（返工方式=人工确认）。建议从 ${review.reworkStage}${review.reworkSlot === null ? '' : ` · ${review.reworkSlot}`} 返工`,
          }
          continue
        }
        const index = steps.findIndex((item) => item.kind === review.reworkStage && (review.reworkSlot === null || item.slot === review.reworkSlot))
        if (index >= 0) {
          ctx.reworks += 1
          // 返工 = 从该段起重算（后面各段跟着重来），然后重新评审。
          queue.unshift(...steps.slice(index))
        }
      }
    }

    // 收尾：算总数与耗时写进记录。
    const stages = this.store.listStageRuns(runId)
    const calls = stages.reduce((sum, item) => sum + (item.attempts?.length ?? 0), 0)
    const cacheHits = stages.filter((item) => item.cacheHit === true).length
    const durationMs = Date.now() - ctx.startedAt
    const budget = ctx.budget.snapshot()
    const costNote = [
      `${calls} 次调用 / 命中缓存 ${cacheHits} 次 / 用时 ${(durationMs / 1000).toFixed(1)} 秒`,
      ctx.reviews > 0 ? `评审 ${ctx.reviews} 次` : '未做质检',
      `实际请求：生图 ${budget.image.reserved} 次（上限 ${budget.image.limit ?? '不限'}） · 评审 ${budget.review.reserved} 次（上限 ${budget.review.limit ?? '不限'}）`,
      ctx.pendingDecision === undefined ? '' : ctx.pendingDecision.note,
    ].filter((item) => item !== '').join(' / ')
    await this.store.patchRun(runId, {
      calls,
      cacheHits,
      costNote,
      outputs: ctx.finalOutputs.filter((item) => typeof item === 'string' && item !== ''),
    })
    return this.store.getRun(runId)
  }

  /**
   * P1 模特底图（带 ModelSheet 缓存）。
   * @returns {Promise<string>} 产物相对路径
   */
  async #runP1(ctx, step) {
    const promptVersion = stagePromptVersion(ctx.prompts, 'P1')
    const faceId = ctx.recipe.slots['person.face']
    const poseId = ctx.recipe.slots['person.pose']
    const key = modelsheetKey({ faceId, poseId, aspect: ctx.recipe.aspect, model: ctx.model.id, promptVersion })
    const cache = await this.modelSheet()
    // 被判「需重做」的底图不能复用：返工时绕过缓存，强制重新出一张（本任务 F4）。
    const hit = ctx.bypassCache === true ? null : cache.get(key)

    const stageRun = await this.#beginStage(ctx, step, {
      inputAssetIds: [faceId, poseId],
      attemptNo: this.#nextAttemptNo(ctx.runId, step.key),
    })

    if (hit !== null) {
      const cachedBytes = await readFile(cache.absolutePath(hit)).catch(() => null)
      if (cachedBytes !== null) {
        ctx.cacheHits += 1
        await this.#startStage(stageRun)
        // 命中缓存时产物原本只存在 modelsheets/ 下，面板的看图接口只认 runs/<记录id>/，
        // 详情里那张「这一段产出」就会裂掉（T5 真机截图）。这里顺手在记录目录留一份可预览的。
        const relPath = `${RUNS_DIR}/${ctx.runId}/p1-${stageRun.attemptNo}.${extensionOfMime(sniffImageMime(cachedBytes) ?? 'image/png')}`
        await this.#writeRunFile(relPath, cachedBytes)
        await this.store.patchStageRun(stageRun.id, {
          cacheHit: true,
          notes: [
            ...this.#notesOf(stageRun),
            `模特底图命中缓存（同脸同姿势，缓存键 ${key}）——这次没调用，也没花钱`,
            this.#debugNote(stageRun, {
              kind: 'image',
              prompt: renderTemplate(ctx.prompts.P1.body, { aspect: ctx.recipe.aspect }),
              model: ctx.model.id,
              size: ctx.recipe.aspect,
              count: 1,
              refs: [
                { source: 'asset', label: '正脸 ' + (this.store.getAsset(faceId)?.fileName ?? faceId) },
                { source: 'asset', label: '姿势 ' + (this.store.getAsset(poseId)?.fileName ?? poseId) },
              ],
              cacheHit: true,
            }),
          ],
          durationMs: 0,
        })
        await this.store.transitionStageRun(stageRun.id, 'succeeded', { at: this.now(), outputPath: relPath })
        return relPath
      }
    }

    const prompt = renderTemplate(ctx.prompts.P1.body, { aspect: ctx.recipe.aspect })
    const refs = await this.#refsOf([faceId, poseId])
    await this.#startStage(stageRun)
    const call = await this.#callImage(ctx, stageRun, { prompt, refs })
    const relPath = `${RUNS_DIR}/${ctx.runId}/p1-${stageRun.attemptNo}.${call.ext}`
    await this.#writeRunFile(relPath, call.bytes)
    const cacheFile = `modelsheets/${key}.${call.ext}`
    await this.#writeRunFile(cacheFile, call.bytes)
    await cache.put({
      key,
      file: cacheFile,
      faceId,
      poseId,
      aspect: ctx.recipe.aspect,
      model: ctx.model.id,
      promptVersion,
      runId: ctx.runId,
      createdAt: this.now(),
    })
    await this.store.transitionStageRun(stageRun.id, 'succeeded', { at: this.now(), outputPath: relPath })
    return relPath
  }

  /**
   * P2 一轮：把一件商品穿上去。
   * @param {any} ctx
   * @param {any} step
   * @param {string|null} previousPath 上一轮产物
   * @returns {Promise<string>}
   */
  async #runP2(ctx, step, previousPath) {
    assertOutfit(typeof previousPath === 'string' && previousPath !== '', 'stage-not-ready', 'P2 需要上一轮的产物当输入', { slot: step.slot })
    const assetId = ctx.recipe.slots[step.slot]
    const asset = this.store.getAsset(assetId)
    const stageRun = await this.#beginStage(ctx, step, {
      inputAssetIds: [previousPath, assetId],
      attemptNo: this.#nextAttemptNo(ctx.runId, step.key),
    })

    const description = describeGarment(asset, this.store, step.slot)
    const prompt = renderTemplate(ctx.prompts.P2.body, {
      category: SLOT_LABELS[step.slot] ?? step.slot,
      description: description.text,
    })
    const refs = await this.#refsOf([{ path: previousPath }, assetId])
    await this.#startStage(stageRun)
    const call = await this.#callImage(ctx, stageRun, { prompt, refs })
    const relPath = `${RUNS_DIR}/${ctx.runId}/p2-${step.slot.replace('.', '-')}-${stageRun.attemptNo}.${call.ext}`
    await this.#writeRunFile(relPath, call.bytes)
    const notes = []
    if (description.partial) notes.push('这件商品的标签不全：颜色 / 材质只能靠图判断（description=partial）')
    if (notes.length > 0) {
      // 追加而不是覆盖：`#callImage` 已经把这段的调试信息（提示词 / 参数）写进 notes 了。
      await this.store.patchStageRun(stageRun.id, { notes: [...this.#notesOf(stageRun), ...notes] })
    }
    await this.store.transitionStageRun(stageRun.id, 'succeeded', { at: this.now(), outputPath: relPath })
    return relPath
  }

  /**
   * P3 场景：没有环境图就跳过（棚拍兜底），记录标 `skipped`。
   * @returns {Promise<{ path: string|null, outputs: string[] }>}
   */
  async #runP3(ctx, step, previousPath) {
    const envId = ctx.recipe.slots['scene.env']
    const stageRun = await this.#beginStage(ctx, step, {
      inputAssetIds: envId === undefined ? [previousPath] : [previousPath, envId],
      attemptNo: this.#nextAttemptNo(ctx.runId, step.key),
    })

    if (envId === undefined) {
      await this.store.patchStageRun(stageRun.id, {
        notes: ['没有选环境图：跳过场景段，直接用换装结果（棚拍兜底，没花钱）'],
      })
      await this.store.transitionStageRun(stageRun.id, 'skipped', { at: this.now() })
      return { path: previousPath, outputs: previousPath === null ? [] : [previousPath] }
    }

    const prompt = renderTemplate(ctx.prompts.P3.body, {})
    const refs = await this.#refsOf([{ path: previousPath }, envId])
    await this.#startStage(stageRun)
    // 候选张数：**按需补调**。上游带参考图时经常只回 1 张（实测火山 seedream：
    // 请求 n=2 只返回 1 张），所以这里一直补到够数或上游不再给为止。
    const wanted = Math.max(1, Number(ctx.recipe.count ?? 1))
    const outputs = []
    for (let round = 0; round < wanted && outputs.length < wanted; round += 1) {
      const want = wanted - outputs.length
      const call = await this.#callImage(ctx, stageRun, { prompt, refs, count: want })
      if (call.files.length === 0) break
      for (const file of call.files) {
        const relPath = `${RUNS_DIR}/${ctx.runId}/p3-${stageRun.attemptNo}-${outputs.length + 1}.${file.ext}`
        await this.#writeRunFile(relPath, file.bytes)
        outputs.push(relPath)
      }
      if (call.files.length >= want) break
    }
    if (outputs.length < wanted) {
      await this.store.patchStageRun(stageRun.id, {
        notes: [
          ...this.#notesOf(stageRun),
          `上游只回了 ${outputs.length} 张（要 ${wanted} 张）；已按能拿到的入账，没有继续硬刷`,
        ],
      })
    }
    // 候选全部记到段上：评分要按「候选」独立归属（`段id#序号`），不能只留第一张。
    await this.store.patchStageRun(stageRun.id, { outputs })
    await this.store.transitionStageRun(stageRun.id, 'succeeded', { at: this.now(), outputPath: outputs[0] ?? null })
    return { path: outputs[0] ?? null, outputs }
  }

  /**
   * P4 评审：配了评审模型就打 JSON 分；没配就明说「未做质检」。
   * @returns {Promise<any>} 评审结果（`review` 对象）或 null
   */
  async #runP4(ctx, step, finalPath) {
    const stageRun = await this.#beginStage(ctx, step, {
      inputAssetIds: [finalPath, ctx.recipe.slots['person.face'], ctx.recipe.slots['person.pose']].filter((item) => typeof item === 'string'),
      attemptNo: this.#nextAttemptNo(ctx.runId, step.key),
    })

    const reviewConfig = this.settings.getReview()
    if (reviewConfig.enabled !== true || reviewConfig.endpoint === '' || reviewConfig.model === '' || reviewConfig.key === '') {
      const review = unavailableReview('没配评审模型（去「任务中心 → 评审模型」填端点 / 模型名 / 密钥）；这张图未做质检，请人工看')
      await this.#startStage(stageRun)
      await this.store.patchStageRun(stageRun.id, { review, notes: [review.reason], durationMs: 0 })
      await this.store.transitionStageRun(stageRun.id, 'succeeded', { at: this.now() })
      return review
    }

    if (finalPath === null) {
      const review = unavailableReview('没有可评审的成品图')
      await this.#startStage(stageRun)
      await this.store.patchStageRun(stageRun.id, { review, notes: [review.reason], durationMs: 0 })
      await this.store.transitionStageRun(stageRun.id, 'succeeded', { at: this.now() })
      return review
    }

    await this.#startStage(stageRun)
    const startedAt = Date.now()
    const images = await this.#reviewImages(ctx, finalPath)
    let lastError = null
    for (let attemptNo = 1; attemptNo <= REVIEW_ATTEMPTS; attemptNo += 1) {
      this.#assertNotCanceled(ctx)
      // 评审也是上游请求，也要预扣（与生图分开记账）；用完就按「未做质检」收口。
      let reserved = false
      try {
        await this.#reserveReview(ctx.runId)
        reserved = true
        const result = await requestReview(
          {
            config: reviewConfig,
            template: ctx.prompts.P4,
            images,
            garments: this.#garmentCategories(ctx),
          },
          { fetchImpl: this.fetchImpl, timeoutMs: reviewConfig.timeoutMs },
        )
        this.reviewPools.get(ctx.runId)?.settle(true)
        ctx.reviews += 1
        const judged = judgeReview(result.scores, { garments: this.#garmentCategories(ctx) })
        await this.store.patchStageRun(stageRun.id, {
          review: judged,
          notes: [
            ...this.#notesOf(stageRun),
            `评审模型 ${reviewConfig.model}：${judged.note}`,
            // 评审这一段的「提示词」= P4 模板（含要求返回的 JSON 结构）+ 送进去的图片张数。
            this.#debugNote(stageRun, {
              kind: 'review',
              prompt: ctx.prompts.P4.body,
              model: reviewConfig.model,
              count: images.length,
              refs: images.map((image) => ({ source: 'stage', label: image.label ?? '成品图' })),
              note: `评审端点 ${reviewConfig.endpoint}`,
            }),
          ],
          durationMs: Date.now() - startedAt,
        })
        await this.store.transitionStageRun(stageRun.id, 'succeeded', { at: this.now() })
        return judged
      } catch (error) {
        if (reserved) this.reviewPools.get(ctx.runId)?.settle(false)
        lastError = error
        if (error instanceof CanceledError) throw error
        if (!(error instanceof GenerationError) || attemptNo === REVIEW_ATTEMPTS) break
      }
    }

    // 评审失败 ≠ 出图失败：图还在，只是没质检。**不默认放行**，如实标 unavailable。
    const reason = lastError instanceof GenerationError
      ? `评审失败（${ERROR_KINDS.includes(lastError.kind) ? describeFailure(lastError.kind).message : lastError.kind}）：${lastError.message}`
      : `评审失败：${/** @type {Error} */ (lastError)?.message ?? '未知原因'}`
    const review = unavailableReview(reason)
    await this.store.patchStageRun(stageRun.id, { review, notes: [reason], durationMs: Date.now() - startedAt })
    await this.store.transitionStageRun(stageRun.id, 'succeeded', { at: this.now() })
    return review
  }

  // ─── 内部：调用与落盘 ───────────────────────────────────────────────────

  /**
   * 调一次生图（复用 T3 队列：重试 / 错误分类都在那边）。
   * @param {any} ctx
   * @param {any} stageRun
   * @param {{ prompt: string, refs: any[], count?: number }} input
   * @returns {Promise<{ bytes: Buffer, ext: string, files: Array<{ bytes: Buffer, ext: string }>, jobId: string }>}
   */
  async #callImage(ctx, stageRun, input) {
    this.#assertNotCanceled(ctx)
    if (ctx.calls >= ctx.maxCalls) {
      // 用 OutfitError 而不是 GenerationError：`budget_exhausted` 不在上游六类里，
      // 硬塞进 GenerationError 会被收敛成 upstream，面板就说错话了。
      throw new OutfitError('budget_exhausted', `调用次数到上限（${ctx.maxCalls} 次）就停，避免无底洞烧额度`, {
        hint: '先看已经产出的段；确认要更多次调用就整单重跑（预算重新算）。',
      })
    }
    // 与 cancel() 抢同一瞬间：上面那次检查之后用户可能刚点了取消。
    // 这里再确认一次，保证「取消返回之后不再发起新调用」（否则会多花一次钱还可能让记录变样）。
    if (this.cancels.has(ctx.runId) || this.store.getRun(ctx.runId).status === 'canceled') {
      throw new CanceledError()
    }
    ctx.calls += 1
    const startedAt = this.now()
    const attempt = {
      providerId: ctx.channel.id,
      model: ctx.model.id,
      startedAt,
      endedAt: null,
      error: null,
      // 最终渲染提示词 + 实际请求参数：写进段记录，「当时到底发了什么」以后能查（F5）。
      prompt: input.prompt,
      request: {
        channelId: ctx.channel.id,
        family: ctx.channel.family ?? null,
        model: ctx.model.id,
        size: ctx.recipe.aspect,
        n: input.count ?? 1,
        refs: input.refs.map((ref) => ({ source: ref.source ?? 'asset', label: ref.fileName ?? '', bytes: ref.bytes?.length ?? 0 })),
        styleHint: ctx.recipe.styleHint || null,
      },
    }
    const job = await this.queue.submit({
      channel: ctx.channel,
      model: ctx.model,
      prompt: input.prompt,
      refs: input.refs,
      size: ctx.recipe.aspect,
      count: input.count ?? 1,
      simulate: ctx.mock?.simulate,
      latencyMs: ctx.mock?.latencyMs,
      refSummary: input.refs.map((ref) => ({ source: ref.source ?? 'asset', label: ref.fileName, bytes: ref.bytes.length })),
      // 预算在队列里**发出前预扣**（自动重试也各算一次），这里只把池子递进去。
      budget: {
        reserve: async (kind) => ctx.budget.reserve(kind) && await this.store.reserveExperimentRequest(ctx.runId, kind),
        settle: (kind, success) => ctx.budget.settle(kind, success),
      },
    })
    const settled = await this.queue.whenSettled(job.id)
    attempt.endedAt = this.now()

    if (this.cancels.has(ctx.runId)) {
      await this.store.patchStageRun(stageRun.id, { attempts: [...this.#attemptsOf(stageRun), attempt] })
      await this.store.transitionStageRun(stageRun.id, 'failed', {
        at: this.now(),
        error: { kind: 'canceled', message: '已取消：在途请求的结果被丢弃' },
      })
      throw new CanceledError()
    }

    if (settled.status !== 'succeeded') {
      // 预算在发出前被拦下：这不是上游故障，别按 upstream 收口（会误导成「重试就好」）。
      if (settled?.error?.kind === 'budget_exhausted') {
        throw new OutfitError('budget_exhausted', String(settled.error.message ?? '生图请求预算用完'), {
          hint: '预算按「实际发出的请求数」计（含自动重试）；要更多就提高上限或整单重跑。',
        })
      }
      const failure = this.#failureOfJob(settled)
      attempt.error = { kind: failure.kind, message: failure.message }
      await this.store.patchStageRun(stageRun.id, { attempts: [...this.#attemptsOf(stageRun), attempt] })
      await this.store.transitionStageRun(stageRun.id, 'failed', {
        at: this.now(),
        error: { kind: failure.kind, message: failure.message },
      })
      throw new GenerationError(failure.kind, failure.message, { detail: failure.detail })
    }

    const files = []
    for (const file of settled.files ?? []) {
      const bytes = await readFile(join(this.channels.jobDir(job.id), file.file))
      files.push({ bytes, ext: extensionOfMime(file.mime) })
    }
    if (files.length === 0) {
      await this.store.transitionStageRun(stageRun.id, 'failed', {
        at: this.now(),
        error: { kind: 'upstream', message: '队列说成功了但一张图都没有' },
      })
      throw new GenerationError('upstream', '队列说成功了但一张图都没有', {
        suggestion: '再试一次；持续这样的话把这个模型从渠道里去掉。',
      })
    }
    const notes = Array.isArray(settled.notes) ? settled.notes : []
    await this.store.patchStageRun(stageRun.id, {
      attempts: [...this.#attemptsOf(stageRun), attempt],
      notes: [
        ...this.#notesOf(stageRun),
        ...notes.filter((note) => typeof note === 'string' && !note.startsWith('mock 出图')),
        // 调试信息（面板打开「调试」才显示）：这一段到底发了什么提示词、几张参考图、什么尺寸。
        this.#debugNote(stageRun, {
          kind: 'image',
          prompt: input.prompt,
          model: ctx.model.id,
          size: ctx.recipe.aspect,
          count: input.count ?? 1,
          refs: input.refs,
        }),
      ],
      durationMs: Math.max(0, Date.now() - Date.parse(startedAt)),
    })
    // 状态由调用方在写完产物后推（它才知道 outputPath）。
    return { bytes: files[0].bytes, ext: files[0].ext, files, jobId: job.id }
  }

  /**
   * 取素材字节（给参考图 / 评审用）。
   * @param {Array<string|{ path: string, mime?: string }>} items
   * @returns {Promise<Array<{ bytes: Buffer, mime: string, dataUrl: string, fileName: string, source: string }>>}
   */
  async #refsOf(items) {
    const refs = []
    for (const item of items) {
      if (typeof item === 'string') {
        const asset = this.store.getAsset(item)
        const fileName = asset?.files?.original
        if (typeof fileName !== 'string' || fileName === '') {
          throw new OutfitError('asset-no-file', `素材 ${item} 没有原图文件，没法当参考图`, { assetId: item })
        }
        const bytes = await readFile(join(this.store.assetDir(item), fileName))
        const mime = sniffImageMime(bytes)
        if (mime === null) throw new OutfitError('not-an-image', `素材 ${item} 的原图不是能识别的图片`, { assetId: item })
        refs.push({
          bytes,
          mime,
          dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
          fileName: asset.fileName ?? item,
          source: 'asset',
        })
        continue
      }
      const bytes = await this.#readOutput(item.path)
      const mime = sniffImageMime(bytes)
      if (mime === null) throw new OutfitError('not-an-image', `上一段产物不是能识别的图片：${item.path}`, { path: item.path })
      refs.push({
        bytes,
        mime,
        dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
        fileName: item.path.split('/').pop() ?? 'stage.png',
        source: 'stage',
      })
    }
    return refs
  }

  /**
   * 评审要看的图：成品 + 正脸 + 姿势 + 每件商品（最多 5 张，多了模型也吃不下）。
   * @param {any} ctx
   * @param {string} finalPath
   * @returns {Promise<Array<{ bytes: Buffer, mime: string }>>}
   */
  async #reviewImages(ctx, finalPath) {
    const ids = [ctx.recipe.slots['person.face'], ctx.recipe.slots['person.pose']]
    for (const slot of GARMENT_ORDER) {
      if (ctx.recipe.slots[slot] !== undefined) ids.push(ctx.recipe.slots[slot])
      if (ids.length >= 2 + 3) break
    }
    const refs = await this.#refsOf([{ path: finalPath }, ...ids.filter((id) => typeof id === 'string')])
    return refs.map((ref) => ({ bytes: ref.bytes, mime: ref.mime }))
  }

  /**
   * 评审里列出的商品类目（与图片顺序一致）。
   * @param {any} ctx
   * @returns {Array<{ category: string, slot: string }>}
   */
  #garmentCategories(ctx) {
    const list = []
    for (const slot of GARMENT_ORDER) {
      if (ctx.recipe.slots[slot] === undefined) continue
      list.push({ category: SLOT_LABELS[slot] ?? slot, slot })
      if (list.length >= 3) break
    }
    return list
  }

  /**
   * 新建一条段记录（pending，还没开始）。
   * @returns {Promise<any>}
   */
  async #beginStage(ctx, step, { inputAssetIds, attemptNo }) {
    return this.store.addStageRun({
      id: this.newId('stage'),
      runId: ctx.runId,
      stage: step.kind,
      slot: step.slot,
      status: 'pending',
      inputAssetIds,
      attemptNo,
      providerId: ctx.channel.id,
      model: ctx.model.id,
      createdAt: this.now(),
    })
  }

  /**
   * 把一段从 pending 推到 running（要跳过的段就不推，直接 pending→skipped）。
   * @returns {Promise<any>}
   */
  async #startStage(stageRun) {
    return this.store.transitionStageRun(stageRun.id, 'running', {})
  }

  /** 这一段第几次执行（重跑就 +1）。 */
  #nextAttemptNo(runId, stepKey) {
    const existing = this.store.listStageRuns(runId).filter((item) => stepKeyOf(item) === stepKey)
    return existing.reduce((max, item) => Math.max(max, item.attemptNo), 0) + 1
  }

  /**
   * 段已记录的调用尝试。从库里重读：同一次执行里可能连着调好几次（P3 补候选），
   * 只读手里那份旧对象会把前几次的尝试覆盖掉。
   * @returns {any[]}
   */
  #attemptsOf(stageRun) {
    try {
      const fresh = this.store.getStageRun(stageRun.id)
      if (fresh !== null && fresh !== undefined) return [...(fresh.attempts ?? [])]
    } catch {
      // 读不到就用手里这份，至少别把这次尝试丢掉。
    }
    return [...(stageRun.attempts ?? [])]
  }

  /** 段上的 notes（同样从库里读，避免同一段多次调用时互相覆盖）。 */
  #notesOf(stageRun) {
    try {
      const fresh = this.store.getStageRun(stageRun.id)
      if (fresh !== null && fresh !== undefined) return [...(fresh.notes ?? [])]
    } catch {
      // 读不到就退回内存里的那份。
    }
    return [...(stageRun.notes ?? [])]
  }

  /**
   * 「调试」用的那一行：面板打开「调试」才展示，普通状态不占版面。
   * 固定前缀 `debug:` + JSON，前端负责解析；人直接读也不难。
   *
   * @param {any} stageRun
   * @param {{ kind: string, prompt: string, model: string, size?: string|null, count?: number|null, refs?: any[], cacheHit?: boolean, note?: string }} info
   * @returns {string}
   */
  #debugNote(stageRun, info) {
    return `debug:${JSON.stringify({
      stage: stageRun?.stage ?? '',
      slot: stageRun?.slot ?? null,
      attempt: stageRun?.attemptNo ?? 1,
      kind: info.kind,
      model: info.model,
      size: info.size ?? null,
      count: info.count ?? null,
      cacheHit: info.cacheHit === true,
      note: info.note ?? '',
      refs: (info.refs ?? []).map((ref) => ({ source: ref.source ?? 'asset', label: ref.label ?? String(ref.path ?? '') })),
      prompt: info.prompt,
    })}`
  }

  /**
   * 每段最新一次成功的产物（重跑 / 返工复用前面的结果）。
   * @param {string} runId
   * @returns {Map<string, { path: string|null, stage: any }>}
   */
  #latestOutputs(runId) {
    const map = new Map()
    for (const stageRun of this.store.listStageRuns(runId)) {
      if (stageRun.status !== 'succeeded' && stageRun.status !== 'skipped') continue
      const key = stepKeyOf(stageRun)
      const current = map.get(key)
      if (current === undefined || stageRun.attemptNo >= current.stage.attemptNo) {
        map.set(key, { path: stageRun.outputPath, stage: stageRun })
      }
    }
    return map
  }

  /**
   * 取消检查点（每段开始、每次调用之前都过一遍）。
   * @param {any} ctx
   */
  #assertNotCanceled(ctx) {
    if (this.cancels.has(ctx.runId)) throw new CanceledError()
  }

  /** 把「正在第几段」写回记录（面板列表靠它显示进度）。 */
  async #markStage(ctx, stage) {
    const current = this.store.getRun(ctx.runId)
    if (current.status !== 'running' || current.stage === stage) return
    await this.store.transitionRun(ctx.runId, 'running', { stage, at: this.now() })
  }

  /** 把调用计数与成本备注写回记录（面板轮询能看到进度）。 */
  async #touchRun(ctx) {
    await this.store.patchRun(ctx.runId, {
      calls: ctx.calls,
      cacheHits: ctx.cacheHits,
      costNote: `${ctx.calls} 次调用 / 命中缓存 ${ctx.cacheHits} 次（进行中）`,
    })
  }

  /**
   * 读一段产物（相对数据目录）。
   * @param {string} relPath
   * @returns {Promise<Buffer>}
   */
  async #readOutput(relPath) {
    assertOutfit(typeof relPath === 'string' && relPath !== '', 'invalid-file', '产物路径不能为空', { relPath })
    const normalized = relPath.replace(/\\/g, '/')
    assertOutfit(!normalized.includes('..'), 'invalid-file', `产物路径不允许出现 ..：${relPath}`, { relPath })
    return readFile(join(this.dataDir, normalized))
  }

  /**
   * 写一段产物（原子写）。
   * @param {string} relPath
   * @param {Buffer} bytes
   */
  async #writeRunFile(relPath, bytes) {
    const normalized = relPath.replace(/\\/g, '/')
    assertOutfit(!normalized.includes('..'), 'invalid-file', `产物路径不允许出现 ..：${relPath}`, { relPath })
    const fullPath = join(this.dataDir, normalized)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeBinaryAtomic(fullPath, bytes)
  }

  /**
   * 把任何异常收敛成「分类 + 原文」（记录里要能看见上游说了什么）。
   * @param {any} error
   * @returns {{ kind: string, message: string }}
   */
  #failureOf(error) {
    if (error instanceof GenerationError) {
      return { kind: error.kind, message: error.detail ? `${error.message}（原文：${error.detail}）` : error.message }
    }
    if (error instanceof OutfitError) {
      return { kind: error.code, message: error.message }
    }
    return { kind: 'upstream', message: `流水线出错：${error?.message ?? String(error)}` }
  }

  /**
   * 队列里的失败记录 → 分类 + 原文。
   * @param {any} job
   * @returns {{ kind: string, message: string, detail: string }}
   */
  #failureOfJob(job) {
    const kind = ERROR_KINDS.includes(job?.error?.kind) ? job.error.kind : 'upstream'
    const detail = typeof job?.error?.detail === 'string' && job.error.detail !== ''
      ? job.error.detail
      : typeof job?.error?.message === 'string'
        ? job.error.message
        : ''
    const described = describeFailure(kind)
    return {
      kind,
      detail,
      message: detail === '' ? described.message : `${described.message}：${detail.slice(0, 400)}`,
    }
  }

  /**
   * 解析「重跑哪一段」：支持 `P1` / `P3` / `P4`，以及 `P2` + `slot`。
   * @param {any} recipe
   * @param {{ stage: string, slot?: string }} target
   * @returns {any}
   */
  #resolveStep(recipe, target) {
    const steps = this.stepsFor(recipe)
    const stage = String(target?.stage ?? '')
    if (stage === 'P1' || stage === 'P3' || stage === 'P4') {
      return steps.find((step) => step.key === stage)
    }
    if (stage === 'P2') {
      assertOutfit(typeof target?.slot === 'string' && target.slot !== '', 'invalid-stage', '重跑 P2 要说明是哪一件（slot）', { slot: target?.slot })
      const step = steps.find((item) => item.key === `P2:${target.slot}`)
      assertOutfit(step !== undefined, 'invalid-stage', `这条记录里没有 ${target.slot} 这一轮换装`, { slot: target.slot })
      return step
    }
    throw new OutfitError('invalid-stage', `重跑只支持 P1 / P2(带 slot) / P3 / P4，收到 ${stage}`, { stage })
  }
}

/**
 * 百分比显示（没有样本时给「—」，不写 0%）。
 * @param {number|null|undefined} value
 * @returns {string}
 */
function pct(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value * 100)}%` : '—'
}

/**
 * 段记录 → 步骤键（P2 按槽位区分）。
 * @param {any} stageRun
 * @returns {string}
 */
export function stepKeyOf(stageRun) {
  return stageRun.stage === 'P2' ? `P2:${stageRun.slot ?? '?'}` : stageRun.stage
}

/**
 * 从素材标签拼出「这件衣服长什么样」的一句话（架构 §6：没有标签模型只能靠像素猜）。
 * @param {any} asset
 * @param {any} store
 * @param {string} slot
 * @returns {{ text: string, partial: boolean }}
 */
export function describeGarment(asset, store, slot) {
  const tags = []
  for (const tagId of asset?.tags ?? []) {
    try {
      const tag = store.getTag(tagId)
      if (tag !== null && typeof tag?.name === 'string') tags.push(tag.name)
    } catch {
      // 标签被删了不影响出图：跳过它，当没打过这个标。
    }
  }
  const bits = []
  const color = tags.find((name) => /^(黑|白|灰|红|橙|黄|绿|青|蓝|紫|粉|棕|米|卡其|藏青|酒红|银|金)/.test(name))
  if (color !== undefined) bits.push(color)
  const material = tags.find((name) => /(棉|麻|丝|羊毛|羊绒|牛仔|皮革|真皮|针织|涤纶|雪纺|麂皮|灯芯绒)/.test(name))
  if (material !== undefined) bits.push(material)
  const fit = tags.find((name) => /(修身|宽松|oversize|短款|长款|高腰|低腰|直筒|阔腿|紧身)/i.test(name))
  if (fit !== undefined) bits.push(fit)

  const meta = asset?.meta ?? {}
  const extra = []
  if (typeof meta.fit === 'string' && meta.fit !== '') extra.push(meta.fit)
  if (typeof meta.material === 'string' && meta.material !== '') extra.push(meta.material)
  if (typeof meta.brand === 'string' && meta.brand !== '') extra.push(meta.brand)

  const label = SLOT_LABELS[slot] ?? slot
  if (bits.length === 0 && extra.length === 0) {
    return { text: `${label}（没有标签，按图判断颜色与材质）`, partial: true }
  }
  return { text: [label, ...bits, ...extra].join('，'), partial: bits.length === 0 }
}

/**
 * 没填标题时的默认名：拿有商品的槽位拼一句。
 * @param {Record<string, string>} slots
 * @returns {string}
 */
export function defaultTitle(slots) {
  const names = GARMENT_ORDER.filter((slot) => slots[slot] !== undefined).map((slot) => SLOT_LABELS[slot] ?? slot)
  return names.length > 0 ? `穿搭 · ${names.slice(0, 3).join(' + ')}` : '未命名穿搭'
}

/**
 * 便捷入口：一次建好流水线（路由 / 测试共用）。
 * @param {{ store: any, channels: any, settings: any, queue: any, dataDir?: string, promptsDir?: string, fetchImpl?: typeof fetch }} input
 * @returns {Promise<RunPipeline>}
 */
export async function createPipeline(input) {
  const dataDir = input.dataDir ?? input.store?.dataDir
  return new RunPipeline({ ...input, dataDir })
}

export { GARMENT_SLOTS, PRODUCT_SLOTS, patchRunRecord, transitionRun }
