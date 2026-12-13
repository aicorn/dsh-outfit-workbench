/**
 * agent 工具层（T5）：把「生成记录（Run）」那套能力包成模型可调用的工具。
 *
 * 分工（架构 §9.1）：
 * - 这里只管「怎么调」——查素材、建记录、看进度、重跑单段、归档；
 * - 「怎么想」（槽位怎么降级、提示词怎么拼、QA 阈值、返工上限、什么时候问用户）写在
 *   `skills/outfit-designer/SKILL.md`，改策略不用改代码；
 * - 宿主工具包 `@deepseek-ai/dsh-tools` 由 DSH 提供，这里不 import 它（仓库零依赖），
 *   适配在 `src/tools/dsh.js` 一层里完成，`toHostTool()` 负责把本文件的定义翻译成宿主格式。
 *
 * 每个工具的输出刻意做成**扁平标量 + 一段 text**：text 给人和 agent 念，标量给 agent 判断，
 * 避免深层 JSON schema 与宿主版本打架。
 */
import { join } from 'node:path'
import { MOCK_CHANNEL_ID, findModel } from '../domain/channel.js'
import { ASPECTS } from '../domain/recipe.js'
import { MAX_CANDIDATES, RUNS_DIR, REWORK_LIMIT, SLOT_LABELS } from '../pipeline/index.js'
import { redactDiagnosisOnly, weeklyReport } from '../pipeline/evaluate.js'
import { mondayOf } from '../routes/evaluate.js'
import { resolveSlots, slotText } from './resolve.js'

/** 默认比例（架构 §4：竖构图最适合穿搭图）。 */
export const DEFAULT_ASPECT = '3:4'

/** 默认候选张数：任务卡要求 2~4 张，默认 2 张（省钱，用户想要更多会说）。 */
export const DEFAULT_COUNT = 2

/** 换装每轮至少要几张参考图：上一轮产物 + 本件商品图。 */
export const REWORK_MIN_REFS = 2

/** 工具名（`test/plugin.test.js` 用它核对注册结果）。 */
export const TOOL_NAMES = Object.freeze([
  'outfit_list_assets',
  'outfit_resolve_slots',
  'outfit_create_run',
  'outfit_get_run',
  'outfit_rerun_stage',
  'outfit_archive',
  'outfit_review_stage',
  'outfit_diagnose_run',
  'outfit_weekly_review',
  'outfit_propose_experiment',
])

/**
 * 百分比文案（没有样本写「—」，不写成 0%）。
 * @param {number|null|undefined} value
 * @returns {string}
 */
