/**
 * 生成记录（Run）的宿主接口（本机回环）。
 *
 * - `GET  /api/outfit/runs`            列表（默认不含归档）
 * - `POST /api/outfit/runs`            新建（可带 `start: true` 立刻开跑）
 * - `GET  /api/outfit/run?id=`         详情（四段进度 + 每段输入输出 + 调用次数 + 错误原文）
 * - `POST /api/outfit/run-action`      取消 / 重跑单段 / 整单重跑 / 归档 / 继续跑
 * - `GET  /api/outfit/run-file?id=&file=`  每段产物（同源 URL，面板 <img> 直接用）
 *
 * 一切写操作都过流水线（`RunPipeline`），路由本身不碰状态机——否则「取消」与「跑完」会打架。
 */
import { readFile, stat } from 'node:fs/promises'
import { GENERATION_FILE_PATH, kindHints } from './generate.js'
import {
  RequestError,
  allowMethod,
  bodyText,
  isLoopbackRequest,
  queryText,
  readJsonBody,
  requestUrl,
  respondError,
  sendError,
  writeJson,
} from '../http.js'
import { sniffImageMime } from '../domain/image.js'
import { redactDiagnosisOnly } from '../pipeline/evaluate.js'

/** 扩展名 → MIME（字节仍以文件头为准）。 */
const MIME_BY_EXT = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' })

/** 列表 / 新建。 */
export const RUNS_PATH = '/api/outfit/runs'
/** 详情。 */
export const RUN_PATH = '/api/outfit/run'
/** 操作（取消 / 重跑 / 归档）。 */
export const RUN_ACTION_PATH = '/api/outfit/run-action'
/** 产物图。 */
export const RUN_FILE_PATH = '/api/outfit/run-file'

/** 允许的动作（拼错就报错，不静默）。 */
export const RUN_ACTIONS = Object.freeze([
  'start',
  'cancel',
  'rerun-stage',
  'rerun-run',
  'archive',
  'rate-stage',
  'review-stage',
  'verdict-stage',
  'rework-from',
  'diagnose',
])

/**
 * 给面板用的记录形态：补上「每段产物 URL」与「第几件」这类展示信息。
 *
 * **日常阶段评价不藏东西**：Agent 与人工两块各自独立、都能立刻读到（只有全流程诊断还保留两级揭晓）。
 * 在这里就被抹掉，前端看不见、网络面板也看不见。
 *
 * @param {any} detail
 * @param {{ fileBase?: string, reveal?: boolean }} [options]
 * @returns {any}
 */
export function publicRunDetail(detail, options = {}) {
  const base = options.fileBase ?? RUN_FILE_PATH
  const withUrl = (relPath) => {
    if (typeof relPath !== 'string' || relPath === '') return null
    const file = relPath.split('/').pop() ?? relPath
    return `${base}?id=${encodeURIComponent(detail.run.id)}&file=${encodeURIComponent(file)}`
  }
  const safe = options.reveal === true ? detail : redactDiagnosisOnly(detail)
  return {
    ...safe,
    run: { ...safe.run, ...summarizeRun(safe) },
    steps: safe.steps.map((step) => ({
      ...step,
      outputUrl: withUrl(step.outputPath),
      artifacts: (step.artifacts ?? []).map((artifact) => ({
        ...artifact,
        url: withUrl(artifact.path),
      })),
    })),
    history: safe.history.map((stageRun) => ({ ...stageRun, outputUrl: withUrl(stageRun.outputPath) })),
    defaults: {
      reviewReady: Boolean(options.reviewReady),
      kinds: kindHints(),
    },
  }
}

/**
 * 列表行要显示的派生信息（状态中文名 / 当前第几段 / 一句话错误）。
 * @param {any} detail
 * @returns {any}
 */
export function summarizeRun(detail) {
  const run = detail.run
  const stage = detail.steps.find((step) => step.key === run.stage || (step.kind === run.stage && step.status === 'running')) ?? null
  const statusLabel = {
    draft: '待执行',
    queued: '排队中',
    running: '执行中',
    succeeded: '成功',
    failed: '失败',
    canceled: '已取消',
  }[run.status] ?? run.status
  const doneP2 = detail.steps.filter((step) => step.kind === 'P2' && (step.status === 'succeeded' || step.status === 'skipped')).length
  const totalP2 = detail.steps.filter((step) => step.kind === 'P2').length
  const progress = run.status === 'running' && stage !== null
    ? stage.kind === 'P2'
      ? `${stage.label}（第 ${Math.min(doneP2 + 1, totalP2)} 件）`
      : stage.label
    : null
  return {
    statusLabel,
    progress,
    calls: detail.summary.calls,
    cacheHits: detail.summary.cacheHits,
    durationMs: detail.summary.durationMs,
    errorSummary: run.error === null ? null : `${run.error.kind}：${run.error.message}`,
  }
}

