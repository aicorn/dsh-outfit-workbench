import test from 'node:test'
import assert from 'node:assert/strict'
import { GenerationError, classifyFailure, preflight, describeFailure } from '../src/domain/generation.js'
import { findModel, mockChannel } from '../src/domain/channel.js'
import { generateWithAdapter } from '../src/providers/index.js'
import { buildRequest as openaiBuild } from '../src/providers/openai-images.js'
import { buildRequest as seedreamBuild } from '../src/providers/seedream.js'
import { buildRequest as nanobananaBuild, resolveNanobananaSize } from '../src/providers/nanobanana.js'
import { resolveSeedreamSize } from '../src/providers/seedream.js'

/** 1×1 的合法 PNG（文件头能被识别即可）。 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

/** @param {Buffer} bytes */
const ref = (bytes = PNG, mime = 'image/png') => ({ bytes, mime, dataUrl: `data:${mime};base64,${bytes.toString('base64')}`, fileName: 'ref.png' })

/** 一个渠道桩。 */
const channel = (overrides = {}) => ({
  id: 'channel-test',
  name: '测试渠道',
  endpoint: 'https://api.example.com/v1',
  key: 'sk-test-1234567890',
  models: [],
  isMock: false,
  enabled: true,
  ...overrides,
})

/**
 * 假 fetch：记下每次请求，按 handler 回响应。
 * @param {(url: string, init: any) => { status: number, body?: string, contentType?: string }} handler
 */
function fakeFetch(handler) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    const result = handler(String(url), init)
    return {
      status: result.status,
      ok: result.status >= 200 && result.status < 300,
      headers: { get: () => result.contentType ?? 'application/json' },
      text: async () => result.body ?? '',
      arrayBuffer: async () => Buffer.from(result.body ?? '').buffer,
    }
  }
  impl.calls = calls
  return impl
}

test('OpenAI Images：有参考图走 /images/edits，multipart 里有两张图，密钥不进 preview', () => {
  const request = openaiBuild({
    channel: channel(),
    model: 'gpt-image-2.6',
    prompt: '把商品图换到模特身上',
    refs: [ref(), ref()],
    mask: null,
    size: '1024x1536',
    count: 1,
    capability: { text2img: true, multiRef: true, refMax: 5, mask: true, sizeStyle: 'tier', maxCount: 4 },
  })
  assert.equal(request.url, 'https://api.example.com/v1/images/edits')
  assert.equal(request.method, 'POST')
  assert.match(request.headers['content-type'], /multipart\/form-data; boundary=/)
  const body = request.body.toString('utf8')
  assert.equal((body.match(/name="image\[\]"/g) ?? []).length, 2)
  assert.match(body, /name="size"\r\n\r\n1024x1536/)
  assert.equal('mask' in request.preview.fields, true)
  assert.equal(request.preview.fields.mask, false)
  assert.equal(request.preview.fields.images, 2)
  assert.equal(request.preview.headers.authorization, 'Bearer ****')
  assert.ok(!JSON.stringify(request.preview).includes('sk-test-1234567890'), 'preview 里不许出现密钥原文')
})

test('OpenAI Images：没参考图走 /images/generations，JSON 带尺寸档', () => {
  const request = openaiBuild({
    channel: channel(),
    model: 'gpt-image-2.6',
    prompt: '一件白衬衫',
    refs: [],
    mask: null,
    size: '2048x2048',
    count: 2,
    capability: { text2img: true, multiRef: true, refMax: 5, mask: true, sizeStyle: 'tier', maxCount: 4 },
  })
  assert.equal(request.url, 'https://api.example.com/v1/images/generations')
  const payload = JSON.parse(String(request.body))
  assert.equal(payload.n, 2)
  assert.equal(payload.size, '1024x1024', '不认识的尺寸要退回 1024x1024，别让上游 400')
  assert.equal(payload.response_format, 'b64_json')
})

