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
import { randomUUID } from 'node:crypto'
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
  newBlindOrder,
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
  'experiment.append',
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
  const revealed = options.revealed === true && allPairsReviewed(experiment, runs)
  const revealedPairs = new Set(experiment.revealedPairs ?? [])
  const order = blindOrder(experiment)
  const runById = new Map((runs ?? []).map((run) => [run.id, run]))
  const pairs = (experiment.pairs ?? []).map((pair) => {
    const pairRevealed = revealedPairs.has(pair.index) || (revealed && experiment.votes.some(vote => vote.index === pair.index))
    const leftSide = order[pair.index] ?? 'a'
    const build = (side) => {
      const run = runById.get(side === 'a' ? pair.aRunId : pair.bRunId)
      const path = Array.isArray(run?.outputs) && run.outputs.length > 0 ? run.outputs[0] : null
      return {
        url: path === null ? null : `${BLIND_FILE_PATH}?token=${encodeURIComponent(blindToken(experiment.id, pair.index, side, path))}`,
        // 揭晓前连「这是哪一版」都不给。
        version: pairRevealed ? (side === 'a' ? experiment.versionA : experiment.versionB) : null,
        runId: pairRevealed ? (side === 'a' ? pair.aRunId : pair.bRunId) : null,
      }
    }
    return { index: pair.index, left: build(leftSide), right: build(leftSide === 'a' ? 'b' : 'a') }
  })
  const base = {
    id: experiment.id,
    status: experimentStatus(experiment, runById),
    hypothesis: experiment.hypothesis,
    primaryChange: experiment.primaryChange,
    targetMetric: experiment.targetMetric,
    reps: experiment.reps,
    budgetRequests: experiment.budgetRequests,
    requestsUsed: experiment.requestsUsed ?? { image: 0, review: 0 },
    pairs,
    votes: experiment.votes ?? [],
    revealed,
    canReveal: allPairsReviewed(experiment, runs),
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
      if (action === 'experiment.append') {
        // 追加配对 = 再加 N 对；可同时补额（调高实验预算池），否则额度用完就加不动了。
        const experiment = store.getExperiment(bodyText(body, 'id', { required: true, max: 120 }))
        const extra = Number(body.reps)
        if (experiment.decision || !Number.isInteger(extra) || extra < 1 || experiment.reps + extra > 20) {
          throw new RequestError('bad-field', 400, '已裁决实验不可追加，总配对数须在 1 至 20 之间')
        }
        const budgetRequests = requestedBudget(body)
        const updated = await appendExperimentPairs({ store, pipeline, experiment, extra, budgetRequests })
        writeJson(res, 200, { ok: true, experiment: publicExperiment(updated, store.listRuns({})) })
        return
      }
      if (action === 'experiment.vote') {
        const id = bodyText(body, 'id', { required: true, max: 120 })
        const experiment = store.getExperiment(id)
        const index = Number(body?.index)
        const pick = normalizePick(String(body?.pick ?? ''))
        const pair = (experiment.pairs ?? []).find((item) => item.index === index)
        if (pair === undefined) throw new RequestError('not-found', 404, `这一对不存在：${index}`)
        const patched = await store.patchExperiment(id, current => {
          if (current.revealedAt || current.decision || current.revealedPairs?.includes(index)) {
            throw new RequestError('already-revealed', 409, '已揭盲的配对不能改票')
          }
          if (!pairReady(pair, new Map(store.listRuns({}).map(run => [run.id, run])))) {
            throw new RequestError('not-ready', 400, '请等待两张候选图完成')
          }
          return { votes: [...current.votes.filter(vote => vote.index !== index), { index, pick, at: new Date().toISOString() }] }
        })
        writeJson(res, 200, { ok: true, experiment: publicExperiment(patched, store.listRuns({})), voted: patched.votes.length })
        return
      }
      if (action === 'experiment.reveal') {
        const id = bodyText(body, 'id', { required: true, max: 120 })
        const experiment = store.getExperiment(id)
        const patched = await store.patchExperiment(id, current => {
          if (!allPairsReviewed(current, store.listRuns({}))) throw new RequestError('nothing-to-reveal', 400, '请先完成所有可评配对的投票')
          return { revealedAt: new Date().toISOString(), revealedPairs: current.votes.map(vote => vote.index) }
        })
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
        let patched = await store.patchExperiment(id, current => {
          if (current.decision || !current.revealedAt || !allPairsReviewed(current, store.listRuns({}))) {
            throw new RequestError('not-revealed', 409, '请先完成配对盲评并揭晓')
          }
          return { decision: { verdict, reason, at }, decidedAt: at }
        })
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

  const budgetRequests = {}
  for (const kind of ['image', 'review']) {
    const value = body.budgetRequests?.[kind] ?? (kind === 'image' ? 60 : 40)
    if (!Number.isInteger(value) || value < 0) throw new RequestError('bad-field', 400, '预算须为非负整数')
    budgetRequests[kind] = value
  }
  const record = createExperimentRecord({
    id: 'exp-' + randomUUID(), batchId, versionA, versionB, hypothesis, targetMetric, budgetRequests,
    primaryChange: diff.field, createdAt: new Date().toISOString(),
  })
  await store.addExperiment(record)
  const experiment = await appendExperimentPairs({ store, pipeline, experiment: record, extra: reps })
  return { experiment: publicExperiment(experiment, store.listRuns({})) }
}

function experimentStatus(experiment, runs) {
  const records = experiment.pairs.flatMap(pair => [runs.get(pair.aRunId), runs.get(pair.bRunId)])
  if (records.some(run => run?.error?.kind === 'budget_exhausted')) return 'budget_exhausted'
  if (records.some(run => ['draft', 'queued', 'running'].includes(run?.status))) return 'running'
  if (records.some(run => ['failed', 'canceled'].includes(run?.status))) return 'incomplete'
  return experiment.status
}

function pairReady(pair, runs) {
  return [pair.aRunId, pair.bRunId].every(id => {
    const run = runs.get(id)
    return run?.status === 'succeeded' && run.outputs?.length > 0
  })
}

function allPairsReviewed(experiment, runs) {
  const byId = new Map(runs.map(run => [run.id, run]))
  const votes = new Set((experiment.votes ?? []).map(vote => vote.index))
  const pairs = experiment.pairs ?? []
  const eligible = pairs.filter(pair => pairReady(pair, byId))
  return eligible.length > 0 && eligible.every(pair => votes.has(pair.index))
    && pairs.every(pair => [pair.aRunId, pair.bRunId].every(id =>
      ['succeeded', 'failed', 'canceled'].includes(byId.get(id)?.status)))
}

export async function appendExperimentPairs({ store, pipeline, experiment, extra, budgetRequests }) {
  // ① 先用当前状态做一次快速校验：**不通过就在创建任何记录之前失败**（不留草稿）。
  validateAppend(experiment, extra, budgetRequests)
  const batch = store.getBatch(experiment.batchId)
  const slots = Object.fromEntries(batch.assets.map(entry => [entry.slot, entry.assetId]))
  const pairs = []
  const createdRunIds = []
  let committed = false
  try {
    for (let index = 0; index < extra; index += 1) {
      const create = (flowVersionId) => pipeline.createRun({ slots, flowVersionId, batchId: batch.id })
      // **每条 Run 一建好就立刻登记**：B 版创建失败时，A 版也要能被清理掉（故障注入抓到过一条残留）。
      const a = await create(experiment.versionA)
      createdRunIds.push(a.run.id)
      const b = await create(experiment.versionB)
      createdRunIds.push(b.run.id)
      pairs.push({ aRunId: a.run.id, bRunId: b.run.id })
    }
    // ② 再在**同一次原子更新**里按库里的最新状态复核（并发时以前一次读到的状态为准会丢更新）：
    //    预算按最新额度与已用次数校验、顺序/种子按最新 pairs 计算。
    const updated = await store.patchExperiment(experiment.id, current => {
      validateAppend(current, extra, budgetRequests, { status: 409 })
      const indexes = pairs.map((_, i) => current.reps + i + 1)
      const budget = mergeBudget(current, budgetRequests)
      const seeded = ensurePrivateOrder(current, indexes)
      return {
        status: 'voting',
        pairs: [...current.pairs, ...pairs.map((pair, i) => ({ ...pair, index: indexes[i] }))],
        reps: current.reps + extra,
        seed: seeded.seed,
        order: seeded.order,
        budgetRequests: budget,
        revealedAt: null,
      }
    })
    committed = true
    for (const pair of pairs) {
      await pipeline.start(pair.aRunId)
      await pipeline.start(pair.bRunId)
    }
    return updated
  } catch (error) {
    // ③ 没提交进实验就失败了：把刚建的草稿清掉（0 条新记录 / 0 次上游调用）。
    if (!committed) {
      for (const runId of createdRunIds) {
        try { await store.removeRun(runId) } catch { /* 清理失败不掩盖原始错误 */ }
      }
    }
    throw error
  }
}

/**
 * 追加配对的准入校验（创建记录之前先跑一次，原子更新里再跑一次）。
 * @param {any} experiment 当前实验
 * @param {number} extra 追加对数
 * @param {{ image?: number, review?: number }|null} budgetRequests 本次补额（可空）
 * @param {{ status?: number }} [options] 原子复核时用 409（别人可能刚裁决）
 */
export function validateAppend(experiment, extra, budgetRequests, options = {}) {
  const status = options.status ?? 400
  if (experiment?.decision !== null && experiment?.decision !== undefined) {
    throw new RequestError('bad-field', status, '实验已经裁决，不能再追加配对')
  }
  if (!Number.isInteger(extra) || extra < 1) throw new RequestError('bad-field', 400, '追加配对数须为 ≥1 的整数')
  if ((experiment?.reps ?? 0) + extra > 20) throw new RequestError('bad-field', status, '总配对数须在 1 至 20 之间')
  mergeBudget(experiment, budgetRequests)
}

/**
 * 补额合并（**必须在 store 的原子更新回调里调用**，拿到的 `current` 是最新值）：
 * - 只合并本次明确提交的项，没提交的项原样保留；
 * - 取两者较大值：并发里「较低的旧请求」不会把已经生效的额度调回去；
 * - 额度不得低于已用次数，否则直接拒（不写库）。
 * @param {any} current 库里的最新实验
 * @param {{ image?: number, review?: number }|null} requested 本次请求体里的额度项
 * @returns {{ image: number|null, review: number|null }}
 */
export function mergeBudget(current, requested) {
  const base = { image: null, review: null, ...(current?.budgetRequests ?? {}) }
  if (requested === null || requested === undefined) return base
  const used = current?.requestsUsed ?? { image: 0, review: 0 }
  for (const kind of ['image', 'review']) {
    if (requested[kind] === undefined) continue
    const value = requested[kind]
    if (!Number.isInteger(value) || value < 0) throw new RequestError('bad-field', 400, `预算只接受非负整数（${kind}）`)
    if (value < (used[kind] ?? 0)) {
      throw new RequestError('bad-field', 400, `新预算不能低于已用：${kind} 已用 ${used[kind] ?? 0} 次`)
    }
    const previous = base[kind]
    base[kind] = previous === null || previous === undefined ? value : Math.max(previous, value)
  }
  return base
}

function requestedBudget(body) {
  const requested = body?.budgetRequests
  if (requested === null || requested === undefined) return null
  const next = {}
  for (const kind of ['image', 'review']) {
    if (requested[kind] === undefined) continue
    next[kind] = Number(requested[kind])
  }
  return next
}

/**
 * 保证这次追加出来的配对用**服务端私有种子**，且不改变既有配对已经公示过的左右顺序。
 *
 * - 老实验（没有 `order`、种子还是公开 id）：先把已有配对按旧规则推导出的映射**落盘**
 *   （与已有投票保持一致），再换成随机私有种子，新增配对用新种子；
 * - 新实验：沿用已有私有种子，只给新序号补 order。
 * @param {any} current
 * @param {number[]} indexes 新增配对的序号
 * @returns {{ seed: string, order: Record<number, 'a'|'b'> }}
 */
export function ensurePrivateOrder(current, indexes) {
  const stored = current.order ?? {}
  // ① 老实验：已有配对没有落盘顺序 → 先按旧规则（公开 id 当种子）把它固定下来，保住已有投票的对应关系。
  const hasUnpersisted = (current.pairs ?? []).some(pair => stored[pair.index] === undefined)
  const materialized = hasUnpersisted ? blindOrder({ ...current, order: stored }) : stored
  // ② 种子是公开 id（或干脆没有）→ 换成服务端私有随机种子；已经私有的沿用，别让老配对的映射漂移。
  const seedIsPublic = typeof current.seed !== 'string' || current.seed === '' || current.seed === current.id
  const seed = seedIsPublic ? randomUUID() : String(current.seed)
  return {
    seed,
    order: { ...materialized, ...newBlindOrder(seed, indexes) },
  }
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
