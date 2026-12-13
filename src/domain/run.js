/**
 * Run（生成记录：一次出图 = 走一遍 P1→P2→P3→P4）、StageRun（每段一条）、Attempt（每段的重试）。
 * 定义见 docs/ARCHITECTURE.md §5。纯函数：所有函数返回新对象，不写盘、不读时钟。
 */
import { assertOutfit } from './errors.js'
import { STAGES, assertStage } from './recipe.js'

/** Run 的状态（与架构 §5.2 的状态机一致）。 */
export const RUN_STATUSES = Object.freeze(['draft', 'queued', 'running', 'succeeded', 'failed', 'canceled'])

/** 终态：到了就不能随便再跳。 */
export const RUN_TERMINAL_STATUSES = Object.freeze(['succeeded', 'canceled'])

/**
 * 允许的状态跳转。`running → running` 表示「换到下一段」，是合法的。
 * failed → running 是「重跑失败的那一段」；canceled / succeeded 是终点。
 * @type {Record<string, readonly string[]>}
 */
export const RUN_TRANSITIONS = Object.freeze({
  draft: Object.freeze(['queued', 'canceled']),
  queued: Object.freeze(['running', 'canceled']),
  running: Object.freeze(['running', 'succeeded', 'failed', 'canceled']),
  failed: Object.freeze(['running', 'canceled']),
  // 成功之后仍然可以「重跑某一段」（流水线 §5 的详情页操作）：只放开回到 running，
  // 不能直接改回失败 / 取消，也不能再「算成功一次」（必须真的跑完）。
  succeeded: Object.freeze(['running']),
  canceled: Object.freeze([]),
})

/** StageRun 的状态。 */
export const STAGE_STATUSES = Object.freeze(['pending', 'running', 'succeeded', 'failed', 'skipped'])

/** @type {Record<string, readonly string[]>} */
export const STAGE_TRANSITIONS = Object.freeze({
  pending: Object.freeze(['running', 'skipped']),
  running: Object.freeze(['succeeded', 'failed']),
  failed: Object.freeze(['running']),
  succeeded: Object.freeze([]),
  skipped: Object.freeze([]),
})

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isRunStatus(value) {
  return typeof value === 'string' && RUN_STATUSES.includes(value)
}

/**
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string}
 */
export function assertRunStatus(value, field = 'status') {
  assertOutfit(
    isRunStatus(value),
    'invalid-status',
    `${field} 只接受 ${RUN_STATUSES.join(' / ')}，收到 ${JSON.stringify(value)}`,
    { field, value, allowed: RUN_STATUSES },
  )
  return /** @type {string} */ (value)
}

/**
 * @param {string} from
 * @param {string} to
 * @returns {boolean}
 */
export function canTransitionRun(from, to) {
  return (RUN_TRANSITIONS[from] ?? []).includes(to)
}

/**
 * Run 状态机守门：非法跳转抛 `illegal-transition`（三条硬验收之一）。
 * @param {string} from
 * @param {string} to
 * @returns {true}
 */
export function assertRunTransition(from, to) {
  assertRunStatus(from, 'from')
  assertRunStatus(to, 'to')
  assertOutfit(
    canTransitionRun(from, to),
    'illegal-transition',
    `生成记录不能从 ${from} 跳到 ${to}（允许：${(RUN_TRANSITIONS[from] ?? []).join(' / ') || '无，已是终点'}）`,
    { from, to, allowed: RUN_TRANSITIONS[from] ?? [] },
  )
  return true
}

/**
 * @typedef {{ kind: string, message: string } | null} RunError
 * @typedef {object} Run
 * @property {string} id
 * @property {string} title
 * @property {string} recipeId
 * @property {string} status
 * @property {string|null} stage 当前 / 失败所在段
 * @property {string} createdAt
 * @property {string|null} startedAt
 * @property {string|null} endedAt
 * @property {string[]} outputs 产出素材 id
 * @property {number} calls 真实调用次数
 * @property {number} cacheHits 命中缓存次数
 * @property {string} costNote 成本备注（人话）
 * @property {boolean} archived 归档（归档结果到图库后置 true）
 * @property {RunError} error 失败原因（保留原文）
 */