export function pctText(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value * 100)}%` : '—'
}

/**
 * 取默认渠道与模型：优先「启用中、有密钥的真实渠道里第一个能做换装的模型」，
 * 一个都没有就退到内置 mock（并在文案里说清「这次是假图」）。
 *
 * @param {any[]} channels 脱敏后的渠道列表（`listPublicChannels()`）
 * @param {string} [channelId]
 * @param {string} [modelId]
 * @returns {{ channelId: string, channelName: string, modelId: string, isMock: boolean, model: any, channel: any }}
 */
export function pickChannelAndModel(channels, channelId, modelId) {
  const list = Array.isArray(channels) ? channels : []
  const explicit = channelId === undefined || channelId === '' ? null : list.find((item) => item.id === channelId)
  if (channelId !== undefined && channelId !== '' && explicit === undefined) {
    throw new Error(`没有这个渠道：${channelId}（现有：${list.map((item) => item.id).join(' / ') || '无'}）`)
  }
  if (explicit !== null) {
    const model = modelId ? findModel(explicit, modelId) : compatibleModel(explicit) ?? explicit.models?.[0]
    if (model === undefined) throw new Error(`渠道「${explicit.name}」里没有模型可用`)
    return { channelId: explicit.id, channelName: explicit.name, modelId: model.id, isMock: explicit.isMock === true, model, channel: explicit }
  }

  for (const channel of list) {
    if (channel.isMock === true) continue
    if (channel.enabled === false) continue
    if (channel.hasKey === false) continue
    const model = compatibleModel(channel)
    if (model === undefined) continue
    return { channelId: channel.id, channelName: channel.name, modelId: model.id, isMock: false, model, channel }
  }

  const mock = list.find((item) => item.isMock === true) ?? list.find((item) => item.id === MOCK_CHANNEL_ID)
  if (mock === undefined) throw new Error('一个渠道都没有：请先在面板「渠道」里配一个')
  const model = mock.models?.[0]
  if (model === undefined) throw new Error('内置 mock 渠道没有模型（插件状态异常）')
  return { channelId: mock.id, channelName: mock.name, modelId: model.id, isMock: true, model, channel: mock }
}

/**
 * 渠道里第一个「能做换装」的模型（多图参考 + 至少 2 张）。
 * @param {any} channel
 * @returns {any|undefined}
 */
function compatibleModel(channel) {
  return (channel?.models ?? []).find(
    (model) => model?.capability?.multiRef === true && (model?.capability?.refMax ?? 0) >= REWORK_MIN_REFS,
  )
}

/**
 * 能力闸门：这个模型能不能用来换装。不能就返回一句人话（调用方直接原样给用户看）。
 *
 * 为什么要提前拦：换装每轮要「上一轮底图 + 本件商品图」两张，只有文生图的模型
 * （`glm-image` 那类，`refMax=0`）跑起来必然在 P1 就失败，白等一轮还让人以为卡住了。
 *
 * @param {{ channelName: string, modelId: string, model: any }} picked
 * @returns {{ ok: boolean, message: string }}
 */
export function checkCapability(picked) {
  const capability = picked?.model?.capability ?? {}
  const refMax = Number(capability.refMax ?? 0)
  const multiRef = capability.multiRef === true
  if (multiRef && refMax >= REWORK_MIN_REFS) return { ok: true, message: '' }
  const why = refMax === 0 ? '它只能文生图、不吃参考图' : `它最多吃 ${refMax} 张参考图（不支持多图）`
  return {
    ok: false,
    message:
      `「${picked?.channelName ?? ''} · ${picked?.modelId ?? ''}」不能用来换装：${why}，` +
      '而换装每轮至少要「上一轮底图 + 本件商品图」两张参考图。' +
      '请换一个支持多图参考的渠道（例如 seedream / gpt-image 系），或在面板「渠道」里把这个模型改成多图 ≥2 张。',
  }
}

/**
 * 素材 id → 槽位对象（用于「用户直接点了哪几张图」的情况）。
 * @param {any} store
 * @param {string[]} assetIds
 * @returns {Record<string, string>}
 */
export function slotsFromAssetIds(store, assetIds) {
  /** @type {Record<string, string>} */
  const slots = {}
  for (const assetId of assetIds) {
    const asset = store.getAsset(assetId)
    if (asset.archived === true) throw new Error(`素材「${asset.fileName ?? assetId}」已归档，不能拿来出图`)
    slots[asset.slot] = asset.id
  }
  return slots
}

/**
 * 段状态 → 一个符号（给 text 用，人一眼能看出卡在哪）。
 * @param {string} status
 * @returns {string}
 */
function statusMark(status) {
  return { succeeded: '✅', running: '⏳', failed: '❌', skipped: '⏭', pending: '·' }[status] ?? '·'
}

/**
 * 把一条生成记录渲染成人话（create / get / rerun 三处共用一份，避免说法不一致）。
 *
 * @param {any} detail `pipeline.detail(runId)`
 * @param {string} dataDir 数据目录（拼候选图绝对路径）
 * @returns {{
 *   text: string,
 *   status: string,
 *   done: boolean,
 *   candidateCount: number,
 *   reviewText: string,
 *   reworkText: string,
 *   candidates: string[],
 * }}
 */
export function describeRun(detail, dataDir) {
  const run = detail.run
  const summary = detail.summary
  const done = ['succeeded', 'failed', 'canceled'].includes(run.status)
  const statusLabel = { queued: '待执行', running: '执行中', succeeded: '成功', failed: '失败', canceled: '已取消' }[run.status] ?? run.status

  const lines = [
    `${statusLabel} · ${run.title}`,
    `调用 ${summary.calls} 次 · 命中缓存 ${summary.cacheHits} 次 · 用时 ${Math.round((summary.durationMs ?? 0) / 1000)}s`,
  ]
  if (run.costNote) lines.push(`记账：${run.costNote}`)

  for (const step of detail.steps) {
    const bits = [`${statusMark(step.status)} ${step.label}`]
    if (step.status === 'skipped') bits.push('跳过（无环境图，棚拍兜底）')
    else if (step.cacheHit) bits.push('命中缓存（0 次调用）')
    else if (step.calls > 0) bits.push(`${step.calls} 次调用`)
    if (step.attemptNo > 1) bits.push(`第 ${step.attemptNo} 次`)
    if (step.error?.message) bits.push(`错误：${step.error.message}`)
    lines.push(bits.join(' · '))
  }

  // 哪一段重跑过：同一段有 attemptNo > 1 的记录（架构 §5.3）。
  for (const stage of detail.history ?? []) {
    if (stage.status !== 'succeeded' || !stage.outputPath) continue
    lines.push([stage.stage, stage.slot, '第' + stage.attemptNo + '次', 'stageId=' + stage.id].filter(Boolean).join(' · '))
    const artifactPaths = Array.isArray(stage.outputs) && stage.outputs.length > 0
      ? stage.outputs
      : stage.outputPath === null || stage.outputPath === undefined ? [] : [stage.outputPath]
    if (artifactPaths.length > 1) lines.push('  候选：' + artifactPaths.map((_, index) => `${stage.id}#${index + 1}`).join(' / '))
    for (const rating of stage.ratings ?? []) {
      lines.push('  ' + (rating.source === 'agent' ? 'Agent' : '人工') + ' ' + rating.score + '/5 ' + rating.note)
    }
  }
  const reworked = (detail.history ?? [])
    .filter((stageRun) => Number(stageRun.attemptNo ?? 1) > 1)
    .map((stageRun) => `${stageRun.stage === 'P2' ? SLOT_LABELS[stageRun.slot] ?? stageRun.slot : stageRun.stage}（第 ${stageRun.attemptNo} 次）`)
  const reworkText = reworked.length === 0 ? '没有重跑过任何一段' : `重跑过：${[...new Set(reworked)].join('、')}`
  lines.push(reworkText)

  // P4 评审：没配评审模型时 pipeline 已经写好一句人话，这里只负责如实转述。
  const p4 = detail.steps.find((step) => step.key === 'P4')
  const review = p4?.review ?? null
  let reviewText
  if (review === null) reviewText = '评审：还没跑到（或这一版没做）'
  else if (review.available !== true) reviewText = `评审：${review.reason || '未做质检'}`
  else {
    const scores = []
    if (typeof review.faceMatch === 'number') scores.push(`脸 ${review.faceMatch.toFixed(2)}`)
    for (const garment of review.garmentFidelity ?? []) scores.push(`${SLOT_LABELS[garment.slot] ?? garment.category} ${Number(garment.score).toFixed(2)}`)
    if (typeof review.poseMatch === 'number') scores.push(`姿势 ${review.poseMatch.toFixed(2)}`)
    reviewText = `评审：${scores.join(' / ')} → ${review.verdict === 'pass' ? '通过' : review.verdict === 'fail' ? '不通过' : '无结论'}（${review.note || '—'}）`
  }
  lines.push(reviewText)

  // 候选图绝对路径：`run.outputs` 里存的是相对数据目录的路径（`runs/<runId>/xxx.png`，T4 的约定），
  // 但也兼容只给文件名的情况，别让路径里出现两层 runs/。
  const candidates = (run.outputs ?? []).map((file) => {
    const relative = String(file)
    const alreadyRelative = relative.startsWith(`${RUNS_DIR}/`) || relative.startsWith(`${RUNS_DIR}\\`)
    return join(dataDir, alreadyRelative ? relative : join(RUNS_DIR, run.id, relative))
  })
  if (candidates.length > 0) {
    lines.push(`候选（${candidates.length} 张）：`)
    for (const [index, path] of candidates.entries()) lines.push(`  ${index + 1}. ${path}`)
  }

  if (!done) lines.push('还在跑：每 30–60 秒调一次 outfit_get_run 看进度，别重复建记录。')

  return { text: lines.join('\n'), status: run.status, done, candidateCount: candidates.length, reviewText, reworkText, candidates }
}

