/**
 * 评估层：**盲评脱敏**、九项指标、逐对盲评会话、周报聚合。
 *
 * 一条铁律：**脱敏只在这里做，且所有出口都调它**。
 * 详情、列表、agent 工具、周报、导出、实验对比，谁想拿 agent 的分数 / 依据 / 定位，
 * 都必须先过 `redactForBlind()`——前端隐藏只是障眼法，接口层藏住才算数。
 *
 * 两级揭晓：
 * 1. 阶段评分：某个候选（`段id#序号`）有了人工首评 → 只揭晓那一个；
 * 2. 全流程诊断：诊断覆盖的**每一段、每个候选**都完成人工首评**且**有裁决 → 才揭晓整份。
 */
import { createHash, randomUUID } from 'node:crypto'
import { SAMPLE_RULES, pairRuns, sampleSufficiency } from '../domain/flow.js'
import { artifactIdOf, firstHumanRating, isUsable } from '../domain/rubric.js'

/** 盲评令牌长度（hex；不可反解出 runId / 版本）。 */
const TOKEN_LEN = 24

/**
 * 稳定伪随机（同一 seed 同一顺序，刷新后 A/B 位置不变）。
 * @param {string} seed
 * @returns {number}
 */
function hashNumber(seed) {
  return Number.parseInt(createHash('sha256').update(String(seed)).digest('hex').slice(0, 8), 16)
}

/**
 * 一个主键的左右顺序。
 *
 * 用**服务端随机种子**（不是实验 id），并且只存服务端；公开接口只回「左 / 右」标签。
 * 早期记录没有 `order` 时按旧的 `seed:id` 兜底（只为不把老数据弄坏），
 * 新实验一律走持久化的随机顺序。
 *
 * @param {string} secret 服务端随机种子
 * @param {number} index 配对序号
 * @returns {'a'|'b'}
 */
function orderOfIndex(secret, index) {
  return hashNumber(`${secret}:${index}`) % 2 === 0 ? 'a' : 'b'
}

/**
 * 给若干对生成顺序（建实验 / 追加配对都走它）。
 * @param {string} secret
 * @param {number[]} indexes
 * @returns {Record<number, 'a'|'b'>}
 */
export function newBlindOrder(secret, indexes) {
  /** @type {Record<number, 'a'|'b'>} */
  const order = {}
  for (const index of indexes) order[index] = orderOfIndex(secret, index)
  return order
}

/**
 * 每一对里「左 / 右」各是哪个版本的映射（隐藏身份，刷新不变）。
 *
 * **顺序来自 `experiment.order`（建实验时用随机种子算一次并落盘）**，
 * 不从实验 id / 配对序号推导——否则任何能看到实验 id 的人都能算出哪边是新版。
 * @param {{ id?: string, seed?: string, order?: Record<string, string>, pairs: Array<{ index: number }> }} experiment
 * @returns {Record<number, 'a'|'b'>}
 */
export function blindOrder(experiment) {
  /** @type {Record<number, 'a'|'b'>} */
  const order = {}
  const stored = experiment?.order
  for (const pair of experiment?.pairs ?? []) {
    const persisted = stored?.[pair.index]
    if (persisted === 'a' || persisted === 'b') {
      order[pair.index] = persisted
      continue
    }
    // 老记录（没有 order 字段）兜底：按当时的 seed / id 推导，行为与旧版一致。
    const seed = typeof experiment?.seed === 'string' && experiment.seed !== '' ? experiment.seed : String(experiment?.id ?? 'seed')
    order[pair.index] = orderOfIndex(seed, pair.index)
  }
  return order
}

/**
 * 某个候选图片的盲评令牌（不含 runId / 版本，只能由本模块反查）。
 * @param {string} experimentId
 * @param {number} index
 * @param {'a'|'b'} side
 * @param {string} path
 * @returns {string}
 */
export function blindToken(experimentId, index, side, path) {
  return createHash('sha256').update(`${experimentId}:${index}:${side}:${path}`).digest('hex').slice(0, TOKEN_LEN)
}

