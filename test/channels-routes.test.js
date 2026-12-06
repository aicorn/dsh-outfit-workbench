import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createChannelProvider,
  createQueueProvider,
  createRoutes,
  createStoreProvider,
} from '../src/index.js'
import { CHANNELS_PATH, CHANNEL_PATH, CHANNEL_TEST_PATH } from '../src/routes/channels.js'
import { GENERATE_PATH, GENERATIONS_PATH, GENERATION_FILE_PATH } from '../src/routes/generate.js'
import { MOCK_CHANNEL_ID } from '../src/domain/channel.js'

/** 1×1 的合法 PNG。 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const dataUrl = (bytes = PNG) => `data:image/png;base64,${bytes.toString('base64')}`

/**
 * 假请求对象（够 readJsonBody / query 用）。
 * @param {{ method?: string, url?: string, body?: any, remoteAddress?: string }} [input]
 */
function makeReq(input = {}) {
  const method = input.method ?? 'GET'
  const url = input.url ?? '/'
  const payload = input.body === undefined ? null : Buffer.from(JSON.stringify(input.body))
  return {
    method,
    url,
    headers: {
      ...(payload === null ? {} : { 'content-type': 'application/json', 'content-length': String(payload.length) }),
    },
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

/**
 * 假 fetch。
 * @param {(url: string, init: any) => { status: number, body?: string }} handler
 */
function fakeFetch(handler) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url: String(url), init })
    const result = handler(String(url), init)
    return {
      status: result.status,
      ok: result.status >= 200 && result.status < 300,
      headers: { get: () => 'application/json' },
      text: async () => result.body ?? '',
      arrayBuffer: async () => Buffer.from(result.body ?? '').buffer,
    }
  }
  impl.calls = calls
  return impl
}

/**
 * 一套假宿主：真 store + 真渠道库 + 真队列，只把 req/res 换成对象。
 * @param {{ fetchImpl?: any }} [options]
 * @returns {Promise<any>}
 */
async function harness(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-channels-'))
  const getStore = createStoreProvider({ dir })
  const getChannels = createChannelProvider({ dir })
  const getQueue = createQueueProvider({ getChannels, fetchImpl: options.fetchImpl })
  const routes = createRoutes({ getStore, getChannels, getQueue, fetchImpl: options.fetchImpl })
  const byPath = new Map(routes.map((route) => [route.path, route.handler]))
  const call = async (path, req) => {
    const handler = byPath.get(path)
    assert.ok(handler, `没有注册路由：${path}`)
    const res = makeRes()
    await handler(req, res)
    return res
  }
  const store = await getStore()
  const channels = await getChannels()
  const queue = await getQueue()
  return { dir, getStore, getChannels, getQueue, queue, store, channels, routes, call }
}

/** 建一个真渠道（走真 handler）。 */
async function createReal(h, overrides = {}) {
  return h.call(
    CHANNELS_PATH,
    makeReq({
      method: 'POST',
      url: CHANNELS_PATH,
      body: {
        name: '我的代理',
        endpoint: 'https://api.example.com/v1',
        key: 'sk-abcdefghijklmnop',
        models: [{ id: 'gpt-image-2.6', family: 'openai-images' }],
        ...overrides,
      },
    }),
  )
}

