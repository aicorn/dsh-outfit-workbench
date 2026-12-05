/**
 * 本地存储：`data/index.json` 一份索引 + `data/assets/<id>/` 放原图与缩略图。
 *
 * 三条硬约束（架构 §3.3）：
 * 1. 原子写：临时文件 + rename，绝不出现半个 JSON；
 * 2. 单写队列：所有改动串行化，10 个并发写不会互相覆盖或写坏；
 * 3. 校验在领域层，存储层只落「已经校验过的对象」——非法输入抛错且不落盘。
 */
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { OutfitError, assertOutfit } from '../domain/errors.js'
import { createAsset, updateAssetRecord } from '../domain/asset.js'
import { createTag, countTagUsage } from '../domain/tag.js'
import { createRecipe } from '../domain/recipe.js'
import { createRun, createStageRun, transitionRun, transitionStageRun } from '../domain/run.js'
import { writeBinaryAtomic, writeJsonAtomic } from './atomic.js'

/** 索引格式版本（迁移时按它分支）。 */
export const INDEX_VERSION = 1

/** 索引文件名。 */
export const INDEX_FILE = 'index.json'

/** 素材文件目录名。 */
export const ASSETS_DIR = 'assets'

/**
 * 空索引（六张表都是「id → 记录」的对象，迁移 SQLite 时一一对应）。
 * @returns {{ version: number, assets: Record<string, any>, tags: Record<string, any>, recipes: Record<string, any>, runs: Record<string, any>, stageRuns: Record<string, any> }}
 */
export function emptyIndex() {
  return { version: INDEX_VERSION, assets: {}, tags: {}, recipes: {}, runs: {}, stageRuns: {} }
}

/**
 * 打开（或初始化）一个本地库。
 */
export class OutfitStore {
  /**
   * @param {string} dataDir 绝对路径，通常就是仓库里的 `data/`
   * @param {ReturnType<typeof emptyIndex>} index
   */
  constructor(dataDir, index) {
    this.dataDir = dataDir
    this.index = index
    /** @type {Promise<unknown>} 单写队列：所有改动排在这一条链上 */
    this.queue = Promise.resolve()
    /** 已经落盘的次数（测试用来确认「真的写了」）。 */
    this.writeCount = 0
  }

