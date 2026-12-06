/**
 * 渠道（Channel）领域模型：一个 API 端点 + 一个密钥 + 一份模型目录。
 *
 * 与 T1/T2 的领域文件一样零副作用：只做校验与规范化，不读盘、不写盘、不取时钟。
 *
 * 三条硬规矩（架构 §7）：
 * 1. 密钥**只**存在本机（`channels.json`，0600），对外永远只给脱敏值；
 * 2. 能力声明（`text2img / multiRef / refMax / mask / sizeStyle / maxCount`）是「能不能这么用」的唯一依据，
 *    流水线不允许自己猜；
 * 3. 模型目录以手填为准：协议族决定默认能力，逐模型可覆盖（同一平台上不同模型能力常常不一样）。
 */
import { assertOutfit } from './errors.js'

/** 支持的协议族（键 = 适配器注册表里的键）。 */
export const PROVIDER_FAMILIES = Object.freeze(['mock', 'openai-images', 'seedream', 'nanobanana', 'openai-compatible'])

/** 协议族的中文名（面板与文档共用，避免两处各写一套）。 */
export const FAMILY_LABELS = Object.freeze({
  mock: '内置 mock（不联网）',
  'openai-images': 'OpenAI Images（/images/edits）',
  seedream: 'Seedream（JSON image 数组）',
  nanobanana: 'nanobanana（aspect_ratio / image_size）',
  'openai-compatible': '其他 OpenAI 兼容（尽力适配）',
})

/** 尺寸风格：协议族怎么表达「多大一张图」。 */
export const SIZE_STYLES = Object.freeze(['ratio', 'wh_px', 'tier'])

/** 面板可选的尺寸档（每个风格各一份，适配器负责翻译）。 */
export const SIZE_OPTIONS = Object.freeze({
  ratio: Object.freeze(['1:1', '3:4', '4:3', '9:16', '16:9']),
  wh_px: Object.freeze(['1024x1024', '1440x1920', '1920x1440', '1080x1920', '1920x1080']),
  tier: Object.freeze(['1024x1024', '1024x1536', '1536x1024']),
})

/**
 * 每个协议族的默认能力（模型目录里没写能力时用它）。
 * 数字来自架构 §7.2 的实测经验；真实上限由「本机实测能力表」回填修正。
 */
export const FAMILY_CAPABILITY_DEFAULTS = Object.freeze({
  mock: Object.freeze({ text2img: true, multiRef: true, refMax: 5, mask: true, sizeStyle: 'tier', maxCount: 4 }),
  'openai-images': Object.freeze({ text2img: true, multiRef: true, refMax: 5, mask: true, sizeStyle: 'tier', maxCount: 4 }),
  seedream: Object.freeze({ text2img: true, multiRef: true, refMax: 4, mask: false, sizeStyle: 'wh_px', maxCount: 4 }),
  nanobanana: Object.freeze({ text2img: true, multiRef: true, refMax: 5, mask: false, sizeStyle: 'ratio', maxCount: 4 }),
  'openai-compatible': Object.freeze({ text2img: true, multiRef: false, refMax: 1, mask: false, sizeStyle: 'tier', maxCount: 1 }),
})

/** 内置 mock 渠道 id（不可删、不用配密钥）。 */
export const MOCK_CHANNEL_ID = 'channel-mock'

/** 内置 mock 渠道的模型目录：三种能力档，验收各用得上。 */
export const MOCK_MODELS = Object.freeze([
  Object.freeze({ id: 'mock-ok', label: 'mock 全能力', family: 'mock', capability: FAMILY_CAPABILITY_DEFAULTS.mock }),
  Object.freeze({
    id: 'mock-ref1',
    label: 'mock 单图参考',
    family: 'mock',
    capability: Object.freeze({ text2img: true, multiRef: false, refMax: 1, mask: false, sizeStyle: 'tier', maxCount: 1 }),
  }),
  Object.freeze({
    id: 'mock-text-only',
    label: 'mock 仅文生图',
    family: 'mock',
    capability: Object.freeze({ text2img: true, multiRef: false, refMax: 0, mask: false, sizeStyle: 'tier', maxCount: 1 }),
  }),
])