test('Seedream：参考图放 JSON image 数组，尺寸按 宽x高', () => {
  const request = seedreamBuild({
    channel: channel(),
    model: 'doubao-seedream-5-0-pro',
    prompt: '模特穿这件外套',
    refs: [ref(), ref()],
    mask: null,
    size: '1440x1920',
    count: 1,
    capability: { text2img: true, multiRef: true, refMax: 4, mask: false, sizeStyle: 'wh_px', maxCount: 4 },
  })
  assert.equal(request.url, 'https://api.example.com/v1/images/generations')
  const payload = JSON.parse(String(request.body))
  assert.equal(payload.size, '1440x1920')
  assert.equal(payload.image.length, 2)
  assert.ok(payload.image[0].startsWith('data:image/png;base64,'))
  // 2026-12-06 实测：火山方舟 doubao-seedream-5-0-pro 不认这个参数（400），所以默认不发。
  assert.equal('sequential_image_generation' in payload, false)
  assert.equal(resolveSeedreamSize('2K'), '2K')
  assert.equal(resolveSeedreamSize('乱写'), '1024x1024')
})

test('nanobanana：尺寸走 aspect_ratio + image_size', () => {
  const request = nanobananaBuild({
    channel: channel(),
    model: 'gemini-3-pro-image',
    prompt: '同一个人换一套衣服',
    refs: [ref()],
    mask: null,
    size: '3:4',
    count: 1,
    capability: { text2img: true, multiRef: true, refMax: 5, mask: false, sizeStyle: 'ratio', maxCount: 4 },
  })
  const payload = JSON.parse(String(request.body))
  assert.equal(payload.aspect_ratio, '3:4')
  assert.equal(payload.image_size, '1K')
  assert.equal(payload.image.length, 1)
  assert.deepEqual(resolveNanobananaSize('1024x1536'), { aspectRatio: '3:4', imageSize: '2K' })
  assert.deepEqual(resolveNanobananaSize('1920x1920'), { aspectRatio: '1:1', imageSize: '2K' })
})

test('错误分类：401/403 → auth，402 与 429+quota → quota，参数类 400 → unsupported，5xx → upstream', () => {
  assert.equal(classifyFailure({ status: 401, bodyText: 'invalid api key' }), 'auth')
  assert.equal(classifyFailure({ status: 403, bodyText: 'forbidden' }), 'auth')
  assert.equal(classifyFailure({ status: 403, bodyText: 'content policy violation' }), 'policy')
  assert.equal(classifyFailure({ status: 402, bodyText: 'payment required' }), 'quota')
  assert.equal(classifyFailure({ status: 429, bodyText: 'insufficient_quota: you exceeded your balance' }), 'quota')
  assert.equal(classifyFailure({ status: 429, bodyText: 'rate limit reached' }), 'upstream')
  assert.equal(classifyFailure({ status: 400, bodyText: 'too many images: maximum 1 image supported' }), 'unsupported')
  assert.equal(classifyFailure({ status: 400, bodyText: 'mask is not supported by this model' }), 'unsupported')
  assert.equal(classifyFailure({ status: 500, bodyText: 'internal error' }), 'upstream')
  assert.equal(classifyFailure({ code: 'ETIMEDOUT', message: 'timeout' }), 'timeout')
  assert.equal(classifyFailure({ code: 'ENOTFOUND', message: 'getaddrinfo' }), 'upstream')
  assert.equal(describeFailure('quota').suggestion.includes('不自动重试'), true)
})

test('真实适配器：真网络 401 → auth（不重试）；429 额度 → quota；400 超上限 → unsupported', async () => {
  const capability = { text2img: true, multiRef: true, refMax: 5, mask: true, sizeStyle: 'tier', maxCount: 4 }
  const model = { id: 'gpt-image-2.6', family: 'openai-images', capability }
  const ctx = { channel: channel(), model, prompt: 'x', refs: [], mask: null, size: '1024x1024', count: 1 }

  const authFetch = fakeFetch(() => ({ status: 401, body: '{"error":{"message":"invalid api key"}}' }))
  await assert.rejects(
    () => generateWithAdapter(ctx, { fetchImpl: authFetch }),
    (error) => error instanceof GenerationError && error.kind === 'auth' && error.retryable === false,
  )

  const quotaFetch = fakeFetch(() => ({ status: 429, body: '{"error":{"code":"insufficient_quota"}}' }))
  await assert.rejects(
    () => generateWithAdapter(ctx, { fetchImpl: quotaFetch }),
    (error) => error instanceof GenerationError && error.kind === 'quota',
  )

  const shrinkFetch = fakeFetch(() => ({ status: 400, body: '{"error":{"message":"maximum 1 image is supported"}}' }))
  await assert.rejects(
    () => generateWithAdapter(ctx, { fetchImpl: shrinkFetch }),
    (error) => error instanceof GenerationError && error.kind === 'unsupported',
  )
})

