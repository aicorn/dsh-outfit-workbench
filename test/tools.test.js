/**
 * T5：agent 工具 + 槽位解析 + skill 一致性。
 *
 * 全部跑在内置 mock 渠道上：不联网、不花钱、秒级完成。
 * 真实渠道的「一句话出图」在真机上验（见 SPEC 验收步骤 5–8）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPipeline, REWORK_LIMIT, SLOT_LABELS } from '../src/pipeline/index.js'
import { REVIEW_THRESHOLDS } from '../src/pipeline/review.js'
import { MOCK_CHANNEL_ID } from '../src/domain/channel.js'
import { GenerationQueue } from '../src/providers/queue.js'
import { openChannels } from '../src/store/channels.js'
import { openSettings } from '../src/store/settings.js'
import { openStore } from '../src/store/store.js'
import {
  checkCapability,
  createOutfitTools,
  describeRun,
  pickChannelAndModel,
  toHostTool,
  TOOL_NAMES,
} from '../src/tools/index.js'
import { resolveSlots, SLOT_TEXT, tokenize } from '../src/tools/resolve.js'

/** 合法 1×1 PNG（素材只按文件头校验）。 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const PROMPTS_DIR = fileURLToPath(new URL('../prompts', import.meta.url))
const SKILL_PATH = fileURLToPath(new URL('../skills/outfit-designer/SKILL.md', import.meta.url))

/** 一套临时现场：临时数据目录 + mock 渠道，不碰真库、不联网。 */
async function harness() {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-tools-'))
  const store = await openStore({ dir })
  const channels = await openChannels({ dir })
  const settings = await openSettings({ dir })
  const queue = new GenerationQueue({ store: channels, concurrency: 2 })
  const pipeline = await createPipeline({ store, channels, settings, queue, dataDir: dir, promptsDir: PROMPTS_DIR })

  let counter = 0
  /** 插一张素材；tags 传标签 id 数组。 */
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
      createdAt: new Date(Date.UTC(2026, 0, counter)).toISOString(),
    })
    await store.putAssetFile(id, 'original.png', PNG)
    return id
  }

  const deps = {
    getStore: async () => {
      await store.refresh?.()
      return store
    },
    getPipeline: async () => pipeline,
    getChannels: async () => channels,
    dataDir: dir,
  }

  const tools = Object.fromEntries(createOutfitTools(deps).map((spec) => [spec.name, spec]))

  return {
    dir,
    store,
    channels,
    pipeline,
    deps,
    tools,
    addAsset,
    async close() {
      // Windows 上刚写完的文件可能还锁着：重试几次再放弃（测试不该因为清理抖动变红）。
      for (let attempt = 0; attempt < 6; attempt += 1) {
        try {
          await rm(dir, { recursive: true, force: true })
          return
        } catch (error) {
          if (attempt === 5) throw error
          await new Promise((resolve) => setTimeout(resolve, 120))
        }
      }
    },
  }
}

/** 等一条记录跑完（mock 下通常 1 秒内）。 */
async function waitDone(pipeline, runId, timeoutMs = 8000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const detail = pipeline.detail(runId)
    if (['succeeded', 'failed', 'canceled'].includes(detail.run.status)) return detail
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error(`等不到 ${runId} 跑完`)
}