/** 把异常说成人话（工具不该把源码堆栈丢给用户）。 */
function humanError(error) {
  const message = typeof error?.message === 'string' && error.message !== '' ? error.message : String(error)
  const suggestion = typeof error?.suggestion === 'string' && error.suggestion !== '' ? `（${error.suggestion}）` : ''
  return `${message}${suggestion}`
}

/**
 * 造全部工具定义（纯数据 + 处理函数，不依赖宿主）。
 *
 * @param {{
 *   getStore: () => Promise<any>,
 *   getPipeline: () => Promise<any>,
 *   getChannels: () => Promise<any>,
 *   dataDir: string,
 * }} deps
 * @returns {Array<{ name: string, description: string, parameters: any, outputSchema: any, blank: any, timeoutMs?: number, run: (args: any) => Promise<any> }>}
 */
export function createOutfitTools(deps) {
  const { getStore, getPipeline, getChannels, dataDir } = deps

  /** 标签名 → id 的查表（素材上存的是 id，用户说的是名字）。 */
  const tagNamesOf = (store) => {
    /** @type {Map<string, string>} */
    const cache = new Map()
    return (asset) => {
      const names = []
      for (const tagId of asset?.tags ?? []) {
        if (!cache.has(tagId)) {
          let name = ''
          try {
            name = String(store.getTag(tagId)?.name ?? '')
          } catch {
            name = ''
          }
          cache.set(tagId, name)
        }
        const name = cache.get(tagId)
        if (name !== '') names.push(name)
      }
      return names
    }
  }

  /** 解析需求（assetIds 优先，其次 need / slots），返回可直接建记录的东西。 */
  const prepare = async (args) => {
    const store = await getStore()
    await store.refresh?.()
    const channels = await getChannels()
    const picked = pickChannelAndModel(channels.listPublicChannels(), args?.channelId, args?.modelId)
    const gate = checkCapability(picked)

    /** @type {Record<string, string>} */
    let slots = {}
    let resolved = null
    if (Array.isArray(args?.assetIds) && args.assetIds.length > 0) {
      slots = slotsFromAssetIds(store, args.assetIds.map(String))
    } else {
      resolved = resolveSlots({
        need: String(args?.need ?? ''),
        slots: Array.isArray(args?.slots) ? args.slots.map(String) : [],
        assets: store.listAssets({}),
        tagNamesOf: tagNamesOf(store),
      })
      for (const pick of resolved.picks) slots[pick.slot] = pick.assetId
    }
    return { store, picked, gate, slots, resolved }
  }

  /** 槽位 → 一句话（「外套：xxx.png（牛仔 / 蓝）」）。 */
  const describeSlots = (store, slots) => {
    const names = tagNamesOf(store)
    const lines = []
    for (const [slot, assetId] of Object.entries(slots)) {
      const asset = store.getAsset(assetId)
      const tags = names(asset).join(' / ')
      lines.push(`${slotText(slot)}：${asset.fileName ?? assetId}${tags === '' ? '（没有标签）' : `（${tags}）`}`)
    }
    return lines
  }

  const listAssets = {
    name: 'outfit_list_assets',
    description:
      '看图库里有什么素材：按槽位 / 标签名 / 文件名筛，返回素材 id、槽位、文件名、标签。' +
      '挑素材前先调它；不要凭空编素材 id。素材都只在这台机器上，不外传。',
    parameters: {
      slot: { type: 'string', description: '只看某个槽位，如 product.outer / product.top / product.bottom / person.face / person.pose / scene.env' },
      tag: { type: 'string', description: '按标签名筛（不是 id），例如「牛仔」「黑」' },
      q: { type: 'string', description: '文件名关键词' },
      limit: { type: 'number', description: '最多返回几条，默认 20，上限 60' },
    },
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        text: { type: 'string', required: true },
        count: { type: 'number', required: true },
      },
    },
    blank: { ok: false, text: '', count: 0 },
    async run(args) {
      const store = await getStore()
      await store.refresh?.()
      const limit = Math.min(Math.max(Number(args?.limit ?? 20) || 20, 1), 60)
      /** @type {string|undefined} */
      let tagId
      if (typeof args?.tag === 'string' && args.tag.trim() !== '') {
        const wanted = args.tag.trim().toLowerCase()
        const tag = store.listTags().find((item) => String(item.name).toLowerCase() === wanted)
        if (tag === undefined) {
          return { ok: false, text: `没有叫「${args.tag}」的标签。图库现有标签：${store.listTags().map((item) => item.name).join(' / ') || '一个都没有'}`, count: 0 }
        }
        tagId = tag.id
      }
      const names = tagNamesOf(store)
      const assets = store
        .listAssets({
          slot: typeof args?.slot === 'string' && args.slot.trim() !== '' ? args.slot.trim() : undefined,
          tag: tagId,
          q: typeof args?.q === 'string' && args.q.trim() !== '' ? args.q.trim() : undefined,
        })
        .slice(0, limit)
      if (assets.length === 0) {
        return { ok: true, text: '按这些条件一张素材都没有。先去面板「图库」导入并归位（每个槽位一张就够跑）。', count: 0 }
      }
      const lines = assets.map((asset, index) => {
        const tags = names(asset).join(' / ')
        return `${index + 1}. ${asset.id} · ${slotText(asset.slot)} · ${asset.fileName ?? '（无文件名）'}${tags === '' ? ' · 没有标签' : ` · ${tags}`}`
      })
      return { ok: true, text: `共 ${assets.length} 张：\n${lines.join('\n')}`, count: assets.length }
    },
  }

  const resolveTool = {
    name: 'outfit_resolve_slots',
    description:
      '把一句话需求（例如「用蓝色牛仔外套配黑裤，站在雨夜街头」）解析成「槽位 → 素材」：返回挑了哪几张、缺哪些、' +
      '以及**最多一句**要问用户的话。不花钱、不建记录；只是想先看看能不能跑就用它。',
    parameters: {
      need: { type: 'string', required: true, description: '用户原话，越原样越好' },
      slots: {
        type: 'array',
        description: '这次需求明确涉及的槽位（可选，例如 ["product.outer","product.bottom","scene.env"]）；不给就按标签 / 文件名自己匹配',
        items: { type: 'string' },
      },
      channelId: { type: 'string', description: '指定渠道 id（可选，默认挑第一个能做换装的真实渠道）' },
      modelId: { type: 'string', description: '指定模型 id（可选）' },
      aspect: { type: 'string', description: `比例，默认 ${DEFAULT_ASPECT}（可选 ${ASPECTS.join(' / ')}）` },
      count: { type: 'number', description: `出几张候选，默认 ${DEFAULT_COUNT}，最多 ${MAX_CANDIDATES}` },
    },
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        ready: { type: 'boolean', required: true },
        text: { type: 'string', required: true },
        question: { type: 'string', required: true },
        missingCount: { type: 'number', required: true },
        slotCount: { type: 'number', required: true },
      },
    },
    blank: { ok: false, ready: false, text: '', question: '', missingCount: 0, slotCount: 0 },
    async run(args) {
      const { store, picked, gate, slots, resolved } = await prepare(args)
      const lines = []
      lines.push(`渠道：${picked.channelName} · ${picked.modelId}${picked.isMock ? '（内置 mock：出的是假图，不花钱）' : ''}`)
      if (!gate.ok) {
        return { ok: false, ready: false, text: `${gate.message}\n${lines.join('\n')}`, question: '', missingCount: 0, slotCount: 0 }
      }
      const pickedList = resolved?.picks ?? []
      if (pickedList.length > 0) {
        lines.push('打算用这些素材：')
        for (const pick of pickedList) {
          const auto = pick.auto ? '（没说，按最近上传自动补的）' : ''
          const matched = pick.matched === '' ? '' : ` · 命中「${pick.matched}」`
          lines.push(
            `  ${slotText(pick.slot)}：${pick.name}${pick.tags === '' ? '（没有标签）' : `（${pick.tags}）`}${matched}${auto} · id=${pick.assetId}`,
          )
        }
      }
      const aspect = String(args?.aspect ?? DEFAULT_ASPECT)
      const count = Math.min(Math.max(Number(args?.count ?? DEFAULT_COUNT) || DEFAULT_COUNT, 1), MAX_CANDIDATES)
      lines.push(`比例 ${aspect} · 出 ${count} 张候选`)
      for (const note of resolved?.notes ?? []) lines.push(`说明：${note}`)
      for (const item of resolved?.degraded ?? []) lines.push(`降级：${item.note}`)
      if (resolved !== null && !resolved.ready) {
        lines.push(`缺：${resolved.missing.map((item) => item.text).join('、')}`)
        lines.push(`要问用户的那一句：${resolved.question}`)
      } else {
        lines.push('齐全，可以直接建记录开跑。')
      }
      const ready = resolved === null ? Object.keys(slots).length > 0 : resolved.ready
      return {
        ok: true,
        ready,
        text: lines.join('\n'),
        question: resolved?.question ?? '',
        missingCount: resolved?.missing.length ?? 0,
        slotCount: Object.keys(slots).length,
      }
    },
  }

  const createRun = {
    name: 'outfit_create_run',
    description:
      '新建一条生成记录并开始跑（P1 模特底图 → P2 逐件换装 → P3 场景 → P4 评审）。' +
      '传 need（用户原话）让它自己挑素材，或传 assetIds（从 outfit_list_assets 拿到的 id）指定。' +
      '默认**不等结果**：立刻返回 runId，之后用 outfit_get_run 按段看进度。缺素材时它不会硬跑，会把该问的那一句给你。' +
      '每次出图只建一条记录；要重跑某一段用 outfit_rerun_stage。',
    parameters: {
      need: { type: 'string', description: '用户原话（推荐：原样传，工具自己匹配素材）' },
      assetIds: { type: 'array', description: '指定素材 id（可选；给了就按它们的槽位出图）', items: { type: 'string' } },
      slots: { type: 'array', description: '配合 need 使用：明确要点名的槽位（可选）', items: { type: 'string' } },
      styleHint: { type: 'string', description: '风格提示（可选），例如「极简通勤」「街头感」' },
      aspect: { type: 'string', description: `比例，默认 ${DEFAULT_ASPECT}` },
      count: { type: 'number', description: `出几张候选，默认 ${DEFAULT_COUNT}，最多 ${MAX_CANDIDATES}` },
      title: { type: 'string', description: '记录标题（可选，默认按槽位自动起名）' },
      channelId: { type: 'string', description: '指定渠道 id（可选）' },
      modelId: { type: 'string', description: '指定模型 id（可选）' },
      wait: { type: 'boolean', description: '是否等它跑完（默认 false：立刻返回，按段查进度）' },
    },
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        runId: { type: 'string', required: true },
        status: { type: 'string', required: true },
        done: { type: 'boolean', required: true },
        candidateCount: { type: 'number', required: true },
        text: { type: 'string', required: true },
      },
    },
    blank: { ok: false, runId: '', status: '', done: false, candidateCount: 0, text: '' },
    timeoutMs: 900_000,
    async run(args) {
      const { store, picked, gate, slots, resolved } = await prepare(args)
      if (!gate.ok) return { ok: false, runId: '', status: '', done: false, candidateCount: 0, text: gate.message }
      if (resolved !== null && !resolved.ready) {
        const detail = resolved.missing.map((item) => item.text).join('、')
        return {
          ok: false,
          runId: '',
          status: '',
          done: false,
          candidateCount: 0,
          text: `还不能开始：缺 ${detail}。\n要问用户的那一句：${resolved.question}\n（问完把素材补上 / 换一张，再调一次这个工具；不要自己编素材 id。）`,
        }
      }
      const aspect = String(args?.aspect ?? DEFAULT_ASPECT)
      const count = Math.min(Math.max(Number(args?.count ?? DEFAULT_COUNT) || DEFAULT_COUNT, 1), MAX_CANDIDATES)
      const pipeline = await getPipeline()
      const created = await pipeline.createRun({
        title: typeof args?.title === 'string' && args.title.trim() !== '' ? args.title.trim() : undefined,
        slots,
        channelId: picked.channelId,
        modelId: picked.modelId,
        aspect: ASPECTS.includes(aspect) ? aspect : DEFAULT_ASPECT,
        count,
        styleHint: typeof args?.styleHint === 'string' ? args.styleHint : '',
      })
      const runId = created.run.id
      await pipeline.start(runId)
      const head = [
        `已开始跑：${created.run.title}`,
        `渠道：${picked.channelName} · ${picked.modelId}${picked.isMock ? '（兼容 mock：假图，不花钱）' : ''} · 比例 ${aspect} · 候选 ${count} 张`,
        '用了这些素材：',
        ...describeSlots(store, slots).map((line) => `  ${line}`),
      ]
      if (args?.wait === true) {
        await pipeline.whenSettled(runId)
        const described = describeRun(pipeline.detail(runId), dataDir)
        return {
          ok: described.status === 'succeeded',
          runId,
          status: described.status,
          done: described.done,
          candidateCount: described.candidateCount,
          text: `${head.join('\n')}\n\n${described.text}`,
        }
      }
      const detail = pipeline.detail(runId)
      const stepList = detail.steps.map((step) => step.label).join(' → ')
      return {
        ok: true,
        runId,
        status: detail.run.status,
        done: false,
        candidateCount: 0,
        text:
          `${head.join('\n')}\n\n` +
          `步骤：${stepList}\n` +
          '还没跑完。接下来每 30–60 秒调一次 outfit_get_run 拿进度（每次一段短句报给用户），' +
          '直到它 status 变成成功 / 失败 / 已取消。不要重复调 outfit_create_run。',
      }
    },
  }

  const getRun = {
    name: 'outfit_get_run',
    description:
      '看一条生成记录现在的进度：状态、每段（哪段好、哪段跳过、哪段失败）、调用次数、候选图绝对路径、评审分与结论、重跑过哪段。' +
      '刚建的记录用它报分段进度；跑完用它出最终报告。',
    parameters: {
      runId: { type: 'string', required: true, description: 'outfit_create_run 返回的 runId' },
    },
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        runId: { type: 'string', required: true },
        status: { type: 'string', required: true },
        done: { type: 'boolean', required: true },
        candidateCount: { type: 'number', required: true },
        text: { type: 'string', required: true },
      },
    },
    blank: { ok: false, runId: '', status: '', done: false, candidateCount: 0, text: '' },
    async run(args) {
      const runId = String(args?.runId ?? '')
      if (runId === '') return { ok: false, runId: '', status: '', done: false, candidateCount: 0, text: '要给 runId（outfit_create_run 返回的那个）' }
      const pipeline = await getPipeline()
      /** @type {any} */
      let detail
      try {
        detail = pipeline.detail(runId)
      } catch (error) {
        return { ok: false, runId, status: '', done: false, candidateCount: 0, text: humanError(error) }
      }
      const described = describeRun(redactDiagnosisOnly(detail), dataDir)
      return {
        ok: true,
        runId,
        status: described.status,
        done: described.done,
        candidateCount: described.candidateCount,
        text: described.text,
      }
    },
  }

  const reviewStage = {
    name: 'outfit_review_stage',
    description: '用已配置的视觉评审模型对一次阶段产物评 1 至 5 分并记录缺陷定位（类型 / 首次出现阶段 / 依据 / 返工建议）。stageId 与 artifactId 从 outfit_get_run 获取；日常阶段评价会直接把分数与依据返回给你（同素材 A/B 实验仍按盲评）。',
    parameters: {
      runId: { type: 'string', required: true, description: '生成记录 id' },
      stageId: { type: 'string', required: true, description: '具体一次阶段尝试的 id' },
      artifactId: { type: 'string', description: '要评的候选产物 id（多候选时必填，从 outfit_get_run 的 artifacts 拿）' },
    },
    outputSchema: { type: 'object', additionalProperties: false, properties: {
      ok: { type: 'boolean', required: true }, rated: { type: 'boolean', required: true }, text: { type: 'string', required: true },
    } },
    blank: { ok: false, rated: false, text: '' },
    async run(args) {
      const pipeline = await getPipeline()
      // 日常阶段评价：结果直接返回（两并列区域里的 Agent 一侧就是这么来的）；A/B 实验另有盲评路径。
      const rating = await pipeline.rateStage(args.runId, args.stageId, { source: 'agent', artifactId: args.artifactId })
      const finding = rating.finding ?? null
      const defect = finding === null || finding.defectType === 'none'
        ? '缺陷：无'
        : `缺陷：${finding.defectType} · 首次出现 ${finding.defectStage}${finding.confidence === 'uncertain' ? '（不确定）' : ''}`
      return { ok: true, rated: true, text: [`Agent 评分 ${rating.score}/5 · ${rating.note}`, defect, finding?.reworkSuggestion ? `返工建议：${finding.reworkSuggestion}` : ''].filter(Boolean).join('\n') }
    },
  }

  const diagnoseRun = {
    name: 'outfit_diagnose_run',
    description: '全流程诊断：按顺序看完 P1→每件换装→P3 的产物，找出缺陷「第一次出现」的段与依据（判不准就说无法确定）。诊断结论同样受盲评约束：相关段全部人工首评并裁决后才揭晓。',
    parameters: { runId: { type: 'string', required: true, description: '生成记录 id' } },
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        revealed: { type: 'boolean', required: true },
        pendingStages: { type: 'array', items: { type: 'string' } },
        text: { type: 'string', required: true },
      },
    },
    blank: { ok: false, revealed: false, pendingStages: [], text: '' },
    async run(args) {
      const pipeline = await getPipeline()
      const diagnosis = await pipeline.diagnose(args.runId)
      const safe = redactDiagnosisOnly(pipeline.detail(args.runId))
      const pending = safe.pendingDiagnosisStages ?? []
      if (pending.length > 0) {
        return {
          ok: true,
          revealed: false,
          pendingStages: pending,
          text: `诊断已完成；还要先人工裁决这些段才能看结论：${pending.join('、')}。`,
        }
      }
      const shown = safe.diagnosis ?? diagnosis
      return {
        ok: true,
        revealed: true,
        pendingStages: [],
        text: [
          `缺陷：${shown.defectTypeLabel ?? shown.defectType}`,
          `首次出现：${shown.defectStage}`,
          `证据：${shown.evidence || '（模型没给）'}`,
          `可能原因：${shown.likelyCause || '（未给出）'}`,
          `返工建议：${shown.reworkSuggestion || '（未给出）'}`,
          shown.confidence === 'uncertain' ? '（模型自己标了「不确定」，定位请以人工判断为准）' : '',
        ].filter((line) => line !== '').join('\n'),
      }
    },
  }

  const weeklyReview = {
    name: 'outfit_weekly_review',
    description: '读本周的九项指标与高频问题（只读，不产生任何调用）。样本不够时会明说「探索性结论，待验证」。',
    parameters: {},
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        since: { type: 'string', required: true },
        sufficient: { type: 'boolean', required: true },
        text: { type: 'string', required: true },
      },
    },
    blank: { ok: false, since: '', sufficient: false, text: '' },
    async run() {
      const store = await getStore()
      const since = mondayOf(new Date())
      const report = weeklyReport({
        runs: store.listRuns({}),
        stageRuns: Object.values(store.index.stageRuns ?? {}),
        experiments: store.listExperiments(),
        since,
        cost: null,
      })
      const metrics = report.metrics
      return {
        ok: true,
        since,
        sufficient: metrics.setUsable.rated >= 8,
        text: [
          `本周（自 ${since}）：${report.runs} 套 · 已评估 ${metrics.setUsable.rated} 套 · 整套可用 ${metrics.setUsable.usable}`,
          `各阶段人工均分：${Object.entries(metrics.stageAvg).map(([key, value]) => `${key} ${value.avg === null ? '—' : value.avg.toFixed(1)}`).join(' · ') || '（还没有人工评分）'}`,
          `人机一致 ${pctText(metrics.agreement.rate)} · 定位一致 ${pctText(metrics.defectAgreement.rate)} · 候选可用 ${pctText(metrics.artifactUsable.rate)}`,
          `返工改善 ${pctText(metrics.reworkImprove.rate)} · 返工挽回 ${pctText(metrics.reworkRecover.rate)}`,
          `高频问题：${report.problems.map((item) => `${item.stage}${item.slot === null ? '' : `·${item.slot}`} ${item.defectType} ×${item.count}`).join('；') || '（本周没有）'}`,
          report.note,
        ].join('\n'),
      }
    },
  }

  const proposeExperiment = {
    name: 'outfit_propose_experiment',
    description: '根据历史评分与高频问题提出一个「只改一处」的优化方案草稿。只写草稿，不建实验、不花钱；人工确认后才建对照实验。',
    parameters: {},
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        field: { type: 'string', required: true },
        text: { type: 'string', required: true },
      },
    },
    blank: { ok: false, field: '', text: '' },
    async run() {
      const store = await getStore()
      const pipeline = await getPipeline()
      const since = mondayOf(new Date())
      const report = weeklyReport({
        runs: store.listRuns({}),
        stageRuns: Object.values(store.index.stageRuns ?? {}),
        experiments: store.listExperiments(),
        since,
        cost: null,
      })
      const proposal = await pipeline.proposeOptimization(report)
      return {
        ok: true,
        field: proposal.field,
        text: [
          `问题：${proposal.problem}`,
          `假设：${proposal.hypothesis}`,
          `唯一主变化项：${proposal.field} → ${proposal.change}`,
          `目标指标：${proposal.targetMetric}`,
          `建议配对：${proposal.reps} 对；预算：生图 ${proposal.budgetRequests.image ?? '—'} 次 / 评审 ${proposal.budgetRequests.review ?? '—'} 次`,
          '这只是草稿：采纳为实验要由人点（面板「复盘 → 采纳为实验」）。',
        ].join('\n'),
      }
    },
  }

  const rerunStage = {
    name: 'outfit_rerun_stage',
    description:
      '只重跑某一段（这一段及其后面各段重算，前面的复用）：P4 判「脸不像」→ 重跑 P1；某件衣服不对 → 重跑 P2 并给 slot；' +
      '背景不对 → 重跑 P3。返工上限 2 次，别无限重跑。默认不等结果。',
    parameters: {
      runId: { type: 'string', required: true, description: '生成记录 id' },
      stage: { type: 'string', required: true, description: 'P1 / P2 / P3 / P4' },
      slot: { type: 'string', description: '重跑 P2 时必填：哪一件（product.outer / product.top / product.bottom …）' },
      wait: { type: 'boolean', description: '是否等跑完（默认 false）' },
    },
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        runId: { type: 'string', required: true },
        status: { type: 'string', required: true },
        done: { type: 'boolean', required: true },
        candidateCount: { type: 'number', required: true },
        text: { type: 'string', required: true },
      },
    },
    blank: { ok: false, runId: '', status: '', done: false, candidateCount: 0, text: '' },
    timeoutMs: 900_000,
    async run(args) {
      const runId = String(args?.runId ?? '')
      const stage = String(args?.stage ?? '')
      if (runId === '') return { ok: false, runId: '', status: '', done: false, candidateCount: 0, text: '要给 runId' }
      const pipeline = await getPipeline()
      try {
        await pipeline.rerunStage(runId, { stage, slot: typeof args?.slot === 'string' ? args.slot : undefined })
      } catch (error) {
        return { ok: false, runId, status: '', done: false, candidateCount: 0, text: humanError(error) }
      }
      if (args?.wait === true) {
        await pipeline.whenSettled(runId)
        const described = describeRun(pipeline.detail(runId), dataDir)
        return { ok: described.status === 'succeeded', runId, status: described.status, done: described.done, candidateCount: described.candidateCount, text: described.text }
      }
      const detail = pipeline.detail(runId)
      return {
        ok: true,
        runId,
        status: detail.run.status,
        done: false,
        candidateCount: 0,
        text: `已开始重跑 ${stage}${args?.slot ? `（${slotText(String(args.slot))}）` : ''}，后面各段会跟着重算。每 30–60 秒调 outfit_get_run 看结果。` +
          `\n注意：这已经是一次返工，整个任务最多返工 ${REWORK_LIMIT} 次。`,
      }
    },
  }

  const archive = {
    name: 'outfit_archive',
    description:
      '把一条成功记录的全部候选图归档进图库（槽位 output，带 provenance：用了哪些素材 / 哪个模型 / 哪个模板版本）。' +
      '用户说「这几张留着」时用它；归档后图库「结果」分区就能看到。',
    parameters: {
      runId: { type: 'string', required: true, description: '生成记录 id（必须是成功的记录）' },
    },
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        runId: { type: 'string', required: true },
        archivedCount: { type: 'number', required: true },
        text: { type: 'string', required: true },
      },
    },
    blank: { ok: false, runId: '', archivedCount: 0, text: '' },
    async run(args) {
      const runId = String(args?.runId ?? '')
      if (runId === '') return { ok: false, runId: '', archivedCount: 0, text: '要给 runId' }
      const pipeline = await getPipeline()
      try {
        const result = await pipeline.archive(runId)
        return {
          ok: true,
          runId,
          archivedCount: result.assetIds.length,
          text: `已把这条记录的 ${result.assetIds.length} 张候选归档进图库（「结果」分区），带上 provenance。\n${result.assetIds.map((id) => `· ${id}`).join('\n')}`,
        }
      } catch (error) {
        return { ok: false, runId, archivedCount: 0, text: humanError(error) }
      }
    },
  }

  return [listAssets, resolveTool, createRun, getRun, rerunStage, archive, reviewStage, diagnoseRun, weeklyReview, proposeExperiment]
}

/**
 * 把本文件里的定义翻译成宿主工具：`@deepseek-ai/dsh-tools` 的 `defineTool({ name, description,
 * parameters, output: { schema, render }, execute })`（架构 §13.6 的硬约束）。
 *
 * @param {(definition: any) => any} defineTool 宿主的 defineTool（由 dsh.js 传进来，测试可注入假的）
 * @param {{ name: string, description: string, parameters: any, outputSchema: any, blank: any, timeoutMs?: number, run: (args: any) => Promise<any> }} spec
 * @returns {any}
 */
export function toHostTool(defineTool, spec) {
  return defineTool({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: spec.outputSchema,
      render: (_args, value) => [
        {
          type: 'text',
          text: typeof value?.text === 'string' && value.text !== '' ? value.text : '（没有结果）',
        },
      ],
    },
    timeoutMs: spec.timeoutMs ?? 120_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        return await spec.run(args ?? {})
      } catch (error) {
        return { ...spec.blank, ok: false, text: humanError(error) }
      }
    },
  })
}