/**
 * 由令牌反查真实产物路径（找不到就 null）。
 * @param {any[]} experiments
 * @param {any[]} runs
 * @param {string} token
 * @returns {{ path: string, experimentId: string }|null}
 */
export function resolveBlindToken(experiments, runs, token) {
  const runById = new Map((runs ?? []).map((run) => [run.id, run]))
  for (const experiment of experiments ?? []) {
    for (const pair of experiment.pairs ?? []) {
      for (const side of /** @type {const} */ (['a', 'b'])) {
        const runId = side === 'a' ? pair.aRunId : pair.bRunId
        const run = runById.get(runId)
        const path = Array.isArray(run?.outputs) && run.outputs.length > 0 ? run.outputs[0] : null
        if (typeof path !== 'string' || path === '') continue
        if (blindToken(experiment.id, pair.index, side, path) === token) {
          return { path, experimentId: experiment.id }
        }
      }
    }
  }
  return null
}

/**
 * 一段的全部候选（与流水线 `artifactsOf` 同一口径）。
 * @param {any} stage
 * @returns {Array<{ artifactId: string, index: number, path: string }>}
 */
export function artifactsOf(stage) {
  const list = Array.isArray(stage?.outputs) && stage.outputs.length > 0
    ? stage.outputs.map((item) => String(item))
    : stage?.outputPath === null || stage?.outputPath === undefined
      ? []
      : [String(stage.outputPath)]
  return list.map((path, index) => ({ artifactId: artifactIdOf(stage.id, index + 1), index: index + 1, path }))
}

/**
 * 某个候选是否已揭晓（有至少一条人工首评）。
 * @param {any} stage
 * @param {string} artifactId
 * @returns {boolean}
 */
export function isRevealed(stage, artifactId) {
  return firstHumanRating(stage?.ratings ?? [], artifactId) !== null
}

/**
 * **日常阶段评价**的出口视图：Agent 与人工两块各自独立、都能立刻读到。
 *
 * 只有**全流程诊断**还保留两级揭晓（诊断是 Run 级结论，要等覆盖段都裁决完才给内容）；
 * 候选评分与 P4 结论不再隐藏——这是「两张并列区域、各自提交各自显示」的口径。
 *
 * @param {any} detail 流水线 `detail()` 的结果
 * @returns {any}
 */
export function redactDiagnosisOnly(detail) {
  if (detail === null || typeof detail !== 'object') return detail
  const pendingStages = pendingDiagnosisStages(detail)
  const diagnosis = detail.diagnosis === null || detail.diagnosis === undefined
    ? null
    : pendingStages.length === 0
      ? detail.diagnosis
      : { available: true, diagnosed: true, pendingStages, defectType: null, defectStage: null, evidence: '', likelyCause: '', reworkSuggestion: '', confidence: null, blinded: true }
  return { ...detail, diagnosis, pendingDiagnosisStages: pendingStages }
}

/**
 * **脱敏**：把一份详情里所有未揭晓的 agent 结论抹掉。
 *
 * - 候选级：`ratings` 只留人工项，agent 项压成 `agentRated:true`；
 * - 段级：段内全部候选都揭晓后，`review`（P4 结论）才给 note / verdict；
 * - 诊断级：`diagnosis` 要等覆盖段全部「首评 + 裁决」才给内容，否则只回 `pendingStages`。
 *
 * @param {any} detail 流水线 `detail()` 的结果
 * @returns {any}
 */