test('渠道接口：列表带内置 mock + 面板要用的枚举，密钥原文不出现', async () => {
  const h = await harness()
  try {
    const res = await h.call(CHANNELS_PATH, makeReq({ url: CHANNELS_PATH }))
    assert.equal(res.statusCode, 200)
    const body = res.json
    assert.equal(body.ok, true)
    assert.equal(body.channels[0].id, MOCK_CHANNEL_ID)
    assert.equal(body.channels[0].isMock, true)
    assert.ok(body.families.length >= 4)
    assert.ok(body.sizeOptions.tier.length > 0)
    assert.equal(body.concurrency >= 1 && body.concurrency <= 2, true)
    assert.ok(body.retryKinds.includes('timeout'))
    assert.ok(!res.text.includes('sk-'), '列表不该出现任何密钥片段')
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('渠道接口：新建 → 脱敏回传；再改名字不传 key，密钥仍在（不会被打码覆盖）', async () => {
  const h = await harness()
  try {
    const created = await createReal(h)
    assert.equal(created.statusCode, 201)
    const channel = created.json.channel
    assert.equal(channel.endpoint, 'https://api.example.com/v1')
    assert.equal(channel.keyMasked, 'sk-****mnop')
    assert.equal(channel.hasKey, true)
    assert.ok(!created.text.includes('sk-abcdefghijklmnop'), '响应里不许有密钥原文')

    const patched = await h.call(
      CHANNEL_PATH,
      makeReq({ method: 'PATCH', url: `${CHANNEL_PATH}?id=${channel.id}`, body: { name: '改个名' } }),
    )
    assert.equal(patched.statusCode, 200)
    assert.equal(patched.json.channel.name, '改个名')
    // 宿主内部仍是原密钥（说明面板回传脱敏值不会把密钥清空）
    assert.equal(h.channels.getChannel(channel.id).key, 'sk-abcdefghijklmnop')

    const listed = await h.call(CHANNELS_PATH, makeReq({ url: CHANNELS_PATH }))
    assert.ok(!listed.text.includes('sk-abcdefghijklmnop'))
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('渠道接口：非法入参 400 / 缺 id 400 / 不存在 404 / 内置 mock 不能删', async () => {
  const h = await harness()
  try {
    const bad = await h.call(CHANNELS_PATH, makeReq({ method: 'POST', url: CHANNELS_PATH, body: { name: '', endpoint: 'x', models: [] } }))
    assert.equal(bad.statusCode, 400)
    assert.equal(bad.json.ok, false)

    const noId = await h.call(CHANNEL_PATH, makeReq({ url: CHANNEL_PATH }))
    assert.equal(noId.statusCode, 400)

    const missing = await h.call(CHANNEL_PATH, makeReq({ url: `${CHANNEL_PATH}?id=channel-nope` }))
    assert.equal(missing.statusCode, 404)

    const delMock = await h.call(CHANNEL_PATH, makeReq({ method: 'DELETE', url: `${CHANNEL_PATH}?id=${MOCK_CHANNEL_ID}` }))
    assert.equal(delMock.statusCode, 400)
    assert.match(delMock.json.message, /mock/)
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('连通性测试：mock 直接 ok；真渠道 401 → ok:false + auth；通了按生图关键词过滤模型', async () => {
  const h = await harness()
  try {
    const mockTest = await h.call(CHANNEL_TEST_PATH, makeReq({ method: 'POST', url: `${CHANNEL_TEST_PATH}?id=${MOCK_CHANNEL_ID}` }))
    assert.equal(mockTest.json.ok, true)
    assert.equal(mockTest.json.kind, 'mock')

    const created = await createReal(h)
    const channelId = created.json.channel.id

    // 换一个假的 fetch：401
    const authHarness = await harness({ fetchImpl: fakeFetch(() => ({ status: 401, body: '{"error":"bad key"}' })) })
    try {
      const ch = await createReal(authHarness)
      const res = await authHarness.call(
        CHANNEL_TEST_PATH,
        makeReq({ method: 'POST', url: `${CHANNEL_TEST_PATH}?id=${ch.json.channel.id}` }),
      )
      assert.equal(res.json.ok, false)
      assert.equal(res.json.kind, 'auth')
      assert.match(res.json.message, /密钥/)
    } finally {
      await rm(authHarness.dir, { recursive: true, force: true })
    }

    // 200 + 模型列表：按关键词分出生图模型
    const okHarness = await harness({
      fetchImpl: fakeFetch(() => ({
        status: 200,
        body: JSON.stringify({ data: [{ id: 'gpt-image-2.6' }, { id: 'gpt-4o-mini' }, { id: 'text-embedding-3-small' }] }),
      })),
    })
    try {
      const ch = await createReal(okHarness)
      const res = await okHarness.call(
        CHANNEL_TEST_PATH,
        makeReq({ method: 'POST', url: `${CHANNEL_TEST_PATH}?id=${ch.json.channel.id}` }),
      )
      assert.equal(res.json.ok, true)
      assert.deepEqual(res.json.imageModels, ['gpt-image-2.6'])
      assert.equal(res.json.models.length, 3)
    } finally {
      await rm(okHarness.dir, { recursive: true, force: true })
    }
    assert.ok(channelId.length > 0)
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('出图接口：mock 出图成功 → 任务可查、文件可按同源 URL 读回', async () => {
  const h = await harness()
  try {
    const job = await h.call(
      GENERATE_PATH,
      makeReq({
        method: 'POST',
        url: GENERATE_PATH,
        body: { channelId: MOCK_CHANNEL_ID, modelId: 'mock-ok', prompt: '白衬衫换装', count: 1, refs: [{ dataUrl: dataUrl() }] },
      }),
    )
    assert.equal(job.statusCode, 202)
    const jobId = job.json.job.id
    assert.equal(job.json.job.status, 'queued')

    const settled = await h.queue.whenSettled(jobId)
    assert.equal(settled.status, 'succeeded')

    const status = await h.call(GENERATE_PATH, makeReq({ url: `${GENERATE_PATH}?id=${jobId}` }))
    assert.equal(status.statusCode, 200)
    const file = status.json.job.files[0]
    assert.match(file.file, /^out-1\.(png|jpg|webp|gif)$/)
    assert.match(file.url, /\/api\/outfit\/generation-file\?id=.*&file=out-1\./)

    const read = await h.call(
      GENERATION_FILE_PATH,
      makeReq({ url: `${GENERATION_FILE_PATH}?id=${jobId}&file=${file.file}` }),
    )
    assert.equal(read.statusCode, 200)
    assert.equal(read.headers['content-type'], 'image/png')
    assert.equal(read.bytes.subarray(1, 4).toString('ascii'), 'PNG')

    const list = await h.call(GENERATIONS_PATH, makeReq({ url: GENERATIONS_PATH }))
    assert.equal(list.statusCode, 200)
    assert.ok(list.json.jobs.some((item) => item.id === jobId))
    assert.equal(list.json.queue.started >= 1, true)
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('出图接口：6 张参考图 → 400 unsupported（不写任务、不发请求）', async () => {
  const h = await harness()
  try {
    const before = await readdir(join(h.dir, 'generations'))
    const res = await h.call(
      GENERATE_PATH,
      makeReq({
        method: 'POST',
        url: GENERATE_PATH,
        body: {
          channelId: MOCK_CHANNEL_ID,
          modelId: 'mock-ok',
          prompt: '六张',
          refs: Array.from({ length: 6 }, () => ({ dataUrl: dataUrl() })),
        },
      }),
    )
    assert.equal(res.statusCode, 400)
    assert.equal(res.json.error, 'unsupported')
    assert.match(res.json.message, /最多 5 张参考图，你给了 6 张/)
    assert.ok(typeof res.json.details.suggestion === 'string' && res.json.details.suggestion.length > 0)
    const after = await readdir(join(h.dir, 'generations'))
    assert.deepEqual(after.sort(), before.sort(), '被预检拦下的请求不该留下任务目录')
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('出图接口：单图模型给 2 张参考图 / 仅文生图模型给参考图 → 都是 unsupported 人话', async () => {
  const h = await harness()
  try {
    const twoRefs = await h.call(
      GENERATE_PATH,
      makeReq({
        method: 'POST',
        url: GENERATE_PATH,
        body: { channelId: MOCK_CHANNEL_ID, modelId: 'mock-ref1', prompt: '两张', refs: [{ dataUrl: dataUrl() }, { dataUrl: dataUrl() }] },
      }),
    )
    assert.equal(twoRefs.statusCode, 400)
    assert.equal(twoRefs.json.error, 'unsupported')
    assert.match(twoRefs.json.message, /最多 1 张参考图|只吃 1 张|不支持多图/)

    const textOnly = await h.call(
      GENERATE_PATH,
      makeReq({
        method: 'POST',
        url: GENERATE_PATH,
        body: { channelId: MOCK_CHANNEL_ID, modelId: 'mock-text-only', prompt: '只文生图', refs: [{ dataUrl: dataUrl() }] },
      }),
    )
    assert.equal(textOnly.statusCode, 400)
    assert.match(textOnly.json.message, /只能文生图/)
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('出图接口：参考图三种来源（图库素材 / 本地路径 / data URL）都能解析', async () => {
  const h = await harness()
  try {
    // 图库素材
    const asset = await h.store.addAsset({
      id: 'asset-ref-shirt',
      slot: 'product.top',
      fileName: 'shirt.png',
      files: { original: 'original.png' },
    })
    await h.store.putAssetFile(asset.id, 'original.png', PNG)
    // 本地路径
    const folder = await mkdtemp(join(tmpdir(), 'outfit-refs-'))
    const filePath = join(folder, 'body.png')
    await writeFile(filePath, PNG)
    try {
      const res = await h.call(
        GENERATE_PATH,
        makeReq({
          method: 'POST',
          url: GENERATE_PATH,
          body: {
            channelId: MOCK_CHANNEL_ID,
            modelId: 'mock-ok',
            prompt: '三种来源',
            refs: [{ assetId: asset.id }, { path: filePath }, { dataUrl: dataUrl() }],
          },
        }),
      )
      assert.equal(res.statusCode, 202)
      const settled = await h.queue.whenSettled(res.json.job.id)
      assert.equal(settled.status, 'succeeded')
      assert.deepEqual(settled.refs.map((ref) => ref.source), ['asset', 'path', 'dataUrl'])
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('出图接口：mock 注入 timeout → 任务 failed 且尝试 2 次；注入 quota → 失败且只 1 次', async () => {
  const h = await harness()
  try {
    const timeoutJob = await h.call(
      GENERATE_PATH,
      makeReq({
        method: 'POST',
        url: GENERATE_PATH,
        body: { channelId: MOCK_CHANNEL_ID, modelId: 'mock-ok', prompt: '超时', simulate: 'timeout' },
      }),
    )
    assert.equal(timeoutJob.statusCode, 202)
    const settled = await h.queue.whenSettled(timeoutJob.json.job.id)
    assert.equal(settled.status, 'failed')
    assert.equal(settled.error.kind, 'timeout')
    assert.equal(settled.attempts.length, 2)

    const quotaJob = await h.call(
      GENERATE_PATH,
      makeReq({
        method: 'POST',
        url: GENERATE_PATH,
        body: { channelId: MOCK_CHANNEL_ID, modelId: 'mock-ok', prompt: '额度', simulate: 'quota' },
      }),
    )
    const quotaSettled = await h.queue.whenSettled(quotaJob.json.job.id)
    assert.equal(quotaSettled.error.kind, 'quota')
    assert.equal(quotaSettled.attempts.length, 1, 'quota 不许自动重试')
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('出图接口：未知渠道 404 / 未知模型 404 / 空提示词无参考图 400 / 非本机 403', async () => {
  const h = await harness()
  try {
    const badChannel = await h.call(
      GENERATE_PATH,
      makeReq({ method: 'POST', url: GENERATE_PATH, body: { channelId: 'channel-nope', modelId: 'mock-ok', prompt: 'x' } }),
    )
    assert.equal(badChannel.statusCode, 404)

    const badModel = await h.call(
      GENERATE_PATH,
      makeReq({ method: 'POST', url: GENERATE_PATH, body: { channelId: MOCK_CHANNEL_ID, modelId: 'nope', prompt: 'x' } }),
    )
    assert.equal(badModel.statusCode, 404)

    const nothing = await h.call(
      GENERATE_PATH,
      makeReq({ method: 'POST', url: GENERATE_PATH, body: { channelId: MOCK_CHANNEL_ID, modelId: 'mock-ok' } }),
    )
    assert.equal(nothing.statusCode, 400)
    assert.match(nothing.json.message, /提示词和参考图至少要给一样/)

    const remote = await h.call(
      GENERATE_PATH,
      makeReq({
        method: 'POST',
        url: GENERATE_PATH,
        remoteAddress: '10.0.0.8',
        body: { channelId: MOCK_CHANNEL_ID, modelId: 'mock-ok', prompt: 'x' },
      }),
    )
    assert.equal(remote.statusCode, 403)

    const evil = await h.call(
      GENERATION_FILE_PATH,
      makeReq({ url: `${GENERATION_FILE_PATH}?id=gen-1&file=..%2F..%2Findex.json` }),
    )
    assert.equal(evil.statusCode, 400)
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('渠道库：channels.json 真的落在数据目录，且内容是版本化结构', async () => {
  const h = await harness()
  try {
    const created = await createReal(h)
    const raw = await readFile(join(h.dir, 'channels.json'), 'utf8')
    const parsed = JSON.parse(raw)
    assert.equal(parsed.version, 1)
    assert.ok(parsed.channels[created.json.channel.id])
    assert.equal(parsed.channels[created.json.channel.id].key, 'sk-abcdefghijklmnop')
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})