  /**
   * 打开库：没有索引就建一个空的；索引损坏就抛错（绝不覆盖原文件）。
   * @param {{ dir?: string }} [options]
   * @returns {Promise<OutfitStore>}
   */
  static async open(options = {}) {
    const dir = options.dir ?? 'data'
    await mkdir(dir, { recursive: true })
    await mkdir(join(dir, ASSETS_DIR), { recursive: true })

    const indexPath = join(dir, INDEX_FILE)
    let text
    try {
      text = await readFile(indexPath, 'utf8')
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error
      const store = new OutfitStore(dir, emptyIndex())
      await store.save()
      return store
    }

    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new OutfitError(
        'index-corrupt',
        `${indexPath} 不是合法 JSON（${/** @type {Error} */ (error).message}）；为避免丢数据，本次不覆盖它`,
        { path: indexPath },
      )
    }
    if (parsed?.version !== INDEX_VERSION) {
      throw new OutfitError('index-version', `索引版本 ${parsed?.version} 不认识（本版本只认 ${INDEX_VERSION}）`, {
        path: indexPath,
        version: parsed?.version,
      })
    }
    const index = { ...emptyIndex(), ...parsed }
    return new OutfitStore(dir, index)
  }

  /** 索引文件的完整路径。 */
  get indexPath() {
    return join(this.dataDir, INDEX_FILE)
  }

  /**
   * 某条素材的文件目录。
   * @param {string} assetId
   * @returns {string}
   */
  assetDir(assetId) {
    return join(this.dataDir, ASSETS_DIR, assetId)
  }

  /**
   * 串行化：前一个任务失败也不阻断后一个（否则一次校验失败会卡死整个队列）。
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

  /**
   * 原子写索引（排队进行，不会两次写交叉）。
   * @returns {Promise<void>}
   */
  async save() {
    return this.#exclusive(async () => {
      await writeJsonAtomic(this.indexPath, this.index)
      this.writeCount += 1
    })
  }

  /**
   * 改索引：先校验并改内存，再原子落盘；校验失败时内存与磁盘都不变。
   * @template T
   * @param {(index: ReturnType<typeof emptyIndex>) => T} mutate
   * @returns {Promise<T>}
   */
  async #mutate(mutate) {
    return this.#exclusive(async () => {
      const result = mutate(this.index)
      await writeJsonAtomic(this.indexPath, this.index)
      this.writeCount += 1
      return result
    })
  }

  /** 按素材引用重算每个标签的使用数（不信任存下来的旧值）。 */
  #recalcTagCounts() {
    const counts = countTagUsage(Object.values(this.index.assets))
    for (const tag of Object.values(this.index.tags)) {
      tag.count = counts.get(tag.id) ?? 0
    }
  }

  // ─── 素材 ───────────────────────────────────────────────────────────────

  /**
   * 新增素材（非法 slot 会抛 `invalid-slot`，且不会落盘）。
   * @param {Record<string, any>} input
   * @returns {Promise<any>}
   */
  async addAsset(input) {
    const asset = createAsset(input) // 校验在落盘之前
    return this.#mutate((index) => {
      assertOutfit(!index.assets[asset.id], 'duplicate-id', `素材 id 已存在：${asset.id}`, { id: asset.id })
      index.assets[asset.id] = asset
      this.#recalcTagCounts()
      return { ...asset }
    })
  }

  /**
   * @param {string} id
   * @returns {any}
   */
  getAsset(id) {
    const asset = this.index.assets[id]
    if (asset === undefined) throw new OutfitError('not-found', `取不到素材：${id}`, { id })
    return { ...asset }
  }

  /**
   * 列素材：可按槽位 / 标签筛，默认隐藏软删除的。
   * @param {{ slot?: string, tag?: string, includeArchived?: boolean }} [filter]
   * @returns {any[]}
   */
  listAssets(filter = {}) {
    return Object.values(this.index.assets)
      .filter((asset) => (filter.slot === undefined ? true : asset.slot === filter.slot))
      .filter((asset) => (filter.tag === undefined ? true : asset.tags.includes(filter.tag)))
      .filter((asset) => (filter.includeArchived === true ? true : asset.archived !== true))
      .sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt.localeCompare(b.createdAt)))
      .map((asset) => ({ ...asset }))
  }

  /**
   * 改素材（同一次校验，非法值抛错且不落盘）。
   * @param {string} id
   * @param {Record<string, any>} patch
   * @returns {Promise<any>}
   */
  async updateAsset(id, patch) {
    const current = this.index.assets[id]
    if (current === undefined) throw new OutfitError('not-found', `取不到素材：${id}`, { id })
    const next = updateAssetRecord(current, patch)
    return this.#mutate((index) => {
      index.assets[id] = next
      this.#recalcTagCounts()
      return { ...next }
    })
  }

  /**
   * 软删除：`archived=true`，列表默认隐藏，历史 Run 的引用仍在。
   * @param {string} id
   * @returns {Promise<any>}
   */
  async archiveAsset(id) {
    return this.updateAsset(id, { archived: true })
  }

  /**
   * 硬删除：索引与文件一起删（软删除是图库页面的默认动作，T2）。
   * @param {string} id
   * @returns {Promise<void>}
   */
  async removeAsset(id) {
    await this.#mutate((index) => {
      assertOutfit(index.assets[id] !== undefined, 'not-found', `取不到素材：${id}`, { id })
      delete index.assets[id]
      this.#recalcTagCounts()
    })
    await rm(this.assetDir(id), { recursive: true, force: true })
  }

  /**
   * 写素材文件（原图 / 预览 / 缩略图），返回相对 `data/assets/<id>/` 的文件名。
   * @param {string} assetId
   * @param {string} fileName
   * @param {Buffer|Uint8Array|string} data
   * @returns {Promise<string>}
   */
  async putAssetFile(assetId, fileName, data) {
    const dir = this.assetDir(assetId)
    await mkdir(dir, { recursive: true })
    await writeBinaryAtomic(join(dir, fileName), data)
    return fileName
  }

  // ─── 标签 ───────────────────────────────────────────────────────────────

  /**
   * @param {Record<string, any>} input
   * @returns {Promise<any>}
   */
  async addTag(input) {
    const tag = createTag(input)
    return this.#mutate((index) => {
      assertOutfit(!index.tags[tag.id], 'duplicate-id', `标签 id 已存在：${tag.id}`, { id: tag.id })
      const duplicated = Object.values(index.tags).some(
        (existing) => existing.name.toLowerCase() === tag.name.toLowerCase() && existing.dimension === tag.dimension,
      )
      assertOutfit(!duplicated, 'duplicate-tag', `同一维度下已有同名标签：${tag.name}`, { name: tag.name, dimension: tag.dimension })
      index.tags[tag.id] = tag
      this.#recalcTagCounts()
      return { ...tag }
    })
  }

  /**
   * @param {string} id
   * @returns {any}
   */
  getTag(id) {
    const tag = this.index.tags[id]
    if (tag === undefined) throw new OutfitError('not-found', `取不到标签：${id}`, { id })
    return { ...tag }
  }

  /** @returns {any[]} */
  listTags() {
    return Object.values(this.index.tags)
      .slice()
      .sort((a, b) => a.dimension.localeCompare(b.dimension) || a.name.localeCompare(b.name))
      .map((tag) => ({ ...tag }))
  }

  /**
   * 删标签：级联清掉素材上的引用，不留悬空 id。
   * @param {string} id
   * @returns {Promise<void>}
   */
  async removeTag(id) {
    return this.#mutate((index) => {
      assertOutfit(index.tags[id] !== undefined, 'not-found', `取不到标签：${id}`, { id })
      delete index.tags[id]
      for (const asset of Object.values(index.assets)) {
        asset.tags = asset.tags.filter((tagId) => tagId !== id)
      }
      this.#recalcTagCounts()
    })
  }

  // ─── 配方 ───────────────────────────────────────────────────────────────

  /**
   * @param {Record<string, any>} input
   * @returns {Promise<any>}
   */
  async addRecipe(input) {
    const recipe = createRecipe(input)
    return this.#mutate((index) => {
      assertOutfit(!index.recipes[recipe.id], 'duplicate-id', `配方 id 已存在：${recipe.id}`, { id: recipe.id })
      index.recipes[recipe.id] = recipe
      return { ...recipe }
    })
  }

  /**
   * @param {string} id
   * @returns {any}
   */
  getRecipe(id) {
    const recipe = this.index.recipes[id]
    if (recipe === undefined) throw new OutfitError('not-found', `取不到配方：${id}`, { id })
    return { ...recipe }
  }

  // ─── 生成记录（Run） / 段记录（StageRun） ───────────────────────────────

  /**
   * @param {Record<string, any>} input
   * @returns {Promise<any>}
   */
  async addRun(input) {
    const run = createRun(input)
    return this.#mutate((index) => {
      assertOutfit(index.recipes[run.recipeId] !== undefined, 'not-found', `配方不存在：${run.recipeId}`, {
        recipeId: run.recipeId,
      })
      assertOutfit(!index.runs[run.id], 'duplicate-id', `生成记录 id 已存在：${run.id}`, { id: run.id })
      index.runs[run.id] = run
      return { ...run }
    })
  }

  /**
   * @param {string} id
   * @returns {any}
   */
  getRun(id) {
    const run = this.index.runs[id]
    if (run === undefined) throw new OutfitError('not-found', `取不到生成记录：${id}`, { id })
    return { ...run }
  }

  /**
   * @param {{ status?: string }} [filter]
   * @returns {any[]}
   */
  listRuns(filter = {}) {
    return Object.values(this.index.runs)
      .filter((run) => (filter.status === undefined ? true : run.status === filter.status))
      .sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : b.createdAt.localeCompare(a.createdAt)))
      .map((run) => ({ ...run }))
  }

  /**
   * 状态跳转（非法跳转抛 `illegal-transition` 且不落盘）。
   * @param {string} id
   * @param {string} next
   * @param {{ at?: string, stage?: string|null, error?: { kind: string, message: string } | null }} [options]
   * @returns {Promise<any>}
   */
  async transitionRun(id, next, options = {}) {
    const current = this.index.runs[id]
    if (current === undefined) throw new OutfitError('not-found', `取不到生成记录：${id}`, { id })
    const updated = transitionRun(current, next, options)
    return this.#mutate((index) => {
      index.runs[id] = updated
      return { ...updated }
    })
  }

  /**
   * @param {Record<string, any>} input
   * @returns {Promise<any>}
   */
  async addStageRun(input) {
    const stageRun = createStageRun(input)
    return this.#mutate((index) => {
      assertOutfit(index.runs[stageRun.runId] !== undefined, 'not-found', `生成记录不存在：${stageRun.runId}`, {
        runId: stageRun.runId,
      })
      assertOutfit(!index.stageRuns[stageRun.id], 'duplicate-id', `段记录 id 已存在：${stageRun.id}`, { id: stageRun.id })
      index.stageRuns[stageRun.id] = stageRun
      return { ...stageRun }
    })
  }

  /**
   * @param {string} id
   * @returns {any}
   */
  getStageRun(id) {
    const stageRun = this.index.stageRuns[id]
    if (stageRun === undefined) throw new OutfitError('not-found', `取不到段记录：${id}`, { id })
    return { ...stageRun }
  }

  /**
   * 某条生成记录的全部段（按 P1→P4 排）。
   * @param {string} runId
   * @returns {any[]}
   */
  listStageRuns(runId) {
    return Object.values(this.index.stageRuns)
      .filter((stageRun) => stageRun.runId === runId)
      .sort((a, b) => a.stage.localeCompare(b.stage) || a.attemptNo - b.attemptNo)
      .map((stageRun) => ({ ...stageRun }))
  }

  /**
   * 段状态跳转（非法跳转抛错且不落盘）。
   * @param {string} id
   * @param {string} next
   * @param {{ at?: string|null, outputPath?: string|null, error?: any }} [options]
   * @returns {Promise<any>}
   */
  async transitionStageRun(id, next, options = {}) {
    const current = this.index.stageRuns[id]
    if (current === undefined) throw new OutfitError('not-found', `取不到段记录：${id}`, { id })
    const updated = transitionStageRun(current, next, options)
    return this.#mutate((index) => {
      index.stageRuns[id] = updated
      return { ...updated }
    })
  }

  // ─── 概览 ───────────────────────────────────────────────────────────────

  /**
   * 面板占位要用的计数（只读）。
   * @returns {{ assets: number, assetsBySlot: Record<string, number>, tags: number, runs: number, runsByStatus: Record<string, number> }}
   */
  stats() {
    const assetsBySlot = {}
    for (const asset of Object.values(this.index.assets)) {
      if (asset.archived === true) continue
      assetsBySlot[asset.slot] = (assetsBySlot[asset.slot] ?? 0) + 1
    }
    const runsByStatus = {}
    for (const run of Object.values(this.index.runs)) {
      runsByStatus[run.status] = (runsByStatus[run.status] ?? 0) + 1
    }
    return {
      assets: Object.values(this.index.assets).filter((asset) => asset.archived !== true).length,
      assetsBySlot,
      tags: Object.keys(this.index.tags).length,
      runs: Object.keys(this.index.runs).length,
      runsByStatus,
    }
  }
}

/**
 * 便捷入口：`const store = await openStore({ dir: 'data' })`。
 * @param {{ dir?: string }} [options]
 * @returns {Promise<OutfitStore>}
 */
export function openStore(options = {}) {
  return OutfitStore.open(options)
}
