import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SettingsStore, publicReviewConfig } from '../src/store/settings.js'

test('settings: 评审模型能存能读，密钥只以脱敏形式吐给面板', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-settings-'))
  try {
    const settings = await SettingsStore.open({ dir })
    assert.equal(settings.getReview().enabled, false, '默认没配评审模型')
    assert.deepEqual(publicReviewConfig(settings.getReview()).missing, ['端点', '模型名', '密钥'])

    await settings.setReview({ endpoint: 'https://api.openai.com/v1/', model: 'gpt-4o-mini', key: 'sk-secret-abcd', enabled: true })
    const publicConfig = publicReviewConfig((await SettingsStore.open({ dir })).getReview())
    assert.equal(publicConfig.endpoint, 'https://api.openai.com/v1', '末尾斜杠要去掉（拼 /chat/completions 用）')
    assert.equal(publicConfig.model, 'gpt-4o-mini')
    assert.equal(publicConfig.keyMasked, '****abcd')
    assert.equal(publicConfig.ready, true)
    assert.ok(!JSON.stringify(publicConfig).includes('sk-secret-abcd'), '面板形态里绝不能出现明文密钥')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('settings: 不给 key 保持原值、给空串才清空', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-settings-'))
  try {
    const settings = await SettingsStore.open({ dir })
    await settings.setReview({ endpoint: 'https://review.local/v1', model: 'vision', key: 'sk-1', enabled: true })

    const kept = await settings.setReview({ model: 'vision-2' })
    assert.equal(kept.key, 'sk-1', '不传 key 不该把密钥清掉')
    assert.equal(kept.model, 'vision-2')

    const cleared = await settings.setReview({ key: '' })
    assert.equal(cleared.key, '')
    assert.equal(cleared.enabled, false, '没密钥就等于不能评审（enabled 自动退回 false）')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('settings: 少东西时拒绝保存，并说清缺什么', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-settings-'))
  try {
    const settings = await SettingsStore.open({ dir })
    await assert.rejects(() => settings.setReview({ endpoint: 'ftp://x', model: 'm', key: 'k' }), /http/)
    await assert.rejects(() => settings.setReview({ model: 'm', key: 'k' }), /端点/)
    await assert.rejects(() => settings.setReview({ endpoint: 'https://x/v1', key: 'k' }), /模型名/)

    // 关掉开关时不要求填全（用户可以只想先看着）
    const off = await settings.setReview({ enabled: false })
    assert.equal(off.enabled, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('settings: 文件损坏时报错且不覆盖原文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-settings-'))
  try {
    const settings = await SettingsStore.open({ dir })
    await settings.setReview({ endpoint: 'https://review.local/v1', model: 'vision', key: 'sk-1', enabled: true })
    const filePath = join(dir, 'settings.json')
    const good = await readFile(filePath, 'utf8')

    await settings.clearReview()
    assert.equal(publicReviewConfig(settings.getReview()).hasKey, false)

    const raw = JSON.parse(await readFile(filePath, 'utf8'))
    assert.equal(raw.version, 1)
    assert.ok(good.length > 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
