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
import { createExperiment } from '../src/routes/evaluate.js'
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

  const created = await createExperiment({
    store: world.store,
    pipeline: world.pipeline,
    body: {
      batchId: run.batchId,
      versionA: run.flowVersionId,
      versionB: v2.id,
      hypothesis: '提示词里强调保留已有衣物，能减少「新件吃掉旧件」',
      targetMetric: '整套可用率',
      reps: 3,
    },
  })
  let experiment = world.store.getExperiment(created.experiment.id)
  log(`实验 ${experiment.id} · 状态 ${experiment.status} · 配对 ${experiment.pairs.length} · 主变化项 ${experiment.primaryChange}`)
  // 演示投票：A/B 位置按 blindOrder 随机，这里统一投「右边更好」。
  const order = blindOrder(experiment)
  const votes = experiment.pairs.map((pair) => ({ index: pair.index, pick: 'right', at: new Date().toISOString(), at_order: order[pair.index] }))
  experiment = await world.store.patchExperiment(experiment.id, { votes })
  const firstReveal = revealExperiment(experiment)
  log(`揭盲（3 对）：胜 ${firstReveal.votes.win} / 平 ${firstReveal.votes.tie} / 负 ${firstReveal.votes.loss} → ${firstReveal.conclusion}`)

  log('\n== 8. 追加配对到 8 对（样本充分，仍不称「显著」）==')
  // 再建 5 对（每版 5 套）并把票补满
  for (let index = 0; index < 5; index += 1) {
    for (const flowId of [run.flowVersionId, v2.id]) {
      const extra = await world.pipeline.createRun({
        title: `追加配对 · ${flowId} · ${index + 1}`,
        slots: { 'person.face': world.slots['person.face'], 'person.pose': world.slots['person.pose'], 'product.outer': world.slots['product.outer'], 'product.top': world.slots['product.top'], 'scene.env': world.store.listAssets({ slot: 'scene.env' })[0].id },
        flowVersionId: flowId,
        batchId: run.batchId,
      })
      await world.pipeline.start(extra.run.id)
      await world.pipeline.whenSettled(extra.run.id)
    }
  }
  const extraRunsA = world.store.listRuns({}).filter((item) => item.flowVersionId === run.flowVersionId).map((item) => item.id)
  const extraRunsB = world.store.listRuns({}).filter((item) => item.flowVersionId === v2.id).map((item) => item.id)
  const pairs = Math.min(extraRunsA.length, extraRunsB.length)
  const allVotes = Array.from({ length: pairs }, (_, index) => ({ index: index + 1, pick: 'right', at: new Date().toISOString() }))
  experiment = await world.store.patchExperiment(experiment.id, {
    reps: pairs,
    pairs: Array.from({ length: pairs }, (_, index) => ({ index: index + 1, aRunId: extraRunsA[index], bRunId: extraRunsB[index] })),
    votes: allVotes,
  })
  const full = revealExperiment(experiment)
  log(`揭盲（${full.votes.judged} 对）：胜 ${full.votes.win} / 平 ${full.votes.tie} / 负 ${full.votes.loss}`)
  log(`样本：A ${full.sample.progress.setsA}/8 套 · B ${full.sample.progress.setsB}/8 套 · 有效配对 ${full.sample.progress.judgedPairs}/8 → ${full.conclusion}`)

  log('\n== 9. 人点「采用新版」（写默认版本 + 审计）==')
  await world.store.restoreFlowVersion(v2.id, { at: new Date().toISOString(), reason: '演示：采纳实验结论' })
  await world.store.patchExperiment(experiment.id, { decision: { verdict: 'adopted', reason: '演示：新版返工更少', at: new Date().toISOString() }, decidedAt: new Date().toISOString() })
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