test('槽位解析：按标签挑中「蓝色牛仔外套」和「黑裤」，缺正脸姿势就说缺', () => {
  /** @type {Record<string, string>} */
  const tagNames = { 't-denim': '牛仔', 't-blue': '蓝', 't-black': '黑', 't-cotton': '棉', 't-rain': '雨夜' }
  const tagNamesOf = (asset) => asset.tags.map((id) => tagNames[id] ?? '')
  const assets = [
    { id: 'a-outer', slot: 'product.outer', fileName: 'denim-jacket.png', tags: ['t-denim', 't-blue'], createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'a-top', slot: 'product.top', fileName: 'white-tee.png', tags: [], createdAt: '2026-01-02T00:00:00.000Z' },
    { id: 'a-bottom', slot: 'product.bottom', fileName: 'black-pants.png', tags: ['t-black', 't-cotton'], createdAt: '2026-01-03T00:00:00.000Z' },
    { id: 'a-env', slot: 'scene.env', fileName: 'rain-street.png', tags: ['t-rain'], createdAt: '2026-01-04T00:00:00.000Z' },
  ]

  const result = resolveSlots({ need: '用蓝色牛仔外套配黑裤，站在雨夜街头', assets, tagNamesOf })
  const bySlot = Object.fromEntries(result.picks.map((pick) => [pick.slot, pick]))

  assert.equal(bySlot['product.outer']?.assetId, 'a-outer')
  assert.equal(bySlot['product.bottom']?.assetId, 'a-bottom')
  assert.equal(bySlot['scene.env']?.assetId, 'a-env')
  // 白 T 跟这句话没关系，不该被自动加进来（多一件就多花一次调用）。
  assert.equal(bySlot['product.top'], undefined)
  // 没正脸 / 没姿势 → 不能跑，且只在「缺」里出现。
  assert.equal(result.ready, false)
  assert.deepEqual(result.missing.map((item) => item.slot).sort(), ['person.face', 'person.pose'])
  // 缺口问题只有一个问号（不连环追问）。
  assert.equal((result.question.match(/？/g) ?? []).length, 1)
})

test('槽位解析：一件商品都没有时提示至少一件，问题也只问一句', () => {
  const result = resolveSlots({
    need: '今天想看个搭配',
    assets: [
      { id: 'f', slot: 'person.face', fileName: 'face.png', tags: [], createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'p', slot: 'person.pose', fileName: 'pose.png', tags: [], createdAt: '2026-01-02T00:00:00.000Z' },
    ],
    tagNamesOf: () => [],
  })
  assert.equal(result.ready, false)
  assert.ok(result.missing.some((item) => item.text.includes('至少一件商品')))
  assert.equal((result.question.match(/？/g) ?? []).length, 1)
})

test('tokenize：中文二元组 + 拉丁词，零依赖也能对上「牛仔」', () => {
  const tokens = tokenize('blue 牛仔外套')
  assert.ok(tokens.includes('牛仔'))
  assert.ok(tokens.includes('blue'))
})

test('工具集：工具名字齐全，宿主格式 output 是 { schema, render }', () => {
  const fakeDefineTool = (definition) => definition
  const deps = {
    getStore: async () => ({ refresh: async () => {}, listAssets: () => [], listTags: () => [], getTag: () => null }),
    getPipeline: async () => ({}),
    getChannels: async () => ({ listPublicChannels: () => [] }),
    dataDir: '/tmp/none',
  }
  const tools = createOutfitTools(deps).map((spec) => toHostTool(fakeDefineTool, spec))
  assert.deepEqual(tools.map((tool) => tool.name), [...TOOL_NAMES])
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 10)
    assert.equal(typeof tool.output.schema, 'object')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(tool.output.schema.properties.text.required, true)
    assert.equal(typeof tool.execute, 'function')
    const rendered = tool.output.render({}, { text: '你好' })
    assert.equal(rendered[0].text, '你好')
  }
})

test('工具执行抛错时返回 ok:false + 人话，不把堆栈丢给用户', async () => {
  const fakeDefineTool = (definition) => definition
  const spec = {
    name: 'outfit_list_assets',
    description: 'x',
    parameters: {},
    outputSchema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true }, count: { type: 'number', required: true } } },
    blank: { ok: false, text: '', count: 0 },
    async run() {
      throw new Error('磁盘满了')
    },
  }
  const tool = toHostTool(fakeDefineTool, spec)
  const value = await tool.execute({})
  assert.equal(value.ok, false)
  assert.equal(value.text, '磁盘满了')
  assert.equal(value.count, 0)
})

