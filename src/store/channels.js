/**
 * 渠道与出图产物的本地存储。
 *
 * 两份东西、两个文件，互不干扰：
 * - `<dataDir>/channels.json`：渠道配置（含**明文密钥**）。单独一个文件、写完全身 `chmod 0600`，
 *   不进 `index.json`——索引是「素材 / 标签 / 生成记录」的库，导出、备份、测试夹具都不该带上密钥；
 * - `<dataDir>/generations/<jobId>/`：一次出图的请求摘要 + 产出的图。
 *
 * 复用 T1 的原子写（临时文件 + fsync + rename）：写一半崩掉只会留下 `.tmp-*` 垃圾。
 */
import { chmod, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  MOCK_CHANNEL_ID,
  createChannel,
  mockChannel,
  publicChannel,
  updateChannelRecord,
} from '../domain/channel.js'
import { assertOutfit } from '../domain/errors.js'
import { writeBinaryAtomic, writeJsonAtomic } from './atomic.js'

/** 渠道配置文件。 */
export const CHANNELS_FILE = 'channels.json'

/** 渠道配置格式版本。 */
export const CHANNELS_VERSION = 1

/** 出图产物目录。 */
export const GENERATIONS_DIR = 'generations'

/** 一次出图最多保留多久的任务记录（列表用；不删文件，只限制返回条数）。 */
const LIST_LIMIT = 50

/**
 * 打开（或初始化）渠道库。
 */
export class ChannelStore {
  /**
   * @param {string} dir 数据目录（与素材库同一个）
   * @param {{ version: number, channels: Record<string, any> }} data
   */
  constructor(dir, data) {
    this.dataDir = dir
    this.data = data
    /** 单写队列：channels.json 的改动串行化，避免两次写交叉。 */
    this.queue = Promise.resolve()
  }

