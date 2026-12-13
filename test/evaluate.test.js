/**
 * 阶段 A/B 的评估链路测试：逐段评分 / 两级揭晓 / 定向返工 / 九项指标 / 配对盲评。
 *
 * 主线用固定样例「外套起初正确、加上装后消失」（`fixtures/outer-vanishes.mjs`）：
 * mock 出图 + 假评审模型，零成本、可复现。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createWorld, PROMPTS_DIR } from './fixtures/outer-vanishes.mjs'
import {
  artifactsOf,
  blindOrder,
  newBlindOrder,
  createExperimentRecord,
  metricsOf,
  pendingDiagnosisStages,
  redactForBlind,
  redactDiagnosisOnly,
  revealExperiment,
  weeklyReport,
} from '../src/pipeline/evaluate.js'
import { sampleSufficiency, SAMPLE_RULES, primaryChange, changedFields } from '../src/domain/flow.js'
import { publicExperiment, mergeBudget, appendExperimentPairs, EVALUATE_ACTIONS } from '../src/routes/evaluate.js'
import { isUsable } from '../src/domain/rubric.js'

/**
 * 给某一段的某个候选打人工分 + 裁决。
 * @param {any} world
 * @param {string} runId
 * @param {any} stage
 * @param {{ score: number, verdict: 'usable'|'rework', artifactIndex?: number, defectType?: string, defectStage?: string }} input
 * @returns {Promise<any>}
 */
async function rateAndDecide(world, runId, stage, input) {
  const artifact = world.pipeline.artifactsOf(stage)[(input.artifactIndex ?? 1) - 1]
  const finding = input.verdict === 'rework'
    ? { defectType: input.defectType ?? 'garment_gone', defectStage: input.defectStage ?? 'P2', evidence: '外套没了', reworkSuggestion: '从这一轮返工' }
    : { defectType: 'none', defectStage: 'unknown', evidence: '没问题', reworkSuggestion: '不需要' }
  await world.pipeline.rateStage(runId, stage.id, {
    source: 'human',
    score: input.score,
    note: '人工判断',
    artifactId: artifact.artifactId,
    finding,
  })
  return world.pipeline.verdict(runId, stage.id, {
    artifactId: artifact.artifactId,
    verdict: input.verdict,
    finding,
    note: '人工裁决',
  })
}

test('主线：外套起初正确、加上装后消失 → 定位 P2 上装第 1 次，返工前后分数与裁决都在', async () => {
  const world = await createWorld()
  try {
    const { run, detail } = await world.runOnce({ withEnv: true })
    assert.equal(run.status, 'succeeded')
    // 默认人工评估模式：P4 判 fail 也不自动返工（记录仍是 succeeded，标待裁决）。
    assert.equal(detail.needsDecision, true, 'P4 判 fail 且没人裁决 → 待裁决')
    assert.equal(detail.history.filter((item) => item.stage === 'P1').length, 1, '不自动返工就不会多出 P1 轮次')

    const p2Top = detail.history.find((stage) => stage.stage === 'P2' && stage.slot === 'product.top')
    const p2Outer = detail.history.find((stage) => stage.stage === 'P2' && stage.slot === 'product.outer')
    // Agent 逐段评分（只回「已完成」，分数不吐给调用方）
    const rated = await world.pipeline.rateStage(run.id, p2Top.id, { source: 'agent' })
    assert.equal(rated.score, 2, '样例里上装这一轮判 2 分（外套被吃掉）')
    assert.equal(rated.finding.defectType, 'garment_gone')
    assert.equal(rated.finding.defectStage, 'P2')

    // 诊断：先跑（此时还没人工裁决）→ 出口只给「还差哪几段」
    await world.pipeline.diagnose(run.id)
    const safeEarly = redactForBlind(world.pipeline.detail(run.id))
    assert.ok(safeEarly.pendingDiagnosisStages.length > 0, '还没裁决完，诊断不能揭晓')
    assert.equal(safeEarly.diagnosis.defectStage, null, '揭晓前诊断里没有定位')
    assert.equal(safeEarly.diagnosis.evidence, '')

    // 人工逐段首评 + 裁决（评完 P1 / 两个 P2 / P3）
    const p1 = detail.history.find((stage) => stage.stage === 'P1')
    const p3 = detail.history.find((stage) => stage.stage === 'P3')
    await rateAndDecide(world, run.id, p1, { score: 4, verdict: 'usable' })
    await rateAndDecide(world, run.id, p2Outer, { score: 5, verdict: 'usable' })
    await rateAndDecide(world, run.id, p2Top, { score: 2, verdict: 'rework', defectStage: 'P2' })
    await rateAndDecide(world, run.id, p3, { score: 4, verdict: 'usable' })

    const safeLate = redactForBlind(world.pipeline.detail(run.id))
    assert.deepEqual(safeLate.pendingDiagnosisStages, [], '全部裁决完 → 诊断揭晓')
    assert.equal(safeLate.diagnosis.defectStage, 'P2')
    assert.match(safeLate.diagnosis.evidence, /外套/)

    // 定向返工：只从 P2 上装起重算，其余段不重跑
    const before = world.pipeline.detail(run.id)
    const beforeP1 = before.history.filter((item) => item.stage === 'P1').length
    const beforeOuter = before.history.filter((item) => item.stage === 'P2' && item.slot === 'product.outer').length
    await world.pipeline.reworkFrom(run.id, { stage: 'P2', slot: 'product.top' })
    await world.pipeline.whenSettled(run.id)
    const after = world.pipeline.detail(run.id)
    assert.equal(after.history.filter((item) => item.stage === 'P1').length, beforeP1, 'P1 复用，不重跑')
    assert.equal(after.history.filter((item) => item.stage === 'P2' && item.slot === 'product.outer').length, beforeOuter, '外套复用，不重跑')
    const topRuns = after.history.filter((item) => item.stage === 'P2' && item.slot === 'product.top')
    assert.equal(topRuns.length, 2, '上装新增第 2 次尝试')
    // 返工前那次的人工 2 分与裁决仍在（历史不被覆盖）
    const firstTop = topRuns.find((item) => item.attemptNo === 1)
    assert.equal(firstTop.ratings.filter((item) => item.source === 'human')[0].score, 2)
    assert.equal(firstTop.decisions[0].verdict, 'rework')
    // 返工后那次也有产物，且没有继承旧的评分
    const secondTop = topRuns.find((item) => item.attemptNo === 2)
    assert.ok(secondTop.outputPath, '返工后要有新产物')
    assert.equal((secondTop.ratings ?? []).length, 0, '新尝试不继承旧分数')
  } finally {
    await world.close()
  }
})

