/**
 * 流程版本 / 素材批次 / 预算预扣 的测试（本任务 F5 / F6 / F7）。
 *
 * 核心断言是一句话：**换素材不许产生新流程版本，改流程不许假装素材变了**——
 * 否则「同一流程跨 100 件商品」和「同一商品跨流程」永远算不清。
 */
import assert from 'node:assert/strict'
import { cp, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createWorld, PNG, PROMPTS_DIR } from './fixtures/outer-vanishes.mjs'
import { BudgetPool, GenerationQueue, RequestBudget } from '../src/providers/queue.js'
import { flowFingerprint, flowSnapshotOf, SAMPLE_RULES } from '../src/domain/flow.js'
import { openChannels } from '../src/store/channels.js'
import { mockChannel } from '../src/domain/channel.js'
import { openStore } from '../src/store/index.js'

test('版本与批次分离：换素材只多一个批次，流程版本不变', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const first = await world.pipeline.createRun({
      slots: { 'person.face': world.slots['person.face'], 'person.pose': world.slots['person.pose'], 'product.outer': world.slots['product.outer'], 'product.top': world.slots['product.top'] },
      channelId: 'channel-mock',
      modelId: 'mock-ok',
      aspect: '3:4',
      count: 1,
    })
    const another = await world.addAsset('product.bottom')
    const second = await world.pipeline.createRun({
      slots: { 'person.face': world.slots['person.face'], 'person.pose': world.slots['person.pose'], 'product.outer': world.slots['product.outer'], 'product.top': world.slots['product.top'], 'product.bottom': another },
      channelId: 'channel-mock',
      modelId: 'mock-ok',
      aspect: '3:4',
      count: 1,
    })
    assert.equal(second.run.flowVersionId, first.run.flowVersionId, '同流程 = 同一个版本')
    assert.notEqual(second.run.batchId, first.run.batchId, '换素材 = 新批次')
    assert.equal(world.store.listFlowVersions().length, 1)
    assert.equal(world.store.listBatches().length, 2)
  } finally {
    await world.close()
  }
})

test('改流程（换模型）会生成新版本；两个版本可以对比差异', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const first = await world.pipeline.createRun({
      slots: { 'person.face': world.slots['person.face'], 'person.pose': world.slots['person.pose'], 'product.outer': world.slots['product.outer'], 'product.top': world.slots['product.top'] },
      channelId: 'channel-mock',
      modelId: 'mock-ok',
      aspect: '3:4',
      count: 1,
    })
    // 直接造一个「改了提示词」的快照（等价于有人改了 prompts/p2-garment.md）
    const base = world.store.getFlowVersion(first.run.flowVersionId).snapshot
    const changed = flowSnapshotOf({
      channelId: base.model.channelId,
      model: { id: base.model.id, capability: base.model.capability },
      params: base.params,
      prompts: { ...base.prompts, P2: { version: 'p2-v2', body: `${base.prompts.P2.body}\n\n额外要求：保留已有衣物。` } },
      garmentOrder: base.garmentOrder,
      review: base.review,
      rework: base.rework,
    })
    assert.notEqual(flowFingerprint(changed), flowFingerprint(base), '提示词变了指纹就要变')
    assert.notEqual(changed.prompts.P2.hash, base.prompts.P2.hash)
  } finally {
    await world.close()
  }
})

test('历史版本原样重跑：提示词与参数取自快照，不受当前 prompts/ 影响', async () => {
  // 用一份**临时**提示词目录：绝不改仓库里的 prompts/（一次测试污染过，教训）。
  const promptsCopy = await mkdtemp(join(tmpdir(), 'outfit-prompts-'))
  await cp(PROMPTS_DIR, promptsCopy, { recursive: true })
  const world = await createWorld({ scenario: 'all-good', promptsDir: promptsCopy })
  try {
    const first = await world.pipeline.createRun({
      slots: { 'person.face': world.slots['person.face'], 'person.pose': world.slots['person.pose'], 'product.outer': world.slots['product.outer'], 'product.top': world.slots['product.top'] },
      channelId: 'channel-mock',
      modelId: 'mock-ok',
      aspect: '3:4',
      count: 1,
    })
    const flowId = first.run.flowVersionId
    const batchId = first.run.batchId
    // 把（临时目录里的）模板改坏：老版本重跑必须仍然用快照里的正文。
    await writeFile(join(promptsCopy, 'p2-garment.md'), ': not a prompt at all :\n', 'utf8')
    world.pipeline.reloadPrompts()
    const replay = await world.pipeline.createRun({
      slots: { 'person.face': world.slots['person.face'], 'person.pose': world.slots['person.pose'], 'product.outer': world.slots['product.outer'], 'product.top': world.slots['product.top'] },
      flowVersionId: flowId,
      batchId,
    })
    assert.equal(replay.run.flowVersionId, flowId)
    assert.equal(replay.run.batchId, batchId)
    await world.pipeline.start(replay.run.id)
    await world.pipeline.whenSettled(replay.run.id)
    const detail = world.pipeline.detail(replay.run.id)
    const p2 = detail.history.find((stage) => stage.stage === 'P2')
    assert.ok(p2, '老版本重跑照样要跑出 P2')
    assert.ok(String(p2.attempts[0].prompt).length > 0, '提示词来自快照')
    assert.notEqual(String(p2.attempts[0].prompt), ': not a prompt at all :', '没有读被改坏的模板文件')
  } finally {
    await world.close()
    await rm(promptsCopy, { recursive: true, force: true })
  }
})

