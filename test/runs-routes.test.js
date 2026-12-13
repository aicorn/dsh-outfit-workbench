import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPipeline } from '../src/pipeline/index.js'
import { createRoutes } from '../src/index.js'
import { GENERATION_FILE_PATH } from '../src/routes/generate.js'
import { RUNS_PATH, RUN_PATH, RUN_ACTION_PATH, RUN_FILE_PATH } from '../src/routes/runs.js'
import { REVIEW_MODEL_PATH } from '../src/routes/settings.js'
import { GenerationQueue } from '../src/providers/queue.js'
import { MOCK_CHANNEL_ID } from '../src/domain/channel.js'
import { VERSION } from '../src/index.js'
import { openChannels } from '../src/store/channels.js'
import { openSettings } from '../src/store/settings.js'
import { openStore } from '../src/store/store.js'

/** 合法 1×1 PNG。 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const PROMPTS_DIR = fileURLToPath(new URL('../prompts', import.meta.url))

/** 假请求对象（够 readJsonBody / query 用）。 */
function makeReq(input = {}) {
  const method = input.method ?? 'GET'
  const payload = input.body === undefined ? null : Buffer.from(JSON.stringify(input.body))
  return {
    method,
    url: input.url ?? '/',
    headers: payload === null ? {} : { 'content-type': 'application/json', 'content-length': String(payload.length) },
    socket: { remoteAddress: input.remoteAddress ?? '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      if (payload !== null) yield payload
    },
  }
}

/** 假响应对象。 */
function makeRes() {
  return {
    statusCode: 0,
    headers: /** @type {Record<string, any>} */ ({}),
    chunks: /** @type {any[]} */ ([]),
    writeHead(status, headers) {
      this.statusCode = status
      Object.assign(this.headers, headers ?? {})
    },
    setHeader(key, value) {
      this.headers[key] = value
    },
    end(body) {
      if (body !== undefined && body !== null) this.chunks.push(body)
    },
    get text() {
      return this.chunks.map((chunk) => (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))).join('')
    },
    get json() {
      return JSON.parse(this.text)
    },
    get bytes() {
      return Buffer.concat(this.chunks.map((chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))))
    },
  }
}

/** 一整套现场：真路由 + 临时数据目录 + mock 渠道。 */
async function harness() {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-runs-routes-'))
  const store = await openStore({ dir })
  const channels = await openChannels({ dir })
  const settings = await openSettings({ dir })
  const queue = new GenerationQueue({ store: channels, concurrency: 1 })
  const pipeline = await createPipeline({ store, channels, settings, queue, dataDir: dir, promptsDir: PROMPTS_DIR })
  const routes = createRoutes({
    getStore: async () => store,
    getChannels: async () => channels,
    getQueue: async () => queue,
    getSettings: async () => settings,
    getPipeline: async () => pipeline,
  })
  const call = async (path, input = {}) => {
    const route = routes.find((item) => item.path === path)
    assert.ok(route !== undefined, `路由表里没有 ${path}`)
    const res = makeRes()
    await route.handler(makeReq(input), res)
    return res
  }
  let counter = 0
  const addAsset = async (slot) => {
    counter += 1
    const id = `asset-${slot.replace('.', '-')}-${counter}`
    await store.addAsset({
      id,
      slot,
      tags: [],
      files: { original: 'original.png' },
      fileName: `${slot}-${counter}.png`,
      source: 'upload',
      createdAt: new Date().toISOString(),
    })
    await store.putAssetFile(id, 'original.png', PNG)
    return id
  }
  return { dir, store, channels, settings, queue, pipeline, routes, call, addAsset, close: () => rm(dir, { recursive: true, force: true }) }
}