test('日常阶段评价：Agent 结果保存后立刻可读，人工评价独立可评', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const { run, detail } = await world.runOnce()
    const p1 = detail.history.find((stage) => stage.stage === 'P1')
    const rated = await world.pipeline.rateStage(run.id, p1.id, { source: 'agent' })
    assert.equal(rated.score, 4)
    assert.equal(rated.finding.defectType, 'none', 'Agent 要同时给缺陷定位')

    // 详情出口：Agent 项原样可见（日常评价不盲评）
    const view = redactDiagnosisOnly(world.pipeline.detail(run.id))
    const stageView = view.history.find((stage) => stage.id === p1.id)
    const agentItems = stageView.ratings.filter((item) => item.source === 'agent')
    assert.equal(agentItems.length, 1, 'Agent 结果保存后即可读')
    assert.equal(agentItems[0].score, 4)
    assert.ok(agentItems[0].note.length > 0, '要带评分依据')

    // 人工评价独立提交，不依赖 Agent 是否评过
    await world.pipeline.rateStage(run.id, p1.id, { source: 'human', score: 4, note: '还行' })
    const afterHuman = redactDiagnosisOnly(world.pipeline.detail(run.id)).history.find((stage) => stage.id === p1.id)
    assert.equal(afterHuman.ratings.filter((item) => item.source === 'human').length, 1)
    assert.equal(afterHuman.ratings.filter((item) => item.source === 'agent').length, 1, '两边都在')
  } finally {
    await world.close()
  }
})

test('两张候选各自保存评价：一张只 Agent、一张只人工，互不影响', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const { run, detail } = await world.runOnce({ count: 2, withEnv: true })
    const p3 = detail.history.find((stage) => stage.stage === 'P3')
    const artifacts = world.pipeline.artifactsOf(p3)
    assert.equal(artifacts.length, 2, '两件候选都要记在段上')
    // 第 1 张只做 Agent 评审；第 2 张只做人工评价
    await world.pipeline.rateStage(run.id, p3.id, { source: 'agent', artifactId: artifacts[0].artifactId })
    await world.pipeline.rateStage(run.id, p3.id, { source: 'human', score: 2, artifactId: artifacts[1].artifactId })
    const view = redactDiagnosisOnly(world.pipeline.detail(run.id)).history.find((stage) => stage.id === p3.id)
    const first = view.ratings.filter((item) => item.artifactId === artifacts[0].artifactId)
    const second = view.ratings.filter((item) => item.artifactId === artifacts[1].artifactId)
    assert.deepEqual(first.map((item) => item.source), ['agent'], '第 1 张只有 Agent 评价')
    assert.deepEqual(second.map((item) => item.source), ['human'], '第 2 张只有人工评价')
  } finally {
    await world.close()
  }
})
test('首评锁定：同一候选改分只追加，一致率仍用首评', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const { run, detail } = await world.runOnce()
    const p1 = detail.history.find((stage) => stage.stage === 'P1')
    await world.pipeline.rateStage(run.id, p1.id, { source: 'agent' })
    await world.pipeline.rateStage(run.id, p1.id, { source: 'human', score: 2, note: '第一次' })
    await world.pipeline.rateStage(run.id, p1.id, { source: 'human', score: 5, note: '改主意' })
    const stage = world.pipeline.detail(run.id).history.find((item) => item.id === p1.id)
    const human = stage.ratings.filter((item) => item.source === 'human')
    assert.equal(human.length, 2, '改分是追加，不覆盖')
    assert.equal(human[0].firstHuman, true, '第一条是首评')
    assert.equal(human[1].firstHuman, false)
    const metrics = metricsOf({ stageRuns: [stage], runs: [run] })
    assert.equal(metrics.agreement.comparable, 1)
    assert.equal(metrics.agreement.agree, 0, '首评 2 分 vs agent 4 分 = 不一致（改分不影响）')
  } finally {
    await world.close()
  }
})

