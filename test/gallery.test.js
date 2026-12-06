import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { openStore } from '../src/store/index.js'
import { createAsset, normalizeFileName } from '../src/domain/asset.js'
import { SLOT_GROUPS, SLOTS, groupOfSlot, slotsOfGroup } from '../src/domain/slots.js'
import { createTag } from '../src/domain/tag.js'
import { IMAGE_POLICY, fitWithin, inspectImageBytes, readImageSize, sniffImageMime } from '../src/domain/image.js'
import { OutfitError } from '../src/domain/errors.js'

/**
 * 造一张最小可用的 PNG（真文件头 + 真 CRC），只为让宿主「按文件头识别」有真东西可认。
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
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0
    for (let x = 0; x < width; x += 1) {
      const at = y * (width * 4 + 1) + 1 + x * 4
      raw[at] = 200
      raw[at + 1] = 120
      raw[at + 2] = 80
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

/** @returns {Promise<{ dir: string, store: any }>} */
async function freshStore() {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-gallery-'))
  const store = await openStore({ dir })
  return { dir, store }
}

test('槽位分区：8 个分区覆盖全部槽位，每个槽位恰好属于一个分区', () => {
  assert.equal(SLOT_GROUPS.length, 8)
  const grouped = SLOT_GROUPS.flatMap((group) => group.slots)
  assert.equal(grouped.length, new Set(grouped).size, '同一个槽位不能出现在两个分区里')
  for (const slot of SLOTS) {
    assert.ok(grouped.includes(slot), `槽位 ${slot} 没有落进任何分区`)
    assert.equal(typeof groupOfSlot(slot), 'string')
  }
  assert.equal(groupOfSlot('product.hat'), 'accessories')
  assert.equal(groupOfSlot('not-a-slot'), null)
  assert.deepEqual(slotsOfGroup('accessories'), ['product.hat', 'product.socks', 'product.shoes', 'product.bag', 'product.accessory'])
})

test('文件名收敛：去掉目录分隔符与控制字符，超长截断', () => {
  assert.equal(normalizeFileName('  秋季 上新/上装.png '), '秋季 上新 上装.png')
  assert.equal(normalizeFileName('a\\b\u0000c.jpg'), 'a b c.jpg')
  assert.equal(normalizeFileName('   '), null)
  assert.equal(normalizeFileName(undefined), null)
  const asset = createAsset({ id: 'a1', slot: 'product.top', fileName: '../etc/passwd' })
  assert.equal(asset.fileName, '.. etc passwd', '目录分隔符被空格替换，落盘名另有固定值')
  assert.equal(asset.archived, false)
})

test('图片校验：只认真的图片字节，空文件与假扩展名都拒绝且带人话', () => {
  const png = makePng(4, 3)
  assert.equal(sniffImageMime(png), 'image/png')
  assert.deepEqual(readImageSize(png), { width: 4, height: 3 })

  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(8)])
  assert.equal(sniffImageMime(jpeg), 'image/jpeg')
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8X'), Buffer.alloc(20)])
  assert.equal(sniffImageMime(webp), 'image/webp')
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(8)])
  assert.equal(sniffImageMime(gif), 'image/gif')
  assert.equal(sniffImageMime(Buffer.from('这是一段文字，不是图片')), null)

  assert.throws(() => inspectImageBytes({ bytes: Buffer.alloc(0), fileName: 'empty.png' }), (error) => {
    assert.ok(error instanceof OutfitError)
    assert.equal(error.code, 'empty-file')
    return true
  })
  assert.throws(() => inspectImageBytes({ bytes: Buffer.from('not an image at all'), fileName: 'x.txt' }), (error) => {
    assert.equal(error.code, 'not-an-image')
    return true
  })
  const info = inspectImageBytes({ bytes: png, fileName: 'ok.png' })
  assert.deepEqual({ mime: info.mime, width: info.width, height: info.height }, { mime: 'image/png', width: 4, height: 3 })
})

test('尺寸收敛：长边缩到上限内，宽高比不变', () => {
  assert.deepEqual(fitWithin(2048, 1024, 1024), { width: 1024, height: 512 })
  assert.deepEqual(fitWithin(300, 900, 256), { width: 85, height: 256 })
  assert.deepEqual(fitWithin(200, 100, 256), { width: 200, height: 100 })
  assert.equal(IMAGE_POLICY.thumbMaxEdge, 256)
  assert.equal(IMAGE_POLICY.previewMaxEdge, 1024)
})