/** 渠道名上限（面板输入框与接口共用）。 */
const NAME_MAX = 60
/** endpoint 上限。 */
const ENDPOINT_MAX = 500
/** 密钥上限（够长，但不允许粘一整篇文档进来）。 */
const KEY_MAX = 400
/** 每个渠道最多几个模型。 */
const MODELS_MAX = 40

/**
 * 规范化 endpoint：只接受 http(s)，去掉末尾斜杠。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeEndpoint(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  assertOutfit(text !== '', 'invalid-channel', 'endpoint 不能为空，例如 https://api.openai.com/v1', { field: 'endpoint' })
  assertOutfit(text.length <= ENDPOINT_MAX, 'invalid-channel', `endpoint 超过 ${ENDPOINT_MAX} 字上限`, { field: 'endpoint' })
  let url
  try {
    url = new URL(text)
  } catch {
    assertOutfit(false, 'invalid-channel', `endpoint 不是合法 URL：${text}`, { field: 'endpoint' })
  }
  assertOutfit(
    url.protocol === 'https:' || url.protocol === 'http:',
    'invalid-channel',
    `endpoint 只支持 http/https，收到 ${url.protocol}`,
    { field: 'endpoint' },
  )
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
}

/**
 * 密钥脱敏：`sk-1234abcd` → `sk-****abcd`；太短就整体打码，绝不回显原文。
 * @param {string|null|undefined} key
 * @returns {string}
 */
export function redactKey(key) {
  const text = typeof key === 'string' ? key.trim() : ''
  if (text === '') return ''
  if (text.length <= 8) return '****'
  const head = text.startsWith('sk-') || text.startsWith('ak-') ? text.slice(0, 3) : text.slice(0, 2)
  return `${head}****${text.slice(-4)}`
}

/**
 * 校验并规范化能力声明。
 * @param {Record<string, unknown>|undefined} input 缺省字段用族默认值补齐
 * @param {string} family
 * @returns {{ text2img: boolean, multiRef: boolean, refMax: number, mask: boolean, sizeStyle: string, maxCount: number }}
 */
export function normalizeCapability(input, family) {
  const defaults = FAMILY_CAPABILITY_DEFAULTS[family] ?? FAMILY_CAPABILITY_DEFAULTS['openai-compatible']
  const raw = input ?? {}
  const text2img = raw.text2img === undefined ? defaults.text2img : raw.text2img === true
  const multiRef = raw.multiRef === undefined ? defaults.multiRef : raw.multiRef === true
  const mask = raw.mask === undefined ? defaults.mask : raw.mask === true
  const sizeStyle = raw.sizeStyle === undefined ? defaults.sizeStyle : String(raw.sizeStyle)
  assertOutfit(SIZE_STYLES.includes(sizeStyle), 'invalid-channel', `sizeStyle 只接受 ${SIZE_STYLES.join(' / ')}`, { sizeStyle })

  const refMaxRaw = raw.refMax === undefined ? defaults.refMax : Number(raw.refMax)
  assertOutfit(Number.isInteger(refMaxRaw) && refMaxRaw >= 0 && refMaxRaw <= 12, 'invalid-channel', 'refMax 必须是 0–12 的整数', {
    refMax: raw.refMax,
  })
  const maxCountRaw = raw.maxCount === undefined ? defaults.maxCount : Number(raw.maxCount)
  assertOutfit(Number.isInteger(maxCountRaw) && maxCountRaw >= 1 && maxCountRaw <= 9, 'invalid-channel', 'maxCount 必须是 1–9 的整数', {
    maxCount: raw.maxCount,
  })
  // 只有文生图的模型当然不能多图；多图能力又要求 refMax ≥ 2，两者要对得上。
  assertOutfit(
    text2img || refMaxRaw >= 1,
    'invalid-channel',
    '既不能文生图、又不能吃参考图的模型没有意义（text2img=false 时 refMax 至少 1）',
  )
  const refMax = multiRef ? Math.max(2, refMaxRaw) : refMaxRaw
  return { text2img, multiRef, refMax, mask, sizeStyle, maxCount: maxCountRaw }
}

