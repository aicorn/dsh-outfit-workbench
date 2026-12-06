import test from 'node:test'
import assert from 'node:assert/strict'
import {
  FAMILY_CAPABILITY_DEFAULTS,
  MOCK_CHANNEL_ID,
  createChannel,
  findModel,
  mockChannel,
  normalizeCapability,
  normalizeEndpoint,
  publicChannel,
  redactKey,
  updateChannelRecord,
} from '../src/domain/channel.js'

const NOW = '2026-12-06T10:00:00.000Z'

/** 一份最简渠道入参。 */
const sample = (overrides = {}) => ({
  name: '我的代理',
  endpoint: 'https://api.example.com/v1/',
  key: 'sk-abcdefghijklmnop',
  models: [{ id: 'gpt-image-2.6', family: 'openai-images' }],
  ...overrides,
})

test('渠道：合法入参被规范化（endpoint 去尾斜杠、模型带出族默认能力）', () => {
  const channel = createChannel(sample(), { id: 'channel-1', now: NOW })
  assert.equal(channel.endpoint, 'https://api.example.com/v1')
  assert.equal(channel.models.length, 1)
  assert.deepEqual(channel.models[0].capability, FAMILY_CAPABILITY_DEFAULTS['openai-images'])
  assert.equal(channel.createdAt, NOW)
  assert.equal(channel.isMock, false)
})

test('渠道：名字空 / endpoint 不是 URL / 没有模型 / 模型重名 → 都报 invalid-channel', () => {
  const cases = [
    sample({ name: '  ' }),
    sample({ endpoint: 'ftp://x.y' }),
    sample({ endpoint: '不是网址' }),
    sample({ models: [] }),
    sample({ models: [{ id: 'a', family: 'seedream' }, { id: 'a', family: 'seedream' }] }),
    sample({ models: [{ id: 'weird', family: '不存在的族' }] }),
    sample({ models: [{ id: 'mock-ok', family: 'mock' }] }),
  ]
  for (const input of cases) {
    assert.throws(() => createChannel(input, { id: 'channel-x', now: NOW }), (error) => error.code === 'invalid-channel')
  }
})

test('渠道：内置 mock 的 id 不许被新建覆盖', () => {
  assert.throws(() => createChannel(sample(), { id: MOCK_CHANNEL_ID, now: NOW }), (error) => error.code === 'invalid-channel')
})

test('密钥脱敏：只露头尾，短 key 整段打码；对外对象里没有 key 原文', () => {
  assert.equal(redactKey('sk-abcdefghijklmnop'), 'sk-****mnop')
  assert.equal(redactKey('abc'), '****')
  assert.equal(redactKey(''), '')
  const channel = createChannel(sample({ key: 'sk-supersecretkey1234' }), { id: 'channel-2', now: NOW })
  const shown = publicChannel(channel)
  assert.equal(shown.keyMasked, 'sk-****1234')
  assert.equal(shown.hasKey, true)
  assert.equal(shown.usable, true)
  assert.ok(!JSON.stringify(shown).includes('supersecretkey'), '对外对象不许带密钥原文')
  assert.equal('key' in shown, false)
})

test('渠道：没配密钥的渠道 usable=false（面板据此灰掉出图按钮）', () => {
  const channel = createChannel(sample({ key: '' }), { id: 'channel-3', now: NOW })
  const shown = publicChannel(channel)
  assert.equal(shown.hasKey, false)
  assert.equal(shown.usable, false)
  assert.equal(publicChannel(mockChannel()).usable, true, 'mock 不需要密钥也能用')
})

test('改渠道：不传 key 时密钥保持原值（面板回传脱敏值不会清空密钥）', () => {
  const channel = createChannel(sample(), { id: 'channel-4', now: NOW })
  const renamed = updateChannelRecord(channel, { name: '改个名' }, { now: '2026-12-06T11:00:00.000Z' })
  assert.equal(renamed.name, '改个名')
  assert.equal(renamed.key, 'sk-abcdefghijklmnop')
  assert.equal(renamed.createdAt, NOW)
  assert.equal(renamed.updatedAt, '2026-12-06T11:00:00.000Z')

  const rekeyed = updateChannelRecord(channel, { key: 'sk-newkey-9999' }, { now: NOW })
  assert.equal(rekeyed.key, 'sk-newkey-9999')
})

test('能力声明：缺省用族默认值、多图与 refMax 要对得上、越界报 invalid-channel', () => {
  assert.deepEqual(normalizeCapability(undefined, 'seedream'), FAMILY_CAPABILITY_DEFAULTS.seedream)
  const single = normalizeCapability({ multiRef: false, refMax: 1 }, 'openai-images')
  assert.equal(single.refMax, 1)
  const multi = normalizeCapability({ multiRef: true, refMax: 1 }, 'openai-images')
  assert.equal(multi.refMax, 2, '声明多图却只给 1 张，按 2 张算（否则自相矛盾）')
  assert.throws(() => normalizeCapability({ sizeStyle: 'cm' }, 'seedream'), (error) => error.code === 'invalid-channel')
  assert.throws(() => normalizeCapability({ refMax: 99 }, 'seedream'), (error) => error.code === 'invalid-channel')
  assert.throws(() => normalizeCapability({ text2img: false, refMax: 0 }, 'seedream'), (error) => error.code === 'invalid-channel')
})

test('内置 mock：三个模型覆盖三种能力档（全能力 / 单图 / 仅文生）', () => {
  const channel = mockChannel()
  assert.equal(channel.isMock, true)
  assert.deepEqual(channel.models.map((model) => model.id), ['mock-ok', 'mock-ref1', 'mock-text-only'])
  assert.equal(findModel(channel, 'mock-ok').capability.refMax, 5)
  assert.equal(findModel(channel, 'mock-ref1').capability.refMax, 1)
  assert.equal(findModel(channel, 'mock-text-only').capability.refMax, 0)
  assert.throws(() => findModel(channel, 'nope'), (error) => error.code === 'not-found')
})

test('endpoint 规范化：http(s) 只留 origin + pathname，去掉多余斜杠', () => {
  assert.equal(normalizeEndpoint('https://api.x.com/v1///'), 'https://api.x.com/v1')
  assert.equal(normalizeEndpoint('http://127.0.0.1:8080'), 'http://127.0.0.1:8080')
  assert.throws(() => normalizeEndpoint('mailto:a@b.c'), (error) => error.code === 'invalid-channel')
})
