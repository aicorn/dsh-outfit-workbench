import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, OutfitStore } from '../src/store/index.js'

/** 每个用例一个独立数据目录，跑完删掉。 */
async function withStore(run) {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-store-'))
  try {
    const store = await openStore({ dir })
    return await run(store, dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** @param {string} dir */
async function readIndex(dir) {
  return JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'))
}

/** @param {any} index */
function record(index, kind = 'tag') {
  return kind === 'tag'
    ? { id: `tag-${index}`, name: `标签${index}`, dimension: 'free' }
    : { id: `asset-${index}`, slot: 'product.top', tags: [`tag-${index}`], width: 100, height: 100 }
}

test('store: 新建目录会自动建索引，第一次就是合法 JSON', async () => {
  await withStore(async (store, dir) => {
    const index = await readIndex(dir)
    assert.equal(index.version, 1)
    assert.deepEqual(Object.keys(index.assets), [])
    assert.deepEqual(Object.keys(index.runs), [])
    assert.equal(store.writeCount, 1)
  })
})

test('store: 10 concurrent writes keep the index valid', async () => {
  await withStore(async (store, dir) => {
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => store.addTag(record(i + 1))),
    )
    // 10 个并发素材写（每个都带一个标签）——真正的「并发 10 次写」验收点
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => store.addAsset(record(i + 1, 'asset'))),
    )

    const index = await readIndex(dir) // 能解析 = 没有被写成半个 JSON
    assert.equal(Object.keys(index.assets).length, 10)
    assert.equal(Object.keys(index.tags).length, 10)
    assert.equal(store.listAssets().length, 10)
    for (const asset of store.listAssets()) assert.equal(asset.tags.length, 1)

    // 不留临时文件
    const leftovers = (await readdir(dir)).filter((name) => name.includes('.tmp-'))
    assert.deepEqual(leftovers, [])
  })
})

test('store: 非法 slot 抛错且不落盘', async () => {
  await withStore(async (store, dir) => {
    await store.addAsset(record(1, 'asset'))
    const before = await readFile(join(dir, 'index.json'), 'utf8')
    const writesBefore = store.writeCount

    await assert.rejects(
      () => store.addAsset({ id: 'asset-bad', slot: 'product.pants', tags: [], files: {} }),
      (error) => error.code === 'invalid-slot',
    )

    const after = await readFile(join(dir, 'index.json'), 'utf8')
    assert.equal(after, before, '拒绝写入时索引文件必须一模一样')
    assert.equal(store.writeCount, writesBefore)
    assert.equal(store.listAssets().length, 1)
  })
})

test('store: 非法状态跳转被拒且不落盘', async () => {
  await withStore(async (store, dir) => {
    await store.addRecipe({
      id: 'recipe-1',
      slots: { 'product.top': 'asset-1', 'person.face': 'asset-face', 'person.pose': 'asset-pose' },
      createdAt: '2026-12-05T10:00:00.000Z',
    })
    await store.addRun({ id: 'run-1', recipeId: 'recipe-1', createdAt: '2026-12-05T10:00:00.000Z' })

    const before = await readFile(join(dir, 'index.json'), 'utf8')
    await assert.rejects(
      () => store.transitionRun('run-1', 'succeeded'),
      (error) => error.code === 'illegal-transition',
    )
    assert.equal(await readFile(join(dir, 'index.json'), 'utf8'), before)
    assert.equal(store.getRun('run-1').status, 'draft')
  })
})

test('store: 素材 CRUD 与软删除', async () => {
  await withStore(async (store) => {
    await store.addTag({ id: 'tag-blue', name: '蓝色', dimension: 'color' })
    await store.addAsset({ id: 'asset-1', slot: 'product.top', tags: ['tag-blue'], width: 100, height: 100 })
    assert.equal(store.listTags()[0].count, 1, '标签使用数按素材引用重算')

    await store.updateAsset('asset-1', { slot: 'product.outer' })
    assert.equal(store.getAsset('asset-1').slot, 'product.outer')

    await store.archiveAsset('asset-1')
    assert.deepEqual(store.listAssets(), [], '软删除后列表默认隐藏')
    assert.equal(store.listAssets({ includeArchived: true }).length, 1)
    assert.equal(store.stats().assets, 0)

    await store.putAssetFile('asset-1', 'original.png', Buffer.from('png'))
    await store.removeAsset('asset-1')
    assert.throws(() => store.getAsset('asset-1'), (error) => error.code === 'not-found')
    assert.equal(store.listTags()[0].count, 0)
  })
})

test('store: 删标签会级联清掉素材上的引用', async () => {
  await withStore(async (store) => {
    await store.addTag({ id: 'tag-blue', name: '蓝色', dimension: 'color' })
    await store.addTag({ id: 'tag-denim', name: '牛仔', dimension: 'material' })
    await store.addAsset({ id: 'asset-1', slot: 'product.top', tags: ['tag-blue', 'tag-denim'] })

    await store.removeTag('tag-blue')
    assert.deepEqual(store.getAsset('asset-1').tags, ['tag-denim'])
    assert.equal(store.stats().tags, 1)
  })
})

test('store: 同一维度重名标签被拒', async () => {
  await withStore(async (store) => {
    await store.addTag({ id: 'tag-a', name: '蓝色', dimension: 'color' })
    await assert.rejects(
      () => store.addTag({ id: 'tag-b', name: '蓝色', dimension: 'color' }),
      (error) => error.code === 'duplicate-tag',
    )
    // 不同维度可以同名
    await store.addTag({ id: 'tag-c', name: '蓝色', dimension: 'style' })
    assert.equal(store.listTags().length, 2)
  })
})

test('store: 索引损坏时报错，不覆盖原文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-corrupt-'))
  try {
    await writeFile(join(dir, 'index.json'), '{ 这不是 JSON', 'utf8')
    await assert.rejects(() => OutfitStore.open({ dir }), (error) => error.code === 'index-corrupt')
    assert.equal(await readFile(join(dir, 'index.json'), 'utf8'), '{ 这不是 JSON')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