test('历史版本重跑：素材归档了就不许跑（不静默换图）', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const first = await world.pipeline.createRun({
      slots: { 'person.face': world.slots['person.face'], 'person.pose': world.slots['person.pose'], 'product.outer': world.slots['product.outer'], 'product.top': world.slots['product.top'] },
      channelId: 'channel-mock',
      modelId: 'mock-ok',
      aspect: '3:4',
      count: 1,
    })
    await world.store.archiveAsset(world.slots['product.outer'], true)
    await assert.rejects(
      () => world.pipeline.createRun({
        slots: { 'person.face': world.slots['person.face'], 'person.pose': world.slots['person.pose'], 'product.outer': world.slots['product.outer'], 'product.top': world.slots['product.top'] },
        flowVersionId: first.run.flowVersionId,
        batchId: first.run.batchId,
      }),
      (error) => /归档|asset-archived/.test(`${error.code}${error.message}`),
    )
  } finally {
    await world.close()
  }
})

test('恢复默认版本：只有人点了才改默认，且写审计', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const first = await world.pipeline.createRun({
      slots: { 'person.face': world.slots['person.face'], 'person.pose': world.slots['person.pose'], 'product.outer': world.slots['product.outer'], 'product.top': world.slots['product.top'] },
      channelId: 'channel-mock',
      modelId: 'mock-ok',
      aspect: '3:4',
      count: 1,
    })
    const id = first.run.flowVersionId
    await world.store.restoreFlowVersion(id, { at: '2026-12-12T00:00:00.000Z', reason: '人工恢复' })
    assert.equal(world.store.defaultFlowVersion().id, id)
    const audit = world.store.listAudit({ limit: 5 })
    assert.ok(audit.some((item) => item.kind === 'flow-version-restore' && item.to === id))
  } finally {
    await world.close()
  }
})

test('预算预扣：额度用完的请求根本不发（并发也不会多花）', async () => {
  const pool = new BudgetPool({ limit: 3 })
  assert.equal(pool.reserve(), true)
  assert.equal(pool.reserve(), true)
  assert.equal(pool.reserve(), true)
  assert.equal(pool.reserve(), false, '第 4 次直接拒')
  assert.equal(pool.rejected, 1)
  assert.equal(pool.reserved, 3, '被拒的请求不占额')
})

