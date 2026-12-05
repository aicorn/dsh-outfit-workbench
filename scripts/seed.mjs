#!/usr/bin/env node
/**
 * 种子数据：12 条占位素材（带标签）+ 2 个假生成记录（一个成功、一个失败）。
 *
 *   node scripts/seed.mjs            灌种子（先清后灌，幂等）
 *   node scripts/seed.mjs --clean    清掉 data/index.json 与 data/assets/
 *   node scripts/seed.mjs --data <dir>  换一个数据目录（测试用）
 *
 * 种子只为让图库 / 任务中心有东西可显示，不参与真实出图；
 * 图片是 1×1 占位 PNG，别拿它去调真实 API（TASKS.md 前置准备里已写明）。
 */
import { mkdir, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openStore } from '../src/store/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')

/** 1×1 透明 PNG：占位原图（T1 不生成缩略图）。 */
export const PLACEHOLDER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

/** 种子时间：固定值，保证每次灌出来的索引可复现（不随运行时间漂移）。 */
export const SEED_TIME = '2026-12-05T10:00:00.000Z'

/** 种子标签：颜色 / 材质 / 季节 / 风格 / 场合 / 性别，受控维度里的常见值。 */
export function seedTags() {
  return [
    { id: 'tag-blue', name: '蓝色', dimension: 'color', color: '#3B6EA5' },
    { id: 'tag-black', name: '黑色', dimension: 'color', color: '#1C1C1E' },
    { id: 'tag-cream', name: '米白', dimension: 'color', color: '#EDE6D6' },
    { id: 'tag-camel', name: '驼色', dimension: 'color', color: '#C8A176' },
    { id: 'tag-grey', name: '灰色', dimension: 'color', color: '#8A8A8E' },
    { id: 'tag-white', name: '白色', dimension: 'color', color: '#FFFFFF' },
    { id: 'tag-denim', name: '牛仔', dimension: 'material', color: null },
    { id: 'tag-knit', name: '针织', dimension: 'material', color: null },
    { id: 'tag-wool', name: '羊毛', dimension: 'material', color: null },
    { id: 'tag-leather', name: '皮革', dimension: 'material', color: null },
    { id: 'tag-cotton', name: '纯棉', dimension: 'material', color: null },
    { id: 'tag-autumn', name: '秋季', dimension: 'season', color: null },
    { id: 'tag-street', name: '街头', dimension: 'style', color: null },
    { id: 'tag-casual', name: '休闲', dimension: 'style', color: null },
    { id: 'tag-office', name: '通勤', dimension: 'occasion', color: null },
    { id: 'tag-female', name: '女', dimension: 'gender', color: null },
  ]
}