test('图库筛选：分区 / 槽位 / 标签组合（AND）/ 文件名搜索 / 归档隐藏', async () => {
  const { dir, store } = await freshStore()
  try {
    const blue = await store.addTag(createTag({ id: 'tag-blue', name: '蓝色', dimension: 'color' }))
    const denim = await store.addTag(createTag({ id: 'tag-denim', name: '牛仔', dimension: 'material' }))
    const autumn = await store.addTag(createTag({ id: 'tag-autumn', name: '秋季', dimension: 'season' }))

    await store.addAsset({ id: 'a-top', slot: 'product.top', fileName: '秋季牛仔外套.png', tags: [blue.id, denim.id, autumn.id] })
    await store.addAsset({ id: 'a-bottom', slot: 'product.bottom', fileName: '黑色长裤.png', tags: [blue.id] })
    await store.addAsset({ id: 'a-hat', slot: 'product.hat', fileName: '棒球帽.png', tags: [] })
    await store.addAsset({ id: 'a-archived', slot: 'product.top', fileName: '旧图.png', tags: [blue.id], archived: true })

    assert.equal(store.listAssets().length, 3, '默认隐藏已归档')
    assert.equal(store.listAssets({ includeArchived: true }).length, 4)
    assert.deepEqual(store.listAssets({ tag: blue.id }).map((a) => a.id).sort(), ['a-bottom', 'a-top'])
    assert.deepEqual(store.listAssets({ tags: [blue.id, denim.id] }).map((a) => a.id), ['a-top'])
    assert.deepEqual(store.listAssets({ q: '牛仔' }).map((a) => a.id), ['a-top'])
    assert.deepEqual(store.listAssets({ q: 'png' }).length, 3)
    assert.deepEqual(store.listAssets({ group: 'accessories' }).map((a) => a.id), ['a-hat'])
    assert.deepEqual(store.listAssets({ slots: ['product.top', 'product.bottom'] }).map((a) => a.id).sort(), ['a-bottom', 'a-top'])
    // 标签使用数随引用重算
    assert.equal(store.getTag(blue.id).count, 3)
    await store.archiveAsset('a-bottom')
    assert.equal(store.getTag(blue.id).count, 3, '归档不影响引用计数（历史仍指得到）')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('标签改名：素材同步、同维度撞名报 duplicate-tag、空名报 invalid-tag', async () => {
  const { dir, store } = await freshStore()
  try {
    await store.addTag(createTag({ id: 'tag-blue', name: '蓝色', dimension: 'color' }))
    await store.addTag(createTag({ id: 'tag-navy', name: '藏蓝', dimension: 'color' }))
    await store.addAsset({ id: 'a1', slot: 'product.top', tags: ['tag-blue'] })

    const renamed = await store.renameTag('tag-blue', '  深 蓝  ')
    assert.equal(renamed.name, '深 蓝')
    assert.deepEqual(store.getAsset('a1').tags, ['tag-blue'], '素材引用的是 id，改名自动同步')
    assert.equal(store.listTags().find((tag) => tag.id === 'tag-blue').name, '深 蓝')

    await assert.rejects(() => store.renameTag('tag-blue', '藏蓝'), (error) => {
      assert.equal(error.code, 'duplicate-tag')
      return true
    })
    await assert.rejects(() => store.renameTag('tag-blue', '   '), (error) => {
      assert.equal(error.code, 'invalid-tag')
      return true
    })
    await assert.rejects(() => store.renameTag('nope', '随便'), (error) => {
      assert.equal(error.code, 'not-found')
      return true
    })
    assert.equal(store.getTag('tag-blue').name, '深 蓝', '失败时名字不变')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('标签合并：使用数相加、引用去重、被并掉的标签消失', async () => {
  const { dir, store } = await freshStore()
  try {
    await store.addTag(createTag({ id: 'tag-navy', name: '藏蓝', dimension: 'color' }))
    await store.addTag(createTag({ id: 'tag-blue', name: '蓝色', dimension: 'color' }))
    await store.addTag(createTag({ id: 'tag-sky', name: '天蓝', dimension: 'color' }))
    await store.addAsset({ id: 'a1', slot: 'product.top', tags: ['tag-blue'] })
    await store.addAsset({ id: 'a2', slot: 'product.bottom', tags: ['tag-sky', 'tag-navy'] })
    await store.addAsset({ id: 'a3', slot: 'person.face', tags: [] })

    const result = await store.mergeTags(['tag-blue', 'tag-sky'], 'tag-navy')
    assert.equal(result.movedAssets, 2)
    assert.deepEqual(result.removed.sort(), ['tag-blue', 'tag-sky'])
    assert.equal(store.getTag('tag-navy').count, 2, '使用数相加')
    assert.deepEqual(store.getAsset('a1').tags, ['tag-navy'])
    assert.deepEqual(store.getAsset('a2').tags, ['tag-navy'], '不重复引用自己')
    assert.equal(store.listTags().length, 1)

    await assert.rejects(() => store.mergeTags(['tag-navy'], 'tag-navy'), (error) => {
      assert.equal(error.code, 'invalid-merge')
      return true
    })
    await assert.rejects(() => store.mergeTags(['tag-blue'], 'tag-navy'), (error) => {
      assert.equal(error.code, 'not-found')
      return true
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('删除标签：级联清引用、不留悬空 id、筛选不报错', async () => {
  const { dir, store } = await freshStore()
  try {
    await store.addTag(createTag({ id: 'tag-blue', name: '蓝色', dimension: 'color' }))
    await store.addTag(createTag({ id: 'tag-denim', name: '牛仔', dimension: 'material' }))
    await store.addAsset({ id: 'a1', slot: 'product.top', tags: ['tag-blue', 'tag-denim'] })

    await store.removeTag('tag-blue')
    assert.deepEqual(store.getAsset('a1').tags, ['tag-denim'])
    assert.deepEqual(store.listAssets({ tag: 'tag-blue' }), [])
    assert.deepEqual(store.listAssets({ tags: ['tag-denim'] }).map((a) => a.id), ['a1'])
    assert.equal(store.getTag('tag-denim').count, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('删除素材：被历史记录引用 → 归档且文件还在；没引用 → 连文件一起删', async () => {
  const { dir, store } = await freshStore()
  try {
    await store.addAsset({ id: 'used', slot: 'output', files: { thumb: 'thumb.png' } })
    await store.addAsset({ id: 'free', slot: 'product.top', files: { thumb: 'thumb.png' } })
    await store.putAssetFile('used', 'thumb.png', makePng(2, 2))
    await store.putAssetFile('free', 'thumb.png', makePng(2, 2))
    await store.addRecipe({
      id: 'recipe-1',
      slots: { 'product.top': 'used', 'product.bottom': 'used', 'person.face': 'used', 'person.pose': 'used' },
      stages: ['P1', 'P2', 'P3', 'P4'],
    })
    await store.addRun({ id: 'run-1', title: '历史记录', recipeId: 'recipe-1', outputs: ['used'] })

    const soft = await store.deleteAsset('used')
    assert.equal(soft.mode, 'archived')
    assert.equal(soft.references.runs.length, 1)
    assert.equal(store.getAsset('used').archived, true)
    assert.deepEqual(store.listAssets().map((a) => a.id), ['free'], '归档的默认不出现')
    assert.deepEqual(store.listAssets({ includeArchived: true }).map((a) => a.id).sort(), ['free', 'used'])
    assert.deepEqual(await readdir(join(dir, 'assets', 'used')), ['thumb.png'], '归档不删文件，历史还能打开')

    const hard = await store.deleteAsset('free')
    assert.equal(hard.mode, 'purged')
    assert.equal(hard.references.total, 0)
    await assert.rejects(async () => store.getAsset('free'), (error) => {
      assert.equal(error.code, 'not-found')
      return true
    })
    await assert.rejects(() => readdir(join(dir, 'assets', 'free')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('批量改素材：一次落盘，任何一条不存在则整批不生效', async () => {
  const { dir, store } = await freshStore()
  try {
    await store.addTag(createTag({ id: 'tag-blue', name: '蓝色', dimension: 'color' }))
    await store.addAsset({ id: 'a1', slot: 'product.top' })
    await store.addAsset({ id: 'a2', slot: 'product.bottom', tags: ['tag-blue'] })

    const moved = await store.updateAssets(['a1', 'a2'], { slot: 'product.outer' })
    assert.deepEqual(moved.updated.sort(), ['a1', 'a2'])
    assert.deepEqual(store.listAssets({ group: 'outer' }).map((a) => a.id).sort(), ['a1', 'a2'])

    await store.updateAssets(['a1'], { addTags: ['tag-blue'] })
    assert.deepEqual(store.getAsset('a1').tags, ['tag-blue'])
    await store.updateAssets(['a1'], { removeTags: ['tag-blue'] })
    assert.deepEqual(store.getAsset('a1').tags, [])

    const before = store.listAssets()
    await assert.rejects(() => store.updateAssets(['a1', 'ghost'], { slot: 'product.top' }), (error) => {
      assert.equal(error.code, 'not-found')
      return true
    })
    assert.deepEqual(store.listAssets(), before, '失败时磁盘与内存都不变')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('重开数据还在：关掉再打开，素材 / 标签 / 筛选结果一致', async () => {
  const { dir, store } = await freshStore()
  try {
    await store.addTag(createTag({ id: 'tag-blue', name: '蓝色', dimension: 'color' }))
    await store.addAsset({ id: 'a1', slot: 'product.top', fileName: '上装.png', tags: ['tag-blue'] })
    const reopened = await openStore({ dir })
    assert.equal(reopened.getAsset('a1').fileName, '上装.png')
    assert.deepEqual(reopened.listAssets({ tags: ['tag-blue'] }).map((a) => a.id), ['a1'])
    assert.equal(reopened.getTag('tag-blue').count, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