/**
 * 规范化一个模型条目。
 * @param {Record<string, unknown>} input
 * @param {number} index
 * @returns {{ id: string, label: string, family: string, capability: any }}
 */
export function normalizeModel(input, index = 0) {
  const id = typeof input?.id === 'string' ? input.id.trim() : ''
  assertOutfit(id !== '', 'invalid-channel', `第 ${index + 1} 个模型缺少模型名（例如 gpt-image-2.6）`, { index })
  assertOutfit(id.length <= 120, 'invalid-channel', `模型名超过 120 字上限：${id.slice(0, 20)}…`, { index })
  const family = typeof input?.family === 'string' && input.family.trim() !== '' ? input.family.trim() : 'openai-compatible'
  assertOutfit(PROVIDER_FAMILIES.includes(family), 'invalid-channel', `不认识的协议族：${family}`, { family, families: PROVIDER_FAMILIES })
  const label = typeof input?.label === 'string' && input.label.trim() !== '' ? input.label.trim().slice(0, 60) : id
  return { id, label, family, capability: normalizeCapability(input?.capability, family) }
}

/**
 * 创建一个渠道记录（id 由调用方给，便于测试确定性；时间为 ISO 字符串）。
 * @param {Record<string, unknown>} input
 * @param {{ id: string, now: string }} meta
 * @returns {{ id: string, name: string, endpoint: string, key: string, models: any[], isMock: boolean, createdAt: string, updatedAt: string, enabled: boolean }}
 */
export function createChannel(input, meta) {
  assertOutfit(typeof meta?.id === 'string' && meta.id !== '', 'invalid-channel', '渠道 id 不能为空')
  assertOutfit(typeof meta?.now === 'string' && meta.now !== '', 'invalid-channel', '渠道时间戳不能为空')
  const name = typeof input?.name === 'string' ? input.name.trim() : ''
  assertOutfit(name !== '', 'invalid-channel', '渠道名不能为空，例如「我的 OpenAI 代理」', { field: 'name' })
  assertOutfit(name.length <= NAME_MAX, 'invalid-channel', `渠道名超过 ${NAME_MAX} 字上限`, { field: 'name' })
  assertOutfit(meta.id !== MOCK_CHANNEL_ID, 'invalid-channel', `内置 mock 渠道是只读的，不能新建/覆盖：${MOCK_CHANNEL_ID}`)

  const endpoint = normalizeEndpoint(input?.endpoint)
  const key = typeof input?.key === 'string' ? input.key.trim() : ''
  assertOutfit(key.length <= KEY_MAX, 'invalid-channel', `密钥超过 ${KEY_MAX} 字上限`, { field: 'key' })

  const rawModels = Array.isArray(input?.models) ? input.models : []
  assertOutfit(rawModels.length > 0, 'invalid-channel', '一个渠道至少要有 1 个模型，否则出图时无从选起', { field: 'models' })
  assertOutfit(rawModels.length <= MODELS_MAX, 'invalid-channel', `一个渠道最多 ${MODELS_MAX} 个模型`, { field: 'models' })
  const models = rawModels.map((model, index) => normalizeModel(model, index))
  const seen = new Set()
  for (const model of models) {
    assertOutfit(!seen.has(model.id), 'invalid-channel', `模型名重复：${model.id}`, { model: model.id })
    seen.add(model.id)
  }
  for (const model of models) {
    assertOutfit(model.family !== 'mock', 'invalid-channel', '「mock」协议族只属于内置 mock 渠道，不能配到自己的渠道上', { family: 'mock' })
  }

  return {
    id: meta.id,
    name,
    endpoint,
    key,
    models,
    isMock: false,
    enabled: input?.enabled === false ? false : true,
    createdAt: meta.now,
    updatedAt: meta.now,
  }
}