/**
 * 造一条生成记录。
 * @param {Partial<Run> & { id?: string, recipeId?: string }} input
 * @returns {Run}
 */
export function createRun(input) {
  assertOutfit(input !== null && typeof input === 'object', 'invalid-run', 'createRun 需要一个对象')
  const raw = /** @type {Record<string, any>} */ (input)

  assertOutfit(typeof raw.id === 'string' && raw.id.length > 0, 'invalid-run', '生成记录必须有非空 id', { field: 'id' })
  assertOutfit(
    typeof raw.recipeId === 'string' && raw.recipeId.length > 0,
    'invalid-run',
    '生成记录必须引用一份配方快照（recipeId）',
    { field: 'recipeId' },
  )
  const status = assertRunStatus(raw.status ?? 'draft')
  const stage = raw.stage === null || raw.stage === undefined ? null : assertStage(raw.stage, 'run.stage')

  return {
    id: raw.id,
    title: typeof raw.title === 'string' && raw.title.trim().length > 0 ? raw.title.trim() : '未命名穿搭',
    recipeId: raw.recipeId,
    status,
    stage,
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt.length > 0 ? raw.createdAt : new Date(0).toISOString(),
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : null,
    endedAt: typeof raw.endedAt === 'string' ? raw.endedAt : null,
    outputs: Array.isArray(raw.outputs) ? [...raw.outputs] : [],
    calls: Number.isFinite(raw.calls) && raw.calls >= 0 ? Math.round(raw.calls) : 0,
    cacheHits: Number.isFinite(raw.cacheHits) && raw.cacheHits >= 0 ? Math.round(raw.cacheHits) : 0,
    costNote: typeof raw.costNote === 'string' ? raw.costNote : '',
    archived: raw.archived === true,
    error: raw.error !== null && typeof raw.error === 'object'
      ? { kind: String(raw.error.kind ?? 'unknown'), message: String(raw.error.message ?? '') }
      : null,
    // 四对象分层（本任务）：Run 同时绑流程版本与素材批次，二者都可为空（老记录 / 未建模）。
    flowVersionId: typeof raw.flowVersionId === 'string' && raw.flowVersionId.length > 0 ? raw.flowVersionId : null,
    batchId: typeof raw.batchId === 'string' && raw.batchId.length > 0 ? raw.batchId : null,
    // 建单时的素材标签属性快照（原样重跑与「当时那批素材」的证据）。
    assets: Array.isArray(raw.assets) ? raw.assets : [],
    // 全流程诊断结论（Run 级；揭晓受两级盲评约束，脱敏在出口层做）。
    diagnosis: raw.diagnosis !== null && typeof raw.diagnosis === 'object' ? raw.diagnosis : null,
  }
}

/**
 * 跳一次状态（返回新对象；非法跳转抛错，原对象不动）。
 * @param {Run} run
 * @param {string} next
 * @param {{ at?: string, stage?: string|null, error?: RunError }} [options]
 * @returns {Run}
 */
export function transitionRun(run, next, options = {}) {
  assertRunTransition(run.status, next)
  const at = typeof options.at === 'string' && options.at.length > 0 ? options.at : null

  /** @type {Run} */
  const nextRun = { ...run, status: next }

  if (next === 'running') {
    const stage = options.stage ?? run.stage
    assertOutfit(stage !== null && stage !== undefined, 'invalid-stage', '进入 running 必须指明当前段（P1–P4）')
    nextRun.stage = assertStage(stage, 'run.stage')
    nextRun.startedAt = run.startedAt ?? at
    nextRun.error = null
  }
  if (next === 'succeeded' || next === 'canceled') {
    nextRun.endedAt = at ?? run.endedAt
  }
  if (next === 'failed') {
    if (options.error !== undefined && options.error !== null) nextRun.error = options.error
    nextRun.endedAt = at ?? run.endedAt
  }
  return nextRun
}

