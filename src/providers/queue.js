/**
 * 出图队列：串行化、并发 1–2、状态可查、错误分类 + 有限重试。
 *
 * 为什么要有队列（架构 §5）：
 * - 生图很贵，一次「并发 10 个」既打爆上游限流也烧钱，默认只放 2 个并行；
 * - 每个任务写自己的 `generations/<jobId>/` 目录，文件名带序号，所以并发也不会互相覆盖；
 * - 重试只对 `timeout` / `upstream` 各 1 次——`auth` / `quota` / `unsupported` / `policy`
 *   重试没有意义（还会白花钱），重试了反而是 bug。
 */
import { randomUUID } from 'node:crypto'
import { extensionOfMime } from '../domain/image.js'
import { GenerationError, RETRYABLE_KINDS } from '../domain/generation.js'
import { generateWithAdapter } from './index.js'
import { timeoutFromEnv } from './http-client.js'

/** 默认并发。 */
export const DEFAULT_CONCURRENCY = 2

/**
 * 从环境变量取并发，夹在 1–2（架构 §7.4：并发 1–2）。
 * @returns {number}
 */
export function concurrencyFromEnv() {
  const raw = Number(process.env.OUTFIT_GEN_CONCURRENCY ?? DEFAULT_CONCURRENCY)
  if (!Number.isFinite(raw)) return DEFAULT_CONCURRENCY
  return Math.min(2, Math.max(1, Math.round(raw)))
}

/**
 * 出图队列。
 */
export class GenerationQueue {
  /**
   * @param {{
   *   store: any,
   *   concurrency?: number,
   *   retryLimit?: number,
   *   timeoutMs?: number,
   *   fetchImpl?: typeof fetch,
   *   now?: () => string,
   * }} options `store` 就是 `ChannelStore`（任务记录与产出图都由它落盘）
   */
  constructor(options) {
    this.store = options.store
    this.concurrency = Math.min(2, Math.max(1, options.concurrency ?? concurrencyFromEnv()))
    this.retryLimit = options.retryLimit ?? 1
    this.timeoutMs = options.timeoutMs ?? timeoutFromEnv()
    this.fetchImpl = options.fetchImpl
    this.now = options.now ?? (() => new Date().toISOString())
    /** @type {any[]} 等着的任务 */
    this.pending = []
    /** 正在跑的数量 / 观察到的峰值（压测断言用） */
    this.inFlight = 0
    this.peakInFlight = 0
    this.started = 0
    this.finished = 0
    /** @type {Map<string, { promise: Promise<any>, resolve: (job: any) => void }>} */
    this.waiters = new Map()
  }

  /**
   * 提交一次出图（立刻返回排队中的任务记录）。
   * @param {{
   *   channel: any,
   *   model: any,
   *   prompt?: string,
   *   refs?: any[],
   *   mask?: any|null,
   *   size?: string,
   *   count?: number,
   *   simulate?: string,
   *   latencyMs?: number,
   *   refSummary?: any[],
   * }} input
   * @returns {Promise<any>} 排队中的任务记录
   */
  async submit(input) {
    const jobId = `gen-${randomUUID()}`
    const now = this.now()
    const count = Number.isInteger(input.count) && input.count > 0 ? input.count : 1
    const job = {
      id: jobId,
      channelId: input.channel?.id ?? '?',
      channelName: input.channel?.name ?? '?',
      isMock: input.channel?.isMock === true,
      modelId: input.model?.id ?? '?',
      family: input.model?.family ?? 'openai-compatible',
      prompt: String(input.prompt ?? ''),
      refs: input.refSummary ?? [],
      size: input.size ?? null,
      count,
      status: 'queued',
      capability: input.model?.capability ?? null,
      notes: [],
      attempts: [],
      files: [],
      error: null,
      preview: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
      durationMs: null,
    }
    await this.store.createJob(job)
    /** @type {any} */
    let resolve
    const promise = new Promise((done) => {
      resolve = done
    })
    this.waiters.set(jobId, { promise, resolve })
    this.pending.push({ job, input })
    this.#drain()
    return job
  }

  /**
   * 等某个任务结束（测试与命令行验收用；面板走轮询）。
   * @param {string} jobId
   * @returns {Promise<any>}
   */
  async whenSettled(jobId) {
    const waiter = this.waiters.get(jobId)
    if (waiter !== undefined) return waiter.promise
    // 不在内存里（例如上个进程留下的）：直接读盘。
    return this.store.readJob(jobId)
  }

  /**
   * @param {string} jobId
   * @returns {Promise<any>}
   */
  async status(jobId) {
    return this.store.readJob(jobId)
  }

