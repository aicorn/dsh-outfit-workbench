/**
 * ModelSheet（模特底图）缓存：**省钱的关键**（架构 §4.1 / 流水线 §3）。
 *
 * 键 = `hash(faceId, poseId, aspect, model, promptVersion)`。这五项任一变动都不该复用：
 * - 换脸图 / 换姿势图 → 人不一样了；
 * - 改比例 → 构图不一样；
 * - 换模型 → 出图风格不一样；
 * - P1 模板版本变 → 提示词变了。
 *
 * 缓存文件放 `<数据目录>/modelsheets/<key>.png`，索引在 `<数据目录>/modelsheets.json`（原子写）。
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { OutfitError, assertOutfit } from '../domain/errors.js'
import { writeJsonAtomic } from '../store/atomic.js'

/** 缓存索引文件名。 */
export const MODELSHEET_FILE = 'modelsheets.json'

/** 缓存目录名。 */
export const MODELSHEET_DIR = 'modelsheets'

/** 索引版本。 */
export const MODELSHEET_VERSION = 1

/**
 * 算缓存键（16 位十六进制，够短又能一眼看出变了没）。
 * @param {{ faceId?: string, poseId?: string, aspect?: string, model?: string, promptVersion?: string }} input
 * @returns {string}
 */
export function modelsheetKey(input) {
  const parts = [input?.faceId, input?.poseId, input?.aspect, input?.model, input?.promptVersion]
  for (const [index, value] of parts.entries()) {
    assertOutfit(
      typeof value === 'string' && value.length > 0,
      'invalid-modelsheet',
      `模特底图缓存键的第 ${index + 1} 项不能为空（依次是 faceId / poseId / aspect / model / promptVersion）`,
      { index, value },
    )
  }
  const digest = createHash('sha256').update(parts.join('\u0000')).digest('hex')
  return digest.slice(0, 16)
}

/**
 * @typedef {object} ModelSheetEntry
 * @property {string} key 缓存键
 * @property {string} file 相对数据目录的路径（`modelsheets/<key>.png`）
 * @property {string} faceId
 * @property {string} poseId
 * @property {string} aspect
 * @property {string} model
 * @property {string} promptVersion
 * @property {string} runId 第一次产出它的生成记录
 * @property {string} createdAt
 */

/**
 * 模特底图缓存库。
 */
export class ModelSheetCache {
  /**
   * @param {string} dir 数据目录
   * @param {{ version: number, entries: Record<string, ModelSheetEntry> }} data
   */
  constructor(dir, data) {
    this.dir = dir
    this.data = data
    /** @type {Promise<unknown>} */
    this.queue = Promise.resolve()
  }

  /** 索引文件路径。 */
  get filePath() {
    return join(this.dir, MODELSHEET_FILE)
  }

  /**
   * 打开缓存（不存在就建空索引）。
   * @param {{ dir?: string }} [options]
   * @returns {Promise<ModelSheetCache>}
   */
  static async open(options = {}) {
    const dir = options.dir ?? 'data'
    await mkdir(join(dir, MODELSHEET_DIR), { recursive: true })
    const filePath = join(dir, MODELSHEET_FILE)
    let text
    try {
      text = await readFile(filePath, 'utf8')
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error
      const cache = new ModelSheetCache(dir, { version: MODELSHEET_VERSION, entries: {} })
      await writeJsonAtomic(filePath, cache.data)
      return cache
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      // 缓存坏了不是灾难：当成空的重新攒，但绝不悄悄覆盖原文件之外的东西。
      throw new OutfitError('modelsheet-corrupt', `${filePath} 不是合法 JSON（${/** @type {Error} */ (error).message}）`, { path: filePath })
    }
    const entries = parsed?.entries !== null && typeof parsed?.entries === 'object' ? parsed.entries : {}
    return new ModelSheetCache(dir, { version: MODELSHEET_VERSION, entries: { ...entries } })
  }

  /**
   * @param {string} key
   * @returns {ModelSheetEntry|null}
   */
  get(key) {
    const entry = this.data.entries[key]
    return entry === undefined ? null : { ...entry }
  }

  /**
   * 写一条缓存（同键覆盖）。
   * @param {ModelSheetEntry} entry
   * @returns {Promise<ModelSheetEntry>}
   */
  async put(entry) {
    assertOutfit(typeof entry?.key === 'string' && entry.key.length > 0, 'invalid-modelsheet', '缓存条目必须有 key')
    assertOutfit(typeof entry?.file === 'string' && entry.file.length > 0, 'invalid-modelsheet', '缓存条目必须有 file')
    return this.#exclusive(async () => {
      this.data.entries[entry.key] = { ...entry }
      await writeJsonAtomic(this.filePath, this.data)
      return { ...entry }
    })
  }

  /** 全部条目（面板/测试用）。 */
  all() {
    return Object.values(this.data.entries).map((entry) => ({ ...entry }))
  }

  /**
   * 缓存条目的绝对路径。
   * @param {ModelSheetEntry} entry
   * @returns {string}
   */
  absolutePath(entry) {
    return join(this.dir, entry.file)
  }

  /**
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
}

/**
 * 便捷入口。
 * @param {{ dir?: string }} [options]
 * @returns {Promise<ModelSheetCache>}
 */
export function openModelSheetCache(options = {}) {
  return ModelSheetCache.open(options)
}