/** 等到记录进入终态（轮询接口，最多 8 秒）。 */
async function waitForSettled(h, runId) {
  for (let index = 0; index < 80; index += 1) {
    const res = await h.call(RUN_PATH, { url: `${RUN_PATH}?id=${runId}` })
    assert.equal(res.statusCode, 200, res.text)
    const run = res.json.detail.run
    if (['succeeded', 'failed', 'canceled'].includes(run.status)) return res.json.detail
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('生成记录 8 秒内没有结束')
}

test('生成记录接口：新建 → 列表 → 详情 → 产物图', async () => {
  const h = await harness()
  try {
    const face = await h.addAsset('person.face')
    const pose = await h.addAsset('person.pose')
    const top = await h.addAsset('product.top')

    const created = await h.call(RUNS_PATH, {
      method: 'POST',
      body: { slots: { 'person.face': face, 'person.pose': pose, 'product.top': top }, channelId: MOCK_CHANNEL_ID, modelId: 'mock-ok', start: true, title: '接口测试' },
    })
    assert.equal(created.statusCode, 201, created.text)
    const runId = created.json.run.run.id
    assert.ok(['queued', 'running'].includes(created.json.run.run.status), `POST 应该立刻返回一条还没跑完的记录，实际 ${created.json.run.run.status}`)

    const detail = await waitForSettled(h, runId)
    assert.equal(detail.run.status, 'succeeded')
    assert.equal(detail.run.title, '接口测试')
    assert.equal(detail.steps.length, 4, 'P1 + 1 件 + P3 + P4')
    assert.equal(detail.steps[3].review.available, false, '没配评审模型 → 明说未质检')
    assert.ok(detail.run.costNote.includes('调用'))

    const stageId = detail.history.find(stage => stage.stage === 'P2').id
    const rate = (action, fields = {}) => h.call(RUN_ACTION_PATH, {
      method: 'POST', body: { id: runId, stageId, action, ...fields },
    })
    assert.equal((await rate('rate-stage', { score: 6 })).statusCode, 400)
    assert.equal((await rate('review-stage')).statusCode, 400)
    await h.settings.setReview({ endpoint: 'https://review.local/v1', enabled: true, model: 'vision', key: 'test' })
    h.pipeline.fetchImpl = async (_url, options) => {
      const content = JSON.parse(options.body).messages[0].content
      assert.equal(content.filter(part => part.type === 'image_url').length, 3)
      assert.match(content[0].text, /本轮商品/)
      // Agent 评图必须同时给「分 + 缺陷类型 + 首次出现阶段 + 依据 + 返工建议」，缺一项就拒收。
      return Response.json({ choices: [{ message: { content: JSON.stringify({ score: 4, note: '款式一致', defectType: 'none', defectStage: 'unknown', evidence: '上装与商品图一致', reworkSuggestion: '不需要返工', confidence: 'certain' }) } }] })
    }
    // 日常阶段评价：Agent 结果保存后立刻回给面板（左侧区域直接显示分 / 依据 / 缺陷 / 建议）。
    const agentOnly = await rate('review-stage')
    assert.equal(agentOnly.statusCode, 200, agentOnly.text)
    assert.equal(agentOnly.json.rated, true)
    assert.equal(agentOnly.json.rating.score, 4, 'Agent 评分要立刻可读')
    assert.equal(agentOnly.json.rating.finding.defectType, 'none')
    // 详情接口同样可读（不再按盲评隐藏）
    const visible = await h.call(RUN_PATH, { url: RUN_PATH + '?id=' + encodeURIComponent(runId) })
    assert.equal(visible.statusCode, 200)
    const visibleStage = visible.json.detail.history.find((stage) => stage.id === stageId)
    assert.equal(visibleStage.ratings.filter((item) => item.source === 'agent').length, 1, '详情里要能看到 Agent 评价')

    const human = await rate('rate-stage', { score: 2, note: '袖口失真' })
    assert.equal(human.statusCode, 200, human.text)
    assert.equal(human.json.ratings.filter((item) => item.source === 'human').length, 1)
    const ratings = [human, agentOnly]
    for (const response of ratings) assert.equal(response.statusCode, 200, response.text)
    const persisted = (await openStore({ dir: h.dir })).getStageRun(stageId).ratings
    assert.deepEqual(persisted.map(r => [r.source, r.score]).sort(), [['agent', 4], ['human', 2]])
    await h.settings.setReview({ enabled: false })
    const list = await h.call(RUNS_PATH, { url: RUNS_PATH })
    assert.equal(list.statusCode, 200)
    assert.equal(list.json.runs.length, 1)
    assert.equal(list.json.runs[0].statusLabel, '成功')
    assert.equal(list.json.reviewReady, false)

    const outputUrl = detail.steps.find((step) => step.outputUrl !== null).outputUrl
    const fileRes = await h.call(RUN_FILE_PATH, { url: outputUrl })
    assert.equal(fileRes.statusCode, 200)
    assert.equal(fileRes.headers['content-type'], 'image/png')
    assert.ok(fileRes.bytes.length > 0)

    // 产物名不许穿越
    const badFile = await h.call(RUN_FILE_PATH, { url: `${RUN_FILE_PATH}?id=${runId}&file=../index.json` })
    assert.equal(badFile.statusCode, 400)
  } finally {
    await h.close()
  }
})

test('生成记录接口：取消 + 重跑单段 + 归档', async () => {
  const h = await harness()
  try {
    const face = await h.addAsset('person.face')
    const pose = await h.addAsset('person.pose')
    const top = await h.addAsset('product.top')
    const bottom = await h.addAsset('product.bottom')
    const slots = { 'person.face': face, 'person.pose': pose, 'product.top': top, 'product.bottom': bottom }

    // 1) 取消：mock 时延让它停得下来
    const slow = await h.call(RUNS_PATH, {
      method: 'POST',
      body: { slots, channelId: MOCK_CHANNEL_ID, modelId: 'mock-ok', start: true, latencyMs: 200 },
    })
    const slowId = slow.json.run.run.id
    const canceled = await h.call(RUN_ACTION_PATH, { method: 'POST', body: { id: slowId, action: 'cancel' } })
    assert.equal(canceled.statusCode, 200, canceled.text)
    assert.equal(canceled.json.run.run.status, 'canceled')

    // 2) 跑一条完整的，再只重跑下装
    const created = await h.call(RUNS_PATH, { method: 'POST', body: { slots, channelId: MOCK_CHANNEL_ID, modelId: 'mock-ok', start: true } })
    const runId = created.json.run.run.id
    await waitForSettled(h, runId)

    const rerun = await h.call(RUN_ACTION_PATH, {
      method: 'POST',
      body: { id: runId, action: 'rerun-stage', stage: 'P2', slot: 'product.bottom' },
    })
    assert.equal(rerun.statusCode, 200, rerun.text)
    const afterRerun = await waitForSettled(h, runId)
    assert.equal(afterRerun.run.status, 'succeeded')
    const bottomSteps = afterRerun.history.filter((item) => item.stage === 'P2' && item.slot === 'product.bottom')
    assert.equal(bottomSteps.length, 2, '下装应该有两段历史')

    // 3) 归档进图库
    const archived = await h.call(RUN_ACTION_PATH, { method: 'POST', body: { id: runId, action: 'archive' } })
    assert.equal(archived.statusCode, 200, archived.text)
    assert.equal(archived.json.run.run.archived, true)
    const list = await h.call(RUNS_PATH, { url: RUNS_PATH })
    assert.equal(list.json.runs.length, 1, '默认列表不显示已归档（取消那条还在）')

    // 4) 不认识的 action 要报错，不静默
    const bad = await h.call(RUN_ACTION_PATH, { method: 'POST', body: { id: runId, action: 'explode' } })
    assert.equal(bad.statusCode, 400)
  } finally {
    await h.close()
  }
})

test('生成记录接口：评审模型配置能存、能脱敏读回', async () => {
  const h = await harness()
  try {
    const saved = await h.call(REVIEW_MODEL_PATH, {
      method: 'POST',
      body: { endpoint: 'https://review.local/v1', model: 'vision-1', key: 'sk-abcd1234', enabled: true },
    })
    assert.equal(saved.statusCode, 200, saved.text)
    assert.equal(saved.json.review.keyMasked, '****1234')
    assert.ok(!saved.text.includes('sk-abcd1234'))

    const readBack = await h.call(REVIEW_MODEL_PATH, { url: REVIEW_MODEL_PATH })
    assert.equal(readBack.json.review.ready, true)
    assert.equal(readBack.json.review.model, 'vision-1')
  } finally {
    await h.close()
  }
})

test('路由表：只允许本机访问，且新路由都在（exact）', async () => {
  const h = await harness()
  try {
    for (const route of h.routes) assert.equal(route.kind, 'exact')
    for (const path of [RUNS_PATH, RUN_PATH, RUN_ACTION_PATH, RUN_FILE_PATH, REVIEW_MODEL_PATH]) {
      assert.ok(h.routes.some((route) => route.path === path), `缺路由 ${path}`)
    }
    const remote = await h.call(RUNS_PATH, { url: RUNS_PATH, remoteAddress: '10.0.0.8' })
    assert.equal(remote.statusCode, 403)
    assert.equal(typeof VERSION, 'string')
    assert.ok(!h.routes.some((route) => route.path === GENERATION_FILE_PATH && route.kind !== 'exact'))
  } finally {
    await h.close()
  }
})
