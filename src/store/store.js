/**
 * 本地存储：`data/index.json` 一份索引 + `data/assets/<id>/` 放原图与缩略图。
 *
 * 三条硬约束（架构 §3.3）：
 * 1. 原子写：临时文件 + rename，绝不出现半个 JSON；
 * 2. 单写队列：所有改动串行化，10 个并发写不会互相覆盖或写坏；
 * 3. 校验在领域层，存储层只落「已经校验过的对象」——非法输入抛错且不落盘。
 */
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { OutfitError, assertOutfit } from '../domain/errors.js'
import { createAsset, updateAssetRecord } from '../domain/asset.js'
import { createTag, countTagUsage, hasSameNameTag, normalizeTagName } from '../domain/tag.js'
import { slotsOfGroup } from '../domain/slots.js'
import { createRecipe } from '../domain/recipe.js'
import { createRating, normalizeFinding } from '../domain/rubric.js'
import {
  createRun,
  createStageRun,
  patchRunRecord,
  patchStageRunRecord,
  transitionRun,
  transitionStageRun,
} from '../domain/run.js'
import { writeBinaryAtomic, writeJsonAtomic } from './atomic.js'

/** 索引格式版本（迁移时按它分支）。 */
export const INDEX_VERSION = 1

/** 索引文件名。 */
export const INDEX_FILE = 'index.json'

/** 素材文件目录名。 */
export const ASSETS_DIR = 'assets'

/**
 * 空索引（九张表都是「id → 记录」的对象，迁移 SQLite 时一一对应）。
 * 本任务新增三张表：`flowVersions`（流程版本快照）/ `batches`（素材批次）/ `experiments`（对照实验）+ 审计日志。
 * @returns {{ version: number, assets: Record<string, any>, tags: Record<string, any>, recipes: Record<string, any>, runs: Record<string, any>, stageRuns: Record<string, any>, flowVersions: Record<string, any>, batches: Record<string, any>, experiments: Record<string, any>, audit: any[] }}
 */