/**
 * 造生成记录路由。
 * @param {{
 *   getPipeline: () => Promise<any>,
 *   getStore: () => Promise<any>,
 *   getSettings: () => Promise<any>,
 * }} deps
 * @returns {Array<{ kind: 'exact', path: string, handler: (req: any, res: any) => Promise<void> }>}
 */
export function makeRunRoutes(deps) {
  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleRuns(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    const method = req.method ?? 'GET'
    if (!allowMethod(res, method, ['GET', 'POST'])) return
    try {
      await deps.getStore?.()
      const pipeline = await deps.getPipeline()
      if (method === 'GET') {
        const settings = await deps.getSettings()
        const review = settings.getReview()
        const runs = pipeline.list({
          status: queryText(requestUrl(req), 'status') || undefined,
          includeArchived: queryText(requestUrl(req), 'includeArchived') === 'true',
          limit: limited(queryText(requestUrl(req), 'limit')),
        })
        writeJson(res, 200, {
          ok: true,
          runs: runs.map((run) => {
            const detail = pipeline.detail(run.id)
            return { ...detail.run, ...summarizeRun(detail), steps: detail.steps.map(compactStep) }
          }),
          reviewReady: review.enabled === true && review.endpoint !== '' && review.model !== '' && review.key !== '',
        })
        return
      }

      const body = await readJsonBody(req)
      const slots = body?.slots
      const response = await pipeline.createRun({
        title: bodyText(body, 'title', { max: 120 }),
        slots: slots !== null && typeof slots === 'object' ? slots : {},
        channelId: bodyText(body, 'channelId', { required: true, max: 120 }),
        modelId: bodyText(body, 'modelId', { required: true, max: 200 }),
        aspect: bodyText(body, 'aspect', { max: 20 }) || undefined,
        count: Number.isInteger(Number(body?.count)) ? Number(body.count) : undefined,
        styleHint: bodyText(body, 'styleHint', { max: 400 }),
      })
      if (body?.start === true) {
        await pipeline.start(response.run.id, {
          simulate: typeof body?.simulate === 'string' && body.simulate !== '' ? body.simulate : undefined,
          latencyMs: Number.isFinite(Number(body?.latencyMs)) ? Number(body.latencyMs) : undefined,
        })
      }
      writeJson(res, 201, { ok: true, run: pipeline.detail(response.run.id) })
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleRun(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    if (!allowMethod(res, req.method ?? 'GET', ['GET'])) return
    try {
      await deps.getStore?.()
      const pipeline = await deps.getPipeline()
      const settings = await deps.getSettings()
      const id = queryText(requestUrl(req), 'id')
      if (id === '') throw new RequestError('missing-field', 400, '缺少 id')
      const review = settings.getReview()
      writeJson(res, 200, {
        ok: true,
        detail: publicRunDetail(pipeline.detail(id), {
          reviewReady: review.enabled === true && review.endpoint !== '' && review.model !== '' && review.key !== '',
        }),
      })
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleAction(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    if (!allowMethod(res, req.method ?? 'POST', ['POST'])) return
    try {
      const pipeline = await deps.getPipeline()
      const body = await readJsonBody(req)
      const id = bodyText(body, 'id', { required: true, max: 120 })
      const action = bodyText(body, 'action', { required: true, max: 40 })
      if (!RUN_ACTIONS.includes(action)) {
        throw new RequestError('bad-field', 400, `action 只接受 ${RUN_ACTIONS.join(' / ')}，收到 ${action}`)
      }

      if (action === 'rate-stage' || action === 'review-stage') {
        const stageId = bodyText(body, 'stageId', { required: true, max: 120 })
        const artifactId = bodyText(body, 'artifactId', { max: 160 })
        const rating = await pipeline.rateStage(id, stageId, {
          source: action === 'review-stage' ? 'agent' : 'human',
          score: body.score,
          note: bodyText(body, 'note', { max: 500 }),
          artifactId: artifactId === '' ? undefined : artifactId,
          finding: body?.finding,
        })
        if (action === 'review-stage') {
          // 日常阶段评价：Agent 结果保存后立即可读（面板左侧直接显示分 / 依据 / 缺陷 / 建议）。
          // 盲评只在「同素材新旧版本 A/B 实验」里生效，那是另一条路径（publicExperiment）。
          writeJson(res, 200, { ok: true, rated: true, stageId, rating })
          return
        }
        // 人工评价独立提交：回这一张候选的完整评价（含已有的 Agent 项），面板右侧立刻显示。
        const detail = pipeline.detail(id)
        const ratings = detail.history
          .find((stage) => stage.id === stageId)?.ratings
          ?.filter((item) => item.artifactId === rating.artifactId) ?? []
        writeJson(res, 200, { ok: true, rating, ratings })
        return
      }

      if (action === 'verdict-stage') {
        const stageId = bodyText(body, 'stageId', { required: true, max: 120 })
        const decision = await pipeline.verdict(id, stageId, {
          artifactId: bodyText(body, 'artifactId', { required: true, max: 160 }),
          verdict: bodyText(body, 'verdict', { required: true, max: 20 }),
          finding: body?.finding,
          note: bodyText(body, 'note', { max: 500 }),
        })
        writeJson(res, 200, {
          ok: true,
          decision,
          needsDecision: (pipeline.detail(id).history ?? []).some((stage) => stage?.review?.verdict === 'fail' && (stage.decisions ?? []).length === 0),
        })
        return
      }
      if (action === 'rework-from') {
        const result = await pipeline.reworkFrom(id, {
          stage: bodyText(body, 'stage', { required: true, max: 40 }),
          slot: bodyText(body, 'slot', { max: 40 }) || undefined,
        })
        writeJson(res, 200, { ok: true, from: result.from, step: result.step })
        return
      }
      if (action === 'diagnose') {
        await pipeline.diagnose(id)
        const safe = redactDiagnosisOnly(pipeline.detail(id))
        writeJson(res, 200, {
          ok: true,
          diagnosed: true,
          revealed: (safe.pendingDiagnosisStages ?? []).length === 0,
          pendingStages: safe.pendingDiagnosisStages ?? [],
          diagnosis: safe.diagnosis,
        })
        return
      }
      if (action === 'cancel') {
        await pipeline.cancel(id)
      } else if (action === 'start') {
        await pipeline.start(id, {
          simulate: typeof body?.simulate === 'string' && body.simulate !== '' ? body.simulate : undefined,
          latencyMs: Number.isFinite(Number(body?.latencyMs)) ? Number(body.latencyMs) : undefined,
        })
      } else if (action === 'rerun-stage') {
        await pipeline.rerunStage(id, {
          stage: bodyText(body, 'stage', { required: true, max: 10 }),
          slot: bodyText(body, 'slot', { max: 40 }) || undefined,
        })
      } else if (action === 'rerun-run') {
        const created = await pipeline.rerunRun(id)
        await pipeline.start(created.run.id)
        writeJson(res, 200, { ok: true, run: pipeline.detail(created.run.id) })
        return
      } else {
        await pipeline.archive(id)
      }

      writeJson(res, 200, { ok: true, run: pipeline.detail(id) })
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleRunFile(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    if (!allowMethod(res, req.method ?? 'GET', ['GET', 'HEAD'])) return
    try {
      const pipeline = await deps.getPipeline()
      const url = requestUrl(req)
      const id = queryText(url, 'id')
      const file = queryText(url, 'file')
      if (id === '') throw new RequestError('missing-field', 400, '缺少 id')
      const path = pipeline.filePathOf(id, file)
      const info = await stat(path).catch(() => null)
      if (info === null || !info.isFile()) throw new RequestError('not-found', 404, `取不到产物图：${file}`)
      const bytes = await readFile(path)
      const ext = file.split('.').pop() ?? 'png'
      res.writeHead(200, {
        'content-type': sniffImageMime(bytes) ?? MIME_BY_EXT[ext] ?? 'application/octet-stream',
        'content-length': bytes.length,
        'cache-control': 'private, max-age=0, must-revalidate',
      })
      if ((req.method ?? 'GET') === 'HEAD') res.end()
      else res.end(bytes)
    } catch (error) {
      respondError(res, error)
    }
  }

  return [
    { kind: 'exact', path: RUNS_PATH, handler: handleRuns },
    { kind: 'exact', path: RUN_PATH, handler: handleRun },
    { kind: 'exact', path: RUN_ACTION_PATH, handler: handleAction },
    { kind: 'exact', path: RUN_FILE_PATH, handler: handleRunFile },
  ]
}

/**
 * 列表行只带精简的段信息（详情才要完整历史）。
 * @param {any} step
 * @returns {any}
 */
function compactStep(step) {
  return {
    key: step.key,
    kind: step.kind,
    slot: step.slot,
    label: step.label,
    status: step.status,
    attemptNo: step.attemptNo,
    cacheHit: step.cacheHit,
    calls: step.calls,
    review: step.review === null ? null : { available: step.review.available, verdict: step.review.verdict, note: step.review.note },
  }
}

/**
 * limit 参数：给坏的就不设（不因为一个参数把列表变成空）。
 * @param {string} raw
 * @returns {number|undefined}
 */
function limited(raw) {
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? Math.min(200, value) : undefined
}

export { GENERATION_FILE_PATH }
