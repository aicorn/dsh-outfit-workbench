/**
 * 设置：目前只有一项——P4 评审用的「视觉模型」（架构 §7.5）。
 *
 * 为什么单独一个文件（`<数据目录>/settings.json`）而不是塞进 `channels.json`：
 * 评审模型是**能看图的 chat 模型**，不是生图渠道；混在一起会让「渠道列表」里出现一条
 * 根本不能出图的条目，也会让「删渠道」误删评审配置。
 *
 * 密钥只存在这台机器上（与渠道同规矩：明文 + 文件权限 + 界面脱敏），不参与任何同步。
 */
import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { OutfitError, assertOutfit } from '../domain/errors.js'
import { REWORK_MODES } from '../domain/flow.js'
import { writeJsonAtomic } from './atomic.js'

/** 设置文件名。 */
export const SETTINGS_FILE = 'settings.json'

/** 设置格式版本。 */
export const SETTINGS_VERSION = 1

/** 评审模型默认超时（毫秒）：视觉模型看两张图通常 10–40 秒。 */
export const REVIEW_TIMEOUT_MS = 120_000

/** 一次生成记录的评审请求预算默认值（含逐段评分 + 全流程诊断 + P4）。 */
export const REVIEW_BUDGET_PER_RUN = 20

/**
 * @typedef {object} EvaluateConfig
 * @property {'manual'|'auto'} reworkMode 判 fail 后怎么返工：manual = 等人裁决（默认）
 * @property {number} reviewBudgetPerRun 单条记录的评审请求上限（生图预算另算）
 */

/** 评估相关的默认设置。 */
export function emptyEvaluateConfig() {
  return { reworkMode: 'manual', reviewBudgetPerRun: REVIEW_BUDGET_PER_RUN }
}

/**
 * @typedef {object} ReviewConfig
 * @property {string} endpoint OpenAI 兼容根地址，如 `https://api.openai.com/v1`
 * @property {string} model 模型名
 * @property {string} key 密钥（明文，仅本机）
 * @property {boolean} enabled 开关
 * @property {number} timeoutMs 单次超时
 * @property {string|null} updatedAt
 */

/** 空设置。 */
export function emptySettings() {
  return {
    version: SETTINGS_VERSION,
    review: { endpoint: '', model: '', key: '', enabled: false, timeoutMs: REVIEW_TIMEOUT_MS, updatedAt: null },
    evaluate: emptyEvaluateConfig(),
  }
}

/**
 * 把用户输入收敛成一份评审配置（不校验连通性，只做形状校验）。
 * @param {any} current 现有配置
 * @param {any} patch 用户这次给的字段（不认识的字段直接忽略，不当错误）
 * @returns {ReviewConfig}
 */
export function mergeReviewConfig(current, patch) {
  const base = { ...emptySettings().review, ...(current ?? {}) }
  const raw = patch !== null && typeof patch === 'object' ? patch : {}

  const endpoint = typeof raw.endpoint === 'string' ? raw.endpoint.trim().replace(/\/+$/, '') : base.endpoint
  const model = typeof raw.model === 'string' ? raw.model.trim() : base.model
  // key 三条规则：没给就保持原值；给空串就清空；给了就替换。
  const key = typeof raw.key === 'string' ? raw.key.trim() : base.key
  const enabled = raw.enabled === undefined ? base.enabled === true : raw.enabled === true

  if (endpoint !== '') {
    assertOutfit(
      /^https?:\/\//i.test(endpoint),
      'invalid-review',
      `评审端点必须以 http:// 或 https:// 开头，收到 ${JSON.stringify(endpoint)}`,
      { field: 'endpoint' },
    )
  }
  if (enabled || model !== '' || key !== '') {
    assertOutfit(endpoint !== '', 'invalid-review', '配评审模型要先填端点（OpenAI 兼容根地址）', { field: 'endpoint' })
    assertOutfit(model !== '', 'invalid-review', '配评审模型要先填模型名', { field: 'model' })
  }

  const timeoutMs = Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0 ? Math.round(raw.timeoutMs) : base.timeoutMs

  return {
    endpoint,
    model,
    key,
    // 端点 + 模型 + 密钥三样齐全才算「真的能用」，少一样就退回关闭（面板上明说差什么）。
    enabled: enabled && endpoint !== '' && model !== '' && key !== '',
    timeoutMs,
    updatedAt: new Date().toISOString(),
  }
}

/**
 * 给面板看的评审配置（密钥脱敏，绝不把明文吐回去）。
 * @param {ReviewConfig} config
 * @returns {{ endpoint: string, model: string, enabled: boolean, timeoutMs: number, updatedAt: string|null, keyMasked: string, hasKey: boolean, ready: boolean, missing: string[] }}
 */