test('真实适配器：b64 回包能解析成文件字节；空 key 直接 auth、不发请求', async () => {
  const capability = { text2img: true, multiRef: true, refMax: 5, mask: true, sizeStyle: 'tier', maxCount: 4 }
  const model = { id: 'gpt-image-2.6', family: 'openai-images', capability }
  const okFetch = fakeFetch(() => ({ status: 200, body: JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }) }))
  const result = await generateWithAdapter(
    { channel: channel(), model, prompt: 'x', refs: [], mask: null, size: '1024x1024', count: 1 },
    { fetchImpl: okFetch },
  )
  assert.equal(result.files.length, 1)
  assert.equal(result.files[0].mime, 'image/png')
  assert.equal(result.files[0].bytes.length, PNG.length)
  assert.equal(okFetch.calls.length, 1)

  const noKeyFetch = fakeFetch(() => ({ status: 200, body: '{}' }))
  await assert.rejects(
    () =>
      generateWithAdapter(
        { channel: channel({ key: '   ' }), model, prompt: 'x', refs: [], mask: null, count: 1 },
        { fetchImpl: noKeyFetch },
      ),
    (error) => error instanceof GenerationError && error.kind === 'auth',
  )
  assert.equal(noKeyFetch.calls.length, 0, '没配密钥就不该发出请求')
})

test('Seedream：上游拒绝某张参考图的格式时，给出「转 PNG」这种能照做的建议', async () => {
  const capability = { text2img: true, multiRef: true, refMax: 4, mask: false, sizeStyle: 'wh_px', maxCount: 4 }
  const model = { id: 'doubao-seedream-5-0-pro-260628', family: 'seedream', capability }
  const fetchImpl = fakeFetch(() => ({
    status: 400,
    body: '{"error":{"code":"InvalidParameter","message":"The parameter `image` specified in the request are not valid: The request failed because the image format is not supported by the API."}}',
  }))
  await assert.rejects(
    () => generateWithAdapter({ channel: channel(), model, prompt: '换装', refs: [ref()], count: 1, size: '1080x1920' }, { fetchImpl }),
    (error) =>
      error instanceof GenerationError &&
      error.kind === 'unsupported' &&
      /转成 PNG/.test(error.message) &&
      /PNG/.test(error.suggestion),
  )
})

test('预检：6 张参考图 → unsupported 人话；一个网络请求都不发', async () => {
  const model = findModel(mockChannel(), 'mock-ok')
  const fetchImpl = fakeFetch(() => ({ status: 200, body: '{}' }))
  const refs = Array.from({ length: 6 }, () => ref())
  await assert.rejects(
    () => generateWithAdapter({ channel: mockChannel(), model, prompt: 'x', refs, count: 1 }, { fetchImpl }),
    (error) => error instanceof GenerationError && error.kind === 'unsupported' && /最多 5 张参考图，你给了 6 张/.test(error.message),
  )
  assert.equal(fetchImpl.calls.length, 0)

  // 仅文生图的模型给参考图 → unsupported
  const textOnly = findModel(mockChannel(), 'mock-text-only')
  assert.throws(
    () => preflight({ capability: textOnly.capability, modelId: 'mock-text-only', prompt: 'x', refs: [ref()], count: 1 }),
    (error) => error.kind === 'unsupported' && /只能文生图/.test(error.message),
  )
})

test('预检：不支持 mask 的模型不报错，但必须明说「已丢掉蒙版」', () => {
  const { notes } = preflight({
    capability: { text2img: true, multiRef: true, refMax: 4, mask: false, sizeStyle: 'wh_px', maxCount: 4 },
    modelId: 'doubao-seedream-5-0-pro',
    prompt: 'x',
    refs: [ref()],
    mask: ref(),
    count: 1,
  })
  assert.equal(notes.length, 1)
  assert.match(notes[0], /不支持 mask/)
})

test('预检：张数超过 maxCount 报 invalid-generation（不是崩溃）', () => {
  assert.throws(
    () =>
      preflight({
        capability: { text2img: true, multiRef: true, refMax: 5, mask: true, sizeStyle: 'tier', maxCount: 2 },
        modelId: 'x',
        prompt: 'y',
        refs: [],
        count: 3,
      }),
    (error) => error.code === 'invalid-generation',
  )
})