  /**
   * @param {{ dir?: string }} [options]
   * @returns {Promise<ChannelStore>}
   */
  static async open(options = {}) {
    const dir = options.dir ?? 'data'
    await mkdir(dir, { recursive: true })
    await mkdir(join(dir, GENERATIONS_DIR), { recursive: true })
    const file = join(dir, CHANNELS_FILE)
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error
      const store = new ChannelStore(dir, { version: CHANNELS_VERSION, channels: {} })
      await store.save()
      return store
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw Object.assign(new Error(`${file} 不是合法 JSON（${/** @type {Error} */ (error).message}）；为避免丢配置，本次不覆盖它`), {
        code: 'index-corrupt',
        details: { path: file },
      })
    }
    if (parsed?.version !== CHANNELS_VERSION) {
      throw Object.assign(new Error(`渠道配置版本 ${parsed?.version} 不认识（本版本只认 ${CHANNELS_VERSION}）`), {
        code: 'index-version',
        details: { path: file, version: parsed?.version },
      })
    }
    const store = new ChannelStore(dir, { version: CHANNELS_VERSION, channels: parsed.channels ?? {} })
    await store.#markInterrupted()
    return store
  }

  /** 渠道配置文件路径。 */
  get filePath() {
    return join(this.dataDir, CHANNELS_FILE)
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

  /**
   * 落盘 + 收紧权限（Windows 上 chmod 基本是空操作，Linux / macOS 上真的生效）。
   * @returns {Promise<void>}
   */
  async save() {
    return this.#exclusive(async () => {
      await writeJsonAtomic(this.filePath, this.data)
      await chmod(this.filePath, 0o600).catch(() => {})
    })
  }

  /**
   * 进程重启时，上一次执行中的任务不可能还在跑：如实标成 `interrupted`，
   * 不假装成功（架构强调「不许静默」）。
   * @returns {Promise<void>}
   */
  async #markInterrupted() {
    let names = []
    try {
      names = await readdir(join(this.dataDir, GENERATIONS_DIR))
    } catch {
      return
    }
    for (const name of names) {
      const path = join(this.dataDir, GENERATIONS_DIR, name, 'job.json')
      let job
      try {
        job = JSON.parse(await readFile(path, 'utf8'))
      } catch {
        continue
      }
      if (job?.status === 'queued' || job?.status === 'running') {
        job.status = 'interrupted'
        job.error = {
          kind: 'upstream',
          message: '插件重启时这次调用还没结束，已标为中断（不是成功）',
          suggestion: '重新点一次出图即可；上次的花费无法追回，能力表里会记一笔。',
        }
        job.updatedAt = new Date().toISOString()
        await writeJsonAtomic(path, job)
      }
    }
  }

  // ─── 渠道 ───────────────────────────────────────────────────────────────

  /**
   * 渠道列表（第一条永远是内置 mock；真实渠道按创建时间排）。
   * @returns {any[]} 含密钥原文，只在宿主内部用
   */
  listChannels() {
    const real = Object.values(this.data.channels).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    return [mockChannel({ now: '1970-01-01T00:00:00.000Z' }), ...real.map((channel) => ({ ...channel }))]
  }

  /**
   * 给面板 / 接口看的列表（密钥已脱敏）。
   * @returns {any[]}
   */
  listPublicChannels() {
    return this.listChannels().map(publicChannel)
  }

  /**
   * @param {string} id
   * @returns {any} 含密钥原文
   */
  getChannel(id) {
    if (id === MOCK_CHANNEL_ID) return mockChannel()
    const channel = this.data.channels[id]
    assertOutfit(channel !== undefined, 'not-found', `取不到渠道：${id}`, { id })
    return { ...channel }
  }

  /**
   * 新建渠道。
   * @param {Record<string, unknown>} input
   * @param {{ id: string, now?: string }} meta
   * @returns {Promise<any>} 返回**脱敏**后的渠道（密钥不回显）
   */
  async addChannel(input, meta) {
    const now = meta?.now ?? new Date().toISOString()
    const channel = createChannel(input, { id: meta.id, now })
    await this.#exclusive(async () => {
      assertOutfit(this.data.channels[channel.id] === undefined, 'duplicate-id', `渠道 id 已存在：${channel.id}`, { id: channel.id })
      this.data.channels[channel.id] = channel
      await writeJsonAtomic(this.filePath, this.data)
      await chmod(this.filePath, 0o600).catch(() => {})
    })
    return publicChannel(channel)
  }

  /**
   * 改渠道：`key` 不传就保持原值（面板显示脱敏值，回传不会把密钥清空）。
   * @param {string} id
   * @param {Record<string, unknown>} patch
   * @param {{ now?: string }} [options]
   * @returns {Promise<any>} 脱敏后的渠道
   */
  async updateChannel(id, patch, options = {}) {
    assertOutfit(id !== MOCK_CHANNEL_ID, 'invalid-channel', '内置 mock 渠道不能改', { id })
    const now = options.now ?? new Date().toISOString()
    /** @type {any} */
    let updated
    await this.#exclusive(async () => {
      const current = this.data.channels[id]
      assertOutfit(current !== undefined, 'not-found', `取不到渠道：${id}`, { id })
      updated = updateChannelRecord(current, patch, { now })
      this.data.channels[id] = updated
      await writeJsonAtomic(this.filePath, this.data)
      await chmod(this.filePath, 0o600).catch(() => {})
    })
    return publicChannel(updated)
  }

  /**
   * 删渠道（连带它的出图记录文件不动，历史还能看）。
   * @param {string} id
   * @returns {Promise<void>}
   */
  async removeChannel(id) {
    assertOutfit(id !== MOCK_CHANNEL_ID, 'invalid-channel', '内置 mock 渠道不能删', { id })
    await this.#exclusive(async () => {
      assertOutfit(this.data.channels[id] !== undefined, 'not-found', `取不到渠道：${id}`, { id })
      delete this.data.channels[id]
      await writeJsonAtomic(this.filePath, this.data)
      await chmod(this.filePath, 0o600).catch(() => {})
    })
  }

  // ─── 出图任务 ───────────────────────────────────────────────────────────

  /**
   * 某次出图的目录。
   * @param {string} jobId
   * @returns {string}
   */
  jobDir(jobId) {
    assertOutfit(/^[A-Za-z0-9_-]{1,80}$/.test(jobId), 'invalid-job', `任务 id 不合法：${jobId}`, { jobId })
    return join(this.dataDir, GENERATIONS_DIR, jobId)
  }

  /**
   * 落盘一张产出图（文件名由调用方定，含序号，天然不覆盖）。
   * @param {string} jobId
   * @param {string} fileName
   * @param {Uint8Array|Buffer} bytes
   * @returns {Promise<string>}
   */
  async writeOutput(jobId, fileName, bytes) {
    const dir = this.jobDir(jobId)
    await mkdir(dir, { recursive: true })
    await writeBinaryAtomic(join(dir, fileName), bytes)
    return fileName
  }

  /**
   * 建一条任务记录。
   * @param {any} job
   * @returns {Promise<any>}
   */
  async createJob(job) {
    const dir = this.jobDir(job.id)
    await mkdir(dir, { recursive: true })
    await writeJsonAtomic(join(dir, 'job.json'), job)
    return job
  }

  /**
   * 改任务记录（浅合并顶层字段）。
   * @param {string} jobId
   * @param {Record<string, unknown>} patch
   * @returns {Promise<any>}
   */
  async updateJob(jobId, patch) {
    const current = await this.readJob(jobId)
    const next = { ...current, ...patch }
    await writeJsonAtomic(join(this.jobDir(jobId), 'job.json'), next)
    return next
  }

  /**
   * @param {string} jobId
   * @returns {Promise<any>}
   */
  async readJob(jobId) {
    const path = join(this.jobDir(jobId), 'job.json')
    let text
    try {
      text = await readFile(path, 'utf8')
    } catch {
      assertOutfit(false, 'not-found', `取不到出图任务：${jobId}`, { jobId })
    }
    try {
      return JSON.parse(text)
    } catch {
      assertOutfit(false, 'index-corrupt', `任务记录不是合法 JSON：${path}`, { path })
    }
  }

  /**
   * 最近的任务（新的在前）。
   * @param {{ limit?: number }} [options]
   * @returns {Promise<any[]>}
   */
  async listJobs(options = {}) {
    const limit = options.limit ?? LIST_LIMIT
    let names = []
    try {
      names = await readdir(join(this.dataDir, GENERATIONS_DIR))
    } catch {
      return []
    }
    const jobs = []
    for (const name of names) {
      let text
      try {
        text = await readFile(join(this.dataDir, GENERATIONS_DIR, name, 'job.json'), 'utf8')
      } catch {
        continue
      }
      try {
        jobs.push(JSON.parse(text))
      } catch {
        continue
      }
    }
    return jobs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit)
  }

  /**
   * 删一次出图（目录一起删；主要给测试与清理用，面板不暴露）。
   * @param {string} jobId
   * @returns {Promise<void>}
   */
  async removeJob(jobId) {
    await rm(this.jobDir(jobId), { recursive: true, force: true })
  }
}

/**
 * 便捷入口。
 * @param {{ dir?: string }} [options]
 * @returns {Promise<ChannelStore>}
 */
export function openChannels(options = {}) {
  return ChannelStore.open(options)
}
