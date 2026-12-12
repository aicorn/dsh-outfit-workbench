/**
 * 评估 / 复盘接口（本机回环）：
 *
 * - `GET  /api/outfit/evaluate?view=weekly&since=`  周报（九项指标 + 高频问题）
 * - `GET  /api/outfit/evaluate?view=library`        流程版本 / 素材批次 / 实验（盲评未揭晓的不带身份）
 * - `POST /api/outfit/evaluate`                     实验建批 / 投票 / 揭盲 / 采纳、版本恢复、旧版本重跑、Agent 提方案
 * - `GET  /api/outfit/blind-file?token=`            盲评看图（令牌反查，响应不带文件名与 runId）
 *
 * 一条规矩：**实验在揭晓前不返回任何能认出身份的东西**（Run ID、版本号、模型、时间、模板）。
 */
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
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
import { primaryChange } from '../domain/flow.js'
import {
  blindOrder,
  blindToken,
  createExperimentRecord,
  normalizePick,
  redactForBlind,
  resolveBlindToken,
  revealExperiment,
  weeklyReport,
} from '../pipeline/evaluate.js'

/** 评估接口。 */
export const EVALUATE_PATH = '/api/outfit/evaluate'
/** 盲评看图。 */
export const BLIND_FILE_PATH = '/api/outfit/blind-file'

/** 允许的动作。 */
export const EVALUATE_ACTIONS = Object.freeze([
  'experiment.create',
  'experiment.vote',
  'experiment.reveal',
  'experiment.decide',
  'flow.restore',
  'flow.rerun',
  'propose',
])

/**
 * 实验对外的样子：揭晓前只给不透明的左右位置与令牌 URL。
 * @param {any} experiment
 * @param {any[]} runs
 * @param {{ revealed?: boolean }} [options]
 * @returns {any}
 */
export function publicExperiment(experiment, runs, options = {}) {
  const revealed = options.revealed === true
  const order = blindOrder(experiment)
  const runById = new Map((runs ?? []).map((run) => [run.id, run]))
  const pairs = (experiment.pairs ?? []).map((pair) => {
    const sides = /** @type {const} */ (['a', 'b'])
    const leftSide = order[pair.index] ?? 'a'
    const build = (side) => {
      const run = runById.get(side === 'a' ? pair.aRunId : pair.bRunId)
      const path = Array.isArray(run?.outputs) && run.outputs.length > 0 ? run.outputs[0] : null
      return {
        url: path === null ? null : `${BLIND_FILE_PATH}?token=${encodeURIComponent(blindToken(experiment.id, pair.index, side, path))}`,
        // 揭晓前连「这是哪一版」都不给。
        version: revealed ? (side === 'a' ? experiment.versionA : experiment.versionB) : null,
        runId: revealed ? (side === 'a' ? pair.aRunId : pair.bRunId) : null,
      }
    }
    return { index: pair.index, left: build(leftSide), right: build(leftSide === 'a' ? 'b' : 'a') }
  })
  const base = {
    id: experiment.id,
    status: experiment.status,
    hypothesis: experiment.hypothesis,
    primaryChange: experiment.primaryChange,
    targetMetric: experiment.targetMetric,
    reps: experiment.reps,
    pairs,
    votes: experiment.votes ?? [],
    revealed,
  }
  if (!revealed) return base
  return {
    ...base,
    versionA: experiment.versionA,
    versionB: experiment.versionB,
    batchId: experiment.batchId,
    revealedAt: experiment.revealedAt ?? null,
    reveal: revealExperiment(experiment),
    decision: experiment.decision ?? null,
  }
}

/**
 * 造评估路由。
 * @param {{ getPipeline: () => Promise<any>, getStore: () => Promise<any>, getSettings: () => Promise<any> }} deps
 * @returns {Array<{ kind: 'exact', path: string, handler: (req: any, res: any) => Promise<void> }>}
 */