/**
 * 给生成记录打补丁（只认这几个字段；状态仍走 `transitionRun`）。
 * @param {Run} run
 * @param {{ title?: string, outputs?: string[], calls?: number, cacheHits?: number, costNote?: string, archived?: boolean }} patch
 * @returns {Run}
 */
export function patchRunRecord(run, patch) {
  assertOutfit(patch !== null && typeof patch === 'object', 'invalid-run', 'patchRunRecord 需要一个对象')
  const allowed = ['title', 'outputs', 'calls', 'cacheHits', 'costNote', 'archived']
  const raw = /** @type {Record<string, any>} */ (patch)
  for (const key of Object.keys(raw)) {
    assertOutfit(allowed.includes(key), 'invalid-run', `生成记录不允许直接改字段 ${key}（允许：${allowed.join(' / ')}）`, { key })
  }
  return createRun({ ...run, ...raw })
}

/**
 * @typedef {{ providerId?: string|null, model?: string|null, startedAt?: string|null, endedAt?: string|null, error?: RunError }} Attempt
 * @typedef {object} StageRun
 * @property {string} id
 * @property {string} runId
 * @property {string} stage P1 | P2 | P3 | P4
 * @property {string} status
 * @property {string[]} inputAssetIds 这一段真正喂进去的素材
 * @property {string|null} outputPath 产物路径（相对 data/）
 * @property {boolean} cacheHit 命中缓存（不计调用次数）
 * @property {number} attemptNo 第几次尝试（外层序号）
 * @property {Attempt[]} attempts 每次调用的记录
 * @property {string|null} providerId
 * @property {string|null} model
 * @property {string|null} slot P2 这一段换的是哪件（`product.top` 等）；P1/P3/P4 为 null
 * @property {string[]} notes 这一段给用户看的说明（降级 / 跳过原因 / 缓存来源）
 * @property {StageReview|null} review P4 的评分结果（其余段为 null）
 * @property {number|null} durationMs 这一段耗时（不含排队）
 * @property {string} createdAt
 * @property {string|null} endedAt
 * @property {RunError} error
 */

/**
 * P4 评审结果。
 * @typedef {object} StageReview
 * @property {boolean} available 是否真的打了分（没配评审模型时 false）
 * @property {string} reason 不可用 / 失败原因（人话）
 * @property {number|null} faceMatch
 * @property {Array<{ category: string, score: number }>} garmentFidelity
 * @property {number|null} poseMatch
 * @property {string[]} artifacts
 * @property {'pass'|'fail'|'unknown'} verdict
 * @property {string} note 一句话结论
 * @property {string|null} reworkStage 建议重跑的段（P1 / P2 / P3）
 * @property {string|null} reworkSlot 建议重跑的那一件（P2 用）
 */

/**
 * 造一条段执行记录。
 * @param {Partial<StageRun> & { id?: string, runId?: string, stage?: string }} input
 * @returns {StageRun}
 */
