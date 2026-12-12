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
import { GARMENT_SLOTS, PRODUCT_SLOTS } from '../domain/slots.js'
import { writeBinaryAtomic } from '../store/atomic.js'
import { loadPromptSet, promptVersionOf, renderTemplate, stagePromptVersion } from './prompts.js'
import { modelsheetKey, openModelSheetCache } from './modelsheet.js'
import { judgeReview, requestReview, unavailableReview } from './review.js'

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
    const slots = input?.slots
    assertOutfit(slots !== null && typeof slots === 'object' && !Array.isArray(slots), 'invalid-run', 'slots 必须给「槽位 → 素材 id」的对象', { field: 'slots' })

    const channel = this.channels.getChannel(input?.channelId)
    const model = findModel(channel, input?.modelId)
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

    const aspect = input?.aspect ?? '3:4'
    assertOutfit(ASPECTS.includes(aspect), 'invalid-run', `aspect 只接受 ${ASPECTS.join(' / ')}，收到 ${aspect}`, { field: 'aspect', value: aspect })
    const count = input?.count ?? 1
    assertOutfit(Number.isInteger(count) && count >= 1 && count <= MAX_CANDIDATES, 'invalid-run', `候选张数必须是 1–${MAX_CANDIDATES} 的整数，收到 ${input?.count}`, { field: 'count' })

    const prompts = await this.prompts()
    const recipe = await this.store.addRecipe({
      id: this.newId('recipe'),
      slots: resolvedSlots,
      styleHint: typeof input?.styleHint === 'string' ? input.styleHint : '',
      aspect,
      count,
      stages: ['P1', 'P2', 'P3', 'P4'],
      providerId: channel.id,
      model: model.id,
      promptVersion: promptVersionOf(prompts),
      createdAt: this.now(),
    })

    const run = await this.store.addRun({
      id: this.newId('run'),
      title: typeof input?.title === 'string' && input.title.trim() !== '' ? input.title.trim() : defaultTitle(resolvedSlots),
      recipeId: recipe.id,
      status: 'queued',
      stage: 'P1',
      createdAt: this.now(),
      costNote: '还没开始',
    })
    return { run, recipe, steps: this.stepsFor(recipe) }
  }

  /**
   * 一次记录要走的步骤（含 P2 每件一轮）。取消 / 重跑顺序都靠它，只有一份。
   * @param {any} recipe
   * @returns {Array<{ key: string, kind: string, slot: string|null, label: string }>}
   */
  stepsFor(recipe) {
    const steps = [{ key: 'P1', kind: 'P1', slot: null, label: `P1 ${STAGE_LABELS.P1}` }]
    for (const slot of GARMENT_ORDER) {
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
   * @returns {Promise<any>}
   */
  async rerunStage(runId, target) {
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
    const promise = this.#executeSafely(runId, { fromStepKey: step.key })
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

  async rateStage(runId, stageId, { source, score, note = '' }) {
    const stage = this.store.getStageRun(stageId)
    assertOutfit(stage.runId === runId, 'not-found', '找不到本次生成中的阶段记录')
    assertOutfit(stage.status === 'succeeded' && Boolean(stage.outputPath), 'invalid-stage', '该阶段没有可评分的产物')
    let model = null
    if (source === 'agent') {
      const config = this.settings.getReview()
      assertOutfit(Boolean(config.enabled && config.endpoint && config.model && config.key), 'invalid-stage', '请先配置并启用视觉评审模型')
      const criteria = {
        P1: '参考图依次为人脸和姿势。检查身份、姿势和人体完整性。',
        P2: '参考图依次为上一轮穿搭和本轮商品。检查新商品的款式颜色、之前衣物和人物的保留。',
        P3: '参考图依次为上一轮穿搭和环境。检查背景光照、人物和穿搭的保留。',
      }
      const inputs = stage.inputAssetIds.map(id => id.startsWith(RUNS_DIR + '/') ? { path: id } : id)
      const images = await this.#refsOf([{ path: stage.outputPath }, ...inputs])
      const body = '第一张是本阶段产物。' + criteria[stage.stage] +
        '按阶段目标评分：1 严重偏离，2 明显缺陷，3 需修改，4 可用，5 高度符合。' +
        '返回 JSON {"score":整数,"note":"指出可见依据，最多500字"}。'
      const result = await requestReview({ config, template: { body }, images }, { fetchImpl: this.fetchImpl, timeoutMs: config.timeoutMs })
      score = result.scores.score
      note = result.scores.note
      assertOutfit(typeof note === 'string' && note.trim().length > 0, 'invalid-stage', '模型没有返回评分依据')
      model = config.model
    } else {
      assertOutfit(source === 'human', 'invalid-stage', '未知评分来源')
    }
    return this.store.appendStageRating(runId, stageId, { source, score, note, model, at: this.now() })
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
      }
    })
    return {
      run,
      recipe,
      steps: rows,
      history: stageRuns,
      summary: {
        calls: stageRuns.reduce((sum, item) => sum + (item.attempts?.length ?? 0), 0),
        cacheHits: stageRuns.filter((item) => item.cacheHit === true).length,
        durationMs: stageRuns.reduce((sum, item) => sum + (item.durationMs ?? 0), 0),
        outputs: run.outputs.length,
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
    const prompts = await this.prompts()
    const steps = this.stepsFor(recipe)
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
    }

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
    const costNote = `${calls} 次调用 / 命中缓存 ${cacheHits} 次 / 用时 ${(durationMs / 1000).toFixed(1)} 秒${ctx.reviews > 0 ? ` / 评审 ${ctx.reviews} 次` : ' / 未做质检'}`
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
    const hit = cache.get(key)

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
      try {
        const result = await requestReview(
          {
            config: reviewConfig,
            template: ctx.prompts.P4,
            images,
            garments: this.#garmentCategories(ctx),
          },
          { fetchImpl: this.fetchImpl, timeoutMs: reviewConfig.timeoutMs },
        )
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
    const attempt = { providerId: ctx.channel.id, model: ctx.model.id, startedAt, endedAt: null, error: null }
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
