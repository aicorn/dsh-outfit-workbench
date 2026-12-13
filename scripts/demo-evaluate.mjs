/**
 * 一条命令跑完验收主线（零成本：mock 出图 + 假评审模型）。
 *
 *   node scripts/demo-evaluate.mjs
 *
 * 覆盖：固定样例「外套起初正确、加上装后消失」→ 逐段评分（盲评）→ 诊断先不揭晓 →
 * 人工裁决完再揭晓 → 定向返工（复用前序、只重算当前及后续）→ 九项指标 →
 * 同批素材 A/B 3 对（探索）→ 追加到 8 对（样本充分，不称显著）→ 采纳新流程版本 →
 * 用旧版本 + 原批次原样重跑。
 *
 * 演示里的人工评分与裁定是**脚本代填**的（标了「演示」），只为了让链路能一次跑完；
 * 真实使用时这些动作必须由人在面板上做——agent 没有人工评分/裁决的工具。
 */
import { createWorld } from '../test/fixtures/outer-vanishes.mjs'
import { EVALUATE_PATH, makeEvaluateRoutes } from '../src/routes/evaluate.js'
import { ensureFlowVersion, flowSnapshotOf } from '../src/domain/flow.js'
import { metricsOf, redactForBlind, revealExperiment, weeklyReport, blindOrder } from '../src/pipeline/evaluate.js'
import { publicExperiment as publicExperimentOf } from '../src/routes/evaluate.js'

const log = (...args) => console.log(...args)
const pct = (value) => (typeof value === 'number' ? `${Math.round(value * 100)}%` : '—')

/**
 * 给一段的某个候选打「演示人工分 + 裁决」。
 * @param {any} world
 * @param {string} runId
 * @param {any} stage
 * @param {{ score: number, verdict: 'usable'|'rework', defectStage?: string, defectType?: string }} input
 * @returns {Promise<void>}
 */
async function demoDecision(world, runId, stage, input) {
  const artifact = world.pipeline.artifactsOf(stage)[0]
  const finding = input.verdict === 'rework'
    ? { defectType: input.defectType ?? 'garment_gone', defectStage: input.defectStage ?? 'P2', evidence: '外套在这一轮之后消失（演示数据）', reworkSuggestion: '从这一轮返工' }
    : { defectType: 'none', defectStage: 'unknown', evidence: '没问题（演示数据）', reworkSuggestion: '不需要' }
  await world.pipeline.rateStage(runId, stage.id, { source: 'human', score: input.score, note: '演示人工评分', artifactId: artifact.artifactId, finding })
  await world.pipeline.verdict(runId, stage.id, { artifactId: artifact.artifactId, verdict: input.verdict, finding, note: '演示人工裁决' })
}

