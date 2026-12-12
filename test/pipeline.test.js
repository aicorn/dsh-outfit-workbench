import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPipeline, GARMENT_ORDER, stepKeyOf } from '../src/pipeline/index.js'
import { GenerationQueue } from '../src/providers/queue.js'
import { MOCK_CHANNEL_ID } from '../src/domain/channel.js'
import { openChannels } from '../src/store/channels.js'
import { openSettings } from '../src/store/settings.js'
import { openStore } from '../src/store/store.js'

/** 合法 1×1 PNG（当素材用；流水线只按文件头校验）。 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const PROMPTS_DIR = fileURLToPath(new URL('../prompts', import.meta.url))

/**
 * 一份完整的流水线现场（临时数据目录，不碰真库）。
 * @param {{ fetchImpl?: typeof fetch }} [options]
 */
async function harness(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-pipeline-'))
  const store = await openStore({ dir })
  const channels = await openChannels({ dir })
  const settings = await openSettings({ dir })
  const queue = new GenerationQueue({ store: channels, concurrency: 2 })
  const pipeline = await createPipeline({
    store,
    channels,
    settings,
    queue,
    dataDir: dir,
    promptsDir: PROMPTS_DIR,
    fetchImpl: options.fetchImpl,
  })
  let counter = 0
  /** 插一张素材（默认 1×1 PNG，够流水线跑）。 */
  const addAsset = async (slot, input = {}) => {
    counter += 1
    const id = `asset-${slot.replace('.', '-')}-${counter}`
    await store.addAsset({
      id,
      slot,
      tags: input.tags ?? [],
      files: { original: 'original.png', preview: 'original.png', thumb: 'original.png' },
      fileName: input.fileName ?? `${slot}-${counter}.png`,
      source: 'upload',
      createdAt: new Date().toISOString(),
    })
    await store.putAssetFile(id, 'original.png', PNG)
    return id
  }
  return {
    dir,
    store,
    channels,
    settings,
    queue,
    pipeline,
    addAsset,
    channelId: MOCK_CHANNEL_ID,
    modelId: 'mock-ok',
    async close() {
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/**
 * 建一条「正脸 + 姿势 + 上装 + 下装」的记录。
 * @param {Awaited<ReturnType<typeof harness>>} h
 */
async function seedOutfit(h, options = {}) {
  const face = options.face ?? (await h.addAsset('person.face'))
  const pose = options.pose ?? (await h.addAsset('person.pose'))
  const top = options.top ?? (await h.addAsset('product.top'))
  const bottom = options.bottom ?? (await h.addAsset('product.bottom'))
  const slots = { 'person.face': face, 'person.pose': pose, 'product.top': top, 'product.bottom': bottom }
  if (options.withEnv === true) slots['scene.env'] = options.env ?? (await h.addAsset('scene.env'))
  const created = await h.pipeline.createRun({
    title: options.title ?? '测试穿搭',
    slots,
    channelId: h.channelId,
    modelId: h.modelId,
    aspect: '3:4',
    count: 1,
  })
  return { ...created, ids: { face, pose, top, bottom, env: slots['scene.env'] ?? null } }
}

/** 跑到底并返回详情。 */
async function runToEnd(h, runId, options = {}) {
  await h.pipeline.start(runId, options)
  const run = await h.pipeline.whenSettled(runId)
  return { run, detail: h.pipeline.detail(runId) }
}

/** 某一段的最新记录。 */
function stageOf(detail, key) {
  return detail.steps.find((step) => step.key === key) ?? null
}

test('流水线：mock 全链路 P1→P2→P2→P3(skipped)→P4，成功且不花钱', async () => {
  const h = await harness()
  try {
    const created = await seedOutfit(h)
    const { run, detail } = await runToEnd(h, created.run.id)

    assert.equal(run.status, 'succeeded', `应该成功，实际 ${run.status}：${JSON.stringify(run.error)}`)
    assert.equal(detail.steps.length, 5, 'P1 + 两件 + P3 + P4')

    const p1 = stageOf(detail, 'P1')
    assert.equal(p1.status, 'succeeded')
    assert.equal(p1.cacheHit, false)
    assert.equal(p1.calls, 1)
    assert.ok(p1.outputPath.startsWith('runs/'), `产物应落在 runs/ 下：${p1.outputPath}`)

    const p2Rounds = detail.steps.filter((step) => step.kind === 'P2')
    assert.deepEqual(p2Rounds.map((step) => step.slot), ['product.top', 'product.bottom'], 'P2 按架构 §4.2 的顺序')
    assert.ok(p2Rounds.every((step) => step.calls === 1))

    const p3 = stageOf(detail, 'P3')
    assert.equal(p3.status, 'skipped', '没选环境图时 P3 跳过')
    assert.ok(p3.notes.some((note) => note.includes('棚拍兜底')))

    const p4 = stageOf(detail, 'P4')
    assert.equal(p4.status, 'succeeded')
    assert.equal(p4.review.available, false, '没配评审模型时必须明说不可用')
    assert.ok(p4.review.note.includes('未做质检'))

    assert.equal(run.calls, 3, 'P1 + 两件 = 3 次调用（P3 跳过、P4 没配模型不调用）')
    assert.equal(detail.summary.cacheHits, 0)
    assert.equal(run.outputs.length, 1, '没场景时成品 = 最后一轮换装')

    const outBytes = await readFile(join(h.dir, run.outputs[0]))
    assert.ok(outBytes.length > 0)
  } finally {
    await h.close()
  }
})

test('流水线：同脸同姿势第二套命中 ModelSheet 缓存，P1 调用 0 次', async () => {
  const h = await harness()
  try {
    const first = await seedOutfit(h, { title: '第一套' })
    await runToEnd(h, first.run.id)

    const second = await seedOutfit(h, { title: '第二套', face: first.ids.face, pose: first.ids.pose })
    const { run, detail } = await runToEnd(h, second.run.id)

    assert.equal(run.status, 'succeeded')
    const p1 = stageOf(detail, 'P1')
    assert.equal(p1.cacheHit, true, '第二次 P1 必须命中缓存')
    assert.equal(p1.calls, 0, '命中缓存时调用次数 0')
    assert.ok(p1.notes.some((note) => note.includes('命中缓存')))
    assert.equal(run.calls, 2, '第二套只花两件换装的钱')
    assert.equal(detail.summary.cacheHits, 1)
    assert.equal(h.pipeline.detail(first.run.id).summary.calls, 3, '第一套的记录不受影响')
  } finally {
    await h.close()
  }
})

test('流水线：只重跑下装 → 只多出下装那一段，P1 不重跑', async () => {
  const h = await harness()
  try {
    const created = await seedOutfit(h)
    await runToEnd(h, created.run.id)
    const before = h.pipeline.detail(created.run.id)
    const p1Before = before.history.filter((item) => item.stage === 'P1').length

    await h.pipeline.rerunStage(created.run.id, { stage: 'P2', slot: 'product.bottom' })
    const run = await h.pipeline.whenSettled(created.run.id)
    const after = h.pipeline.detail(created.run.id)

    assert.equal(run.status, 'succeeded')
    assert.equal(after.history.filter((item) => item.stage === 'P1').length, p1Before, 'P1 不该新增段记录')
    const bottoms = after.history.filter((item) => stepKeyOf(item) === 'P2:product.bottom')
    assert.equal(bottoms.length, 2, '下装应该有两段历史（第一次 + 重跑）')
    assert.equal(bottoms[bottoms.length - 1].attemptNo, 2)
    assert.equal(after.steps.find((step) => step.key === 'P2:product.bottom').attemptNo, 2, '详情显示最新那次')
    assert.ok(after.summary.calls > before.summary.calls, '总调用数要涨（下装 + P4 之外的重算）')
  } finally {
    await h.close()
  }
})

test('流水线：取消执行中的记录 → canceled，且不再新增调用', async () => {
  const h = await harness()
  try {
    const created = await seedOutfit(h)
    await h.pipeline.start(created.run.id, { latencyMs: 150 })
    await new Promise((resolve) => setTimeout(resolve, 40))
    await h.pipeline.cancel(created.run.id)
    const run = await h.pipeline.whenSettled(created.run.id)

    assert.equal(run.status, 'canceled')
    const callsAtCancel = h.pipeline.detail(created.run.id).summary.calls
    await new Promise((resolve) => setTimeout(resolve, 400))
    const detail = h.pipeline.detail(created.run.id)
    assert.equal(detail.summary.calls, callsAtCancel, '取消后不许再有新调用')
    assert.equal(detail.run.status, 'canceled')
    const running = detail.history.filter((item) => item.status === 'running')
    assert.deepEqual(running, [], '取消后在途那一段要收口成失败（原因写已取消）')
  } finally {
    await h.close()
  }
})

test('流水线：失败保留错误分类原文，改好后只重跑该段', async () => {
  const h = await harness()
  try {
    const created = await seedOutfit(h)
    await h.pipeline.start(created.run.id, { simulate: 'auth' })
    const failed = await h.pipeline.whenSettled(created.run.id)

    assert.equal(failed.status, 'failed')
    assert.equal(failed.error.kind, 'auth', `错误分类要保留，实际 ${JSON.stringify(failed.error)}`)
    assert.ok(failed.error.message.includes('mock 注入的 auth'), `要保留原文：${failed.error.message}`)
    const detail = h.pipeline.detail(created.run.id)
    assert.equal(detail.steps[0].status, 'failed', '失败发生在 P1')

    // 不注入失败再重跑这一段
    await h.pipeline.rerunStage(created.run.id, { stage: 'P1' })
    const recovered = await h.pipeline.whenSettled(created.run.id)
    assert.equal(recovered.status, 'succeeded', `重跑该段后应成功，实际 ${JSON.stringify(recovered.error)}`)
  } finally {
    await h.close()
  }
})

test('流水线：P4 判 fail 会单段返工，返工到上限就停并如实保留 fail 结论', async () => {
  const failJson = JSON.stringify({
    face_match: 0.2,
    garment_fidelity: [{ category: '上装', score: 0.3 }],
    pose_match: 0.9,
    artifacts: [],
    verdict: 'fail',
    reason: '脸不像',
  })
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({ choices: [{ message: { content: failJson } }] })
    },
  })
  const h = await harness({ fetchImpl })
  try {
    await h.settings.setReview({ endpoint: 'https://review.local/v1', model: 'vision-1', key: 'sk-test', enabled: true })
    // 本任务起默认是「人工确认后才返工」；这一条测的是自动返工老路径，显式切到 auto。
    await h.settings.setEvaluate({ reworkMode: 'auto' })
    const created = await seedOutfit(h, { withEnv: true })
    const { run, detail } = await runToEnd(h, created.run.id)

    // 返工 = 重跑 P1（命中缓存不花钱）→ 逐件换装 → 场景 → 再评审。
    // 预算从 T5 起是 `1 + (件数 + 候选张数) × (1 + 返工上限)`，所以 2 次返工能跑完，
    // 记录仍是 succeeded（不是 failed）——**不通过写在评审结论里，不靠把记录打成失败来表达**。
    // 老公式（1+件数+1+2）会把这条记录打成 budget_exhausted，那才是 T5 真机上修的 bug。
    assert.equal(run.status, 'succeeded')
    const p1Runs = detail.history.filter((item) => item.stage === 'P1')
    assert.equal(p1Runs.length, 3, '原始 1 次 + 返工 2 次（上限 2）')
    assert.equal(p1Runs[1].cacheHit, true, '返工 P1 也应命中缓存（同脸同姿势）')
    const p4 = detail.steps.find((step) => step.key === 'P4')
    assert.ok(p4.review !== null, '评审结果要落库（哪怕是 fail）')
    assert.equal(p4.review.verdict, 'fail', '到返工上限仍不像，就必须如实保留 fail')
    assert.match(p4.review.note, /脸不像/)
    // 次数：P1 1 次 + 每次换装 2 + 每次候选 1，共 3 轮（原始 + 2 次返工）
    assert.equal(detail.summary.calls, 1 + 3 * (2 + 1))
  } finally {
    await h.close()
  }
})