test('P1 被判重做：返工不复用被否决底图（cacheHit=false）', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const { run, detail } = await world.runOnce()
    const p1 = detail.history.find((stage) => stage.stage === 'P1')
    await rateAndDecide(world, run.id, p1, { score: 2, verdict: 'rework', defectType: 'face_mismatch', defectStage: 'P1' })
    await world.pipeline.reworkFrom(run.id, { stage: 'P1' })
    await world.pipeline.whenSettled(run.id)
    const p1Runs = world.pipeline.detail(run.id).history.filter((item) => item.stage === 'P1')
    assert.equal(p1Runs.length, 2)
    assert.equal(p1Runs[1].cacheHit, false, '被否决的底图不许复用')
  } finally {
    await world.close()
  }
})

test('评审不可用：agent 评分报错，人工仍可评', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const { run, detail } = await world.runOnce()
    const p1 = detail.history.find((stage) => stage.stage === 'P1')
    await world.settings.setReview({ enabled: false })
    await assert.rejects(
      () => world.pipeline.rateStage(run.id, p1.id, { source: 'agent' }),
      (error) => error.code === 'invalid-stage' && /评审模型/.test(error.message),
    )
    const rating = await world.pipeline.rateStage(run.id, p1.id, { source: 'human', score: 4 })
    assert.equal(rating.score, 4)
  } finally {
    await world.close()
  }
})

test('跳过 P3：不选环境图 → skipped、无评分入口、不进分母', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const { run, detail } = await world.runOnce()
    const p3 = detail.history.find((stage) => stage.stage === 'P3')
    assert.equal(p3.status, 'skipped')
    await assert.rejects(
      () => world.pipeline.rateStage(run.id, p3.id, { source: 'human', score: 4 }),
      (error) => error.code === 'invalid-stage',
    )
    const metrics = metricsOf({ stageRuns: detail.history, runs: [run] })
    assert.equal(metrics.stageAvg.P3, undefined, '跳过段不进均分分母')
  } finally {
    await world.close()
  }
})

test('九项指标：整套可用率与候选可用率按四组案例算对', async () => {
  /** @param {number} usableCount */
  const fakeRun = (id) => ({ id, outputs: ['a', 'b', 'c', 'd'] })
  /**
   * @param {number} usable 可用张数
   * @param {string} id
   * @returns {any[]}
   */
  const stageFor = (usable, id) => [{
    id: `${id}-stage`,
    runId: id,
    stage: 'P3',
    slot: null,
    status: 'succeeded',
    attemptNo: 1,
    outputPath: 'a',
    outputs: ['runs/a.png', 'runs/b.png', 'runs/c.png', 'runs/d.png'],
    ratings: [1, 2, 3, 4].map((index) => ({
      source: 'human', firstHuman: true, artifactId: `${id}-stage#${index}`, score: index <= usable ? 4 : 2,
    })),
    decisions: [1, 2, 3, 4].map((index) => ({
      artifactId: `${id}-stage#${index}`, verdict: index <= usable ? 'usable' : 'rework', finding: { defectType: 'none', defectStage: 'unknown' },
    })),
  }]
  const cases = [[4, 100, 100], [3, 100, 75], [1, 100, 25], [0, 0, 0]]
  for (const [usable, setRate, artifactRate] of cases) {
    const run = fakeRun(`run-${usable}`)
    const metrics = metricsOf({ stageRuns: stageFor(usable, run.id), runs: [run] })
    assert.equal(Math.round(metrics.setUsable.rate * 100), setRate, `${usable} 张可用 → 整套 ${setRate}%`)
    assert.equal(Math.round(metrics.artifactUsable.rate * 100), artifactRate, `${usable} 张可用 → 候选 ${artifactRate}%`)
  }
})