export function createStageRun(input) {
  assertOutfit(input !== null && typeof input === 'object', 'invalid-stage', 'createStageRun 需要一个对象')
  const raw = /** @type {Record<string, any>} */ (input)

  assertOutfit(typeof raw.id === 'string' && raw.id.length > 0, 'invalid-stage', '段记录必须有非空 id', { field: 'id' })
  assertOutfit(
    typeof raw.runId === 'string' && raw.runId.length > 0,
    'invalid-stage',
    '段记录必须属于某条生成记录（runId）',
    { field: 'runId' },
  )
  const stage = assertStage(raw.stage, 'stageRun.stage')
  const status = raw.status ?? 'pending'
  assertOutfit(STAGE_STATUSES.includes(status), 'invalid-status', `段状态只接受 ${STAGE_STATUSES.join(' / ')}`, {
    field: 'status',
    value: status,
  })

  const inputAssetIds = Array.isArray(raw.inputAssetIds) ? raw.inputAssetIds.map((id) => String(id)) : []
  const attemptNo = Number.isInteger(raw.attemptNo) && raw.attemptNo >= 1 ? raw.attemptNo : 1

  return {
    id: raw.id,
    runId: raw.runId,
    stage,
    status,
    inputAssetIds,
    outputPath: typeof raw.outputPath === 'string' && raw.outputPath.length > 0 ? raw.outputPath : null,
    cacheHit: raw.cacheHit === true,
    attemptNo,
    attempts: Array.isArray(raw.attempts) ? raw.attempts.map((attempt) => ({
      providerId: typeof attempt?.providerId === 'string' ? attempt.providerId : null,
      model: typeof attempt?.model === 'string' ? attempt.model : null,
      startedAt: typeof attempt?.startedAt === 'string' ? attempt.startedAt : null,
      endedAt: typeof attempt?.endedAt === 'string' ? attempt.endedAt : null,
      error: attempt?.error !== undefined && attempt?.error !== null
        ? { kind: String(attempt.error.kind ?? 'unknown'), message: String(attempt.error.message ?? '') }
        : null,
      // 最终渲染提示词与实际请求参数（本任务 F5）：给「原样重跑」与「到底发了什么」留证据。
      prompt: typeof attempt?.prompt === 'string' ? attempt.prompt : null,
      request: attempt?.request !== null && typeof attempt?.request === 'object' ? attempt.request : null,
    })) : [],
    providerId: typeof raw.providerId === 'string' && raw.providerId.length > 0 ? raw.providerId : null,
    model: typeof raw.model === 'string' && raw.model.length > 0 ? raw.model : null,
    slot: typeof raw.slot === 'string' && raw.slot.length > 0 ? raw.slot : null,
    notes: Array.isArray(raw.notes) ? raw.notes.map((note) => String(note)) : [],
    ratings: Array.isArray(raw.ratings) ? raw.ratings : [],
    // 人工裁决（可用 / 需返工 + 缺陷定位），按候选独立记；与评分分开，避免「评了分等于做了决定」。
    decisions: Array.isArray(raw.decisions) ? raw.decisions : [],
    // 本段的全部候选产物（P3 一次出 count 张）；单产物段只有一条，与 outputPath 一致。
    outputs: Array.isArray(raw.outputs) ? raw.outputs.map((item) => String(item)) : [],
    review: normalizeReview(raw.review),
    durationMs: Number.isFinite(raw.durationMs) && raw.durationMs >= 0 ? Math.round(raw.durationMs) : null,
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt.length > 0 ? raw.createdAt : new Date(0).toISOString(),
    endedAt: typeof raw.endedAt === 'string' ? raw.endedAt : null,
    error: raw.error !== null && typeof raw.error === 'object'
      ? { kind: String(raw.error.kind ?? 'unknown'), message: String(raw.error.message ?? '') }
      : null,
  }
}

/**
 * 把 P4 评审结果收敛成固定形状（缺字段给 null，不猜分数）。
 * @param {any} raw
 * @returns {StageReview|null}
 */