test('流水线：配了评审模型且判 pass → P4 有分数与结论', async () => {
  const passJson = JSON.stringify({
    face_match: 0.92,
    garment_fidelity: [{ category: '上装', score: 0.88 }, { category: '下装', score: 0.81 }],
    pose_match: 0.95,
    artifacts: [],
    verdict: 'pass',
    reason: '整体可用',
  })
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(String(init.body)) })
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ choices: [{ message: { content: passJson } }] })
      },
    }
  }
  const h = await harness({ fetchImpl })
  try {
    await h.settings.setReview({ endpoint: 'https://review.local/v1', model: 'vision-1', key: 'sk-test', enabled: true })
    const created = await seedOutfit(h)
    const { run, detail } = await runToEnd(h, created.run.id)

    assert.equal(run.status, 'succeeded')
    const p4 = detail.steps.find((step) => step.key === 'P4')
    assert.equal(p4.review.available, true)
    assert.equal(p4.review.verdict, 'pass')
    assert.equal(p4.review.faceMatch, 0.92)
    assert.equal(p4.review.garmentFidelity.length, 2)
    assert.equal(seen.length, 1, '一次评审够用就别重试')
    assert.ok(String(seen[0].url).endsWith('/chat/completions'))
    assert.equal(seen[0].body.model, 'vision-1')
    assert.ok(JSON.stringify(seen[0].body).includes('data:image/png;base64,'), '评审要把图当 data URL 传过去')
  } finally {
    await h.close()
  }
})