/** 12 条占位素材：四类槽位各若干，每条 1–3 个标签。 */
export function seedAssets() {
  return [
    {
      id: 'asset-top-denim-shirt',
      slot: 'product.top',
      tags: ['tag-blue', 'tag-denim', 'tag-autumn'],
      width: 1000,
      height: 1000,
      meta: { brand: '示例', sku: 'TOP-001', season: 'autumn', fit: 'regular', material: 'denim' },
    },
    {
      id: 'asset-top-cream-knit',
      slot: 'product.top',
      tags: ['tag-cream', 'tag-knit', 'tag-casual'],
      width: 1000,
      height: 1000,
      meta: { brand: '示例', sku: 'TOP-002', season: 'autumn', fit: 'loose', material: 'knit' },
    },
    {
      id: 'asset-top-black-hoodie',
      slot: 'product.top',
      tags: ['tag-black', 'tag-street'],
      width: 1000,
      height: 1000,
      meta: { brand: '示例', sku: 'TOP-003', fit: 'oversize' },
    },
    {
      id: 'asset-bottom-blue-jeans',
      slot: 'product.bottom',
      tags: ['tag-blue', 'tag-denim', 'tag-autumn'],
      width: 1000,
      height: 1200,
      meta: { brand: '示例', sku: 'BOT-001', material: 'denim', fit: 'straight' },
    },
    {
      id: 'asset-bottom-black-slacks',
      slot: 'product.bottom',
      tags: ['tag-black', 'tag-wool', 'tag-office'],
      width: 1000,
      height: 1200,
      meta: { brand: '示例', sku: 'BOT-002', material: 'wool', fit: 'slim' },
    },
    {
      id: 'asset-outer-camel-coat',
      slot: 'product.outer',
      tags: ['tag-camel', 'tag-wool', 'tag-autumn'],
      width: 1000,
      height: 1300,
      meta: { brand: '示例', sku: 'OUT-001', material: 'wool', fit: 'long' },
    },
    {
      id: 'asset-hat-grey-beanie',
      slot: 'product.hat',
      tags: ['tag-grey', 'tag-knit'],
      width: 800,
      height: 800,
      meta: {},
    },
    {
      id: 'asset-socks-white-crew',
      slot: 'product.socks',
      tags: ['tag-white', 'tag-cotton'],
      width: 800,
      height: 800,
      meta: { material: 'cotton' },
    },
    {
      id: 'asset-shoes-black-boots',
      slot: 'product.shoes',
      tags: ['tag-black', 'tag-leather'],
      width: 900,
      height: 900,
      meta: { material: 'leather' },
    },
    {
      id: 'asset-face-model-01',
      slot: 'person.face',
      tags: ['tag-female'],
      width: 1024,
      height: 1024,
      meta: {},
    },
    {
      id: 'asset-pose-standing-01',
      slot: 'person.pose',
      tags: ['tag-casual'],
      width: 768,
      height: 1152,
      meta: {},
    },
    {
      id: 'asset-env-rainy-street',
      slot: 'scene.env',
      tags: ['tag-autumn', 'tag-street'],
      width: 1600,
      height: 900,
      meta: {},
    },
  ]
}

/** 两个假生成记录的配方快照。 */
export function seedRecipes() {
  return [
    {
      id: 'recipe-autumn-office',
      slots: {
        'product.top': 'asset-top-cream-knit',
        'product.bottom': 'asset-bottom-black-slacks',
        'product.outer': 'asset-outer-camel-coat',
        'person.face': 'asset-face-model-01',
        'person.pose': 'asset-pose-standing-01',
        'scene.env': 'asset-env-rainy-street',
      },
      styleHint: '秋季通勤，干净利落',
      aspect: '3:4',
      count: 2,
      stages: ['P1', 'P2', 'P3', 'P4'],
      providerId: 'mock',
      model: 'mock-image',
      promptVersion: 'v0',
    },
    {
      id: 'recipe-rainy-street',
      slots: {
        'product.top': 'asset-top-denim-shirt',
        'product.bottom': 'asset-bottom-blue-jeans',
        'person.face': 'asset-face-model-01',
        'person.pose': 'asset-pose-standing-01',
        'scene.env': 'asset-env-rainy-street',
      },
      styleHint: '雨夜街头，冷色调',
      aspect: '3:4',
      count: 2,
      stages: ['P1', 'P2', 'P3', 'P4'],
      providerId: 'mock',
      model: 'mock-image',
      promptVersion: 'v0',
    },
  ]
}

/**
 * 灌种子（先清后灌，幂等）。
 * @param {import('../src/store/store.js').OutfitStore} store
 * @returns {Promise<{ assets: number, runs: number, tags: number }>}
 */
