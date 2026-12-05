import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openStore } from '../src/store/index.js'
import { cleanData, seedStore } from '../scripts/seed.mjs'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** @param {string} dir */
async function readIndex(dir) {
  return JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'))
}

async function withSeeded(run) {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-seed-'))
  try {
    await cleanData(dir)
    const store = await openStore({ dir })
    const summary = await seedStore(store)
    return await run({ store, dir, summary })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('seed: 灌完是 12 条素材 / 2 个生成记录 / 16 个标签', async () => {
  await withSeeded(async ({ store, summary }) => {
    assert.equal(summary.assets, 12)
    assert.equal(summary.runs, 2)
    assert.equal(summary.tags, 16)

    assert.equal(store.listAssets().length, 12)
    const bySlot = store.stats().assetsBySlot
    assert.equal(bySlot['product.top'], 3)
    assert.equal(bySlot['product.bottom'], 2)
    assert.equal(bySlot['person.face'], 1)
    assert.equal(bySlot['person.pose'], 1)
    assert.equal(bySlot['scene.env'], 1)
  })
})

test('seed: 两个假任务一成一败，失败那单停在 P2', async () => {
  await withSeeded(async ({ store }) => {
    const runs = store.listRuns()
    assert.equal(runs.length, 2)

    const succeeded = runs.find((run) => run.status === 'succeeded')
    const failed = runs.find((run) => run.status === 'failed')
    assert.ok(succeeded, '必须有一个成功任务')
    assert.ok(failed, '必须有一个失败任务')
    assert.equal(failed.stage, 'P2')
    assert.equal(failed.error.kind, 'quota')

    const succeededStages = store.listStageRuns(succeeded.id)
    assert.deepEqual(succeededStages.map((stageRun) => stageRun.stage), ['P1', 'P2', 'P3', 'P4'])
    assert.equal(succeededStages[0].cacheHit, true, 'P1 命中缓存')
    assert.equal(succeededStages[1].attempts.length, 2, 'P2 重试过一次')

    const failedStages = store.listStageRuns(failed.id)
    assert.deepEqual(failedStages.map((stageRun) => stageRun.stage), ['P1', 'P2'])
    assert.equal(failedStages[1].status, 'failed')
  })
})

test('seed: 标签计数与素材引用一致', async () => {
  await withSeeded(async ({ dir }) => {
    const index = await readIndex(dir)
    const expected = new Map()
    for (const asset of Object.values(index.assets)) {
      for (const tagId of asset.tags) expected.set(tagId, (expected.get(tagId) ?? 0) + 1)
    }
    for (const tag of Object.values(index.tags)) {
      assert.equal(tag.count, expected.get(tag.id) ?? 0, `标签 ${tag.name} 的使用数不对`)
    }
    assert.equal(index.tags['tag-blue'].count, 2)
    assert.equal(index.tags['tag-autumn'].count, 4)
    assert.equal(index.tags['tag-female'].count, 1)
  })
})

test('seed: 每条素材都有占位原图文件', async () => {
  await withSeeded(async ({ store, dir }) => {
    for (const asset of store.listAssets()) {
      const file = join(dir, 'assets', asset.id, 'original.png')
      const info = await stat(file)
      assert.ok(info.size > 0, `${asset.id} 的占位图是空的`)
    }
  })
})

test('seed: 重复灌不会翻倍，--clean 清得干净', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-seed-twice-'))
  try {
    await cleanData(dir)
    let store = await openStore({ dir })
    await seedStore(store)
    await cleanData(dir)
    store = await openStore({ dir })
    const summary = await seedStore(store)
    assert.equal(summary.assets, 12)

    await cleanData(dir)
    await assert.rejects(() => stat(join(dir, 'index.json')), (error) => error.code === 'ENOENT')
    await assert.rejects(() => stat(join(dir, 'assets')), (error) => error.code === 'ENOENT')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('seed CLI: node scripts/seed.mjs 与 --clean 都能跑', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-seed-cli-'))
  try {
    const seeded = await execFileAsync(process.execPath, ['scripts/seed.mjs', '--data', dir], { cwd: REPO_ROOT })
    assert.match(seeded.stdout, /seeded: 12 assets, 2 runs, 16 tags/)

    const index = await readIndex(dir)
    assert.equal(Object.keys(index.assets).length, 12)
    assert.equal(Object.keys(index.runs).length, 2)

    const cleaned = await execFileAsync(process.execPath, ['scripts/seed.mjs', '--clean', '--data', dir], {
      cwd: REPO_ROOT,
    })
    assert.match(cleaned.stdout, /cleaned:/)
    await assert.rejects(() => stat(join(dir, 'index.json')), (error) => error.code === 'ENOENT')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