export function publicReviewConfig(config) {
  const missing = []
  if (!config.endpoint) missing.push('端点')
  if (!config.model) missing.push('模型名')
  if (!config.key) missing.push('密钥')
  return {
    endpoint: config.endpoint,
    model: config.model,
    enabled: config.enabled === true,
    timeoutMs: config.timeoutMs,
    updatedAt: config.updatedAt ?? null,
    keyMasked: config.key ? `****${config.key.slice(-4)}` : '',
    hasKey: config.key !== '',
    ready: config.enabled === true && missing.length === 0,
    missing,
  }
}

/**
 * 本地设置库：一次 open、之后复用（写串行化）。
 */
export class SettingsStore {
  /**
   * @param {string} dir 数据目录
   * @param {ReturnType<typeof emptySettings>} data
   */
  constructor(dir, data) {
    this.dir = dir
    this.data = data
    /** @type {Promise<unknown>} */
    this.queue = Promise.resolve()
  }

  /** 设置文件路径。 */
  get filePath() {
    return join(this.dir, SETTINGS_FILE)
  }

  /**
   * 打开（不存在就建一份空的；损坏则报错，绝不覆盖）。
   * @param {{ dir?: string }} [options]
   * @returns {Promise<SettingsStore>}
   */
  static async open(options = {}) {
    const dir = options.dir ?? 'data'
    await mkdir(dir, { recursive: true })
    const filePath = join(dir, SETTINGS_FILE)
    let text
    try {
      text = await readFile(filePath, 'utf8')
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error
      const store = new SettingsStore(dir, emptySettings())
      await store.save()
      return store
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new OutfitError(
        'settings-corrupt',
        `${filePath} 不是合法 JSON（${/** @type {Error} */ (error).message}）；为避免丢配置，本次不覆盖它`,
        { path: filePath },
      )
    }
    if (parsed?.version !== SETTINGS_VERSION) {
      throw new OutfitError('settings-version', `设置版本 ${parsed?.version} 不认识（本版本只认 ${SETTINGS_VERSION}）`, {
        path: filePath,
        version: parsed?.version,
      })
    }
    return new SettingsStore(dir, { ...emptySettings(), ...parsed })
  }

  /** 评审配置（深拷贝，外部改不动内部）。 */
  getReview() {
    return { ...this.data.review }
  }

  /** 评估配置（返工方式 + 评审预算）。 */
  getEvaluate() {
    return { ...emptyEvaluateConfig(), ...(this.data.evaluate ?? {}) }
  }

  /**
   * 改评估配置并落盘。
   * @param {{ reworkMode?: string, reviewBudgetPerRun?: number }} patch
   * @returns {Promise<EvaluateConfig>}
   */
  async setEvaluate(patch) {
    const current = this.getEvaluate()
    const raw = patch !== null && typeof patch === 'object' ? patch : {}
    const reworkMode = raw.reworkMode === undefined ? current.reworkMode : raw.reworkMode
    assertOutfit(
      REWORK_MODES.includes(reworkMode),
      'invalid-settings',
      `返工方式只接受 ${REWORK_MODES.join(' / ')}，收到 ${JSON.stringify(raw.reworkMode)}`,
      { field: 'reworkMode' },
    )
    const reviewBudgetPerRun = Number.isFinite(raw.reviewBudgetPerRun) && raw.reviewBudgetPerRun >= 0
      ? Math.round(raw.reviewBudgetPerRun)
      : current.reviewBudgetPerRun
    const next = { reworkMode, reviewBudgetPerRun }
    return this.#exclusive(async () => {
      this.data.evaluate = next
      await writeJsonAtomic(this.filePath, this.data)
      return { ...next }
    })
  }

  /**
   * 改评审配置并落盘。
   * @param {any} patch
   * @returns {Promise<ReviewConfig>}
   */
  async setReview(patch) {
    const next = mergeReviewConfig(this.data.review, patch)
    return this.#exclusive(async () => {
      this.data.review = next
      await writeJsonAtomic(this.filePath, this.data)
      return { ...next }
    })
  }

  /**
   * 清空评审配置（面板「清除」按钮）。
   * @returns {Promise<ReviewConfig>}
   */
  async clearReview() {
    return this.setReview({ endpoint: '', model: '', key: '', enabled: false })
  }

  /**
   * 串行化写（同 store 的规矩：失败不阻断后一个）。
   * @template T
   * @param {() => Promise<T> | T} task
   * @returns {Promise<T>}
   */
  #exclusive(task) {
    const run = this.queue.then(task, task)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** 原子落盘。 */
  async save() {
    await mkdir(dirname(this.filePath), { recursive: true })
    await writeJsonAtomic(this.filePath, this.data)
  }

  /**
   * 测试用：删掉设置文件（下一次 open 会重建）。
   * @returns {Promise<void>}
   */
  async remove() {
    await rm(this.filePath, { force: true })
  }
}

/**
 * 便捷入口。
 * @param {{ dir?: string }} [options]
 * @returns {Promise<SettingsStore>}
 */
export function openSettings(options = {}) {
  return SettingsStore.open(options)
}
