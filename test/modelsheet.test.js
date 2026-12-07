import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ModelSheetCache, modelsheetKey } from '../src/pipeline/modelsheet.js'
import { loadPromptSet, parsePromptTemplate, promptVersionOf, renderTemplate, stagePromptVersion } from '../src/pipeline/prompts.js'

const PROMPTS_DIR = fileURLToPath(new URL('../prompts', import.meta.url))

test('modelsheet: 键由五项决定，任何一项变了就是另一张底图', () => {
  const base = { faceId: 'f1', poseId: 'p1', aspect: '3:4', model: 'seedream-5', promptVersion: 'p1-v1' }
  const key = modelsheetKey(base)
  assert.match(key, /^[0-9a-f]{16}$/)
  assert.equal(modelsheetKey({ ...base }), key, '同样的输入必须给出同样的键')

  assert.notEqual(modelsheetKey({ ...base, faceId: 'f2' }), key, '换脸图 → 不能命中')
  assert.notEqual(modelsheetKey({ ...base, poseId: 'p2' }), key, '换姿势 → 不能命中')
  assert.notEqual(modelsheetKey({ ...base, aspect: '1:1' }), key, '改比例 → 不能命中')
  assert.notEqual(modelsheetKey({ ...base, model: 'another' }), key, '换模型 → 不能命中')
  assert.notEqual(modelsheetKey({ ...base, promptVersion: 'p1-v2' }), key, '模板版本变了 → 缓存必须失效')

  assert.throws(() => modelsheetKey({ ...base, faceId: '' }), /不能为空/)
})

test('modelsheet: 缓存落盘、重开后还在（面板重启不重新花钱）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-modelsheet-'))
  try {
    const cache = await ModelSheetCache.open({ dir })
    assert.deepEqual(cache.all(), [])
    await cache.put({
      key: 'abcdef0123456789',
      file: 'modelsheets/abcdef0123456789.png',
      faceId: 'f1',
      poseId: 'p1',
      aspect: '3:4',
      model: 'seedream-5',
      promptVersion: 'p1-v1',
      runId: 'run-1',
      createdAt: '2026-12-07T00:00:00.000Z',
    })

    const reopened = await ModelSheetCache.open({ dir })
    const hit = reopened.get('abcdef0123456789')
    assert.equal(hit.file, 'modelsheets/abcdef0123456789.png')
    assert.equal(hit.faceId, 'f1')
    assert.equal(reopened.all().length, 1)
    assert.equal(reopened.absolutePath(hit), join(dir, 'modelsheets', 'abcdef0123456789.png'))

    const raw = JSON.parse(await readFile(join(dir, 'modelsheets.json'), 'utf8'))
    assert.equal(raw.version, 1, '缓存索引也要带版本号')
    assert.equal(reopened.get('not-there'), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('prompts: 模板带版本号，缺元信息就报错（不猜）', () => {
  const parsed = parsePromptTemplate('model: P1\nversion: p1-v9\n---\nhello {{aspect}}\n')
  assert.equal(parsed.model, 'P1')
  assert.equal(parsed.version, 'p1-v9')
  assert.equal(parsed.body, 'hello {{aspect}}')
  assert.equal(renderTemplate(parsed.body, { aspect: '3:4' }), 'hello 3:4')
  assert.equal(renderTemplate(parsed.body, {}), 'hello {{aspect}}', '没给值的占位符原样留着')

  assert.throws(() => parsePromptTemplate('version: p1-v1\nmodel: P1\nbody without separator'), /头部不是|没有元信息分隔行/)
  assert.throws(() => parsePromptTemplate('model: P1\n---\nbody'), /缺少 version/)
  assert.throws(() => parsePromptTemplate('version: p1-v1\n---\n   '), /正文是空的/)
  assert.throws(() => parsePromptTemplate('这不是 key value\n---\nbody'), /头部不是/)
})

test('prompts: prompts/ 下四个模板都在，版本串进配方快照', async () => {
  const set = await loadPromptSet(PROMPTS_DIR)
  for (const stage of ['P1', 'P2', 'P3', 'P4']) {
    assert.equal(typeof set[stage].version, 'string')
    assert.ok(set[stage].body.length > 20, `${stage} 模板正文不该是空的`)
  }
  assert.equal(stagePromptVersion(set, 'P1'), 'p1-v1')
  const combined = promptVersionOf(set)
  assert.match(combined, /^p1-v1\+p2-v1\+p3-v1\+p4-v1$/)
})