export async function seedStore(store) {
  for (const tag of seedTags()) await store.addTag(tag)

  for (const asset of seedAssets()) {
    await store.addAsset({
      ...asset,
      files: { original: 'original.png' },
      source: 'seed',
      createdAt: SEED_TIME,
    })
    await store.putAssetFile(asset.id, 'original.png', PLACEHOLDER_PNG)
  }

  for (const recipe of seedRecipes()) await store.addRecipe({ ...recipe, createdAt: SEED_TIME })

  // ① 成功的那单：P1 命中缓存（调用 0 次），P2 重试一次后成功，P3 成功，P4 通过。
  await store.addRun({
    id: 'run-autumn-office',
    title: '秋季通勤 · 示范（成功）',
    recipeId: 'recipe-autumn-office',
    status: 'succeeded',
    stage: 'P4',
    createdAt: SEED_TIME,
    startedAt: '2026-12-05T10:01:00.000Z',
    endedAt: '2026-12-05T10:04:20.000Z',
    outputs: ['asset-top-cream-knit'],
    calls: 4,
    cacheHits: 1,
    costNote: '4 次调用 / 1 次命中缓存（示例数据）',
  })
  await store.addStageRun({
    id: 'stage-run-autumn-office-p1',
    runId: 'run-autumn-office',
    stage: 'P1',
    status: 'succeeded',
    inputAssetIds: ['asset-face-model-01', 'asset-pose-standing-01'],
    outputPath: 'assets/run-autumn-office/base.png',
    cacheHit: true,
    attempts: [{ providerId: 'mock', model: 'mock-image', startedAt: '2026-12-05T10:01:00.000Z', endedAt: '2026-12-05T10:01:00.000Z', error: null }],
    providerId: 'mock',
    model: 'mock-image',
    createdAt: '2026-12-05T10:01:00.000Z',
    endedAt: '2026-12-05T10:01:00.000Z',
  })
  await store.addStageRun({
    id: 'stage-run-autumn-office-p2',
    runId: 'run-autumn-office',
    stage: 'P2',
    status: 'succeeded',
    inputAssetIds: ['asset-top-cream-knit', 'asset-bottom-black-slacks', 'asset-outer-camel-coat'],
    outputPath: 'assets/run-autumn-office/outfit.png',
    attemptNo: 2,
    attempts: [
      { providerId: 'mock', model: 'mock-image', startedAt: '2026-12-05T10:01:30.000Z', endedAt: '2026-12-05T10:01:45.000Z', error: { kind: 'timeout', message: '上游 30s 无响应（示例）' } },
      { providerId: 'mock', model: 'mock-image', startedAt: '2026-12-05T10:02:00.000Z', endedAt: '2026-12-05T10:02:40.000Z', error: null },
    ],
    providerId: 'mock',
    model: 'mock-image',
    createdAt: '2026-12-05T10:01:30.000Z',
    endedAt: '2026-12-05T10:02:40.000Z',
  })
  await store.addStageRun({
    id: 'stage-run-autumn-office-p3',
    runId: 'run-autumn-office',
    stage: 'P3',
    status: 'succeeded',
    inputAssetIds: ['asset-env-rainy-street'],
    outputPath: 'assets/run-autumn-office/final.png',
    attempts: [{ providerId: 'mock', model: 'mock-image', startedAt: '2026-12-05T10:03:00.000Z', endedAt: '2026-12-05T10:03:30.000Z', error: null }],
    providerId: 'mock',
    model: 'mock-image',
    createdAt: '2026-12-05T10:03:00.000Z',
    endedAt: '2026-12-05T10:03:30.000Z',
  })
  await store.addStageRun({
    id: 'stage-run-autumn-office-p4',
    runId: 'run-autumn-office',
    stage: 'P4',
    status: 'succeeded',
    inputAssetIds: ['asset-face-model-01'],
    outputPath: null,
    attempts: [{ providerId: 'mock-review', model: 'mock-vision', startedAt: '2026-12-05T10:04:00.000Z', endedAt: '2026-12-05T10:04:20.000Z', error: null }],
    providerId: 'mock-review',
    model: 'mock-vision',
    createdAt: '2026-12-05T10:04:00.000Z',
    endedAt: '2026-12-05T10:04:20.000Z',
  })

  // ② 失败的那单：P1 过了，P2 因额度不足失败，任务停在 P2。
  await store.addRun({
    id: 'run-rainy-street',
    title: '雨夜街头 · 示范（失败）',
    recipeId: 'recipe-rainy-street',
    status: 'failed',
    stage: 'P2',
    createdAt: SEED_TIME,
    startedAt: '2026-12-05T11:00:00.000Z',
    endedAt: '2026-12-05T11:00:50.000Z',
    outputs: [],
    calls: 1,
    cacheHits: 0,
    costNote: '1 次调用（示例数据）',
    error: { kind: 'quota', message: '上游额度不足（示例数据，不是真实报错）' },
  })
  await store.addStageRun({
    id: 'stage-run-rainy-street-p1',
    runId: 'run-rainy-street',
    stage: 'P1',
    status: 'succeeded',
    inputAssetIds: ['asset-face-model-01', 'asset-pose-standing-01'],
    outputPath: 'assets/run-rainy-street/base.png',
    cacheHit: true,
    attempts: [{ providerId: 'mock', model: 'mock-image', startedAt: '2026-12-05T11:00:00.000Z', endedAt: '2026-12-05T11:00:00.000Z', error: null }],
    providerId: 'mock',
    model: 'mock-image',
    createdAt: '2026-12-05T11:00:00.000Z',
    endedAt: '2026-12-05T11:00:00.000Z',
  })
  await store.addStageRun({
    id: 'stage-run-rainy-street-p2',
    runId: 'run-rainy-street',
    stage: 'P2',
    status: 'failed',
    inputAssetIds: ['asset-top-denim-shirt', 'asset-bottom-blue-jeans'],
    outputPath: null,
    attempts: [{ providerId: 'mock', model: 'mock-image', startedAt: '2026-12-05T11:00:20.000Z', endedAt: '2026-12-05T11:00:50.000Z', error: { kind: 'quota', message: '上游额度不足（示例数据）' } }],
    providerId: 'mock',
    model: 'mock-image',
    createdAt: '2026-12-05T11:00:20.000Z',
    endedAt: '2026-12-05T11:00:50.000Z',
    error: { kind: 'quota', message: '上游额度不足（示例数据）' },
  })

  return {
    assets: store.listAssets().length,
    runs: store.listRuns().length,
    tags: store.listTags().length,
  }
}