/**
 * 改一个渠道记录（`key` 不传就保持原值——面板显示的是脱敏值，回传不会把密钥清空）。
 * @param {any} current
 * @param {Record<string, unknown>} patch
 * @param {{ now: string }} meta
 * @returns {any}
 */
export function updateChannelRecord(current, patch, meta) {
  assertOutfit(current !== undefined && current !== null, 'not-found', '渠道不存在')
  assertOutfit(typeof meta?.now === 'string' && meta.now !== '', 'invalid-channel', '渠道时间戳不能为空')
  const merged = {
    name: patch?.name === undefined ? current.name : patch.name,
    endpoint: patch?.endpoint === undefined ? current.endpoint : patch.endpoint,
    key: patch?.key === undefined ? current.key : patch.key,
    models: patch?.models === undefined ? current.models : patch.models,
    enabled: patch?.enabled === undefined ? current.enabled : patch.enabled,
  }
  const next = createChannel(merged, { id: current.id, now: meta.now })
  // 创建时间不动；id 由 createChannel 带回原值。
  return { ...next, createdAt: current.createdAt, updatedAt: meta.now }
}

/**
 * 能力声明 → 一句人话（面板卡片与任务详情共用，避免两处各写一套）。
 * @param {any} capability
 * @returns {string}
 */
export function describeCapability(capability) {
  if (capability === null || capability === undefined) return '能力未知'
  const bits = [capability.text2img === true ? '文生图' : '仅图生图']
  if (capability.refMax > 0) bits.push(`参考图 ≤${capability.refMax}`)
  else bits.push('不吃参考图')
  if (capability.multiRef === true) bits.push('多图')
  if (capability.mask === true) bits.push('mask')
  bits.push(`一次 ≤${capability.maxCount} 张`)
  const styleLabel = { ratio: '比例', wh_px: '像素', tier: '档位' }[capability.sizeStyle] ?? capability.sizeStyle
  bits.push(`尺寸：${styleLabel}`)
  return bits.join(' · ')
}

/**
 * 对外可见的渠道（密钥脱敏 + 明确告诉面板「配没配密钥」）。
 * @param {any} channel
 * @returns {any}
 */
export function publicChannel(channel) {
  const models = (channel.models ?? []).map((model) => ({
    ...model,
    capability: { ...model.capability },
    capabilityNote: describeCapability(model.capability),
  }))
  const hasKey = typeof channel.key === 'string' && channel.key.trim() !== ''
  return {
    id: channel.id,
    name: channel.name,
    endpoint: channel.endpoint,
    keyMasked: redactKey(channel.key),
    hasKey,
    models,
    isMock: channel.isMock === true,
    enabled: channel.enabled !== false,
    createdAt: channel.createdAt,
    updatedAt: channel.updatedAt,
    usable: channel.isMock === true || (hasKey && channel.enabled !== false),
  }
}

/**
 * 在渠道里按模型名找模型（找不到就抛 `not-found`，调用方不用再判空）。
 * @param {any} channel
 * @param {string} modelId
 * @returns {any}
 */
export function findModel(channel, modelId) {
  const models = channel?.models ?? []
  const model = models.find((item) => item.id === modelId)
  assertOutfit(
    model !== undefined,
    'not-found',
    `渠道「${channel?.name ?? channel?.id ?? '?'}」里没有模型 ${modelId}`,
    { modelId, channelId: channel?.id },
  )
  return model
}

/**
 * 内置 mock 渠道（不在 channels.json 里，永远可用、不能删改）。
 * @param {{ now?: string }} [options]
 * @returns {any}
 */
export function mockChannel(options = {}) {
  const now = options.now ?? new Date().toISOString()
  return {
    id: MOCK_CHANNEL_ID,
    name: '内置 mock',
    endpoint: 'mock://no-network',
    key: '',
    models: MOCK_MODELS.map((model) => ({ ...model, capability: { ...model.capability } })),
    isMock: true,
    enabled: true,
    createdAt: now,
    updatedAt: now,
  }
}
