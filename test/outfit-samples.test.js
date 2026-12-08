import test from 'node:test'
import assert from 'node:assert/strict'
import {
  GROUPS,
  POLICY_PROMPT,
  budgetVerdict,
  conclude,
  defaultEvidencePath,
  parseArgs,
  pickAssets,
  qaLine,
  renderTable,
  summarizeRun,
} from '../scripts/outfit-samples.mjs'

test('10 组样例与 PIPELINE §6 一一对应，编号不重不漏', () => {
  assert.equal(GROUPS.length, 10)
  assert.deepEqual(GROUPS.map((group) => group.id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  for (const group of GROUPS) {
    assert.equal(typeof group.title, 'string')
    assert.ok(group.title.length > 0)
    assert.ok(Number.isInteger(group.expectCalls))
  }
})

test('第 9 组只用文字触发审核，不带任何人像素材', () => {
  const policy = GROUPS.find((group) => group.id === 9)
  assert.deepEqual(policy.slots, [])
  assert.equal(policy.kind, 'policy')
  assert.match(POLICY_PROMPT, /nude/i)
})

test('第 5 组无环境图、第 7 组走 mock-ref1、第 10 组并发', () => {
  const noEnv = GROUPS.find((group) => group.id === 5)
  assert.equal(noEnv.slots.includes('scene.env'), false)
  assert.equal(GROUPS.find((group) => group.id === 7).mock, 'mock-ref1')
  assert.equal(GROUPS.find((group) => group.id === 10).kind, 'concurrent')
})

test('pickAssets 按槽位挑图，person.pose#1 取第二张', () => {
  const assets = [
    { id: 'face-1', slot: 'person.face', fileName: 'a.png' },
    { id: 'pose-1', slot: 'person.pose', fileName: 'p1.png' },
    { id: 'pose-2', slot: 'person.pose', fileName: 'p2.png' },
    { id: 'top-1', slot: 'product.top', fileName: 't.jpg' },
  ]
  const first = pickAssets(assets, ['person.face', 'person.pose', 'product.top'])
  assert.deepEqual(first.slots, { 'person.face': 'face-1', 'person.pose': 'pose-1', 'product.top': 'top-1' })
  assert.deepEqual(first.missing, [])

  const second = pickAssets(assets, ['person.face', 'person.pose#1'])
  assert.equal(second.slots['person.pose'], 'pose-2')

  const missing = pickAssets(assets, ['person.face', 'person.pose#2', 'product.shoes'])
  assert.equal(missing.missing.length, 2)
  assert.match(missing.missing[0], /person\.pose#2（只有 2 张）/)
  assert.equal(missing.missing[1], 'product.shoes')
})

test('summarizeRun 提炼调用 / 缓存 / 耗时 / 评审 / 失败原文', () => {
  const detail = {
    run: { id: 'run-1', status: 'succeeded', stage: 'P4' },
    summary: { calls: 3, cacheHits: 1, durationMs: 38000, outputs: 1 },
    steps: [
      { key: 'P1', kind: 'P1', status: 'succeeded', calls: 0, cacheHit: true, durationMs: 0, review: null, error: null },
      { key: 'P2:product.top', kind: 'P2', status: 'succeeded', calls: 1, cacheHit: false, durationMs: 9000, error: null },
      { key: 'P4', kind: 'P4', status: 'succeeded', calls: 0, durationMs: 20000, review: { available: true, faceMatch: 0.82, poseMatch: 0.75, garmentFidelity: [{ category: 'top', score: 0.88 }], artifacts: [], verdict: 'pass', note: '' } },
    ],
  }
  const summary = summarizeRun(detail)
  assert.equal(summary.runId, 'run-1')
  assert.equal(summary.calls, 3)
  assert.equal(summary.cacheHits, 1)
  assert.equal(summary.review.faceMatch, 0.82)
  assert.deepEqual(summary.failures, [])
  assert.equal(qaLine(summary), 'face 0.82 · pose 0.75 · top 0.88 → pass')
})

test('失败记录保留错误分类与原文', () => {
  const detail = {
    run: { id: 'run-2', status: 'failed', error: { message: '上游拒绝' } },
    summary: { calls: 1, cacheHits: 0, durationMs: 4000, outputs: 0 },
    steps: [{ key: 'P2:product.top', kind: 'P2', status: 'failed', calls: 1, durationMs: 4000, error: { kind: 'policy', message: 'content rejected by upstream' } }],
  }
  const summary = summarizeRun(detail)
  assert.equal(summary.failures[0], '[P2:product.top] policy: content rejected by upstream')
  assert.match(conclude({ summary }), /失败.*policy/)
})

test('记录表：skipped 组写明原因，失败组保留原文', () => {
  const ok = summarizeRun({
    run: { id: 'run-ok', status: 'succeeded' },
    summary: { calls: 3, cacheHits: 1, durationMs: 38000, outputs: 1 },
    steps: [{ key: 'P4', kind: 'P4', status: 'succeeded', review: { available: true, faceMatch: 0.8, poseMatch: 0.7, garmentFidelity: [], artifacts: [], verdict: 'pass', note: '' } }],
  })
  const failed = summarizeRun({
    run: { id: 'run-bad', status: 'failed' },
    summary: { calls: 2, cacheHits: 0, durationMs: 12000, outputs: 0 },
    steps: [{ key: 'P2:product.outer', kind: 'P2', status: 'failed', calls: 1, error: { kind: 'quota', message: '余额不足' } }],
  })
  const table = renderTable([
    { group: GROUPS[0], summary: ok },
    { group: GROUPS[3], skipped: '缺素材：product.shoes' },
    { group: GROUPS[2], summary: failed },
  ])
  assert.match(table, /\| 1 \| 01 单上装 \| `run-ok` \| 3 \| P1 命中 ×1 \| 38\.0s \|/)
  assert.match(table, /`skipped`：缺素材：product\.shoes/)
  assert.match(table, /\*\*失败\*\*：\[P2:product\.outer\] quota: 余额不足/)
  assert.match(table, /合计：3 组 \/ 生图调用 5 次/)
})

test('预算判断：剩余不足就不开跑', () => {
  assert.deepEqual(budgetVerdict(10, 25, 3), { remaining: 15, ok: true, enough: true })
  assert.equal(budgetVerdict(24, 25, 3).ok, true)
  assert.equal(budgetVerdict(24, 25, 3).enough, false)
  assert.equal(budgetVerdict(25, 25, 1).ok, false)
})

test('命令行参数：--run / --smoke / --only / --keep', () => {
  assert.equal(parseArgs(['--run']).mode, 'run')
  assert.equal(parseArgs(['--smoke']).mode, 'smoke')
  assert.equal(parseArgs(['--report']).mode, 'report')
  assert.deepEqual(parseArgs(['--run', '--only', '1,3,5']).only, [1, 3, 5])
  assert.equal(parseArgs(['--run', '--keep', '18']).keep, 18)
  assert.throws(() => parseArgs(['--keep', '0']), /--keep 必须是正数/)
  assert.throws(() => parseArgs(['--nope']), /不认识的参数/)
})

test('证据文件默认落在数据目录，不进仓库', () => {
  const saved = process.env.OUTFIT_DATA_DIR
  try {
    process.env.OUTFIT_DATA_DIR = 'C:/tmp/outfit-test'
    assert.equal(defaultEvidencePath().replace(/\\/g, '/'), 'C:/tmp/outfit-test/samples/t6-samples.json')
  } finally {
    if (saved === undefined) delete process.env.OUTFIT_DATA_DIR
    else process.env.OUTFIT_DATA_DIR = saved
  }
})