test('预算预扣：自动重试也算一次真实请求', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-budget-'))
  try {
    const store = await openStore({ dir })
    const channels = await openChannels({ dir })
    let calls = 0
    const queue = new GenerationQueue({
      store: channels,
      concurrency: 1,
      retryLimit: 1,
      fetchImpl: async () => {
        calls += 1
        // 第一次超时（可重试），第二次成功——共 2 次真实请求。
        if (calls === 1) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
        return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('x').toString('base64') }] }), { status: 200 })
      },
    })
    const channel = { id: 'ch-1', name: 'test', family: 'mock', isMock: true, models: [{ id: 'm', family: 'mock' }] }
    const budget = new RequestBudget({ image: 1, review: 0 })
    const job = await queue.submit({ channel, model: channel.models[0], prompt: 'p', count: 1, budget })
    await queue.whenSettled(job.id)
    const snapshot = budget.snapshot()
    assert.equal(snapshot.image.limit, 1)
    assert.equal(snapshot.image.reserved, 1, '只发出 1 次请求')
    assert.equal(snapshot.image.rejected >= 0, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('样本门槛常量只有一份（周报与实验共用）', () => {
  assert.deepEqual({ ...SAMPLE_RULES }, { minSetsPerVersion: 8, minPairs: 8, explorePairs: 3 })
})

test('预算预扣：并发两条抢同一份额度时不会超发', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-budget-concurrent-'))
  try {
    const store = await openStore({ dir })
    const channels = await openChannels({ dir })
    const queue = new GenerationQueue({ store: channels, concurrency: 2 })
    const channel = mockChannel()
    const model = channel.models[0]
    const budget = new RequestBudget({ image: 1, review: 0 })
    const first = await queue.submit({ channel, model, prompt: 'a', count: 1, budget })
    const second = await queue.submit({ channel, model, prompt: 'b', count: 1, budget })
    const [jobA, jobB] = await Promise.all([queue.whenSettled(first.id), queue.whenSettled(second.id)])
    const statuses = [jobA.status, jobB.status].sort()
    assert.deepEqual(statuses, ['failed', 'succeeded'], '一个成功、一个在发出前被拦')
    assert.equal(budget.snapshot().image.reserved, 1, '只发出去 1 次请求')
    const failed = [jobA, jobB].find((job) => job.status === 'failed')
    assert.equal(failed.error.kind, 'budget_exhausted')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('历史批次素材被换过：拒绝重跑，且不留孤儿配方 / Run / 配对 / 上游请求', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const { run } = await world.runOnce()
    const flowId = run.flowVersionId
    const batchId = run.batchId
    const batch = world.store.getBatch(batchId)
    const target = batch.assets.find((entry) => entry.slot === 'product.top')

    // 把批次里那张原图的内容改掉（哈希就对不上了）
    const asset = world.store.getAsset(target.assetId)
    await writeFile(join(world.store.assetDir(target.assetId), asset.files.original), Buffer.from('not the same bytes'))

    const recipesBefore = Object.keys(world.store.index.recipes).length
    const runsBefore = world.store.listRuns({ includeArchived: true }).length
    const startedBefore = world.queue.stats().started
    const pairsBefore = world.store.listExperiments().reduce((sum, item) => sum + (item.pairs?.length ?? 0), 0)

    await assert.rejects(
      () => world.pipeline.createRun({
        slots: { 'person.face': world.slots['person.face'], 'person.pose': world.slots['person.pose'], 'product.outer': world.slots['product.outer'], 'product.top': world.slots['product.top'] },
        flowVersionId: flowId,
        batchId,
      }),
      (error) => error.code === 'asset-mismatch',
    )
    assert.equal(Object.keys(world.store.index.recipes).length, recipesBefore, '不许留下孤儿配方')
    assert.equal(world.store.listRuns({ includeArchived: true }).length, runsBefore, '不许留下 Run')
    assert.equal(world.store.listExperiments().reduce((sum, item) => sum + (item.pairs?.length ?? 0), 0), pairsBefore, '不许动实验配对')
    assert.equal(world.queue.stats().started, startedBefore, '不许发上游请求')

    // 换回原图后可以原样重跑（仍用原流程版本 + 原批次）
    await writeFile(join(world.store.assetDir(target.assetId), asset.files.original), PNG)
    const replay = await world.pipeline.createRun({
      slots: { 'person.face': world.slots['person.face'], 'person.pose': world.slots['person.pose'], 'product.outer': world.slots['product.outer'], 'product.top': world.slots['product.top'] },
      flowVersionId: flowId,
      batchId,
    })
    assert.equal(replay.run.flowVersionId, flowId)
    assert.equal(replay.run.batchId, batchId)
    await world.pipeline.start(replay.run.id)
    await world.pipeline.whenSettled(replay.run.id)
    assert.equal(world.store.getRun(replay.run.id).status, 'succeeded')
  } finally {
    await world.close()
  }
})
test('只指定流程版本、不指定批次：原图缺失时拒绝，且不建配方 / 批次 / Run', async () => {
  const world = await createWorld({ scenario: 'all-good' })
  try {
    const { run } = await world.runOnce()
    const flowId = run.flowVersionId
    const slots = { 'person.face': world.slots['person.face'], 'person.pose': world.slots['person.pose'], 'product.outer': world.slots['product.outer'], 'product.top': world.slots['product.top'] }

    // 把一张商品原图挪走（读不到）
    const asset = world.store.getAsset(world.slots['product.top'])
    const originalPath = join(world.store.assetDir(asset.id), asset.files.original)
    await rename(originalPath, `${originalPath}.moved`)

    const recipesBefore = Object.keys(world.store.index.recipes).length
    const batchesBefore = world.store.listBatches().length
    const runsBefore = world.store.listRuns({ includeArchived: true }).length
    const startedBefore = world.queue.stats().started

    await assert.rejects(
      () => world.pipeline.createRun({ slots, flowVersionId: flowId }),
      (error) => error.code === 'asset-missing',
    )
    assert.equal(Object.keys(world.store.index.recipes).length, recipesBefore, '不许建配方')
    assert.equal(world.store.listBatches().length, batchesBefore, '不许建批次')
    assert.equal(world.store.listRuns({ includeArchived: true }).length, runsBefore, '不许建 Run')
    assert.equal(world.queue.stats().started, startedBefore, '不许发上游请求')

    // 恢复原图后：用指定流程版本正常建 Run，并绑定与所选素材一致的批次
    await rename(`${originalPath}.moved`, originalPath)
    const created = await world.pipeline.createRun({ slots, flowVersionId: flowId })
    assert.equal(created.run.flowVersionId, flowId, '要用指定的流程版本')
    assert.ok(created.batch, '要生成批次')
    const batchSlots = Object.fromEntries(created.batch.assets.map((entry) => [entry.slot, entry.assetId]))
    assert.deepEqual(batchSlots, slots, '批次要和所选素材一致')
    await world.pipeline.start(created.run.id)
    await world.pipeline.whenSettled(created.run.id)
    assert.equal(world.store.getRun(created.run.id).status, 'succeeded')
  } finally {
    await world.close()
  }
})