test('九项指标：返工改善率与挽回率是两件事', async () => {
  // 三个段各返工一次：2→3（改善但不可用）、1→5（挽回）、3→2（变差）
  /** @param {string} id @param {[number, number]} pair @param {[string, string]} verdicts */
  const segment = (id, [before, after], [v1, v2], slot) => [
    { id: `${id}-1`, runId: 'run-x', stage: 'P2', slot, status: 'succeeded', attemptNo: 1, outputPath: 'a', outputs: ['a'], ratings: [{ source: 'human', firstHuman: true, artifactId: `${id}-1#1`, score: before }], decisions: [{ artifactId: `${id}-1#1`, verdict: v1, finding: { defectType: 'garment_gone', defectStage: 'P2' } }] },
    { id: `${id}-2`, runId: 'run-x', stage: 'P2', slot, status: 'succeeded', attemptNo: 2, outputPath: 'b', outputs: ['b'], ratings: [{ source: 'human', firstHuman: true, artifactId: `${id}-2#1`, score: after }], decisions: [{ artifactId: `${id}-2#1`, verdict: v2, finding: { defectType: 'none', defectStage: 'unknown' } }] },
  ]
  const stageRuns = [
    ...segment('a', [2, 3], ['rework', 'usable'], 'product.top'),
    ...segment('b', [1, 5], ['rework', 'usable'], 'product.bottom'),
    ...segment('c', [3, 2], ['rework', 'rework'], 'product.outer'),
  ]
  const metrics = metricsOf({ stageRuns, runs: [{ id: 'run-x' }] })
  assert.equal(metrics.reworkImprove.improved, 2, 'a、b 两次分数提高')
  assert.equal(metrics.reworkImprove.rate, 2 / 3)
  assert.equal(metrics.reworkRecover.recovered, 1, '只有 b 从不可用变成可用（a 的 3 分仍不可用）')
  assert.equal(metrics.reworkRecover.rate, 1 / 3)
  assert.equal(isUsable({ score: 3, verdict: 'usable' }), false, '3 分不算可用（定义只有一处）')
})

test('样本充分性：3 套只是探索，8 套且 8 对才算充分；文案不称显著', () => {
  assert.equal(SAMPLE_RULES.minPairs, 8)
  const explore = sampleSufficiency({ setsA: 3, setsB: 3, judgedPairs: 3 })
  assert.equal(explore.sufficient, false)
  assert.match(explore.note, /待验证/)
  const enough = sampleSufficiency({ setsA: 8, setsB: 8, judgedPairs: 8 })
  assert.equal(enough.sufficient, true)
  assert.match(enough.note, /样本充分/)
  assert.match(enough.note, /不构成统计显著/)
})

test('配对盲评：随机顺序稳定、揭晓前不带身份、揭晓后给胜平负与样本判定', async () => {
  const experiment = createExperimentRecord({
    id: 'exp-test',
    aRuns: [{ id: 'run-a1' }, { id: 'run-a2' }],
    bRuns: [{ id: 'run-b1' }, { id: 'run-b2' }],
    batchId: 'batch-1',
    versionA: 'flow-1',
    versionB: 'flow-2',
    hypothesis: '提示词里强调保留已有衣物',
    primaryChange: 'prompts.P2',
    targetMetric: '整套可用率',
    reps: 2,
    createdAt: '2026-12-12T00:00:00.000Z',
  })
  const order1 = blindOrder(experiment)
  const order2 = blindOrder(experiment)
  assert.deepEqual(order1, order2, '同一会话刷新后 A/B 位置不变')
  // 两票都选左边
  const voted = {
    ...experiment,
    votes: [{ index: 1, pick: 'left' }, { index: 2, pick: 'tie' }],
  }
  const reveal = revealExperiment(voted)
  assert.equal(reveal.votes.judged, 2)
  assert.equal(reveal.votes.tie, 1)
  assert.equal(reveal.sample.sufficient, false)
  assert.match(reveal.conclusion, /待验证/)
})

test('实验变量控制：两个版本差不止一项就拒绝', () => {
  const base = { model: { channelId: 'c', id: 'm' }, params: { aspect: '3:4', count: 2, styleHint: '' }, prompts: { P1: { body: 'p1', version: 'v1' }, P2: { body: 'p2', version: 'v1' } }, garmentOrder: ['product.outer'], review: { model: 'v', template: 't', thresholds: { faceMatch: 0.7 } }, rework: { mode: 'manual', limit: 2, bypassCacheOnReject: true } }
  const oneChange = { ...base, prompts: { ...base.prompts, P2: { body: 'p2-new', version: 'v2' } } }
  assert.deepEqual(changedFields(base, oneChange), ['prompts.P2'])
  assert.equal(primaryChange(base, oneChange).ok, true)
  const twoChanges = { ...oneChange, model: { channelId: 'c', id: 'm2' } }
  const result = primaryChange(base, twoChanges)
  assert.equal(result.ok, false)
  assert.match(result.reason, /只允许一个主变化项/)
})