export function emptyIndex() {
  return {
    version: INDEX_VERSION,
    assets: {},
    tags: {},
    recipes: {},
    runs: {},
    stageRuns: {},
    flowVersions: {},
    batches: {},
    experiments: {},
    audit: [],
  }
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
    /** 最近一次读到 / 写下的磁盘指纹（`mtime:size`），用来发现别的进程改过。 */
    this.diskStamp = null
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
    const store = new OutfitStore(dir, index)
    store.diskStamp = await store.#stampOf()
    return store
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
      this.diskStamp = await this.#stampOf()
      this.writeCount += 1
    })
  }

  /**
   * 改索引：**先跟磁盘对齐**（别的进程写过就重读），再校验并改内存，最后原子落盘。
   *
   * 为什么要先对齐：插件面板、命令行脚本、验收脚本都可能同时开着一份 `index.json`。
   * 不重读就会拿着启动时的旧内存盖回去，把别人刚写的记录整段抹掉（T4 真机验收时踩到过）。
   *
   * @template T
   * @param {(index: ReturnType<typeof emptyIndex>) => T} mutate
   * @returns {Promise<T>}
   */
  async #mutate(mutate) {
    return this.#exclusive(async () => {
      await this.#reloadIfChanged()
      const result = mutate(this.index)
      await writeJsonAtomic(this.indexPath, this.index)
      this.diskStamp = await this.#stampOf()
      this.writeCount += 1
      return result
    })
  }

  /**
   * 磁盘上的索引指纹（mtime + 大小）；拿不到就是 `missing`。
   * @returns {Promise<string>}
   */
  async #stampOf() {
    const info = await stat(this.indexPath).catch(() => null)
    return info === null ? 'missing' : `${info.mtimeMs}:${info.size}`
  }

  /**
   * 磁盘变了就把索引重读进当前实例（**不换对象**：流水线持有的是同一份 store）。
   * 只在写队列里调用，避免和落盘交叉。
   * @returns {Promise<boolean>} 是否真的重读了
   */
  async #reloadIfChanged() {
    const stamp = await this.#stampOf()
    if (stamp === this.diskStamp) return false
    let text
    try {
      text = await readFile(this.indexPath, 'utf8')
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error
      this.index = emptyIndex()
      this.diskStamp = 'missing'
      return true
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new OutfitError(
        'index-corrupt',
        `${this.indexPath} 不是合法 JSON（${/** @type {Error} */ (error).message}）；为避免丢数据，本次不覆盖它`,
        { path: this.indexPath },
      )
    }
    if (parsed?.version !== INDEX_VERSION) {
      throw new OutfitError('index-version', `索引版本 ${parsed?.version} 不认识（本版本只认 ${INDEX_VERSION}）`, {
        path: this.indexPath,
        version: parsed?.version,
      })
    }
    this.index = { ...emptyIndex(), ...parsed }
    this.diskStamp = stamp
    return true
  }

  /**
   * 对外：读之前跟磁盘对齐（面板每次请求调一次就够；已是最新时只多一次 stat）。
   * @returns {Promise<boolean>}
   */
  async refresh() {
    return this.#exclusive(() => this.#reloadIfChanged())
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
   * 列素材：可按槽位 / 分区 / 标签组合 / 文件名筛，默认隐藏软删除的。
   * @param {{
   *   slot?: string,
   *   slots?: string[],
   *   group?: string,
   *   tag?: string,
   *   tags?: string[],
   *   q?: string,
   *   includeArchived?: boolean,
   * }} [filter]
   * @returns {any[]}
   */
  listAssets(filter = {}) {
    const slots = new Set(filter.slots ?? (filter.slot === undefined ? [] : [filter.slot]))
    if (filter.group !== undefined) {
      for (const slot of slotsOfGroup(filter.group)) slots.add(slot)
    }
    const requiredTags = filter.tags ?? (filter.tag === undefined ? [] : [filter.tag])
    const keyword = typeof filter.q === 'string' ? filter.q.trim().toLowerCase() : ''

    return Object.values(this.index.assets)
      .filter((asset) => (slots.size === 0 ? true : slots.has(asset.slot)))
      .filter((asset) => requiredTags.every((tagId) => asset.tags.includes(tagId)))
      .filter((asset) => {
        if (keyword === '') return true
        const name = typeof asset.fileName === 'string' ? asset.fileName.toLowerCase() : ''
        return name.includes(keyword) || asset.id.toLowerCase().includes(keyword)
      })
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
   * 这条素材被哪些历史记录引用过（生成结果 / 段输入的素材）。
   * 有引用就不能物理删，否则历史记录会断图（架构 §3.3）。
   * @param {string} assetId
   * @returns {{ runs: string[], stageRuns: string[], total: number }}
   */
  assetReferences(assetId) {
    const runs = Object.values(this.index.runs)
      .filter((run) => (run.outputs ?? []).includes(assetId))
      .map((run) => run.id)
    const stageRuns = Object.values(this.index.stageRuns)
      .filter((stageRun) => (stageRun.inputAssetIds ?? []).includes(assetId))
      .map((stageRun) => stageRun.id)
    return { runs, stageRuns, total: runs.length + stageRuns.length }
  }

  /**
   * 删除素材：被历史引用过 → 归档（软删除，历史仍能打开原图）；没引用 → 连同文件物理删。
   * @param {string} id
   * @param {{ force?: boolean }} [options] force=true 时无视引用直接物理删（维护命令用，界面上不暴露）
   * @returns {Promise<{ id: string, mode: 'archived'|'purged', references: { runs: string[], stageRuns: string[], total: number } }>}
   */
  async deleteAsset(id, options = {}) {
    const references = this.assetReferences(id)
    if (references.total > 0 && options.force !== true) {
      await this.archiveAsset(id)
      return { id, mode: 'archived', references }
    }
    await this.removeAsset(id)
    return { id, mode: 'purged', references }
  }

  /**
   * 批量改素材（移动槽位 / 加标签 / 去标签 / 归档）：一次落盘，失败整批不生效。
   * @param {string[]} ids
   * @param {{ slot?: string, addTags?: string[], removeTags?: string[], archived?: boolean }} patch
   * @returns {Promise<{ updated: string[] }>}
   */
  async updateAssets(ids, patch = {}) {
    const unique = [...new Set(ids)]
    assertOutfit(unique.length > 0, 'invalid-asset', '批量操作至少要选一条素材')
    return this.#mutate((index) => {
      const add = patch.addTags ?? []
      for (const tagId of add) {
        assertOutfit(index.tags[tagId] !== undefined, 'not-found', `取不到标签：${tagId}`, { id: tagId })
      }
      const remove = new Set(patch.removeTags ?? [])
      /** @type {{ id: string, next: any }[]} */
      const planned = []
      for (const id of unique) {
        const current = index.assets[id]
        assertOutfit(current !== undefined, 'not-found', `取不到素材：${id}`, { id })
        const nextTags = current.tags.filter((tagId) => !remove.has(tagId))
        for (const tagId of add) if (!nextTags.includes(tagId)) nextTags.push(tagId)
        planned.push({
          id,
          next: updateAssetRecord(current, {
            ...(patch.slot === undefined ? {} : { slot: patch.slot }),
            ...(patch.archived === undefined ? {} : { archived: patch.archived }),
            tags: nextTags,
          }),
        })
      }
      for (const item of planned) index.assets[item.id] = item.next
      this.#recalcTagCounts()
      return { updated: unique }
    })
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

  /**
   * 重命名标签（素材引用的是 id，所以改名字会自动同步到所有图片上）。
   * @param {string} id
   * @param {string} nextName
   * @returns {Promise<any>} 改完的标签
   */
  async renameTag(id, nextName) {
    const name = normalizeTagName(nextName)
    assertOutfit(name.length > 0, 'invalid-tag', '标签名不能为空', { id })
    return this.#mutate((index) => {
      const tag = index.tags[id]
      assertOutfit(tag !== undefined, 'not-found', `取不到标签：${id}`, { id })
      assertOutfit(
        !hasSameNameTag(Object.values(index.tags), name, tag.dimension, id),
        'duplicate-tag',
        `「${tag.dimension}」里已经有同名标签：${name}`,
        { name, dimension: tag.dimension },
      )
      tag.name = name
      return { ...tag }
    })
  }

  /**
   * 改标签（名字 / 色块）：名字走重命名规则，色块只做格式收敛。
   * @param {string} id
   * @param {{ name?: string, color?: string|null }} patch
   * @returns {Promise<any>}
   */
  async updateTag(id, patch = {}) {
    const name = patch.name === undefined ? undefined : normalizeTagName(patch.name)
    if (name !== undefined) assertOutfit(name.length > 0, 'invalid-tag', '标签名不能为空', { id })
    return this.#mutate((index) => {
      const tag = index.tags[id]
      assertOutfit(tag !== undefined, 'not-found', `取不到标签：${id}`, { id })
      if (name !== undefined) {
        assertOutfit(
          !hasSameNameTag(Object.values(index.tags), name, tag.dimension, id),
          'duplicate-tag',
          `同一维度里已经有同名标签：${name}`,
          { name, dimension: tag.dimension },
        )
        tag.name = name
      }
      if (patch.color !== undefined) {
        tag.color = typeof patch.color === 'string' && patch.color.length > 0 ? patch.color : null
      }
      return { ...tag }
    })
  }

  /**
   * 合并标签：把 `fromIds` 全并进 `intoId`，素材引用去重，被并掉的标签删除，使用数重算。
   * @param {string[]} fromIds
   * @param {string} intoId
   * @returns {Promise<{ into: any, removed: string[], movedAssets: number }>}
   */
  async mergeTags(fromIds, intoId) {
    const sources = [...new Set(fromIds)].filter((id) => id !== intoId)
    assertOutfit(sources.length > 0, 'invalid-merge', '合并至少要给一个「被并掉的标签」，且不能是目标标签自己', { fromIds, intoId })
    return this.#mutate((index) => {
      const target = index.tags[intoId]
      assertOutfit(target !== undefined, 'not-found', `取不到合并目标标签：${intoId}`, { intoId })
      for (const id of sources) {
        assertOutfit(index.tags[id] !== undefined, 'not-found', `取不到要合并的标签：${id}`, { id })
      }
      const sourceSet = new Set(sources)
      let movedAssets = 0
      for (const asset of Object.values(index.assets)) {
        if (!asset.tags.some((tagId) => sourceSet.has(tagId))) continue
        const next = asset.tags.filter((tagId) => !sourceSet.has(tagId))
        if (!next.includes(intoId)) next.push(intoId)
        asset.tags = [...new Set(next)]
        movedAssets += 1
      }
      for (const id of sources) delete index.tags[id]
      this.#recalcTagCounts()
      return { into: { ...target }, removed: sources, movedAssets }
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
   * @param {{ status?: string, stage?: string, includeArchived?: boolean, limit?: number }} [filter]
   * @returns {any[]}
   */
  listRuns(filter = {}) {
    return Object.values(this.index.runs)
      .filter((run) => (filter.status === undefined ? true : run.status === filter.status))
      .filter((run) => (filter.stage === undefined ? true : run.stage === filter.stage))
      .filter((run) => (filter.includeArchived === true ? true : run.archived !== true))
      .sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : b.createdAt.localeCompare(a.createdAt)))
      .slice(0, Number.isInteger(filter.limit) && filter.limit > 0 ? filter.limit : undefined)
      .map((run) => ({ ...run }))
  }

  /**
   * 改生成记录的非状态字段（标题 / 产出 / 调用计数 / 成本备注 / 归档）。
   * @param {string} id
   * @param {Record<string, any>} patch
   * @returns {Promise<any>}
   */
  async patchRun(id, patch) {
    const current = this.index.runs[id]
    if (current === undefined) throw new OutfitError('not-found', `取不到生成记录：${id}`, { id })
    const updated = patchRunRecord(current, patch)
    return this.#mutate((index) => {
      index.runs[id] = updated
      return { ...updated }
    })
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

  /**
   * 改段记录的非状态字段（调用记录 / 缓存命中 / 产出路径 / 说明 / 评审）。
   * @param {string} id
   * @param {Record<string, any>} patch
   * @returns {Promise<any>}
   */
  async patchStageRun(id, patch) {
    const current = this.index.stageRuns[id]
    if (current === undefined) throw new OutfitError('not-found', `取不到段记录：${id}`, { id })
    const updated = patchStageRunRecord(current, patch)
    return this.#mutate((index) => {
      index.stageRuns[id] = updated
      return { ...updated }
    })
  }

  /**
   * 给某一段的某个产物追加一条评分（人工 / Agent）。
   *
   * 三条规矩：
   * 1. 必须钉到具体产物（`artifactId`）与第几次尝试——多候选时不能糊在一起；
   * 2. **人工首评永久留存**：某个产物第一次的人工分标 `firstHuman:true`，之后改分只追加新记录；
   * 3. 只能评「有产物且成功」的段，别的状态直接报错（不产生空分数）。
   *
   * @param {string} runId
   * @param {string} stageId
   * @param {{ source: 'human'|'agent', score: any, note?: string, model?: string|null, artifactId: string, attemptNo: number, finding?: any, at: string }} input
   * @returns {Promise<any>}
   */
  /**
   * 存全流程诊断结论（Run 级；揭晓与否由出口层脱敏决定）。
   * @param {string} id
   * @param {any} diagnosis
   * @returns {Promise<any>}
   */
  async setRunDiagnosis(id, diagnosis) {
    return this.#mutate((index) => {
      const run = index.runs[id]
      assertOutfit(run !== undefined, 'not-found', `取不到生成记录：${id}`, { id })
      run.diagnosis = diagnosis
      return { ...run }
    })
  }

  async appendStageRating(runId, stageId, input) {
    const rating = createRating(input)
    return this.#mutate((index) => {
      const stage = index.stageRuns[stageId]
      assertOutfit(stage?.runId === runId, 'not-found', '找不到本次生成中的阶段记录')
      assertOutfit(stage.status === 'succeeded' && Boolean(stage.outputPath), 'invalid-stage', '该阶段没有可评分的产物')
      const ratings = Array.isArray(stage.ratings) ? stage.ratings : []
      const hasFirstHuman = ratings.some((item) => item.source === 'human'
        && item.artifactId === rating.artifactId
        && item.firstHuman === true)
      const next = {
        ...rating,
        firstHuman: rating.source === 'human' && !hasFirstHuman,
      }
      stage.ratings = [...ratings, next]
      return next
    })
  }

  /**
   * 人工裁决（可用 / 需返工 + 缺陷定位），按产物独立记。
   * @param {string} runId
   * @param {string} stageId
   * @param {{ artifactId: string, verdict: 'usable'|'rework', finding?: any, note?: string, at: string }} input
   * @returns {Promise<any>}
   */
  async appendStageDecision(runId, stageId, input) {
    assertOutfit(input?.verdict === 'usable' || input?.verdict === 'rework', 'invalid-decision', '裁决只接受 usable / rework')
    assertOutfit(typeof input?.artifactId === 'string' && input.artifactId.length > 0, 'invalid-decision', '裁决必须钉到具体产物（artifactId）')
    const decision = {
      artifactId: input.artifactId,
      verdict: input.verdict,
      finding: normalizeFinding(input.finding),
      note: typeof input.note === 'string' ? input.note.slice(0, 500) : '',
      at: typeof input.at === 'string' && input.at.length > 0 ? input.at : new Date(0).toISOString(),
    }
    return this.#mutate((index) => {
      const stage = index.stageRuns[stageId]
      assertOutfit(stage?.runId === runId, 'not-found', '找不到本次生成中的阶段记录')
      assertOutfit(stage.status === 'succeeded', 'invalid-stage', '只有跑成功的段才能裁决')
      stage.decisions = [...(Array.isArray(stage.decisions) ? stage.decisions : []), decision]
      return decision
    })
  }

  // ─── 流程版本 / 素材批次 / 对照实验 / 审计（本任务新增） ─────────────────

  /**
   * @param {string} id
   * @returns {any}
   */
  getFlowVersion(id) {
    const found = this.index.flowVersions[id]
    if (found === undefined) throw new OutfitError('not-found', `取不到流程版本：${id}`, { id })
    return { ...found, snapshot: found.snapshot }
  }

  /**
   * @returns {any[]}
   */
  listFlowVersions() {
    return Object.values(this.index.flowVersions)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)))
      .map((item) => ({ ...item }))
  }

  /**
   * 新增一个流程版本（冻结，不可改）。
   * @param {Record<string, any>} input
   * @returns {Promise<any>}
   */
  async addFlowVersion(input) {
    assertOutfit(input?.snapshot !== null && typeof input?.snapshot === 'object', 'invalid-flow', '流程版本必须有快照')
    assertOutfit(typeof input?.fingerprint === 'string' && input.fingerprint.length > 0, 'invalid-flow', '流程版本必须有指纹')
    return this.#mutate((index) => {
      assertOutfit(index.flowVersions[input.id] === undefined, 'duplicate-id', `流程版本 id 已存在：${input.id}`, { id: input.id })
      const record = {
        id: input.id,
        label: typeof input.label === 'string' ? input.label : input.id,
        fingerprint: input.fingerprint,
        snapshot: input.snapshot,
        frozen: true,
        source: typeof input.source === 'string' ? input.source : 'auto',
        createdAt: typeof input.createdAt === 'string' ? input.createdAt : new Date(0).toISOString(),
        isDefault: input.isDefault === true,
      }
      for (const item of Object.values(index.flowVersions)) item.isDefault = false
      index.flowVersions[record.id] = record
      index.audit.push({ at: record.createdAt, kind: 'flow-version-create', id: record.id, source: record.source })
      return { ...record }
    })
  }

  /**
   * 恢复某个流程版本为默认（人点才调，写审计）。
   * @param {string} id
   * @param {{ at: string, reason?: string }} options
   * @returns {Promise<any>}
   */
  async restoreFlowVersion(id, options = {}) {
    return this.#mutate((index) => {
      const target = index.flowVersions[id]
      assertOutfit(target !== undefined, 'not-found', `取不到流程版本：${id}`, { id })
      const from = Object.values(index.flowVersions).find((item) => item.isDefault === true)?.id ?? null
      for (const item of Object.values(index.flowVersions)) item.isDefault = false
      target.isDefault = true
      index.audit.push({
        at: typeof options.at === 'string' ? options.at : new Date(0).toISOString(),
        kind: 'flow-version-restore',
        from,
        to: id,
        reason: typeof options.reason === 'string' ? options.reason : '',
      })
      return { ...target }
    })
  }

  /**
   * 默认流程版本（没有就 null）。
   * @returns {any|null}
   */
  defaultFlowVersion() {
    const found = Object.values(this.index.flowVersions).find((item) => item.isDefault === true)
    return found === undefined ? null : { ...found }
  }

  /**
   * @param {string} id
   * @returns {any}
   */
  getBatch(id) {
    const found = this.index.batches[id]
    if (found === undefined) throw new OutfitError('not-found', `取不到素材批次：${id}`, { id })
    return { ...found }
  }

  /**
   * @returns {any[]}
   */
  listBatches() {
    return Object.values(this.index.batches)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((item) => ({ ...item }))
  }

  /**
   * 按指纹取批次（同素材集合复用同一批次）。
   * @param {string} fingerprint
   * @returns {any|null}
   */
  findBatchByFingerprint(fingerprint) {
    const found = Object.values(this.index.batches).find((item) => item.fingerprint === fingerprint)
    return found === undefined ? null : { ...found }
  }

  /**
   * @param {Record<string, any>} input
   * @returns {Promise<any>}
   */
  async addBatch(input) {
    assertOutfit(Array.isArray(input?.assets) && input.assets.length > 0, 'invalid-batch', '素材批次不能是空的')
    assertOutfit(typeof input?.fingerprint === 'string' && input.fingerprint.length > 0, 'invalid-batch', '素材批次必须有指纹')
    return this.#mutate((index) => {
      assertOutfit(index.batches[input.id] === undefined, 'duplicate-id', `素材批次 id 已存在：${input.id}`, { id: input.id })
      const record = {
        id: input.id,
        fingerprint: input.fingerprint,
        assets: input.assets,
        createdAt: typeof input.createdAt === 'string' ? input.createdAt : new Date(0).toISOString(),
      }
      index.batches[record.id] = record
      return { ...record }
    })
  }

  /**
   * @param {string} id
   * @returns {any}
   */
  getExperiment(id) {
    const found = this.index.experiments[id]
    if (found === undefined) throw new OutfitError('not-found', `取不到实验：${id}`, { id })
    return { ...found }
  }

  /**
   * @returns {any[]}
   */
  listExperiments() {
    return Object.values(this.index.experiments)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((item) => ({ ...item }))
  }

  /**
   * @param {Record<string, any>} input
   * @returns {Promise<any>}
   */
  async addExperiment(input) {
    assertOutfit(typeof input?.id === 'string' && input.id.length > 0, 'invalid-experiment', '实验必须有 id')
    return this.#mutate((index) => {
      assertOutfit(index.experiments[input.id] === undefined, 'duplicate-id', `实验 id 已存在：${input.id}`, { id: input.id })
      index.experiments[input.id] = input
      return { ...input }
    })
  }

  /**
   * 改实验的非结果字段（状态 / 追加配对 / 结果 / 决策）。
   * @param {string} id
   * @param {Record<string, any>} patch
   * @returns {Promise<any>}
   */
  async reserveExperimentRequest(runId, kind) {
    const belongs = (experiment) => experiment.pairs.some(pair => pair.aRunId === runId || pair.bRunId === runId)
    if (!Object.values(this.index.experiments).some(belongs)) return true
    return this.#mutate((index) => {
      const experiment = Object.values(index.experiments).find(belongs)
      if (experiment === undefined) return true
      const limit = experiment.budgetRequests?.[kind]
      const used = experiment.requestsUsed?.[kind] ?? 0
      if (limit != null && used >= limit) return false
      index.experiments[experiment.id] = {
        ...experiment,
        requestsUsed: { ...experiment.requestsUsed, [kind]: used + 1 },
      }
      return true
    })
  }

  /**
   * 删掉一条**还没开始跑**的生成记录（连同它的配方快照）。
   *
   * 用途：追加配对 / 建实验时先落草稿、再原子校验；校验被拒时要把刚建的草稿清掉，
   * 否则任务中心会留下一串没启动、也没绑定实验的孤儿记录。
   *
   * 只允许删 `draft` / `queued` 且没有任何段记录的行，避免误删跑过东西的记录。
   * @param {string} id
   * @returns {Promise<boolean>} 删掉了就是 true，本来就没有是 false
   */
  async removeRun(id) {
    return this.#mutate((index) => {
      const run = index.runs[id]
      if (run === undefined) return false
      assertOutfit(
        run.status === 'draft' || run.status === 'queued',
        'run-busy',
        `只能删还没开始跑的记录（当前状态 ${run.status}）：${id}`,
        { id, status: run.status },
      )
      const stages = Object.values(index.stageRuns).filter((stage) => stage.runId === id)
      assertOutfit(stages.length === 0, 'run-busy', `这条记录已经有段记录了，不能当草稿删掉：${id}`, { id })
      delete index.runs[id]
      // 配方是谁都不再用到的孤儿才删（同配方可能被别的记录共享）。
      const recipeId = run.recipeId
      const stillUsed = Object.values(index.runs).some((item) => item.recipeId === recipeId)
      if (!stillUsed && index.recipes[recipeId] !== undefined) delete index.recipes[recipeId]
      return true
    })
  }

  async patchExperiment(id, patch) {
    return this.#mutate((index) => {
      const current = index.experiments[id]
      assertOutfit(current !== undefined, 'not-found', `取不到实验：${id}`, { id })
      patch = typeof patch === 'function' ? patch(current) : patch
      const next = { ...current, ...patch, id: current.id }
      index.experiments[id] = next
      if (patch?.decision !== undefined) {
        index.audit.push({ at: next.decidedAt ?? new Date(0).toISOString(), kind: 'experiment-decision', id, decision: patch.decision })
      }
      return { ...next }
    })
  }

  /**
   * 审计日志（流程版本创建 / 恢复、实验采纳）。
   * @param {{ limit?: number }} [filter]
   * @returns {any[]}
   */
  listAudit(filter = {}) {
    const items = Array.isArray(this.index.audit) ? [...this.index.audit] : []
    const limit = Number.isInteger(filter.limit) && filter.limit > 0 ? filter.limit : undefined
    return (limit === undefined ? items : items.slice(-limit)).map((item) => ({ ...item }))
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