export function redactForBlind(detail) {
  if (detail === null || typeof detail !== 'object') return detail
  const history = (detail.history ?? []).map((stage) => {
    const artifacts = artifactsOf(stage)
    const revealed = new Set(artifacts.filter((artifact) => isRevealed(stage, artifact.artifactId)).map((artifact) => artifact.artifactId))
    const ratings = []
    let agentHidden = false
    for (const rating of stage.ratings ?? []) {
      if (rating?.source === 'agent' && !revealed.has(rating.artifactId)) {
        agentHidden = true
        continue
      }
      ratings.push(rating)
    }
    const allRevealed = artifacts.length > 0 && artifacts.every((artifact) => revealed.has(artifact.artifactId))
    const review = stage.review === null || stage.review === undefined
      ? null
      : allRevealed
        ? stage.review
        : { available: stage.review.available === true, reason: '', verdict: null, note: null, faceMatch: null, poseMatch: null, garmentFidelity: [], artifacts: [], reworkStage: null, reworkSlot: null, blinded: true }
    return { ...stage, ratings, review, agentRated: agentHidden || (stage.ratings ?? []).some((rating) => rating.source === 'agent'), revealedArtifacts: [...revealed] }
  })

  const pendingStages = pendingDiagnosisStages(detail)
  const diagnosis = detail.diagnosis === null || detail.diagnosis === undefined
    ? null
    : pendingStages.length === 0
      ? detail.diagnosis
      : { available: true, diagnosed: true, pendingStages, defectType: null, defectStage: null, evidence: '', likelyCause: '', reworkSuggestion: '', confidence: null, blinded: true }

  const steps = (detail.steps ?? []).map((step) => {
    const stage = history.find((item) => item.stage === step.kind && (step.slot === null || item.slot === step.slot))
    const allRevealed = stage === undefined
      ? false
      : artifactsOf(stage).every((artifact) => isRevealed(stage, artifact.artifactId))
    return {
      ...step,
      review: stage === undefined || stage.review === null
        ? null
        : allRevealed
          ? stage.review
          : { available: stage.review.available === true, verdict: null, note: null, blinded: true },
    }
  })
  return { ...detail, history, steps, diagnosis, pendingDiagnosisStages: pendingStages }
}

/**
 * 诊断还要等哪些段（每段每个候选都要「首评 + 裁决」）。
 * @param {any} detail
 * @returns {string[]}
 */
export function pendingDiagnosisStages(detail) {
  const diagnosis = detail?.diagnosis
  if (diagnosis === null || diagnosis === undefined) return []
  const covers = Array.isArray(diagnosis.covers) ? diagnosis.covers : []
  const history = detail?.history ?? []
  const pending = []
  for (const cover of covers) {
    const stage = history.find((item) => item.id === cover.stageId)
    if (stage === undefined) continue
    const artifacts = (cover.artifacts ?? []).map((artifactId) => ({ artifactId }))
    const missing = artifacts.some(({ artifactId }) => firstHumanRating(stage.ratings ?? [], artifactId) === null
      || !(stage.decisions ?? []).some((decision) => decision.artifactId === artifactId))
    if (missing) pending.push(cover.key ?? stage.stage)
  }
  return pending
}

/**
 * 「待裁决」：有段评审判 fail 且还没人裁决。
 * @param {any} detail
 * @returns {boolean}
 */
export function needsDecision(detail) {
  return (detail?.history ?? []).some((stage) => stage?.review?.verdict === 'fail' && (stage.decisions ?? []).length === 0)
}

/**
 * 首评人工分（一致率 / 均分都用它，改分不影响统计）。
 * @param {any[]} ratings
 * @returns {any[]}
 */
export function firstHumanRatings(ratings) {
  return (ratings ?? []).filter((rating) => rating?.source === 'human' && rating?.firstHuman === true)
}

/**
 * 一段里「按候选」的人工首评 / 裁决。
 * @param {any} stage
 * @returns {Array<{ artifactId: string, first: any|null, decision: any|null }>}
 */
export function artifactEvaluations(stage) {
  return artifactsOf(stage).map((artifact) => ({
    artifactId: artifact.artifactId,
    first: firstHumanRating(stage.ratings ?? [], artifact.artifactId),
    decision: [...(stage.decisions ?? [])].reverse().find((decision) => decision.artifactId === artifact.artifactId) ?? null,
  }))
}

/**
 * 九项指标。数据全部来自段记录（评分 / 裁决）+ 诊断 + 实验票数。
 *
 * 「可用」只有一个定义：分 ≥4 **且** 裁决 usable（`isUsable`）。
 *
 * @param {{
 *   stageRuns: any[],
 *   runs?: any[],
 *   experiments?: any[],
 *   cost?: { image: number, review: number }|null,
 * }} input
 * @returns {any}
 */
