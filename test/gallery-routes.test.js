import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { openStore } from '../src/store/index.js'
import { createStoreProvider, createRoutes, GALLERY_PATH, HEALTH_PATH } from '../src/index.js'
import { ASSETS_PATH, ASSET_PATH, ASSET_FILE_PATH, ASSETS_BATCH_PATH, prepareUpload } from '../src/routes/assets.js'
import { TAGS_PATH, TAG_PATH, TAG_MERGE_PATH } from '../src/routes/tags.js'

/**
 * 造一张最小可用 PNG（真文件头 + 真 CRC），让「按文件头识别」有真东西可认。
 * @param {number} width
 * @param {number} height
 * @returns {Buffer}
 */
function makePng(width, height) {
  const crcTable = []
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c >>> 0
  }
  const crc32 = (buffer) => {
    let c = 0xffffffff
    for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const check = Buffer.alloc(4)
    check.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, check])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1)
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const at = rowStart + 1 + x * 4
      raw[at] = 30
      raw[at + 1] = 90
      raw[at + 2] = 160
      raw[at + 3] = 255
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** @param {Buffer} bytes @param {string} [mime] */
const dataUrl = (bytes, mime = 'image/png') => `data:${mime};base64,${bytes.toString('base64')}`

/**
 * 假请求：够 readJsonBody / query 解析用。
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
    get json() {
      const text = this.chunks.map((chunk) => (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))).join('')
      return JSON.parse(text)
    },
    get bytes() {
      return Buffer.concat(this.chunks.map((chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))))
    },
  }
}

/**
 * 一套「假宿主」：真 store + 真 handler，只把 req/res 换成对象。
 * @returns {Promise<any>}
 */
async function harness() {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-routes-'))
  const getStore = createStoreProvider({ dir })
  await getStore()
  const routes = createRoutes({ getStore })
  const byPath = new Map(routes.map((route) => [route.path, route.handler]))
  const call = async (path, req) => {
    const handler = byPath.get(path)
    assert.ok(handler, `没有注册路由：${path}`)
    const res = makeRes()
    await handler(req, res)
    return res
  }
  return { dir, getStore, routes, call }
}

/** 导入一张图（走真 handler）。 */
async function upload(h, { slot, fileName, width = 8, height = 10, tags = [], body = {} }) {
  const png = makePng(width, height)
  const res = await h.call(ASSETS_PATH, makeReq({
    method: 'POST',
    url: ASSETS_PATH,
    body: {
      slot,
      fileName,
      tags,
      original: dataUrl(png),
      preview: dataUrl(makePng(4, 5)),
      thumb: dataUrl(makePng(2, 2)),
      ...body,
    },
  }))
  return res
}