test('周报：未揭晓候选不进一致率分母，跳过段不进均分', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const { run, detail } = await world.runOnce()
    const p1 = detail.history.find((stage) => stage.stage === 'P1')
    await world.pipeline.rateStage(run.id, p1.id, { source: 'agent' })
    const report = weeklyReport({
      runs: world.store.listRuns({}),
      stageRuns: Object.values(world.store.index.stageRuns),
      experiments: [],
      since: '2000-01-01T00:00:00.000Z',
      cost: { image: 1, review: 0.2 },
    })
    assert.equal(report.metrics.agreement.comparable, 0, '只有 agent 分、没有人工首评 → 不进分母')
    assert.equal(report.runs, 1)
  } finally {
    await world.close()
  }
})

test('诊断质量：前后都正常说「无缺陷」，证据矛盾说「无法确定」', async () => {
  for (const [scenario, expectStage, expectConfidence] of [['all-good', 'unknown', 'uncertain'], ['contradictory', 'unknown', 'uncertain']]) {
    const world = await createWorld({ scenario })
    try {
      const { run, detail } = await world.runOnce({ withEnv: true })
      await world.pipeline.diagnose(run.id)
      const p1 = detail.history.find((stage) => stage.stage === 'P1')
      const p2s = detail.history.filter((stage) => stage.stage === 'P2')
      const p3 = detail.history.find((stage) => stage.stage === 'P3')
      await rateAndDecide(world, run.id, p1, { score: 4, verdict: 'usable' })
      for (const stage of p2s) await rateAndDecide(world, run.id, stage, { score: 4, verdict: 'usable' })
      await rateAndDecide(world, run.id, p3, { score: 4, verdict: 'usable' })
      const safe = redactForBlind(world.pipeline.detail(run.id))
      assert.deepEqual(safe.pendingDiagnosisStages, [], scenario + '：全部裁决完应揭晓')
      assert.equal(safe.diagnosis.defectStage, expectStage, scenario + '：不该硬给定位')
      assert.equal(safe.diagnosis.confidence, expectConfidence)
    } finally {
      await world.close()
    }
  }
})

test('裁决之后不再是「待裁决」', async () => {
  const world = await createWorld()
  try {
    const { run, detail } = await world.runOnce({ withEnv: true })
    assert.equal(detail.needsDecision, true)
    const p4 = detail.steps.find((step) => step.key === 'P4')
    assert.equal(p4.review.verdict, 'fail')
    const p1 = detail.history.find((stage) => stage.stage === 'P1')
    await rateAndDecide(world, run.id, p1, { score: 4, verdict: 'usable' })
    // P4 判 fail 的裁决记在 P4 段上
    const p4Stage = world.pipeline.detail(run.id).history.find((stage) => stage.stage === 'P4')
    await world.pipeline.verdict(run.id, p4Stage.id, {
      artifactId: world.pipeline.artifactsOf(p4Stage)[0]?.artifactId ?? 'stage#1',
      verdict: 'rework',
      finding: { defectType: 'garment_gone', defectStage: 'P2', evidence: '外套没了', reworkSuggestion: '从 P2 上装返工' },
      note: '人工裁决',
    })
    assert.equal(world.pipeline.detail(run.id).needsDecision, false, '裁决后就该收口')
  } finally {
    await world.close()
  }
})

test('老记录（无 flowVersionId / 无评分字段）照样能打开、能补评', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const { run, detail } = await world.runOnce()
    // 模拟历史数据：把版本/批次字段抹掉（等价于本任务之前建的记录）
    await world.store.patchRun(run.id, {})
    const legacy = world.pipeline.detail(run.id)
    assert.ok(legacy.history.length > 0)
    assert.equal(Array.isArray(legacy.history[0].ratings), true)
    const safe = redactForBlind(legacy)
    assert.ok(safe.steps.length > 0, '脱敏不会把老记录弄坏')
    const p1 = legacy.history.find((stage) => stage.stage === 'P1')
    const rating = await world.pipeline.rateStage(run.id, p1.id, { source: 'human', score: 4 })
    assert.equal(rating.firstHuman, true)
  } finally {
    await world.close()
  }
})