export function metricsOf(input) {
  const stageRuns = input?.stageRuns ?? []
  const runs = input?.runs ?? []

  // ① 各阶段人工均分（跳过 P3 不计入）
  /** @type {Record<string, { count: number, sum: number, avg: number|null }>} */
  const stageAvg = {}
  for (const stage of stageRuns) {
    if (stage.status === 'skipped') continue
    const key = stage.stage === 'P2' ? `P2:${stage.slot ?? '?'}` : stage.stage
    const ratings = firstHumanRatings(stage.ratings)
    if (ratings.length === 0) continue
    const bucket = stageAvg[key] ?? { count: 0, sum: 0, avg: null }
    for (const rating of ratings) {
      bucket.count += 1
      bucket.sum += rating.score
    }
    bucket.avg = bucket.sum / bucket.count
    stageAvg[key] = bucket
  }

  // ② 人机评分一致率（同候选、人工首评 vs agent 分、分差 ≤1）
  let comparablePairs = 0
  let agreeablePairs = 0
  for (const stage of stageRuns) {
    for (const artifact of artifactsOf(stage)) {
      const first = firstHumanRating(stage.ratings ?? [], artifact.artifactId)
      const agent = (stage.ratings ?? []).find((rating) => rating.source === 'agent' && rating.artifactId === artifact.artifactId)
      if (first === null || agent === undefined) continue
      comparablePairs += 1
      if (Math.abs(first.score - agent.score) <= 1) agreeablePairs += 1
    }
  }

  // ③ 缺陷定位一致率（人工确定定位 vs 诊断确定定位）
  let locatedPairs = 0
  let locatedAgree = 0
  for (const run of runs) {
    const diagnosis = run.diagnosis ?? null
    if (diagnosis === null || diagnosis.defectStage === undefined || diagnosis.defectStage === 'unknown') continue
    for (const stage of stageRuns.filter((item) => item.runId === run.id)) {
      for (const decision of stage.decisions ?? []) {
        const human = decision.finding?.defectStage
        if (human === undefined || human === 'unknown') continue
        locatedPairs += 1
        if (human === diagnosis.defectStage) locatedAgree += 1
      }
    }
  }

  // ④ 整套可用率（套级：至少一张候选可用）与 ⑤ 候选图可用率（张级）
  let setsRated = 0
  let setsUsable = 0
  let artifactsRated = 0
  let artifactsUsable = 0
  for (const run of runs) {
    const firstRound = stageRuns.filter((stage) => stage.runId === run.id
      && stage.stage !== 'P4'
      && stage.status === 'succeeded'
      && stage.attemptNo === 1)
    const scene = firstRound.find(stage => stage.stage === 'P3')
    const skipped = stageRuns.find(stage => stage.runId === run.id && stage.stage === 'P3'
      && stage.attemptNo === 1 && stage.status === 'skipped')
    const finished = scene ?? firstRound.find(stage => stage.stage === 'P2'
      && skipped?.inputAssetIds?.includes(stage.outputPath))
    const evals = finished === undefined ? [] : artifactEvaluations(finished)
    if (evals.length === 0) continue
    const allRated = evals.every((item) => item.decision !== null)
    for (const item of evals) {
      if (item.first === null) continue
      artifactsRated += 1
      if (isUsable({ score: item.first.score, verdict: item.decision?.verdict })) artifactsUsable += 1
    }
    if (!allRated) continue
    setsRated += 1
    if (evals.some(item => isUsable({ score: item.first?.score, verdict: item.decision?.verdict }))) setsUsable += 1
  }

  // ⑥ 返工改善率 / ⑦ 返工挽回率（按「段 → 多次尝试」比前后人工首评）
  let reworkSegments = 0
  let improved = 0
  let previouslyUnusable = 0
  let recovered = 0
  /** @type {Map<string, any[]>} */
  const byStep = new Map()
  for (const stage of stageRuns) {
    const key = `${stage.runId}|${stage.stage}|${stage.slot ?? ''}`
    byStep.set(key, [...(byStep.get(key) ?? []), stage])
  }
  for (const stages of byStep.values()) {
    const sorted = [...stages].sort((a, b) => a.attemptNo - b.attemptNo)
    if (sorted.length < 2) continue
    const before = sorted[0]
    const after = sorted[sorted.length - 1]
    const beforeEval = artifactEvaluations(before)[0]
    const afterEval = artifactEvaluations(after)[0]
    if (beforeEval?.first === null || beforeEval === undefined || afterEval?.first === null || afterEval === undefined) continue
    reworkSegments += 1
    if (afterEval.first.score > beforeEval.first.score) improved += 1
    const beforeUsable = isUsable({ score: beforeEval.first.score, verdict: beforeEval.decision?.verdict })
    const afterUsable = isUsable({ score: afterEval.first.score, verdict: afterEval.decision?.verdict })
    if (!beforeUsable) {
      previouslyUnusable += 1
      if (afterUsable) recovered += 1
    }
  }

  // ⑧ 单套可用成本（生图 / 评审分列；没有单价就只给次数）
  const cost = input?.cost ?? null
  const costPerUsableSet = cost === null || setsUsable === 0
    ? null
    : { image: cost.image / setsUsable, review: cost.review / setsUsable, total: (cost.image + cost.review) / setsUsable }

  // ⑨ 版本盲评胜率（来自实验投票）
  let judged = 0
  let aWins = 0
  let bWins = 0
  let ties = 0
  for (const experiment of input?.experiments ?? []) {
    for (const vote of experiment.votes ?? []) {
      judged += 1
      const order = blindOrder(experiment)
      const leftSide = order[vote.index] ?? 'a'
      if (vote.pick === 'tie') {
        ties += 1
        continue
      }
      const pickedSide = vote.pick === 'left' ? leftSide : leftSide === 'a' ? 'b' : 'a'
      if (pickedSide === 'a') aWins += 1
      else bWins += 1
    }
  }
  const winRate = judged === 0 ? null : { a: aWins / judged, b: bWins / judged, judged, ties }

  return {
    stageAvg,
    agreement: { comparable: comparablePairs, agree: agreeablePairs, rate: comparablePairs === 0 ? null : agreeablePairs / comparablePairs },
    defectAgreement: { comparable: locatedPairs, agree: locatedAgree, rate: locatedPairs === 0 ? null : locatedAgree / locatedPairs },
    setUsable: { rated: setsRated, usable: setsUsable, rate: setsRated === 0 ? null : setsUsable / setsRated },
    artifactUsable: { rated: artifactsRated, usable: artifactsUsable, rate: artifactsRated === 0 ? null : artifactsUsable / artifactsRated },
    reworkImprove: { segments: reworkSegments, improved, rate: reworkSegments === 0 ? null : improved / reworkSegments },
    reworkRecover: { segments: previouslyUnusable, recovered, rate: previouslyUnusable === 0 ? null : recovered / previouslyUnusable },
    costPerUsableSet,
    versionWinRate: winRate,
  }
}