test('路由表：健康检查 + 图库 8 条，全部 exact 路径', async () => {
  const h = await harness()
  try {
    const paths = h.routes.map((route) => route.path)
    for (const path of [HEALTH_PATH, GALLERY_PATH, ASSETS_PATH, ASSET_PATH, ASSET_FILE_PATH, ASSETS_BATCH_PATH, TAGS_PATH, TAG_PATH, TAG_MERGE_PATH]) {
      assert.ok(paths.includes(path), `缺路由 ${path}`)
    }
    assert.ok(h.routes.every((route) => route.kind === 'exact'))
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('导入：三档文件落盘、索引登记、文件名可搜；非本机请求 403', async () => {
  const h = await harness()
  try {
    const res = await upload(h, { slot: 'product.top', fileName: '秋季牛仔上装.png' })
    assert.equal(res.statusCode, 201)
    const payload = res.json
    assert.equal(payload.ok, true)
    const id = payload.asset.id
    assert.equal(payload.asset.slot, 'product.top')
    assert.equal(payload.asset.width, 8)
    assert.equal(payload.asset.height, 10)
    assert.equal(payload.asset.aspect, '4:5')

    const files = await readdir(join(h.dir, 'assets', id))
    assert.deepEqual(files.sort(), ['original.png', 'preview.png', 'thumb.png'])

    const gallery = await h.call(GALLERY_PATH, makeReq({ url: `${GALLERY_PATH}?q=牛仔` }))
    assert.equal(gallery.json.assets.length, 1)
    assert.equal(gallery.json.groups.length, 8)
    assert.equal(gallery.json.policy.thumbMaxEdge, 256)

    const forbidden = await h.call(GALLERY_PATH, makeReq({ url: GALLERY_PATH, remoteAddress: '10.0.0.9' }))
    assert.equal(forbidden.statusCode, 403)
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('导入失败：非图片 / 0 字节 / 缺 original 都 400，且一个目录都不留', async () => {
  const h = await harness()
  try {
    const assetsDir = join(h.dir, 'assets')
    const before = await readdir(assetsDir)

    const txt = await h.call(ASSETS_PATH, makeReq({
      method: 'POST',
      url: ASSETS_PATH,
      body: { slot: 'product.top', fileName: '假的.png', original: dataUrl(Buffer.from('这不是图片')) },
    }))
    assert.equal(txt.statusCode, 400)
    assert.equal(txt.json.error, 'not-an-image')
    assert.match(txt.json.message, /不是图片/)

    const empty = await h.call(ASSETS_PATH, makeReq({
      method: 'POST',
      url: ASSETS_PATH,
      body: { slot: 'person.face', fileName: '空.png', original: 'data:image/png;base64,' },
    }))
    assert.equal(empty.statusCode, 400)
    assert.equal(empty.json.error, 'empty-file', '0 字节按空文件报错')
    assert.match(empty.json.message, /空文件/)

    const missing = await h.call(ASSETS_PATH, makeReq({ method: 'POST', url: ASSETS_PATH, body: { slot: 'person.face' } }))
    assert.equal(missing.statusCode, 400)
    assert.equal(missing.json.error, 'missing-field')

    const badSlot = await h.call(ASSETS_PATH, makeReq({
      method: 'POST',
      url: ASSETS_PATH,
      body: { slot: 'product.nope', original: dataUrl(makePng(2, 2)) },
    }))
    assert.equal(badSlot.statusCode, 400)
    assert.equal(badSlot.json.error, 'invalid-slot')

    assert.deepEqual(await readdir(assetsDir), before, '失败的导入不留任何目录')
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('prepareUpload：preview / thumb 可省略时退回原图，但永远不会凭空造图', () => {
  const png = makePng(6, 6)
  const { asset, files } = prepareUpload({ slot: 'product.top', original: dataUrl(png) })
  assert.equal(asset.files.original, 'original.png')
  assert.equal(files.preview.bytes.length, png.length)
  assert.equal(files.thumb.fileName, 'thumb.png')
  assert.throws(() => prepareUpload({ original: dataUrl(png) }), (error) => {
    assert.equal(error.code, 'missing-field')
    return true
  })
})

test('三档文件读取：返回真字节 + 正确 Content-Type，危险 id 与未知档位被拒', async () => {
  const h = await harness()
  try {
    const created = await upload(h, { slot: 'person.face', fileName: '正脸.png' })
    const id = created.json.asset.id

    const thumb = await h.call(ASSET_FILE_PATH, makeReq({ url: `${ASSET_FILE_PATH}?id=${id}&which=thumb` }))
    assert.equal(thumb.statusCode, 200)
    assert.equal(thumb.headers['content-type'], 'image/png')
    assert.ok(thumb.bytes.length > 0)

    const original = await h.call(ASSET_FILE_PATH, makeReq({ url: `${ASSET_FILE_PATH}?id=${id}&which=original` }))
    assert.ok(original.bytes.length > thumb.bytes.length, '原图应比缩略图大')

    const badWhich = await h.call(ASSET_FILE_PATH, makeReq({ url: `${ASSET_FILE_PATH}?id=${id}&which=raw` }))
    assert.equal(badWhich.statusCode, 400)
    assert.equal(badWhich.json.error, 'bad-field')

    const traversal = await h.call(ASSET_FILE_PATH, makeReq({ url: `${ASSET_FILE_PATH}?id=..%2F..%2Findex.json&which=thumb` }))
    assert.equal(traversal.statusCode, 400)

    const ghost = await h.call(ASSET_FILE_PATH, makeReq({ url: `${ASSET_FILE_PATH}?id=asset-nope&which=thumb` }))
    assert.equal(ghost.statusCode, 404)
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('打标与筛选：受控维度 + 自由标签组合后只剩一张；重建缩略图不动原图', async () => {
  const h = await harness()
  try {
    /** @param {string} name @param {string} dimension */
    const createTag = async (name, dimension) => {
      const res = await h.call(TAGS_PATH, makeReq({ method: 'POST', url: TAGS_PATH, body: { name, dimension } }))
      assert.equal(res.statusCode, 201)
      return res.json.tag.id
    }
    const blue = await createTag('蓝色', 'color')
    const denim = await createTag('牛仔', 'material')
    const autumn = await createTag('秋季', 'season')
    const reused = await h.call(TAGS_PATH, makeReq({ method: 'POST', url: TAGS_PATH, body: { name: '蓝色', dimension: 'color' } }))
    assert.equal(reused.json.reused, true, '同维度同名复用，不报错')

    const top = await upload(h, { slot: 'product.top', fileName: '牛仔上装.jpg.png', tags: [blue, denim, autumn] })
    const bottom = await upload(h, { slot: 'product.bottom', fileName: '黑色长裤.png', tags: [] })

    const filtered = await h.call(GALLERY_PATH, makeReq({
      url: `${GALLERY_PATH}?tag=${blue}&tag=${denim}&tag=${autumn}`,
    }))
    assert.deepEqual(filtered.json.assets.map((asset) => asset.id), [top.json.asset.id])
    const bySlot = await h.call(GALLERY_PATH, makeReq({ url: `${GALLERY_PATH}?group=top` }))
    assert.deepEqual(bySlot.json.assets.map((asset) => asset.id), [top.json.asset.id])
    assert.deepEqual(bySlot.json.tags.find((tag) => tag.id === blue).count, 1)

    // 重建缩略图：原图字节不变，preview / thumb 被替换
    const id = top.json.asset.id
    const before = await h.call(ASSET_FILE_PATH, makeReq({ url: `${ASSET_FILE_PATH}?id=${id}&which=original` }))
    const rebuilt = await h.call(ASSET_PATH, makeReq({
      method: 'PATCH',
      url: `${ASSET_PATH}?id=${id}`,
      body: { thumb: dataUrl(makePng(3, 3)), preview: dataUrl(makePng(5, 5)) },
    }))
    assert.equal(rebuilt.statusCode, 200)
    const after = await h.call(ASSET_FILE_PATH, makeReq({ url: `${ASSET_FILE_PATH}?id=${id}&which=original` }))
    assert.deepEqual(after.bytes, before.bytes, '原图字节不该被重建动过')
    const thumbAfter = await h.call(ASSET_FILE_PATH, makeReq({ url: `${ASSET_FILE_PATH}?id=${id}&which=thumb` }))
    assert.ok(thumbAfter.bytes.length > 0)

    // 批量：移动槽位 + 批量打标
    const moved = await h.call(ASSETS_BATCH_PATH, makeReq({
      method: 'POST',
      url: ASSETS_BATCH_PATH,
      body: { ids: [bottom.json.asset.id], op: 'slot', slot: 'product.outer' },
    }))
    assert.equal(moved.statusCode, 200)
    assert.equal((await h.call(GALLERY_PATH, makeReq({ url: `${GALLERY_PATH}?group=outer` }))).json.assets.length, 1)

    const tagged = await h.call(ASSETS_BATCH_PATH, makeReq({
      method: 'POST',
      url: ASSETS_BATCH_PATH,
      body: { ids: [bottom.json.asset.id], op: 'tags', addTagIds: [autumn] },
    }))
    assert.equal(tagged.statusCode, 200)
    assert.deepEqual((await h.call(ASSET_PATH, makeReq({ url: `${ASSET_PATH}?id=${bottom.json.asset.id}` }))).json.asset.tags, [autumn])
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('标签改名 / 合并 / 删除：改名同步、合并使用数相加、删除后无悬空引用', async () => {
  const h = await harness()
  try {
    /** @param {string} name @param {string} dimension */
    const createTag = async (name, dimension) => {
      const res = await h.call(TAGS_PATH, makeReq({ method: 'POST', url: TAGS_PATH, body: { name, dimension } }))
      return res.json.tag.id
    }
    const blue = await createTag('蓝色', 'color')
    const navy = await createTag('藏蓝', 'color')
    const denim = await createTag('牛仔', 'material')

    const one = await upload(h, { slot: 'product.top', fileName: '一.png', tags: [blue, denim] })
    const two = await upload(h, { slot: 'product.bottom', fileName: '二.png', tags: [blue] })

    const renamed = await h.call(TAG_PATH, makeReq({ method: 'PATCH', url: `${TAG_PATH}?id=${blue}`, body: { name: '天蓝' } }))
    assert.equal(renamed.statusCode, 200)
    assert.equal(renamed.json.tag.name, '天蓝')
    const afterRename = await h.call(ASSET_PATH, makeReq({ url: `${ASSET_PATH}?id=${one.json.asset.id}` }))
    assert.deepEqual(afterRename.json.asset.tags, [blue, denim], '素材引用的是 id，名字变了引用不变')

    const dup = await h.call(TAG_PATH, makeReq({ method: 'PATCH', url: `${TAG_PATH}?id=${blue}`, body: { name: '藏蓝' } }))
    assert.equal(dup.statusCode, 409)
    assert.equal(dup.json.error, 'duplicate-tag')

    const merged = await h.call(TAG_MERGE_PATH, makeReq({ method: 'POST', url: TAG_MERGE_PATH, body: { from: [blue], into: navy } }))
    assert.equal(merged.statusCode, 200)
    assert.equal(merged.json.movedAssets, 2)
    const tagsAfterMerge = (await h.call(TAGS_PATH, makeReq({ url: TAGS_PATH }))).json.tags
    assert.equal(tagsAfterMerge.find((tag) => tag.id === navy).count, 2, '使用数相加')
    assert.equal(tagsAfterMerge.some((tag) => tag.id === blue), false)

    const deleted = await h.call(TAG_PATH, makeReq({ method: 'DELETE', url: `${TAG_PATH}?id=${denim}` }))
    assert.equal(deleted.statusCode, 200)
    const assetAfterDelete = (await h.call(ASSET_PATH, makeReq({ url: `${ASSET_PATH}?id=${one.json.asset.id}` }))).json.asset
    assert.deepEqual(assetAfterDelete.tags, [navy], '删标签后没有悬空引用')
    const filterAfterDelete = await h.call(GALLERY_PATH, makeReq({ url: `${GALLERY_PATH}?tag=${denim}` }))
    assert.equal(filterAfterDelete.statusCode, 200)
    assert.deepEqual(filterAfterDelete.json.assets, [])

    const ghost = await h.call(TAG_PATH, makeReq({ method: 'DELETE', url: `${TAG_PATH}?id=tag-gone` }))
    assert.equal(ghost.statusCode, 404)

    void two
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('删除素材走接口：被引用归档 / 没引用物理删 / 批量删除两种模式都报清', async () => {
  const h = await harness()
  try {
    const used = await upload(h, { slot: 'output', fileName: '历史结果.png' })
    const free = await upload(h, { slot: 'product.top', fileName: '临时图.png' })
    const usedId = used.json.asset.id
    const freeId = free.json.asset.id

    const store = await h.getStore()
    await store.addRecipe({
      id: 'recipe-x',
      slots: { 'product.top': usedId, 'product.bottom': usedId, 'person.face': usedId, 'person.pose': usedId },
      stages: ['P1', 'P2', 'P3', 'P4'],
    })
    await store.addRun({ id: 'run-x', title: '历史', recipeId: 'recipe-x', outputs: [usedId] })

    const soft = await h.call(ASSET_PATH, makeReq({ method: 'DELETE', url: `${ASSET_PATH}?id=${usedId}` }))
    assert.equal(soft.statusCode, 200)
    assert.equal(soft.json.mode, 'archived')
    assert.equal(soft.json.references.runs.length, 1)

    const hidden = await h.call(GALLERY_PATH, makeReq({ url: GALLERY_PATH }))
    assert.deepEqual(hidden.json.assets.map((asset) => asset.id), [freeId])
    const withArchived = await h.call(GALLERY_PATH, makeReq({ url: `${GALLERY_PATH}?includeArchived=1` }))
    assert.equal(withArchived.json.assets.length, 2)
    const stillReadable = await h.call(ASSET_FILE_PATH, makeReq({ url: `${ASSET_FILE_PATH}?id=${usedId}&which=original` }))
    assert.equal(stillReadable.statusCode, 200, '归档后历史记录仍能打开原图')

    const hard = await h.call(ASSET_PATH, makeReq({ method: 'DELETE', url: `${ASSET_PATH}?id=${freeId}` }))
    assert.equal(hard.json.mode, 'purged')
    await assert.rejects(() => readdir(join(h.dir, 'assets', freeId)))
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('批量删除：一条被引用、一条没有 → 分别归档与物理删', async () => {
  const h = await harness()
  try {
    const a = await upload(h, { slot: 'output', fileName: '结果.png' })
    const b = await upload(h, { slot: 'product.hat', fileName: '帽子.png' })
    const store = await h.getStore()
    await store.addRecipe({
      id: 'recipe-y',
      slots: { 'product.top': a.json.asset.id, 'product.bottom': a.json.asset.id, 'person.face': a.json.asset.id, 'person.pose': a.json.asset.id },
      stages: ['P1', 'P2', 'P3', 'P4'],
    })
    await store.addRun({ id: 'run-y', title: '历史', recipeId: 'recipe-y', outputs: [a.json.asset.id] })

    const res = await h.call(ASSETS_BATCH_PATH, makeReq({
      method: 'POST',
      url: ASSETS_BATCH_PATH,
      body: { ids: [a.json.asset.id, b.json.asset.id], op: 'delete' },
    }))
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json.archived, [a.json.asset.id])
    assert.deepEqual(res.json.purged, [b.json.asset.id])
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})
