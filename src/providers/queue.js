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

/** 预算池的两种用途（生图与评审分开记账，互不挤占）。 */
export const BUDGET_KINDS = Object.freeze(['image', 'review'])

/**
 * 一个预算池：**发出前预扣**，成功 / 失败都算一次真实请求。
 *
 * 为什么必须先扣后发：只看「请求回来再累加」时，并发 2 条会各自看到「还没用完」，
 * 于是同时发出第 6、第 7 个请求；自动重试也会在额度边上偷偷多花一次。
 * 这里 `reserve()` 是同步的原子操作（Node 单线程，同步段内不会被插队），
 * 额度用完直接拒，**请求根本不会发出去**。
 */
export class BudgetPool {
  /**
   * @param {{ limit?: number|null }} [options] `null` = 不限
   */
  constructor(options = {}) {
    this.limit = Number.isInteger(options.limit) && /** @type {number} */ (options.limit) >= 0 ? Number(options.limit) : null
    /** 已预扣（= 已发出或正准备发出）的请求数 */
    this.reserved = 0
    /** 有结果的请求数（成功 + 失败都算真实花费） */
    this.settled = 0
    this.succeeded = 0
    this.failed = 0
    this.rejected = 0
  }

  /**
   * 预扣一次请求额度。
   * @returns {boolean} 还有额度就 true 并占住；用完返回 false（调用方不许再发）
   */
  reserve() {
    if (this.limit !== null && this.reserved >= this.limit) {
      this.rejected += 1
      return false
    }
    this.reserved += 1
    return true
  }

  /**
   * 记账（请求已经有了结果）。
   * @param {boolean} ok
   */
  settle(ok) {
    this.settled += 1
    if (ok) this.succeeded += 1
    else this.failed += 1
  }

  /** 面板 / 周报要看的数字。 */
  snapshot() {
    return {
      limit: this.limit,
      reserved: this.reserved,
      settled: this.settled,
      succeeded: this.succeeded,
      failed: this.failed,
      rejected: this.rejected,
      remaining: this.limit === null ? null : Math.max(0, this.limit - this.reserved),
    }
  }
}

/**
 * 一次出图 / 一次实验的预算：生图池 + 评审池。
 */
export class RequestBudget {
  /**
   * @param {{ image?: number|null, review?: number|null }} [options]
   */
  constructor(options = {}) {
    /** @type {Record<string, BudgetPool>} */
    this.pools = {
      image: new BudgetPool({ limit: options.image ?? null }),
      review: new BudgetPool({ limit: options.review ?? null }),
    }
  }

  /**
   * @param {'image'|'review'} kind
   * @returns {boolean}
   */
  reserve(kind) {
    const pool = this.pools[kind]
    if (pool === undefined) throw new Error(`未知预算池：${kind}（只接受 ${BUDGET_KINDS.join(' / ')}）`)
    return pool.reserve()
  }

  /**
   * @param {'image'|'review'} kind
   * @param {boolean} ok
   */
  settle(kind, ok) {
    this.pools[kind]?.settle(ok)
  }

  /** 两个池的数字一起给（面板与实验报告用）。 */
  snapshot() {
    return { image: this.pools.image.snapshot(), review: this.pools.review.snapshot() }
  }
}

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
      // 预算：**发出前**预扣（重试也算一次真实请求），额度不够就不发。
      const budget = input.budget
      if (budget !== undefined && (await budget.reserve('image')) !== true) {
        const finished = await this.store.updateJob(jobId, {
          status: 'failed',
          attempts,
          error: {
            kind: 'budget_exhausted',
            message: '生图请求预算用完：第 ' + attemptNo + ' 次请求在发出前被拦下（没有真的发出去，也没花钱）',
          },
          finishedAt: this.now(),
          updatedAt: this.now(),
          durationMs: Date.now() - runStartedAt,
        })
        this.#settle(jobId, finished)
        return
      }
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
        budget?.settle('image', true)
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
        budget?.settle('image', false)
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