export function makeEvaluateRoutes(deps) {
  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleEvaluate(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    const method = req.method ?? 'GET'
    if (!allowMethod(res, method, ['GET', 'POST'])) return
    try {
      const store = await deps.getStore()
      const pipeline = await deps.getPipeline()
      const settings = await deps.getSettings()
      await store.refresh?.()

      if (method === 'GET') {
        const view = queryText(requestUrl(req), 'view') || 'library'
        if (view === 'weekly') {
          const since = queryText(requestUrl(req), 'since') || mondayOf(new Date())
          const report = weeklyReport({
            runs: store.listRuns({}),
            stageRuns: Object.values(store.index.stageRuns ?? {}),
            experiments: store.listExperiments(),
            since,
            cost: null,
          })
          writeJson(res, 200, { ok: true, report, evaluate: settings.getEvaluate?.() ?? null })
          return
        }
        // library：流程版本 / 批次 / 实验
        const experiments = store.listExperiments()
        const runs = store.listRuns({})
        writeJson(res, 200, {
          ok: true,
          flows: store.listFlowVersions().map((flow) => ({
            id: flow.id,
            label: flow.label,
            fingerprint: flow.fingerprint,
            isDefault: flow.isDefault === true,
            source: flow.source,
            createdAt: flow.createdAt,
            snapshot: {
              model: flow.snapshot?.model ?? null,
              params: flow.snapshot?.params ?? null,
              garmentOrder: flow.snapshot?.garmentOrder ?? [],
              prompts: Object.fromEntries(Object.entries(flow.snapshot?.prompts ?? {}).map(([stage, item]) => [stage, { version: item?.version ?? '?', hash: item?.hash ?? '', body: item?.body ?? '' }])),
              review: flow.snapshot?.review ?? null,
              rework: flow.snapshot?.rework ?? null,
            },
          })),
          batches: store.listBatches().map((batch) => ({
            id: batch.id,
            fingerprint: batch.fingerprint,
            createdAt: batch.createdAt,
            assets: batch.assets ?? [],
            runs: runs.filter((run) => run.batchId === batch.id).length,
          })),
          experiments: experiments.map((experiment) => publicExperiment(experiment, runs, { revealed: experiment.decision !== null || experiment.revealedAt !== null })),
          audit: store.listAudit({ limit: 30 }),
          evaluate: settings.getEvaluate?.() ?? null,
          sampleRules: { minSetsPerVersion: 8, minPairs: 8, explorePairs: 3 },
        })
        return
      }

      const body = await readJsonBody(req)
      const action = bodyText(body, 'action', { required: true, max: 40 })
      if (!EVALUATE_ACTIONS.includes(action)) {
        throw new RequestError('bad-field', 400, `action 只接受 ${EVALUATE_ACTIONS.join(' / ')}，收到 ${action}`)
      }

      if (action === 'experiment.create') {
        const created = await createExperiment({ store, pipeline, settings, body })
        writeJson(res, 201, { ok: true, ...created })
        return
      }
      if (action === 'experiment.vote') {
        const id = bodyText(body, 'id', { required: true, max: 120 })
        const experiment = store.getExperiment(id)
        const index = Number(body?.index)
        const pick = normalizePick(String(body?.pick ?? ''))
        const pair = (experiment.pairs ?? []).find((item) => item.index === index)
        if (pair === undefined) throw new RequestError('not-found', 404, `这一对不存在：${index}`)
        const votes = [...(experiment.votes ?? []).filter((vote) => vote.index !== index), { index, pick, at: new Date().toISOString() }]
        const patched = await store.patchExperiment(id, { votes })
        writeJson(res, 200, { ok: true, experiment: publicExperiment(patched, store.listRuns({})), voted: votes.length })
        return
      }
      if (action === 'experiment.reveal') {
        const id = bodyText(body, 'id', { required: true, max: 120 })
        const experiment = store.getExperiment(id)
        if ((experiment.votes ?? []).length === 0) throw new RequestError('nothing-to-reveal', 400, '还没投票，先逐对判「左更好 / 右更好 / 差不多」')
        const patched = await store.patchExperiment(id, { revealedAt: new Date().toISOString() })
        writeJson(res, 200, { ok: true, experiment: publicExperiment(patched, store.listRuns({}), { revealed: true }) })
        return
      }
      if (action === 'experiment.decide') {
        const id = bodyText(body, 'id', { required: true, max: 120 })
        const verdict = bodyText(body, 'verdict', { required: true, max: 20 })
        if (verdict !== 'adopted' && verdict !== 'rejected') {
          throw new RequestError('bad-field', 400, '决定只接受 adopted / rejected')
        }
        const reason = bodyText(body, 'reason', { max: 400 })
        if (reason === '') throw new RequestError('missing-field', 400, '采纳或拒绝都要写理由（以后回看才知道为什么）')
        const experiment = store.getExperiment(id)
        if (experiment.decision !== null && experiment.decision !== undefined) {
          throw new RequestError('already-decided', 409, '这次实验已经有决定了；要改就新建一次实验')
        }
        const at = new Date().toISOString()
        let patched = await store.patchExperiment(id, { decision: { verdict, reason, at }, decidedAt: at })
        if (verdict === 'adopted') {
          // 采纳 = 把实验里的「新版」设为默认流程版本（人点了才发生）。
          await store.restoreFlowVersion(experiment.versionB, { at, reason: `采纳实验 ${id}：${reason}` })
        }
        patched = store.getExperiment(id)
        writeJson(res, 200, { ok: true, experiment: publicExperiment(patched, store.listRuns({}), { revealed: true }) })
        return
      }
      if (action === 'flow.restore') {
        const id = bodyText(body, 'id', { required: true, max: 120 })
        const reason = bodyText(body, 'reason', { max: 400 })
        const restored = await store.restoreFlowVersion(id, { at: new Date().toISOString(), reason })
        writeJson(res, 200, { ok: true, flow: { id: restored.id, label: restored.label, isDefault: true } })
        return
      }
      if (action === 'flow.rerun') {
        const flowVersionId = bodyText(body, 'flowVersionId', { required: true, max: 120 })
        const batchId = bodyText(body, 'batchId', { required: true, max: 120 })
        const batch = store.getBatch(batchId)
        const slots = {}
        for (const entry of batch.assets ?? []) slots[entry.slot] = entry.assetId
        const created = await pipeline.createRun({
          title: bodyText(body, 'title', { max: 120 }) || `旧版本重跑 ${flowVersionId}`,
          slots,
          flowVersionId,
          batchId,
        })
        await pipeline.start(created.run.id)
        writeJson(res, 201, { ok: true, runId: created.run.id, flowVersionId, batchId })
        return
      }
      // propose：Agent 提优化方案（只读指标，不建实验）
      const since = bodyText(body, 'since', { max: 40 }) || mondayOf(new Date())
      const report = weeklyReport({
        runs: store.listRuns({}),
        stageRuns: Object.values(store.index.stageRuns ?? {}),
        experiments: store.listExperiments(),
        since,
        cost: null,
      })
      const proposal = await pipeline.proposeOptimization(report)
      writeJson(res, 200, { ok: true, proposal })
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleBlindFile(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    if (!allowMethod(res, req.method ?? 'GET', ['GET', 'HEAD'])) return
    try {
      const store = await deps.getStore()
      const pipeline = await deps.getPipeline()
      await store.refresh?.()
      const token = queryText(requestUrl(req), 'token')
      if (token === '') throw new RequestError('missing-field', 400, '缺少 token')
      const found = resolveBlindToken(store.listExperiments(), store.listRuns({}), token)
      if (found === null) throw new RequestError('not-found', 404, '这个盲评令牌无效（可能实验已删除）')
      const path = join(pipeline.dataDir, found.path)
      const info = await stat(path).catch(() => null)
      if (info === null || !info.isFile()) throw new RequestError('not-found', 404, '盲评图片不在了')
      const bytes = await readFile(path)
      // 不暴露文件名与 runId：响应里只有类型与长度。
      res.writeHead(200, {
        'content-type': sniffImageMime(bytes) ?? 'application/octet-stream',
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
    { kind: 'exact', path: EVALUATE_PATH, handler: handleEvaluate },
    { kind: 'exact', path: BLIND_FILE_PATH, handler: handleBlindFile },
  ]
}

/**
 * 建实验：校验「只差一个主变化项」，按批次建 A/B × reps 套，登记配对。
 * @param {{ store: any, pipeline: any, settings: any, body: any }} input
 * @returns {Promise<any>}
 */
export async function createExperiment({ store, pipeline, body }) {
  const batchId = bodyText(body, 'batchId', { required: true, max: 120 })
  const versionA = bodyText(body, 'versionA', { required: true, max: 120 })
  const versionB = bodyText(body, 'versionB', { required: true, max: 120 })
  const hypothesis = bodyText(body, 'hypothesis', { max: 400 })
  const targetMetric = bodyText(body, 'targetMetric', { max: 120 })
  const reps = Number.isInteger(Number(body?.reps)) && Number(body.reps) >= 1 ? Math.min(20, Number(body.reps)) : 3
  const batch = store.getBatch(batchId)
  const flowA = store.getFlowVersion(versionA)
  const flowB = store.getFlowVersion(versionB)
  const diff = primaryChange(flowA.snapshot, flowB.snapshot)
  if (!diff.ok) throw new RequestError('invalid-experiment', 400, diff.reason)

  const slots = {}
  for (const entry of batch.assets ?? []) slots[entry.slot] = entry.assetId
  const created = { a: [], b: [] }
  for (const version of /** @type {const} */ ([['a', flowA], ['b', flowB]])) {
    for (let index = 0; index < reps; index += 1) {
      const run = await pipeline.createRun({
        title: `实验 ${version[1].label} · 第 ${index + 1} 套`,
        slots,
        flowVersionId: version[1].id,
        batchId,
      })
      await pipeline.start(run.run.id)
      created[version[0]].push(run.run)
    }
  }
  const id = `exp-${Date.now().toString(36)}`
  const record = createExperimentRecord({
    id,
    aRuns: created.a,
    bRuns: created.b,
    batchId,
    versionA,
    versionB,
    hypothesis,
    primaryChange: diff.field,
    targetMetric,
    reps,
    seed: id,
    createdAt: new Date().toISOString(),
  })
  const added = await store.addExperiment(record)
  return { experiment: publicExperiment(added, store.listRuns({})), runs: { a: created.a.map((run) => run.id), b: created.b.map((run) => run.id) } }
}

/**
 * 本周起点（本地时间周一 00:00，ISO 串）。
 * @param {Date} date
 * @returns {string}
 */
export function mondayOf(date) {
  const copy = new Date(date.getTime())
  const day = copy.getDay() === 0 ? 7 : copy.getDay()
  copy.setHours(0, 0, 0, 0)
  copy.setDate(copy.getDate() - (day - 1))
  return copy.toISOString()
}

export { redactForBlind }