test('能力闸门：只有文生图的模型在建记录之前就被拒绝', async () => {
  const blocked = checkCapability({
    channelName: '智谱',
    modelId: 'glm-image',
    model: { capability: { text2img: true, multiRef: false, refMax: 0, mask: false, sizeStyle: 'tier', maxCount: 1 } },
  })
  assert.equal(blocked.ok, false)
  assert.match(blocked.message, /不能用来换装/)
  assert.match(blocked.message, /文生图/)
  assert.match(blocked.message, /seedream/)

  const ok = checkCapability({ channelName: '火山', modelId: 'seedream', model: { capability: { multiRef: true, refMax: 4 } } })
  assert.equal(ok.ok, true)
})

test('默认渠道：真实渠道优先，没有就退到内置 mock', () => {
  const channels = [
    { id: 'channel-mock', name: '内置 mock', isMock: true, hasKey: false, models: [{ id: 'mock-ok', capability: { multiRef: true, refMax: 5 } }] },
    { id: 'c1', name: '火山', isMock: false, enabled: true, hasKey: true, models: [{ id: 'seedream', capability: { multiRef: true, refMax: 4 } }] },
    { id: 'c2', name: '智谱', isMock: false, enabled: true, hasKey: true, models: [{ id: 'glm-image', capability: { text2img: true, multiRef: false, refMax: 0 } }] },
  ]
  const picked = pickChannelAndModel(channels)
  assert.equal(picked.channelId, 'c1')
  assert.equal(picked.modelId, 'seedream')

  const onlyMock = pickChannelAndModel([channels[0]])
  assert.equal(onlyMock.isMock, true)
  assert.equal(onlyMock.modelId, 'mock-ok')
})

test('列表工具：按标签名筛素材', async () => {
  const env = await harness()
  try {
    await env.store.addTag({ id: 'tag-denim', name: '牛仔', dimension: 'material' })
    const outerId = await env.addAsset('product.outer', { tags: ['tag-denim'], fileName: 'denim.png' })
    await env.addAsset('product.top', { fileName: 'tee.png' })

    const all = await env.tools.outfit_list_assets.run({})
    assert.equal(all.ok, true)
    assert.equal(all.count, 2)

    const filtered = await env.tools.outfit_list_assets.run({ tag: '牛仔' })
    assert.equal(filtered.count, 1)
    assert.match(filtered.text, new RegExp(outerId))

    const missingTag = await env.tools.outfit_list_assets.run({ tag: '不存在的标签' })
    assert.equal(missingTag.ok, false)
  } finally {
    await env.close()
  }
})

test('解析工具：缺件时只给一句要问的话，不缺时列出素材', async () => {
  const env = await harness()
  try {
    await env.store.addTag({ id: 'tag-black', name: '黑', dimension: 'color' })
    const bottomId = await env.addAsset('product.bottom', { tags: ['tag-black'], fileName: 'black-pants.png' })
    await env.addAsset('person.face', { fileName: 'face.png' })
    await env.addAsset('person.pose', { fileName: 'pose.png' })

    // 没有上装 / 外套 → 缺一件商品类别，只能问一句。
    const missing = await env.tools.outfit_resolve_slots.run({ need: '这条黑裤配什么上衣', slots: ['product.bottom', 'product.top'] })
    assert.equal(missing.ok, true)
    assert.equal(missing.ready, false)
    assert.ok(missing.question.length > 0)
    assert.equal((missing.question.match(/？/g) ?? []).length, 1)
    assert.match(missing.text, new RegExp(bottomId))

    // 给上装就齐了。
    await env.addAsset('product.top', { fileName: 'tee.png' })
    const ready = await env.tools.outfit_resolve_slots.run({ need: '这条黑裤配这件上衣' })
    assert.equal(ready.ready, true)
    assert.equal(ready.question, '')
  } finally {
    await env.close()
  }
})