const world = await createWorld({ scenario: 'outer-vanishes' })
try {
  log('== 1. 固定样例：外套起初正确、加上装后消失 ==')
  const { run, detail } = await world.runOnce({ withEnv: true })
  log(`记录 ${run.id} · 流程 ${run.flowVersionId} · 批次 ${run.batchId} · 状态 ${run.status}`)
  const p2Top = detail.history.find((stage) => stage.stage === 'P2' && stage.slot === 'product.top')
  const p2Outer = detail.history.find((stage) => stage.stage === 'P2' && stage.slot === 'product.outer')
  const p1 = detail.history.find((stage) => stage.stage === 'P1')
  const p3 = detail.history.find((stage) => stage.stage === 'P3')

  log(`默认返工方式：人工确认后才返工 → 待裁决 = ${detail.needsDecision}`)

  log('\n== 2. Agent 逐段评分（只回「评分已完成」，不回分数）==')
  const agentTop = await world.pipeline.rateStage(run.id, p2Top.id, { source: 'agent' })
  log(`内部记录：agent ${agentTop.score}/5 · ${agentTop.finding.defectType} · 定位 ${agentTop.finding.defectStage}（接口不会把它返回给调用方）`)

  log('\n== 3. 全流程诊断：人工裁决没做完之前只回「还差哪几段」==')
  await world.pipeline.diagnose(run.id)
  const early = redactForBlind(world.pipeline.detail(run.id))
  log(`pendingStages = ${JSON.stringify(early.pendingDiagnosisStages)} · 揭晓前 defectStage=${early.diagnosis.defectStage}`)

  log('\n== 4. 人工逐段首评 + 裁决（演示代填）==')
  await demoDecision(world, run.id, p1, { score: 4, verdict: 'usable' })
  await demoDecision(world, run.id, p2Outer, { score: 5, verdict: 'usable' })
  await demoDecision(world, run.id, p2Top, { score: 2, verdict: 'rework', defectStage: 'P2' })
  await demoDecision(world, run.id, p3, { score: 4, verdict: 'usable' })
  const late = redactForBlind(world.pipeline.detail(run.id))
  log(`定位：P2 · 上装 · 第 ${p2Top.attemptNo} 次`)
  log(`诊断揭晓：缺陷 ${late.diagnosis.defectTypeLabel} · 首次出现 ${late.diagnosis.defectStage} · 证据「${late.diagnosis.evidence}」`)

  log('\n== 5. 从这里返工（复用前序、只重算当前及后续）==')
  const before = world.pipeline.detail(run.id)
  await world.pipeline.reworkFrom(run.id, { stage: 'P2', slot: 'product.top' })
  await world.pipeline.whenSettled(run.id)
  const after = world.pipeline.detail(run.id)
  const topRuns = after.history.filter((stage) => stage.stage === 'P2' && stage.slot === 'product.top')
  log(`P1 次数 ${before.history.filter((s) => s.stage === 'P1').length} → ${after.history.filter((s) => s.stage === 'P1').length}（复用）`)
  log(`上装尝试：${topRuns.map((s) => `第${s.attemptNo}次(${(s.ratings ?? []).filter((r) => r.source === 'human').map((r) => r.score).join(',') || '未评'})`).join(' → ')}`)
  // 给返工后的那一次补一条人工分（演示：返工后 4 分、判可用）
  const retried = topRuns.find((stage) => stage.attemptNo === 2)
  await demoDecision(world, run.id, retried, { score: 4, verdict: 'usable' })

  log('\n== 6. 周报九项指标 ==')
  const report = weeklyReport({
    runs: world.store.listRuns({}),
    stageRuns: Object.values(world.store.index.stageRuns),
    experiments: world.store.listExperiments(),
    since: '2000-01-01T00:00:00.000Z',
    cost: null,
  })
  const m = report.metrics
  log(`样本 ${report.runs} 套 · 整套可用 ${pct(m.setUsable.rate)} · 候选可用 ${pct(m.artifactUsable.rate)}`)
  log(`人机一致 ${pct(m.agreement.rate)} · 定位一致 ${pct(m.defectAgreement.rate)} · 返工改善 ${pct(m.reworkImprove.rate)} · 返工挽回 ${pct(m.reworkRecover.rate)}`)
  log(`各阶段人工均分：${Object.entries(m.stageAvg).map(([key, value]) => `${key} ${value.avg?.toFixed(1) ?? '—'}`).join(' · ')}`)

  log('\n== 7. 造「新版流程」并开对照实验（同批素材 A/B × 3 对，探索）==')
  const base = world.store.getFlowVersion(run.flowVersionId).snapshot
  const newSnapshot = flowSnapshotOf({
    channelId: base.model.channelId,
    model: { id: base.model.id, capability: base.model.capability },
    params: base.params,
    prompts: { ...base.prompts, P2: { version: 'p2-v2', body: `${base.prompts.P2.body}\n\n必须保留已经穿上的衣物，不要让新件覆盖它们。` } },
    garmentOrder: base.garmentOrder,
    review: base.review,
    rework: base.rework,
  })
  const v2 = await ensureFlowVersion(world.store, newSnapshot, { at: new Date().toISOString(), source: 'adopted' })
  log(`新版流程：${v2.id}（与 ${run.flowVersionId} 只差 prompts.P2）`)

  const route = makeEvaluateRoutes({
    getStore: async () => world.store,
    getPipeline: async () => world.pipeline,
    getSettings: async () => world.pipeline.settings,
  }).find(item => item.path === EVALUATE_PATH)
  async function action(body, expected) {
    const bytes = Buffer.from(JSON.stringify(body))
    let status
    let result
    await route.handler({
      method: 'POST', url: EVALUATE_PATH, socket: { remoteAddress: '127.0.0.1' },
      headers: { 'content-type': 'application/json', 'content-length': String(bytes.length) },
      async *[Symbol.asyncIterator]() { yield bytes },
    }, {
      setHeader() {},
      writeHead(code) { status = code },
      end(value) { status = this.statusCode ?? status; result = JSON.parse(value) },
    })
    if (expected === undefined ? status >= 400 : status !== expected) throw new Error(JSON.stringify({ body, status, result }))
    return result
  }
  const created = await action({
    action: 'experiment.create', batchId: run.batchId, versionA: run.flowVersionId, versionB: v2.id,
    hypothesis: '保留已有衣物', targetMetric: '整套可用率', reps: 3,
    budgetRequests: { image: 100, review: 100 },
  })
  const id = created.experiment.id
  async function voteFrom(firstIndex) {
    const current = world.store.getExperiment(id)
    for (const pair of current.pairs.filter(pair => pair.index >= firstIndex)) {
      await Promise.all([pair.aRunId, pair.bRunId].map(runId => world.pipeline.whenSettled(runId)))
      await action({ action: 'experiment.vote', id, index: pair.index, pick: 'right' })
      if (pair.index === firstIndex) await action({ action: 'experiment.reveal', id }, 400)
    }
    return (await action({ action: 'experiment.reveal', id })).experiment.reveal
  }
  await action({ action: 'experiment.decide', id, verdict: 'adopted', reason: '提前采纳应拒绝' }, 409)
  const limited = await action({
    action: 'experiment.create', batchId: run.batchId, versionA: run.flowVersionId, versionB: v2.id,
    reps: 1, budgetRequests: { image: 1, review: 0 },
  })
  const limitedId = limited.experiment.id
  const [limitedPair] = world.store.getExperiment(limitedId).pairs
  await Promise.all([limitedPair.aRunId, limitedPair.bRunId].map(id => world.pipeline.whenSettled(id)))
  if (world.store.getExperiment(limitedId).requestsUsed?.image !== 1) throw new Error('两条 Run 须共享生图上限')
  // 补额：额度用完的实验可以调高预算继续；不补额就加不动（新 run 一发请求就被拦）。
  const blocked = await action({ action: 'experiment.append', id: limitedId, reps: 1 })
  log(`不补额追加：状态 ${blocked.experiment.status}（生图已用 ${blocked.experiment.requestsUsed.image}/${blocked.experiment.budgetRequests.image}）`)
  await action({ action: 'experiment.append', id: limitedId, reps: 1, budgetRequests: { image: 20 } })
  const toppedExp = world.store.getExperiment(limitedId)
  const newPair = toppedExp.pairs[toppedExp.pairs.length - 1]
  const newStatuses = await Promise.all([newPair.aRunId, newPair.bRunId].map(async runId => (await world.pipeline.whenSettled(runId)).status))
  log(`补额后追加：这一对 ${newStatuses.join(' / ')}（生图已用 ${toppedExp.requestsUsed.image}/${toppedExp.budgetRequests.image}）`)
  const firstReveal = await voteFrom(1)
  log('3 对揭盲：' + firstReveal.conclusion)
  await action({ action: 'experiment.append', id, reps: 5 })
  const full = await voteFrom(4)
  if (!full.sample.sufficient || full.votes.judged !== 8) throw new Error('应通过同一实验的 8 对盲评')
  log('8 对揭盲：' + full.conclusion)
  await action({ action: 'experiment.decide', id, verdict: 'adopted', reason: '演示：新版返工更少' })
  const experiment = world.store.getExperiment(id)
  log(`默认流程版本：${world.store.defaultFlowVersion().id}`)
  log(`审计：${world.store.listAudit({ limit: 3 }).map((item) => item.kind).join(' / ')}`)

  log('\n== 10. 旧版本 + 原批次原样重跑（证明可复现）==')
  const replay = await world.pipeline.createRun({
    slots: { 'person.face': world.slots['person.face'], 'person.pose': world.slots['person.pose'], 'product.outer': world.slots['product.outer'], 'product.top': world.slots['product.top'], 'scene.env': world.store.listAssets({ slot: 'scene.env' })[0].id },
    flowVersionId: run.flowVersionId,
    batchId: run.batchId,
  })
  await world.pipeline.start(replay.run.id)
  await world.pipeline.whenSettled(replay.run.id)
  const replayDetail = world.pipeline.detail(replay.run.id)
  const replayP2 = replayDetail.history.find((stage) => stage.stage === 'P2' && stage.slot === 'product.top')
  const snapshotBody = world.store.getFlowVersion(run.flowVersionId).snapshot.prompts.P2.body
  const samePrompt = String(replayP2?.attempts?.[0]?.prompt ?? '').includes(snapshotBody.split('\n')[0].slice(0, 12))
  log(`重跑记录 ${replay.run.id} · 版本 ${replay.run.flowVersionId} · 批次 ${replay.run.batchId} · P2 提示词来自快照 = ${samePrompt}`)

  log('\n== 验收结论 ==')
  log('定位：P2 · 上装 · 第 1 次；人工 2/5 需返工；返工后第 2 次 4/5')
  log(`九项指标已算出；实验 ${experiment.id} 已揭盲并采纳；旧版本可原样重跑。`)
  log(`（演示用实验对象：${JSON.stringify(publicExperimentOf(world.store.getExperiment(experiment.id), world.store.listRuns({}), { revealed: true }).reveal.votes)}）`)
  log(`（内部指标快照：${JSON.stringify(metricsOf({ stageRuns: Object.values(world.store.index.stageRuns), runs: world.store.listRuns({}) }).agreement)}）`)
} finally {
  await world.close()
}