/**
 * 周报：按本地时间周一 00:00 起算（调用方传周起点）。
 * @param {{
 *   stageRuns: any[],
 *   runs: any[],
 *   experiments?: any[],
 *   since: string,
 *   cost?: { image: number, review: number }|null,
 * }} input
 * @returns {any}
 */
export function weeklyReport(input) {
  const since = typeof input?.since === 'string' ? input.since : ''
  const inWeek = (value) => typeof value === 'string' && value >= since
  const runs = (input?.runs ?? []).filter((run) => inWeek(run.createdAt))
  const runIds = new Set(runs.map((run) => run.id))
  const stageRuns = (input?.stageRuns ?? []).filter((stage) => runIds.has(stage.runId))
  const metrics = metricsOf({ stageRuns, runs, experiments: input?.experiments ?? [], cost: input?.cost ?? null })
  const problems = highFrequencyProblems(stageRuns)
  return {
    since,
    runs: runs.length,
    metrics,
    problems,
    // 文案统一：结论最多说到这里，不写「显著」。
    note: metrics.setUsable.rated === 0 ? '本周还没有已人工评估完的整套穿搭' : '按已人工评估的样本统计',
  }
}

/**
 * 高频问题：按「阶段 + 槽位 + 缺陷类型」计数（人工裁决里的 finding 优先）。
 * @param {any[]} stageRuns
 * @returns {Array<{ key: string, stage: string, slot: string|null, defectType: string, label: string, count: number }>}
 */