test('建记录 → 查进度 → 归档：mock 全链路，不联网', async () => {
  const env = await harness()
  try {
    await env.addAsset('person.face', { fileName: 'face.png' })
    await env.addAsset('person.pose', { fileName: 'pose.png' })
    await env.addAsset('product.top', { fileName: 'tee.png' })
    await env.addAsset('product.bottom', { fileName: 'pants.png' })

    const created = await env.tools.outfit_create_run.run({ need: '这件上衣配这条裤子', count: 2 })
    assert.equal(created.ok, true, created.text)
    assert.ok(created.runId.startsWith('run-'))
    assert.equal(created.done, false)

    const detail = await waitDone(env.pipeline, created.runId)
    assert.equal(detail.run.status, 'succeeded')
    assert.ok(detail.run.outputs.length >= 1)

    const got = await env.tools.outfit_get_run.run({ runId: created.runId })
    assert.equal(got.ok, true)
    assert.equal(got.status, 'succeeded')
    assert.equal(got.done, true)
    assert.ok(got.candidateCount >= 1)
    assert.match(got.text, /候选（/)
    // 没配评审模型 → 必须如实说「未做质检」，不能给「通过」。
    assert.match(got.text, /未做质检/)

    const archived = await env.tools.outfit_archive.run({ runId: created.runId })
    assert.equal(archived.ok, true)
    assert.ok(archived.archivedCount >= 1)
    assert.equal(env.store.listAssets({ slot: 'output' }).length, archived.archivedCount)
  } finally {
    await env.close()
  }
})

test('缺件不硬跑：说「上装配裤子」但没上装 → 拒绝建记录，只问一句，且不产生记录', async () => {
  const env = await harness()
  try {
    await env.addAsset('person.face', { fileName: 'face.png' })
    await env.addAsset('person.pose', { fileName: 'pose.png' })
    await env.addAsset('product.bottom', { fileName: 'pants.png' })

    const before = env.store.listRuns({ includeArchived: true }).length
    // 用户点名了「上装」，图库里一张上装都没有 → 不能悄悄只用裤子跑。
    const created = await env.tools.outfit_create_run.run({ need: '用这件上装配这条裤子' })
    assert.equal(created.ok, false)
    assert.match(created.text, /还不能开始/)
    assert.match(created.text, /上装/)
    assert.match(created.text, /要问用户的那一句/)
    assert.equal((created.text.match(/？/g) ?? []).length, 1)
    assert.equal(env.store.listRuns({ includeArchived: true }).length, before)
  } finally {
    await env.close()
  }
})

test('渠道不支持换装：建记录被拒，且一条记录都不新建', async () => {
  const env = await harness()
  try {
    await env.addAsset('person.face', {})
    await env.addAsset('person.pose', {})
    await env.addAsset('product.top', {})
    await env.addAsset('product.bottom', {})
    await env.channels.addChannel(
      {
        name: '智谱',
        endpoint: 'https://open.bigmodel.cn/api/paas/v4',
        key: 'test-key',
        models: [
          {
            id: 'glm-image',
            label: 'glm-image',
            family: 'openai-compatible',
            capability: { text2img: true, multiRef: false, refMax: 0, mask: false, sizeStyle: 'tier', maxCount: 1 },
          },
        ],
      },
      { id: 'channel-glm', now: new Date().toISOString() },
    )
    const before = env.store.listRuns({ includeArchived: true }).length
    const created = await env.tools.outfit_create_run.run({ need: '上衣配裤子', channelId: 'channel-glm' })
    assert.equal(created.ok, false)
    assert.match(created.text, /不能用来换装/)
    assert.equal(env.store.listRuns({ includeArchived: true }).length, before)
  } finally {
    await env.close()
  }
})

test('只重跑某一段：P2 带 slot，记录里多出第 2 次尝试', async () => {
  const env = await harness()
  try {
    await env.addAsset('person.face', {})
    await env.addAsset('person.pose', {})
    const topId = await env.addAsset('product.top', {})
    await env.addAsset('product.bottom', {})
    const created = await env.tools.outfit_create_run.run({ need: '上衣配裤子', assetIds: [], count: 1 })
    assert.equal(created.ok, true, created.text)
    await waitDone(env.pipeline, created.runId)

    const rerun = await env.tools.outfit_rerun_stage.run({ runId: created.runId, stage: 'P2', slot: 'product.top' })
    assert.equal(rerun.ok, true, rerun.text)
    const detail = await waitDone(env.pipeline, created.runId)
    const topRuns = detail.history.filter((item) => item.stage === 'P2' && item.slot === 'product.top')
    assert.ok(topRuns.some((item) => item.attemptNo > 1))
    assert.ok(detail.history.some((item) => item.slot === 'product.top' && item.inputAssetIds.includes(topId)))

    const report = await env.tools.outfit_get_run.run({ runId: created.runId })
    assert.match(report.text, /重跑过/)
  } finally {
    await env.close()
  }
})