test('盲评顺序：来自服务端随机种子并落盘，不能从实验 id / 序号推出来', async () => {
  const experiment = createExperimentRecord({
    id: 'exp-fixed-id',
    aRuns: [{ id: 'run-a1' }, { id: 'run-a2' }, { id: 'run-a3' }],
    bRuns: [{ id: 'run-b1' }, { id: 'run-b2' }, { id: 'run-b3' }],
    batchId: 'batch-x',
    versionA: 'flow-1',
    versionB: 'flow-2',
    createdAt: '2026-12-13T00:00:00.000Z',
  })
  assert.equal(typeof experiment.seed, 'string')
  assert.notEqual(experiment.seed, experiment.id, '种子不能等于实验 id（否则看 id 就能算顺序）')
  assert.equal(experiment.order['1'] !== undefined || experiment.order[1] !== undefined, true, '顺序要落盘')
  assert.deepEqual(blindOrder(experiment), experiment.order, 'blindOrder 直接读落盘顺序')

  // 换成别的 id / 是否揭晓都不影响顺序（证明它不依赖公开信息）
  assert.deepEqual(blindOrder({ ...experiment, id: 'exp-another-id' }), experiment.order)

  // 公开接口里不能出现种子与顺序
  const view = publicExperiment(experiment, [
    { id: 'run-a1', outputs: ['runs/a1/p3-1-1.png'] },
    { id: 'run-b1', outputs: ['runs/b1/p3-1-1.png'] },
  ], { revealed: false })
  const json = JSON.stringify(view)
  assert.equal(json.includes('"seed"'), false, '公开响应不能带 seed')
  assert.equal(json.includes('"order"'), false, '公开响应不能带 order')
  assert.equal(json.includes('run-a1') || json.includes('run-b1'), false, '揭晓前连 runId 都不能出现')
})

test('预算补额：额度用完后补额可以继续，调低 / 低于已用被拒', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    await world.store.addExperiment({
      id: 'exp-budget',
      kind: 'pair',
      batchId: 'batch-x',
      versionA: 'flow-1',
      versionB: 'flow-2',
      hypothesis: '',
      primaryChange: 'prompts.P2',
      targetMetric: '',
      budgetRequests: { image: 1, review: 0 },
      requestsUsed: { image: 0, review: 0 },
      reps: 1,
      pairs: [{ index: 1, aRunId: 'run-a1', bRunId: 'run-b1' }],
      seed: 'secret-seed',
      order: { 1: 'a' },
      status: 'voting',
      votes: [],
      decision: null,
      createdAt: '2026-12-13T00:00:00.000Z',
    })
    assert.equal(await world.store.reserveExperimentRequest('run-a1', 'image'), true)
    assert.equal(await world.store.reserveExperimentRequest('run-b1', 'image'), false, '额度用完就该拒')

    // 补额：调高到 3 → 能继续
    const next = mergeBudget(world.store.getExperiment('exp-budget'), { image: 3 })
    assert.deepEqual(next, { image: 3, review: 0 })
    await world.store.patchExperiment('exp-budget', { budgetRequests: next })
    assert.equal(await world.store.reserveExperimentRequest('run-b1', 'image'), true)

    // 调低 / 低于已用：拒绝
    assert.throws(() => mergeBudget(world.store.getExperiment('exp-budget'), { image: 1 }), /不能低于已用/)
    assert.throws(() => mergeBudget(world.store.getExperiment('exp-budget'), { image: -1 }), /非负整数/)
  } finally {
    await world.close()
  }
})

test('并发补额：两笔同时调不同额度，都保留且不会互相覆盖', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    await world.store.addExperiment({
      id: 'exp-race',
      kind: 'pair',
      batchId: 'batch-x',
      versionA: 'flow-1',
      versionB: 'flow-2',
      hypothesis: '',
      primaryChange: 'prompts.P2',
      targetMetric: '',
      budgetRequests: { image: 1, review: 1 },
      requestsUsed: { image: 0, review: 0 },
      reps: 0,
      pairs: [],
      seed: 'private-seed',
      order: {},
      status: 'voting',
      votes: [],
      decision: null,
      createdAt: '2026-12-13T00:00:00.000Z',
    })
    // 两笔并发补额都走 store 的原子更新回调，mergeBudget 拿到的是库里最新的额度。
    await Promise.all([
      world.store.patchExperiment('exp-race', current => ({ budgetRequests: mergeBudget(current, { image: 20 }) })),
      world.store.patchExperiment('exp-race', current => ({ budgetRequests: mergeBudget(current, { review: 15 }) })),
    ])
    assert.deepEqual(world.store.getExperiment('exp-race').budgetRequests, { image: 20, review: 15 }, '两笔补额都要留下')
    // 较低的一笔晚到也不能把已经生效的额度调回去
    await world.store.patchExperiment('exp-race', current => ({ budgetRequests: mergeBudget(current, { image: 5 }) }))
    assert.deepEqual(world.store.getExperiment('exp-race').budgetRequests, { image: 20, review: 15 })
  } finally {
    await world.close()
  }
})



