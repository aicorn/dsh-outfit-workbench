/**
 * 内置 mock 适配器：不联网、可注入失败、每张输出字节都不一样。
 *
 * 为什么自带一个「画真图」的 mock，而不是返回固定 1×1 占位图（T2 的做法）：
 * - 验收第 1 条要证明「并发 2 跑 10 次不串、无文件覆盖」——固定字节时覆盖了也看不出来；
 * - 面板要能真的 <img> 预览成功图，1×1 的图看不出「出了几张、长得一样不一样」。
 * 所以这里用 node:zlib 现造 32×32 的合法 PNG，颜色由提示词 + 序号 + 任务 id 派生（确定性、可复现）。
 */
import { deflateSync } from 'node:zlib'
import { GenerationError } from '../domain/generation.js'

/** 输出边长（像素）。 */
const MOCK_EDGE = 32

/** CRC32 查表（PNG 每个 chunk 都要）。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

/**
 * CRC32。
 * @param {Buffer} buffer
 * @returns {number}
 */
function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * 拼一个 PNG chunk。
 * @param {string} type
 * @param {Buffer} data
 * @returns {Buffer}
 */
function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(typeAndData), 0)
  return Buffer.concat([length, typeAndData, crc])
}

/**
 * 造一张纯色 + 一条对角线的 PNG（颜色由 seed 决定）。
 * @param {string} seed
 * @returns {Buffer}
 */
export function renderMockPng(seed) {
  const hash = Buffer.from(String(seed)).reduce((acc, byte) => (acc * 31 + byte) % 0xffffffff, 7)
  const r = hash & 0xff
  const g = (hash >> 8) & 0xff
  const b = (hash >> 16) & 0xff
  const raw = Buffer.alloc(MOCK_EDGE * (1 + MOCK_EDGE * 3))
  for (let y = 0; y < MOCK_EDGE; y += 1) {
    const rowStart = y * (1 + MOCK_EDGE * 3)
    raw[rowStart] = 0 // filter: none
    for (let x = 0; x < MOCK_EDGE; x += 1) {
      const offset = rowStart + 1 + x * 3
      const onDiagonal = Math.abs(x - y) <= 1
      raw[offset] = onDiagonal ? 255 : r
      raw[offset + 1] = onDiagonal ? 255 : g
      raw[offset + 2] = onDiagonal ? 255 : b
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(MOCK_EDGE, 0)
  ihdr.writeUInt32BE(MOCK_EDGE, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: truecolor
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** 可注入的失败分类（验收用）。 */
export const MOCK_FAILURE_KINDS = Object.freeze(['auth', 'quota', 'unsupported', 'policy', 'timeout', 'upstream'])

/**
 * mock 适配器。
 *
 * ctx = `{ jobId, model, prompt, refs, count, simulate?, latencyMs? }`
 */
export const mockAdapter = {
  family: 'mock',

  /**
   * 请求预览（落进 job.json，面板能看出「如果这是真渠道会发什么」）。
   * @param {any} ctx
   * @returns {any}
   */
  buildRequest(ctx) {
    return {
      url: 'mock://no-network/images/generations',
      method: 'POST',
      fields: {
        model: ctx.model,
        prompt: ctx.prompt,
        n: ctx.count,
        refs: (ctx.refs ?? []).length,
        ...(ctx.simulate === undefined ? {} : { simulate: ctx.simulate }),
      },
    }
  },

  /**
   * 出图：注入失败优先；否则按 count 造 PNG。
   * @param {any} ctx
   * @returns {Promise<{ files: any[], notes: string[], preview: any }>}
   */
  async execute(ctx) {
    const preview = this.buildRequest(ctx)
    if (typeof ctx.latencyMs === 'number' && ctx.latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, ctx.latencyMs))
    }
    if (typeof ctx.simulate === 'string' && ctx.simulate !== '') {
      if (!MOCK_FAILURE_KINDS.includes(ctx.simulate)) {
        throw new GenerationError('unsupported', `mock 不认识要模拟的失败类型：${ctx.simulate}`, {
          suggestion: `可用：${MOCK_FAILURE_KINDS.join(' / ')}`,
        })
      }
      const detail = `mock 注入的 ${ctx.simulate}（job ${ctx.jobId}）`
      throw new GenerationError(ctx.simulate, detail, { detail, status: 0 })
    }
    const files = []
    for (let index = 0; index < ctx.count; index += 1) {
      const bytes = renderMockPng(`${ctx.jobId}:${ctx.prompt}:${index}`)
      files.push({ bytes, mime: 'image/png', width: MOCK_EDGE, height: MOCK_EDGE })
    }
    const notes = [`mock 出图：没有联网、没有花钱（${files.length} 张 ${MOCK_EDGE}×${MOCK_EDGE} PNG）`]
    return { files, notes, preview }
  },
}