test('describeRun：重跑与评审结论都如实转述，候选路不重复拼 runs/', () => {
  const detail = {
    run: { id: 'run-1', title: '雨夜牛仔', status: 'succeeded', costNote: '调用 3 次', outputs: ['runs/run-1/p3-1.png'] },
    summary: { calls: 3, cacheHits: 1, durationMs: 42000 },
    steps: [
      { key: 'P1', label: 'P1 模特底图', status: 'succeeded', attemptNo: 1, cacheHit: true, calls: 0, error: null },
      { key: 'P2:product.outer', label: 'P2 第 1 件 · 外套', status: 'succeeded', attemptNo: 2, cacheHit: false, calls: 1, error: null },
      { key: 'P4', label: 'P4 评审', status: 'succeeded', attemptNo: 1, cacheHit: false, calls: 1, error: null, review: { available: true, faceMatch: 0.62, garmentFidelity: [{ category: 'outer', slot: 'product.outer', score: 0.8 }], poseMatch: 0.9, verdict: 'fail', note: '脸不像（0.62 < 0.7）' } },
    ],
    history: [
      { stage: 'P2', slot: 'product.outer', attemptNo: 1 },
      { stage: 'P2', slot: 'product.outer', attemptNo: 2 },
    ],
  }
  const described = describeRun(detail, '/data')
  assert.equal(described.done, true)
  assert.match(described.text, /命中缓存/)
  assert.match(described.text, /脸 0\.62/)
  assert.match(described.text, /不通过/)
  assert.match(described.text, /外套（第 2 次）/)
  assert.equal(described.candidates[0], join('/data', 'runs', 'run-1', 'p3-1.png'))
})

test('skill 与代码一致：阈值 0.70 / 0.65 / 0.60 与返工上限 2 两边都有', async () => {
  const skill = await readFile(SKILL_PATH, 'utf8')
  assert.equal(REWORK_LIMIT, 2)
  assert.equal(REVIEW_THRESHOLDS.faceMatch, 0.7)
  assert.equal(REVIEW_THRESHOLDS.garmentFidelity, 0.65)
  assert.equal(REVIEW_THRESHOLDS.poseMatch, 0.6)

  assert.match(skill, /0\.70/)
  assert.match(skill, /0\.65/)
  assert.match(skill, /0\.60/)
  assert.match(skill, /返工上限 2/)
  assert.match(skill, /只问 1 个问题/)
  // 六把工具都在这份策略里点名（少写一个 = agent 不知道有它）。
  for (const name of TOOL_NAMES) assert.match(skill, new RegExp(name))
})

test('槽位中文名与流水线保持一致', () => {
  for (const [slot, label] of Object.entries(SLOT_LABELS)) {
    assert.equal(SLOT_TEXT[slot], label, `${slot} 的中文名两边不一致`)
  }
})