  /** 队列自己的观测数字（面板状态条 / 压测回执用）。 */
  stats() {
    return {
      concurrency: this.concurrency,
      retryLimit: this.retryLimit,
      inFlight: this.inFlight,
      pending: this.pending.length,
      peakInFlight: this.peakInFlight,
      started: this.started,
      finished: this.finished,
    }
  }

  /**
   * 有空位就开跑（同步推进，不做事务）。
   */
  #drain() {
    while (this.inFlight < this.concurrency && this.pending.length > 0) {
      const entry = /** @type {any} */ (this.pending.shift())
      this.inFlight += 1
      this.peakInFlight = Math.max(this.peakInFlight, this.inFlight)
      this.started += 1
      void this.#run(entry).finally(() => {
        this.inFlight -= 1
        this.finished += 1
        this.#drain()
      })
    }
  }

  /**
   * 跑一个任务（含重试与落盘）。
   * @param {{ job: any, input: any }} entry
   * @returns {Promise<void>}
   */
  async #run(entry) {
    const { job, input } = entry
    const jobId = job.id
    const maxAttempts = this.retryLimit + 1
    /** @type {any[]} */
    const attempts = []
    const runStartedAt = Date.now()

    await this.store.updateJob(jobId, { status: 'running', startedAt: this.now(), updatedAt: this.now() })

    for (let attemptNo = 1; attemptNo <= maxAttempts; attemptNo += 1) {
      const attemptStartedAt = Date.now()
      try {
        const result = await generateWithAdapter(
          {
            channel: input.channel,
            model: input.model,
            prompt: input.prompt,
            refs: input.refs,
            mask: input.mask ?? null,
            size: input.size,
            count: job.count,
            jobId,
            simulate: input.simulate,
            latencyMs: input.latencyMs,
          },
          { fetchImpl: this.fetchImpl, timeoutMs: this.timeoutMs },
        )
        const files = []
        for (let index = 0; index < result.files.length; index += 1) {
          const file = result.files[index]
          const fileName = `out-${index + 1}.${extensionOfMime(file.mime)}`
          await this.store.writeOutput(jobId, fileName, file.bytes)
          files.push({
            file: fileName,
            mime: file.mime,
            bytes: file.bytes.length,
            width: file.width ?? null,
            height: file.height ?? null,
          })
        }
        attempts.push({
          attemptNo,
          ok: true,
          startedAt: new Date(attemptStartedAt).toISOString(),
          durationMs: Date.now() - attemptStartedAt,
        })
        const finished = await this.store.updateJob(jobId, {
          status: 'succeeded',
          files,
          notes: result.notes ?? [],
          preview: result.preview ?? null,
          attempts,
          finishedAt: this.now(),
          updatedAt: this.now(),
          durationMs: Date.now() - runStartedAt,
        })
        this.#settle(jobId, finished)
        return
      } catch (error) {
        const generationError =
          error instanceof GenerationError
            ? error
            : new GenerationError('upstream', `出图过程中出了意外：${/** @type {Error} */ (error)?.message ?? String(error)}`, {
                detail: String(/** @type {any} */ (error)?.stack ?? '').slice(0, 300),
              })
        attempts.push({
          attemptNo,
          ok: false,
          kind: generationError.kind,
          message: generationError.message,
          detail: generationError.detail ?? null,
          startedAt: new Date(attemptStartedAt).toISOString(),
          durationMs: Date.now() - attemptStartedAt,
        })
        const willRetry = generationError.retryable && attemptNo < maxAttempts
        if (willRetry) {
          await this.store.updateJob(jobId, {
            attempts,
            updatedAt: this.now(),
            notes: [...(job.notes ?? []), `第 ${attemptNo} 次失败（${generationError.kind}），自动重试 1 次`],
          })
          continue
        }
        const finished = await this.store.updateJob(jobId, {
          status: 'failed',
          attempts,
          error: generationError.toJSON(),
          finishedAt: this.now(),
          updatedAt: this.now(),
          durationMs: Date.now() - runStartedAt,
        })
        this.#settle(jobId, finished)
        return
      }
    }
  }

  /**
   * 结束一个任务：唤醒等待者。
   * @param {string} jobId
   * @param {any} job
   */
  #settle(jobId, job) {
    const waiter = this.waiters.get(jobId)
    if (waiter !== undefined) {
      waiter.resolve(job)
      this.waiters.delete(jobId)
    }
  }
}

/** 重试策略的一句话说明（面板与文档共用，避免两处说法不一致）。 */
export const RETRY_NOTE = `只有 ${RETRYABLE_KINDS.join(' / ')} 自动重试 1 次；auth / quota / unsupported / policy 一律不重试`