export function highFrequencyProblems(stageRuns) {
  /** @type {Map<string, any>} */
  const counts = new Map()
  for (const stage of stageRuns) {
    for (const decision of stage.decisions ?? []) {
      const defectType = decision.finding?.defectType ?? 'none'
      if (defectType === 'none' || decision.verdict !== 'rework') continue
      const key = `${stage.stage}|${stage.slot ?? ''}|${defectType}`
      const bucket = counts.get(key) ?? { key, stage: stage.stage, slot: stage.slot ?? null, defectType, label: '', count: 0 }
      bucket.count += 1
      counts.set(key, bucket)
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count).slice(0, 10)
}

/**
 * 造一对盲评会话（实验内按批次第 i 套配对）。
 * @param {{
 *   id: string,
 *   aRuns: any[],
 *   bRuns: any[],
 *   batchId: string,
 *   versionA: string,
 *   versionB: string,
 *   hypothesis?: string,
 *   primaryChange?: string,
 *   targetMetric?: string,
 *   budgetRequests?: { image?: number|null, review?: number|null },
 *   reps?: number,
 *   seed?: string,
 *   createdAt: string,
 * }} input
 * @returns {any}
 */
export function createExperimentRecord(input) {
  const pairs = pairRuns(input.aRuns ?? [], input.bRuns ?? [])
  // 服务端随机种子：**不要把实验 id 当种子**（能看 id 就能算左右顺序）。order 落盘，刷新不变。
  const seed = String(input.seed ?? randomUUID())
  return {
    id: input.id,
    kind: 'pair',
    batchId: input.batchId,
    versionA: input.versionA,
    versionB: input.versionB,
    hypothesis: String(input.hypothesis ?? ''),
    primaryChange: String(input.primaryChange ?? ''),
    targetMetric: String(input.targetMetric ?? ''),
    budgetRequests: { image: input.budgetRequests?.image ?? null, review: input.budgetRequests?.review ?? null },
    reps: pairs.length,
    pairs,
    seed,
    order: newBlindOrder(seed, pairs.map((pair) => pair.index)),
    requestsUsed: { image: 0, review: 0 },
    status: pairs.length === 0 ? 'empty' : 'voting',
    votes: [],
    outcome: { win: 0, tie: 0, loss: 0, failed: 0 },
    decision: null,
    createdAt: input.createdAt,
  }
}

/**
 * 一票的归一化（只认 left / right / tie）。
 * @param {string} pick
 * @returns {'left'|'right'|'tie'}
 */
export function normalizePick(pick) {
  if (pick === 'left' || pick === 'right' || pick === 'tie') return pick
  throw new Error(`盲评选项只接受 left / right / tie，收到 ${JSON.stringify(pick)}`)
}

/**
 * 揭盲结果：把票数按真实版本还原成胜 / 平 / 负，并给样本充分性判定。
 * @param {any} experiment
 * @returns {any}
 */
export function revealExperiment(experiment) {
  const order = blindOrder(experiment)
  let win = 0
  let loss = 0
  let tie = 0
  for (const vote of experiment.votes ?? []) {
    if (vote.pick === 'tie') {
      tie += 1
      continue
    }
    const leftSide = order[vote.index] ?? 'a'
    const picked = vote.pick === 'left' ? leftSide : leftSide === 'a' ? 'b' : 'a'
    if (picked === 'b') win += 1
    else loss += 1
  }
  const judged = win + loss + tie
  const sample = sampleSufficiency({ setsA: experiment.reps ?? 0, setsB: experiment.reps ?? 0, judgedPairs: judged })
  return {
    revealed: true,
    versionA: experiment.versionA,
    versionB: experiment.versionB,
    votes: { win, tie, loss, judged, total: (experiment.pairs ?? []).length },
    sample,
    // 达到门槛也只说「样本充分（不构成统计显著）」。
    conclusion: sample.sufficient ? sample.note : `探索性结论，待验证（${sample.reasons.join('；')}）`,
    targets: SAMPLE_RULES,
  }
}