test('返工预算：QA 一直判 fail 时能跑完 2 次返工，不会撞预算把记录打成 failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-rework-'))
  try {
    const store = await openStore({ dir })
    const channels = await openChannels({ dir })
    const settings = await openSettings({ dir })
    // 假评审模型：永远说「脸不像」，逼流水线一直返工（不联网、不花钱）。
    await settings.setReview({ endpoint: 'https://review.local/v1', model: 'fake-vision', key: 'k', enabled: true })
    // 默认「人工确认后才返工」；这一条测自动返工路径，显式切到 auto。
    await settings.setEvaluate({ reworkMode: 'auto' })
    const reviewBody = JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              face_match: 0.2,
              garment_fidelity: [{ category: 'outer', score: 0.9 }],
              pose_match: 0.9,
              artifacts: [],
              verdict: 'fail',
              reason: '脸不像',
            }),
          },
        },
      ],
    })
    const queue = new GenerationQueue({ store: channels, concurrency: 2 })
    const pipeline = await createPipeline({
      store,
      channels,
      settings,
      queue,
      dataDir: dir,
      promptsDir: PROMPTS_DIR,
      fetchImpl: async () => new Response(reviewBody, { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    let counter = 0
    const addAsset = async (slot) => {
      counter += 1
      const id = `asset-${slot.replace('.', '-')}-${counter}`
      await store.addAsset({ id, slot, tags: [], files: { original: 'original.png', preview: 'original.png', thumb: 'original.png' }, fileName: `${slot}.png`, source: 'upload', createdAt: new Date().toISOString() })
      await store.putAssetFile(id, 'original.png', PNG)
      return id
    }
    const face = await addAsset('person.face')
    const pose = await addAsset('person.pose')
    const top = await addAsset('product.top')
    const bottom = await addAsset('product.bottom')

    const created = await pipeline.createRun({
      slots: { 'person.face': face, 'person.pose': pose, 'product.top': top, 'product.bottom': bottom },
      channelId: MOCK_CHANNEL_ID,
      modelId: 'mock-ok',
      aspect: '3:4',
      count: 1,
    })
    await pipeline.start(created.run.id)
    const detail = await waitDone(pipeline, created.run.id)

    // 关键：2 次返工都要有额度跑完——老预算（1+件数+1+2=6）会在第 2 次返工中途撞 budget_exhausted。
    assert.equal(detail.run.status, 'succeeded', `不该因预算失败：${detail.run.costNote}`)
    const p4 = detail.steps.find((step) => step.key === 'P4')
    assert.equal(p4.review.verdict, 'fail')
    assert.match(p4.review.note, /脸不像/)
    const p1Runs = detail.history.filter((item) => item.stage === 'P1')
    assert.equal(p1Runs.length, 3, '原始 1 次 + 返工 2 次')
    assert.equal(detail.summary.calls, 1 + 2 * (2 + 1), 'P1 1 次 + 每次换装 2 + 候选 1，共 2 轮返工')
  } finally {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await rm(dir, { recursive: true, force: true })
        break
      } catch (error) {
        if (attempt === 5) throw error
        await new Promise((resolve) => setTimeout(resolve, 120))
      }
    }
  }
})

test('原子写：Windows 上 rename 被占用（EPERM）会退避重试，第 3 次成功', async () => {
  const { replaceFile, RETRYABLE_RENAME_CODES } = await import('../src/store/atomic.js')
  assert.ok(RETRYABLE_RENAME_CODES.includes('EPERM'))

  let calls = 0
  const sleeps = []
  const result = await replaceFile('tmp', 'target', {
    renameImpl: async () => {
      calls += 1
      if (calls < 3) {
        const error = new Error(`EPERM: operation not permitted, rename 'tmp' -> 'target'`)
        error.code = 'EPERM'
        throw error
      }
    },
    sleepImpl: async (ms) => {
      sleeps.push(ms)
    },
  })
  assert.equal(result.mode, 'rename')
  assert.equal(result.retries, 2)
  assert.equal(calls, 3)
  assert.deepEqual(sleeps, [25, 50], '退避间隔按指数增长')
})

test('原子写：rename 一直被占用就退化「复制覆盖」，不把流水线打挂', async () => {
  const { replaceFile } = await import('../src/store/atomic.js')
  let copied = false
  let removed = false
  const result = await replaceFile('tmp', 'target', {
    attempts: 3,
    renameImpl: async () => {
      const error = new Error('EBUSY: resource busy or locked')
      error.code = 'EBUSY'
      throw error
    },
    copyImpl: async () => {
      copied = true
    },
    sleepImpl: async () => {},
  })
  assert.equal(result.mode, 'copy')
  assert.equal(result.retries, 3)
  assert.equal(copied, true)
  assert.equal(removed, false) // 这里只验证走到了复制分支
})