export function normalizeReview(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  const num = (value) => (Number.isFinite(value) ? Number(value) : Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : null)
  const verdict = ['pass', 'fail', 'unknown'].includes(raw.verdict) ? raw.verdict : 'unknown'
  const garments = Array.isArray(raw.garmentFidelity)
    ? raw.garmentFidelity
        .filter((item) => item !== null && typeof item === 'object')
        .map((item) => ({ category: String(item.category ?? 'unknown'), score: Number(item.score ?? 0) }))
    : []
  return {
    available: raw.available === true,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    faceMatch: num(raw.faceMatch),
    garmentFidelity: garments,
    poseMatch: num(raw.poseMatch),
    artifacts: Array.isArray(raw.artifacts) ? raw.artifacts.map((item) => String(item)) : [],
    verdict,
    note: typeof raw.note === 'string' ? raw.note : '',
    reworkStage: typeof raw.reworkStage === 'string' && raw.reworkStage.length > 0 ? raw.reworkStage : null,
    reworkSlot: typeof raw.reworkSlot === 'string' && raw.reworkSlot.length > 0 ? raw.reworkSlot : null,
  }
}

/**
 * 给某一段打补丁（只认这几种字段；状态仍走 `transitionStageRun`，两边不打架）。
 * @param {StageRun} stageRun
 * @param {Partial<StageRun>} patch
 * @returns {StageRun}
 */
export function patchStageRunRecord(stageRun, patch) {
  assertOutfit(patch !== null && typeof patch === 'object', 'invalid-stage', 'patchStageRunRecord 需要一个对象')
  const allowed = ['inputAssetIds', 'outputPath', 'cacheHit', 'attempts', 'providerId', 'model', 'notes', 'review', 'durationMs', 'ratings', 'decisions', 'outputs']
  const raw = /** @type {Record<string, any>} */ (patch)
  for (const key of Object.keys(raw)) {
    assertOutfit(allowed.includes(key), 'invalid-stage', `段记录不允许直接改字段 ${key}（允许：${allowed.join(' / ')}）`, { key })
  }
  return createStageRun({ ...stageRun, ...raw })
}

/**
 * 给某一段追加一次调用记录（重试就是再追加一条）。
 * @param {StageRun} stageRun
 * @param {Attempt} attempt
 * @returns {StageRun}
 */
export function appendAttempt(stageRun, attempt) {
  assertOutfit(attempt !== null && typeof attempt === 'object', 'invalid-attempt', 'appendAttempt 需要一次调用记录')
  return { ...stageRun, attempts: [...stageRun.attempts, { ...attempt }] }
}

/**
 * 段状态跳转（同样有守门）。
 * @param {StageRun} stageRun
 * @param {string} next
 * @param {{ at?: string|null, outputPath?: string|null, error?: RunError }} [options]
 * @returns {StageRun}
 */
export function transitionStageRun(stageRun, next, options = {}) {
  assertOutfit(STAGE_STATUSES.includes(next), 'invalid-status', `段状态只接受 ${STAGE_STATUSES.join(' / ')}`, {
    field: 'status',
    value: next,
  })
  const allowed = STAGE_TRANSITIONS[stageRun.status] ?? []
  assertOutfit(
    allowed.includes(next),
    'illegal-transition',
    `段 ${stageRun.stage} 不能从 ${stageRun.status} 跳到 ${next}（允许：${allowed.join(' / ') || '无，已是终点'}）`,
    { from: stageRun.status, to: next, allowed },
  )

  /** @type {StageRun} */
  const nextStage = { ...stageRun, status: next }
  if (next === 'succeeded' || next === 'failed' || next === 'skipped') {
    nextStage.endedAt = options.at ?? stageRun.endedAt
  }
  if (options.outputPath !== undefined) nextStage.outputPath = options.outputPath
  if (options.error !== undefined) nextStage.error = options.error
  return nextStage
}

/**
 * 从一串 StageRun 里取第 n 段（没有就是 null）。
 * @param {Iterable<StageRun>} stageRuns
 * @param {string} stage
 * @returns {StageRun|null}
 */
export function findStageRun(stageRuns, stage) {
  const target = assertStage(stage)
  for (const stageRun of stageRuns) {
    if (stageRun.stage === target) return stageRun
  }
  return null
}

/** 段顺序（P1→P2→P3→P4），用于「下一段 / 上一段」。 */
export { STAGES }
