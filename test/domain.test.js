import test from 'node:test'
import assert from 'node:assert/strict'
import {
  OutfitError,
  SLOTS,
  createAsset,
  createRecipe,
  createRun,
  createStageRun,
  createTag,
  assertSlot,
  assertRunTransition,
  canTransitionRun,
  inspectSlotSet,
  transitionRun,
  transitionStageRun,
} from '../src/domain/index.js'

/** @returns {any} */
function errorOf(fn) {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('预期抛错，但没有抛')
}

test('slots: 全部合法槽位都能通过校验', () => {
  for (const slot of SLOTS) assert.equal(assertSlot(slot), slot)
})

test('slots: invalid slot is rejected', () => {
  const error = errorOf(() => assertSlot('product.pants'))
  assert.ok(error instanceof OutfitError)
  assert.equal(error.code, 'invalid-slot')

  const assetError = errorOf(() =>
    createAsset({ id: 'a1', slot: 'product.pants', tags: [], files: {} }),
  )
  assert.equal(assetError.code, 'invalid-slot')
})

test('slots: 缺脸或姿势、或一件上装下装都没有时，不能开工', () => {
  const missingFace = inspectSlotSet(['product.top', 'person.pose'])
  assert.equal(missingFace.ok, false)
  assert.deepEqual(missingFace.missing, ['person.face'])

  const noGarment = inspectSlotSet(['person.face', 'person.pose'])
  assert.equal(noGarment.ok, false)
  assert.equal(noGarment.hasGarment, false)

  const ok = inspectSlotSet(['product.bottom', 'person.face', 'person.pose'])
  assert.equal(ok.ok, true)
})

test('asset: 宽高自动算比例，标签去重，默认不归档', () => {
  const asset = createAsset({
    id: 'asset-1',
    slot: 'product.top',
    tags: ['tag-a', 'tag-a', 'tag-b'],
    width: 1000,
    height: 1500,
  })
  assert.equal(asset.aspect, '2:3')
  assert.deepEqual(asset.tags, ['tag-a', 'tag-b'])
  assert.equal(asset.archived, false)
  assert.equal(asset.source, 'upload')
})

test('asset: 非法来源 / 不认识的文件档位被拒', () => {
  assert.equal(errorOf(() => createAsset({ id: 'a', slot: 'output', source: 'cloud' })).code, 'invalid-asset')
  assert.equal(
    errorOf(() => createAsset({ id: 'a', slot: 'output', files: { huge: 'x.png' } })).code,
    'invalid-asset',
  )
})

test('tag: 维度只接受受控枚举', () => {
  assert.equal(createTag({ id: 't1', name: '蓝色', dimension: 'color' }).dimension, 'color')
  assert.equal(errorOf(() => createTag({ id: 't2', name: 'x', dimension: 'mood' })).code, 'invalid-tag')
})

test('recipe: 缺少正脸时拒绝建配方', () => {
  const error = errorOf(() =>
    createRecipe({
      id: 'r1',
      slots: { 'product.top': 'asset-1', 'person.pose': 'asset-2' },
    }),
  )
  assert.equal(error.code, 'invalid-recipe')
})

test('recipe: 槽位不合法时拒绝建配方', () => {
  const error = errorOf(() =>
    createRecipe({
      id: 'r2',
      slots: { 'product.pants': 'asset-1', 'person.face': 'asset-9', 'person.pose': 'asset-2' },
    }),
  )
  assert.equal(error.code, 'invalid-slot')
})

test('run: 合法路径 draft → queued → running(P1) → running(P2) → succeeded', () => {
  let run = createRun({ id: 'run-1', recipeId: 'recipe-1' })
  assert.equal(run.status, 'draft')

  run = transitionRun(run, 'queued')
  run = transitionRun(run, 'running', { stage: 'P1', at: '2026-12-05T10:00:00.000Z' })
  assert.equal(run.stage, 'P1')
  assert.equal(run.startedAt, '2026-12-05T10:00:00.000Z')

  run = transitionRun(run, 'running', { stage: 'P2' })
  assert.equal(run.stage, 'P2')

  run = transitionRun(run, 'succeeded', { at: '2026-12-05T10:02:00.000Z' })
  assert.equal(run.status, 'succeeded')
  assert.equal(run.endedAt, '2026-12-05T10:02:00.000Z')
})

test('run: illegal status transition is rejected', () => {
  const succeeded = createRun({ id: 'run-2', recipeId: 'recipe-1', status: 'succeeded' })
  // 成功之后可以「重跑某一段」（T4 的详情页操作），但只能回到 running；
  // 不能直接从成功改成失败 / 取消，也不能跳过执行再算一次成功。
  assert.equal(assertRunTransition('succeeded', 'running'), true)
  assert.equal(errorOf(() => assertRunTransition('succeeded', 'failed')).code, 'illegal-transition')
  assert.equal(errorOf(() => assertRunTransition('succeeded', 'canceled')).code, 'illegal-transition')

  // 直接跳级也不许
  assert.equal(errorOf(() => assertRunTransition('draft', 'succeeded')).code, 'illegal-transition')
  assert.equal(errorOf(() => assertRunTransition('queued', 'succeeded')).code, 'illegal-transition')
  assert.equal(errorOf(() => assertRunTransition('canceled', 'queued')).code, 'illegal-transition')

  // 失败可以重跑该段，但不能直接算成功
  assert.equal(canTransitionRun('failed', 'running'), true)
  assert.equal(canTransitionRun('failed', 'succeeded'), false)

  // 抛错后原对象不动
  assert.equal(succeeded.status, 'succeeded')
})

test('run: 进入 running 必须指明段', () => {
  const run = createRun({ id: 'run-3', recipeId: 'recipe-1', status: 'queued' })
  assert.equal(errorOf(() => transitionRun(run, 'running')).code, 'invalid-stage')
})

test('stageRun: 段非法被拒，段状态机也有守门', () => {
  assert.equal(errorOf(() => createStageRun({ id: 's1', runId: 'run-1', stage: 'P5' })).code, 'invalid-stage')

  const stageRun = createStageRun({ id: 's2', runId: 'run-1', stage: 'P2' })
  assert.equal(stageRun.status, 'pending')
  const running = transitionStageRun(stageRun, 'running')
  const succeeded = transitionStageRun(running, 'succeeded', { outputPath: 'assets/x/outfit.png' })
  assert.equal(succeeded.status, 'succeeded')
  assert.equal(succeeded.outputPath, 'assets/x/outfit.png')
  assert.equal(errorOf(() => transitionStageRun(succeeded, 'running')).code, 'illegal-transition')
})