test('原子写：不可重试的错误直接抛（别把逻辑错误当占用反复重试）', async () => {
  const { replaceFile } = await import('../src/store/atomic.js')
  let calls = 0
  await assert.rejects(
    () =>
      replaceFile('tmp', 'target', {
        renameImpl: async () => {
          calls += 1
          const error = new Error('EXDEV: cross-device link not permitted')
          error.code = 'EXDEV'
          throw error
        },
        copyImpl: async () => {
          throw new Error('copy failed too')
        },
        sleepImpl: async () => {},
      }),
    /写文件失败/,
  )
  assert.equal(calls, 1, 'EXDEV 不该重试')
})

test('调试信息：每段调用都把提示词与参数写进 notes（面板开关才显示）', async () => {
  const env = await harness()
  try {
    await env.addAsset('person.face', {})
    await env.addAsset('person.pose', {})
    await env.addAsset('product.top', {})
    await env.addAsset('product.bottom', {})
    const created = await env.tools.outfit_create_run.run({ need: '上衣配裤子', count: 1 })
    assert.equal(created.ok, true, created.text)
    const detail = await waitDone(env.pipeline, created.runId)

    const debugLines = detail.history.flatMap((stageRun) =>
      (stageRun.notes ?? []).filter((note) => typeof note === 'string' && note.startsWith('debug:')),
    )
    assert.ok(debugLines.length >= 3, `P1 + P2×2 至少各一条调试信息，实际 ${debugLines.length}`)
    const parsed = debugLines.map((line) => JSON.parse(line.slice('debug:'.length)))
    const p2 = parsed.find((item) => item.stage === 'P2')
    assert.ok(p2 !== undefined)
    assert.ok(p2.prompt.length > 20, '提示词要能看到')
    assert.equal(p2.model, 'mock-ok')
    assert.equal(p2.size, '3:4')
    assert.ok(Array.isArray(p2.refs) && p2.refs.length >= 2, '参考图要能数清（上一轮产物 + 商品图）')
  } finally {
    await env.close()
  }
})

test('P1 命中缓存时也留一份可预览的产物（详情里那张图不再裂）', async () => {
  const env = await harness()
  try {
    await env.addAsset('person.face', {})
    await env.addAsset('person.pose', {})
    await env.addAsset('product.top', {})
    await env.addAsset('product.bottom', {})
    const first = await env.tools.outfit_create_run.run({ need: '上衣配裤子', count: 1 })
    await waitDone(env.pipeline, first.runId)
    // 第二单同脸同姿势 → P1 命中缓存的路径
    const second = await env.tools.outfit_create_run.run({ need: '上衣配裤子', count: 1 })
    const detail = await waitDone(env.pipeline, second.runId)
    const p1 = detail.steps.find((step) => step.key === 'P1')
    assert.equal(p1.cacheHit, true, '这一单的 P1 应该命中缓存')
    assert.match(String(p1.outputPath), /^runs\//, '缓存命中的产物也要落在 runs/<记录id>/ 里，面板才看得到')
    const { readFile } = await import('node:fs/promises')
    const bytes = await readFile(env.pipeline.filePathOf(second.runId, p1.outputPath.replace(/^runs\/[^/]+\//, '')))
    assert.ok(bytes.length > 0)
  } finally {
    await env.close()
  }
})

test('seedream 尺寸：比例映射成像素，别把竖构图变方图', async () => {
  const { resolveSeedreamSize, SIZE_ASPECTS } = await import('../src/providers/seedream.js')
  assert.equal(resolveSeedreamSize('3:4'), SIZE_ASPECTS['3:4'])
  assert.equal(resolveSeedreamSize('3:4'), '1152x1536')
  assert.equal(resolveSeedreamSize('9:16'), '1080x1920')
  assert.equal(resolveSeedreamSize('1:1'), '1024x1024')
  // 已经给像素 / 档位的照原样传；真认不出的才退方图。
  assert.equal(resolveSeedreamSize('1440x1920'), '1440x1920')
  assert.equal(resolveSeedreamSize('2K'), '2K')
  assert.equal(resolveSeedreamSize('乱写'), '1024x1024')
})