/**
 * 清种子数据：删掉 `data/index.json` 与 `data/assets/`，别的东西不动。
 * @param {string} dataDir
 * @returns {Promise<{ indexPath: string, assetsDir: string }>}
 */
export async function cleanData(dataDir) {
  const indexPath = join(dataDir, 'index.json')
  const assetsDir = join(dataDir, 'assets')
  await rm(indexPath, { force: true })
  await rm(assetsDir, { recursive: true, force: true })
  return { indexPath, assetsDir }
}

/**
 * CLI 入口。
 * @param {string[]} argv
 * @returns {Promise<number>} 退出码
 */
export async function main(argv) {
  const args = argv.slice(2)
  const clean = args.includes('--clean')
  const dataFlag = args.indexOf('--data')
  const dataDir = dataFlag >= 0 && args[dataFlag + 1] !== undefined
    ? resolve(args[dataFlag + 1])
    : join(REPO_ROOT, 'data')

  if (clean) {
    await cleanData(dataDir)
    console.log(`cleaned: ${dataDir}`)
    return 0
  }

  try {
    await stat(dataDir)
  } catch {
    await mkdir(dataDir, { recursive: true })
  }
  await cleanData(dataDir) // 先清后灌，重复执行不会变成 24 条

  const store = await openStore({ dir: dataDir })
  const summary = await seedStore(store)
  console.log(`seeded: ${summary.assets} assets, ${summary.runs} runs, ${summary.tags} tags`)
  console.log(`data dir: ${dataDir}`)
  return 0
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  main(process.argv).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      console.error(error?.stack ?? String(error))
      process.exitCode = 1
    },
  )
}