test('流水线：建记录时缺素材直接拒绝，不写记录', async () => {
  const h = await harness()
  try {
    const face = await h.addAsset('person.face')
    await assert.rejects(
      () => h.pipeline.createRun({ slots: { 'person.face': face }, channelId: h.channelId, modelId: h.modelId }),
      /缺/,
    )
    assert.equal(h.pipeline.list().length, 0, '被拒的请求不该留下记录')
  } finally {
    await h.close()
  }
})

test('流水线：归档结果 → 图库多出 output 素材且带 provenance', async () => {
  const h = await harness()
  try {
    const created = await seedOutfit(h)
    await runToEnd(h, created.run.id)
    const { assetIds } = await h.pipeline.archive(created.run.id)

    assert.equal(assetIds.length, 1)
    const asset = h.store.getAsset(assetIds[0])
    assert.equal(asset.slot, 'output')
    assert.equal(asset.source, 'generated')
    assert.equal(asset.meta.provenance.runId, created.run.id)
    assert.equal(h.store.getRun(created.run.id).archived, true)
    assert.deepEqual(h.pipeline.list(), [], '归档后默认列表不再显示')
    assert.equal(h.pipeline.list({ includeArchived: true }).length, 1)
  } finally {
    await h.close()
  }
})

test('流水线：别的进程写过索引，读得到、也不会被流水线覆盖掉', async () => {
  const h = await harness()
  try {
    const created = await seedOutfit(h)
    // 模拟「另一个进程」（命令行脚本 / 验收脚本）往同一个库写一条记录
    const external = await openStore({ dir: h.dir })
    await external.addRecipe({
      id: 'recipe-external',
      slots: { 'person.face': created.ids.face, 'person.pose': created.ids.pose, 'product.top': created.ids.top },
    })
    await external.addRun({ id: 'run-external', recipeId: 'recipe-external', title: '外部写入的记录', status: 'queued', stage: 'P1' })

    // 面板每个请求都会先 refresh 一次（路由里就这么做）
    await h.store.refresh()
    assert.ok(h.pipeline.list().some((run) => run.id === 'run-external'), '刷新后应该看得见外部写入')

    // 流水线再写一次，外部那条不能被旧内存盖掉
    await seedOutfit(h)
    await h.store.refresh()
    const disk = JSON.parse(await readFile(join(h.dir, 'index.json'), 'utf8'))
    assert.ok(disk.runs['run-external'] !== undefined, '外部写入的记录必须还在')
    assert.equal(Object.keys(disk.runs).length, 3, '两条自己的 + 一条外部的，一条都不能丢')
  } finally {
    await h.close()
  }
})

test('流水线：P2 顺序与步骤表对得上（外套→上装→下装…）', async () => {
  const h = await harness()
  try {
    const face = await h.addAsset('person.face')
    const pose = await h.addAsset('person.pose')
    const outer = await h.addAsset('product.outer')
    const top = await h.addAsset('product.top')
    const shoes = await h.addAsset('product.shoes')
    const created = await h.pipeline.createRun({
      slots: { 'person.face': face, 'person.pose': pose, 'product.outer': outer, 'product.top': top, 'product.shoes': shoes },
      channelId: h.channelId,
      modelId: h.modelId,
    })
    const steps = created.steps.filter((step) => step.kind === 'P2').map((step) => step.slot)
    assert.deepEqual(steps, GARMENT_ORDER.filter((slot) => [outer, top, shoes].includes(created.recipe.slots[slot])))
  } finally {
    await h.close()
  }
})