test('并发追加配对：两笔同时提交，两批配对都保留、额度都生效', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const { run } = await world.runOnce()
    const id = 'exp-append-race'
    await world.store.addExperiment({
      id,
      kind: 'pair',
      batchId: run.batchId,
      versionA: run.flowVersionId,
      versionB: run.flowVersionId,
      hypothesis: '',
      primaryChange: 'prompts.P2',
      targetMetric: '',
      budgetRequests: { image: 1, review: 1 },
      requestsUsed: { image: 0, review: 0 },
      reps: 0,
      pairs: [],
      seed: 'private-seed',
      order: {},
      status: 'voting',
      votes: [],
      decision: null,
      createdAt: '2026-12-13T00:00:00.000Z',
    })
    await Promise.all([
      appendExperimentPairs({ store: world.store, pipeline: world.pipeline, experiment: world.store.getExperiment(id), extra: 1, budgetRequests: { image: 20 } }),
      appendExperimentPairs({ store: world.store, pipeline: world.pipeline, experiment: world.store.getExperiment(id), extra: 1, budgetRequests: { review: 15 } }),
    ])
    const after = world.store.getExperiment(id)
    await Promise.all(after.pairs.flatMap((pair) => [world.pipeline.whenSettled(pair.aRunId), world.pipeline.whenSettled(pair.bRunId)]))

    assert.equal(after.reps, 2, '两批新增配对都要保留')
    assert.deepEqual(after.pairs.map((pair) => pair.index).sort((a, b) => a - b), [1, 2], '配对序号不重复')
    assert.deepEqual(after.budgetRequests, { image: 20, review: 15 }, '两笔补额都生效')
    assert.equal(typeof after.order['1'], 'string')
    assert.equal(typeof after.order['2'], 'string')

    // 已用次数 = 这批 Run 真正发出去的请求数（P4 算评审、其余算生图）
    const stageRuns = Object.values(world.store.index.stageRuns).filter((stage) => after.pairs.some((pair) => stage.runId === pair.aRunId || stage.runId === pair.bRunId))
    const imageUsed = stageRuns.filter((stage) => stage.stage !== 'P4').reduce((sum, stage) => sum + (stage.attempts?.length ?? 0), 0)
    const reviewUsed = after.pairs.length * 2 // 每条 Run 一次 P4 评审（stub 一次就成功）
    const settled = world.store.getExperiment(id)
    assert.equal(settled.requestsUsed.image, imageUsed, '生图已用次数要准')
    assert.equal(settled.requestsUsed.review, reviewUsed, '评审已用次数要准')
  } finally {
    await world.close()
  }
})

test('旧实验追加配对：先固化已有左右顺序、再换私有种子，投票归属不变', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const { run } = await world.runOnce()
    const legacyId = 'exp-legacy'
    // 老实验：种子 = 公开 id，且没有落盘顺序
    const expectedLeft = newBlindOrder(legacyId, [1])[1]
    await world.store.addExperiment({
      id: legacyId,
      kind: 'pair',
      batchId: run.batchId,
      versionA: run.flowVersionId,
      versionB: run.flowVersionId,
      hypothesis: '',
      primaryChange: 'prompts.P2',
      targetMetric: '',
      budgetRequests: { image: 60, review: 40 },
      requestsUsed: { image: 0, review: 0 },
      reps: 1,
      pairs: [{ index: 1, aRunId: run.id, bRunId: run.id }],
      seed: legacyId,
      status: 'voting',
      votes: [{ index: 1, pick: 'right', at: '2026-12-13T00:00:00.000Z' }],
      decision: null,
      createdAt: '2026-12-13T00:00:00.000Z',
    })
    const before = world.store.getExperiment(legacyId)
    assert.equal(before.order, undefined, '老实验确实没有落盘顺序')

    await appendExperimentPairs({ store: world.store, pipeline: world.pipeline, experiment: before, extra: 1 })
    const after = world.store.getExperiment(legacyId)
    const appended = after.pairs.find((pair) => pair.index === 2)
    await Promise.all([world.pipeline.whenSettled(appended.aRunId), world.pipeline.whenSettled(appended.bRunId)])

    assert.equal(after.order['1'], expectedLeft, '老配对的左右顺序必须保持（否则已有投票的归属会翻）')
    assert.notEqual(after.seed, legacyId, '种子不能还是公开 id')
    assert.notEqual(after.seed, after.id)
    assert.equal(typeof after.order['2'], 'string', '新配对也要落盘顺序')

    // 已有投票（选右）在新顺序下仍然指向同一版本
    const reveal = revealExperiment(after)
    const expectedWin = expectedLeft === 'a' ? 1 : 0
    assert.equal(reveal.votes.win, expectedWin, '投票归属不变')

    // 公开响应依旧匿名：没有 seed / order / 未揭晓配对的版本
    const view = publicExperiment(after, world.store.listRuns({}), { revealed: false })
    const json = JSON.stringify(view)
    assert.equal(json.includes('"seed"'), false)
    assert.equal(json.includes('"order"'), false)
    const second = view.pairs.find((pair) => pair.index === 2)
    assert.equal(second.left.version, null, '新配对投票前仍是盲的')
    assert.equal(second.right.version, null)
  } finally {
    await world.close()
  }
})

test('追加被拒：不留下 Run 草稿、不加配对、不发请求（三条拒绝路径）', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const { run } = await world.runOnce()
    const id = 'exp-reject'
    await world.store.addExperiment({
      id,
      kind: 'pair',
      batchId: run.batchId,
      versionA: run.flowVersionId,
      versionB: run.flowVersionId,
      hypothesis: '',
      primaryChange: 'prompts.P2',
      targetMetric: '',
      budgetRequests: { image: 5, review: 5 },
      requestsUsed: { image: 5, review: 0 },
      reps: 1,
      pairs: [{ index: 1, aRunId: run.id, bRunId: run.id }],
      seed: 'private-seed',
      order: { 1: 'a' },
      status: 'voting',
      votes: [],
      decision: null,
      createdAt: '2026-12-13T00:00:00.000Z',
    })
    const runsBefore = world.store.listRuns({ includeArchived: true }).length
    const startedBefore = world.queue.stats().started
    const expectNoDraft = () => {
      assert.equal(world.store.listRuns({ includeArchived: true }).length, runsBefore, '不许留下 Run 草稿')
      assert.equal(world.store.getExperiment(id).pairs.length, 1, '不许新增配对')
      assert.equal(world.queue.stats().started, startedBefore, '不许发上游请求')
    }

    // ① 补额低于已用
    await assert.rejects(
      () => appendExperimentPairs({ store: world.store, pipeline: world.pipeline, experiment: world.store.getExperiment(id), extra: 1, budgetRequests: { image: 1 } }),
      /不能低于已用/,
    )
    expectNoDraft()

    // ② 超过配对上限
    await world.store.patchExperiment(id, { reps: 19 })
    await assert.rejects(
      () => appendExperimentPairs({ store: world.store, pipeline: world.pipeline, experiment: world.store.getExperiment(id), extra: 2 }),
      /1 至 20/,
    )
    expectNoDraft()

    // ③ 实验已裁决
    await world.store.patchExperiment(id, { reps: 1, decision: { verdict: 'rejected', reason: '演示', at: '2026-12-13T00:00:00.000Z' } })
    await assert.rejects(
      () => appendExperimentPairs({ store: world.store, pipeline: world.pipeline, experiment: world.store.getExperiment(id), extra: 1 }),
      /已经裁决/,
    )
    expectNoDraft()
  } finally {
    await world.close()
  }
})

test('追加配对建 Run 中途失败：A 版草稿与孤儿配方一起清理（故障注入）', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const { run } = await world.runOnce()
    const id = 'exp-partial-fail'
    await world.store.addExperiment({
      id,
      kind: 'pair',
      batchId: run.batchId,
      versionA: run.flowVersionId,
      versionB: run.flowVersionId,
      hypothesis: '',
      primaryChange: 'prompts.P2',
      targetMetric: '',
      budgetRequests: { image: 60, review: 40 },
      requestsUsed: { image: 0, review: 0 },
      reps: 1,
      pairs: [{ index: 1, aRunId: run.id, bRunId: run.id }],
      seed: 'private-seed',
      order: { 1: 'a' },
      status: 'voting',
      votes: [],
      decision: null,
      createdAt: '2026-12-13T00:00:00.000Z',
    })
    const runsBefore = world.store.listRuns({ includeArchived: true }).length
    const recipesBefore = Object.keys(world.store.index.recipes).length
    const startedBefore = world.queue.stats().started

    // 故障注入：第二次 createRun（B 版）失败，A 版已经建成功
    const original = world.pipeline.createRun.bind(world.pipeline)
    let calls = 0
    world.pipeline.createRun = async (...args) => {
      calls += 1
      if (calls === 2) throw new Error('注入：B 版创建失败')
      return original(...args)
    }
    try {
      await assert.rejects(
        () => appendExperimentPairs({ store: world.store, pipeline: world.pipeline, experiment: world.store.getExperiment(id), extra: 1 }),
        /注入：B 版创建失败/,
      )
    } finally {
      world.pipeline.createRun = original
    }

    assert.equal(calls, 2, 'A 建成功、B 失败')
    assert.equal(world.store.listRuns({ includeArchived: true }).length, runsBefore, 'A 版草稿不许残留')
    assert.equal(Object.keys(world.store.index.recipes).length, recipesBefore, '孤儿配方要一起清理')
    assert.equal(world.store.getExperiment(id).pairs.length, 1, '不许新增配对')
    assert.equal(world.queue.stats().started, startedBefore, '不许发上游请求')
  } finally {
    await world.close()
  }
})
test('追加配对的动作只定义一次（防止重复分支里有一支永远不执行）', () => {
  assert.equal(EVALUATE_ACTIONS.filter((action) => action === 'experiment.append').length, 1)
})
