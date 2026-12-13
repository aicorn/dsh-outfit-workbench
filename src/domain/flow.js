/**
 * 四个对象的分层（本任务 F5 / F7 的单一事实来源）：
 *
 * - **FlowVersion**：流程本身（模型 / 参数 / 四段提示词正文 / 换装顺序 / 评审规则 / 返工策略）。
 *   指纹**不含素材**——换 100 件商品也只会有同一个流程版本，否则「流程变好没有」永远算不清。
 * - **Batch**：素材集合（每槽 assetId + 文件名 + 内容 sha256 + 标签 + 属性）。换素材 = 新批次。
 * - **Run**：绑 `flowVersionId` + `batchId`，并保存当时的标签属性快照、最终渲染提示词、实际请求参数。
 * - **Experiment**：对照两版本 + 批次 + 假设 + 唯一主变化项 + 结果 + 采纳决策。
 *
 * 全部纯函数（除了 `ensureFlowVersion`，它要写库），不读时钟以外的东西。
 */
import { createHash } from 'node:crypto'
import { assertOutfit } from './errors.js'

/** 样本门槛：每版 ≥8 套、有效配对 ≥8 才算「样本充分」；3 对是快速探索。 */
export const SAMPLE_RULES = Object.freeze({ minSetsPerVersion: 8, minPairs: 8, explorePairs: 3 })

/** 返工模式（`manual` = 只给建议，人点了才跑）。 */
export const REWORK_MODES = Object.freeze(['manual', 'auto'])

/** 实验里允许当「主变化项」的字段（其余差异一律拒绝建实验）。 */
export const EXPERIMENT_FIELDS = Object.freeze([
  'model.id',
  'params.aspect',
  'params.count',
  'params.styleHint',
  'prompts.P1',
  'prompts.P2',
  'prompts.P3',
  'prompts.P4',
  'garmentOrder',
  'review.model',
  'review.template',
  'review.thresholds',
  'rework.mode',
])

/**
 * sha256（十六进制）。
 * @param {string|Buffer} input
 * @returns {string}
 */
export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex')
}

/**
 * 稳定序列化（对象 key 排序），保证指纹可复现。
 * @param {any} value
 * @returns {string}
 */
export function stableJson(value) {
  const walk = (input) => {
    if (Array.isArray(input)) return `[${input.map(walk).join(',')}]`
    if (input !== null && typeof input === 'object') {
      const keys = Object.keys(input).sort()
      return `{${keys.map((key) => `${JSON.stringify(key)}:${walk(input[key])}`).join(',')}}`
    }
    return JSON.stringify(input ?? null)
  }
  return walk(value)
}

/**
 * 收集一组模板（`{P1:{version,body},...}`）的正文与版本，供快照保存。
 * @param {Record<string, { version?: string, body?: string }>} prompts
 * @returns {Record<string, { version: string, body: string, hash: string }>}
 */
export function promptsSnapshot(prompts) {
  /** @type {Record<string, any>} */
  const out = {}
  for (const stage of ['P1', 'P2', 'P3', 'P4']) {
    const item = prompts?.[stage] ?? {}
    const body = typeof item.body === 'string' ? item.body : ''
    out[stage] = { version: String(item.version ?? '?'), body, hash: sha256Hex(body).slice(0, 16) }
  }
  return out
}

/**
 * 造一份流程快照（只含流程字段，不含素材）。
 * @param {{
 *   channelId: string,
 *   model: { id: string, capability?: any },
 *   params: { aspect: string, count: number, styleHint?: string },
 *   prompts: Record<string, { version?: string, body?: string }>,
 *   garmentOrder: string[],
 *   review: { model?: string, template?: string, thresholds?: Record<string, number> },
 *   rework: { mode?: string, limit?: number, bypassCacheOnReject?: boolean },
 * }} input
 * @returns {any}
 */
export function flowSnapshotOf(input) {
  const rework = input?.rework ?? {}
  return {
    model: {
      channelId: String(input?.channelId ?? ''),
      id: String(input?.model?.id ?? ''),
      capability: input?.model?.capability ?? null,
    },
    params: {
      aspect: String(input?.params?.aspect ?? ''),
      count: Math.max(1, Number(input?.params?.count ?? 1)),
      styleHint: String(input?.params?.styleHint ?? ''),
    },
    prompts: promptsSnapshot(input?.prompts ?? {}),
    garmentOrder: Array.isArray(input?.garmentOrder) ? input.garmentOrder.map((item) => String(item)) : [],
    review: {
      model: String(input?.review?.model ?? ''),
      template: String(input?.review?.template ?? ''),
      thresholds: { ...(input?.review?.thresholds ?? {}) },
    },
    rework: {
      mode: REWORK_MODES.includes(rework.mode) ? rework.mode : 'manual',
      limit: Number.isInteger(rework.limit) ? rework.limit : 2,
      bypassCacheOnReject: rework.bypassCacheOnReject !== false,
    },
  }
}

/**
 * 流程指纹：快照的稳定 hash（**不含**任何素材信息）。
 * @param {any} snapshot
 * @returns {string}
 */
export function flowFingerprint(snapshot) {
  return sha256Hex(stableJson(snapshot)).slice(0, 24)
}

/**
 * 取或建一个流程版本（同指纹复用，绝不改历史版本）。
 * @param {{ listFlowVersions: () => any[], addFlowVersion: (input: any) => Promise<any> }} store
 * @param {any} snapshot
 * @param {{ at?: string, source?: string, label?: string }} [options]
 * @returns {Promise<any>}
 */
export async function ensureFlowVersion(store, snapshot, options = {}) {
  const fingerprint = flowFingerprint(snapshot)
  const existing = store.listFlowVersions().find((item) => item.fingerprint === fingerprint)
  if (existing !== undefined) return existing
  const nextNo = store.listFlowVersions().length + 1
  return store.addFlowVersion({
    id: `flow-${nextNo}`,
    label: options.label ?? `v${nextNo}`,
    fingerprint,
    snapshot,
    frozen: true,
    source: options.source ?? 'auto',
    createdAt: options.at ?? new Date(0).toISOString(),
  })
}

/**
 * 素材哈希（调用方读文件后传进来，保持本模块纯函数）。
 * @param {{ slot: string, assetId: string, fileName?: string, sha256: string, tags?: string[], attrs?: any }} entry
 * @returns {any}
 */
export function batchAssetOf(entry) {
  assertOutfit(typeof entry?.assetId === 'string' && entry.assetId.length > 0, 'invalid-batch', '批次素材必须有 assetId')
  assertOutfit(typeof entry?.sha256 === 'string' && entry.sha256.length === 64, 'invalid-batch', '批次素材必须有 64 位 sha256')
  return {
    slot: String(entry.slot ?? ''),
    assetId: entry.assetId,
    fileName: String(entry.fileName ?? ''),
    sha256: entry.sha256,
    tags: Array.isArray(entry.tags) ? entry.tags.map((tag) => String(tag)) : [],
    attrs: entry.attrs ?? null,
  }
}

/**
 * 由素材清单造一个批次的指纹（只含素材：槽位 + assetId + 内容 hash）。
 * @param {any[]} assets
 * @returns {string}
 */
export function batchFingerprint(assets) {
  const normalized = assets
    .map((item) => ({ slot: item.slot, assetId: item.assetId, sha256: item.sha256 }))
    .sort((a, b) => (a.slot === b.slot ? a.assetId.localeCompare(b.assetId) : a.slot.localeCompare(b.slot)))
  return sha256Hex(stableJson(normalized)).slice(0, 24)
}

/**
 * 两个流程快照的差异字段（用于「只允许一个主变化项」与「这版改了什么」）。
 * @param {any} a
 * @param {any} b
 * @returns {string[]}
 */
export function changedFields(a, b) {
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return ['<unknown>']
  const changed = []
  if (a.model?.channelId !== b.model?.channelId || a.model?.id !== b.model?.id) changed.push('model.id')
  if (a.params?.aspect !== b.params?.aspect) changed.push('params.aspect')
  if (a.params?.count !== b.params?.count) changed.push('params.count')
  if (a.params?.styleHint !== b.params?.styleHint) changed.push('params.styleHint')
  for (const stage of ['P1', 'P2', 'P3', 'P4']) {
    const left = a.prompts?.[stage] ?? {}
    const right = b.prompts?.[stage] ?? {}
    if (left.body !== right.body || left.version !== right.version) changed.push(`prompts.${stage}`)
  }
  if (stableJson(a.garmentOrder ?? []) !== stableJson(b.garmentOrder ?? [])) changed.push('garmentOrder')
  if (a.review?.model !== b.review?.model) changed.push('review.model')
  if (a.review?.template !== b.review?.template) changed.push('review.template')
  if (stableJson(a.review?.thresholds ?? {}) !== stableJson(b.review?.thresholds ?? {})) changed.push('review.thresholds')
  if (a.rework?.mode !== b.rework?.mode) changed.push('rework.mode')
  return changed
}

/**
 * 判断两个版本是否「只差一个主变化项」。
 * @param {any} a
 * @param {any} b
 * @returns {{ ok: boolean, changes: string[], field: string|null, reason: string }}
 */
export function primaryChange(a, b) {
  const changes = changedFields(a, b)
  if (changes.length === 0) {
    return { ok: false, changes, field: null, reason: '两个版本完全一样，没有可比的变化项' }
  }
  if (changes.length > 1) {
    return {
      ok: false,
      changes,
      field: null,
      reason: `只允许一个主变化项，这次差了 ${changes.length} 项：${changes.join('、')}`,
    }
  }
  const field = changes[0]
  if (!EXPERIMENT_FIELDS.includes(field)) {
    return { ok: false, changes, field: null, reason: `「${field}」不能作为主变化项（允许：${EXPERIMENT_FIELDS.join('、')}）` }
  }
  return { ok: true, changes, field, reason: '' }
}

/**
 * 一对一配对：同批次第 i 套 A ↔ 第 i 套 B。
 * @param {any[]} runsA
 * @param {any[]} runsB
 * @returns {Array<{ index: number, aRunId: string, bRunId: string }>}
 */
export function pairRuns(runsA, runsB) {
  const count = Math.min(runsA.length, runsB.length)
  const pairs = []
  for (let index = 0; index < count; index += 1) {
    pairs.push({ index: index + 1, aRunId: runsA[index].id, bRunId: runsB[index].id })
  }
  return pairs
}

/**
 * 样本充分性：每版 ≥8 套**已人工评估**，且有效配对 ≥8。
 * @param {{ setsA?: number, setsB?: number, judgedPairs?: number }} input
 * @returns {{ sufficient: boolean, exploreOnly: boolean, progress: { setsA: number, setsB: number, judgedPairs: number }, targets: typeof SAMPLE_RULES, reasons: string[], note: string }}
 */
export function sampleSufficiency(input = {}) {
  const setsA = Math.max(0, Math.round(Number(input.setsA ?? 0)))
  const setsB = Math.max(0, Math.round(Number(input.setsB ?? 0)))
  const judgedPairs = Math.max(0, Math.round(Number(input.judgedPairs ?? 0)))
  const reasons = []
  if (setsA < SAMPLE_RULES.minSetsPerVersion) reasons.push(`A 版只评了 ${setsA}/${SAMPLE_RULES.minSetsPerVersion} 套`)
  if (setsB < SAMPLE_RULES.minSetsPerVersion) reasons.push(`B 版只评了 ${setsB}/${SAMPLE_RULES.minSetsPerVersion} 套`)
  if (judgedPairs < SAMPLE_RULES.minPairs) reasons.push(`有效配对 ${judgedPairs}/${SAMPLE_RULES.minPairs}`)
  const sufficient = reasons.length === 0
  return {
    sufficient,
    exploreOnly: judgedPairs < SAMPLE_RULES.explorePairs,
    progress: { setsA, setsB, judgedPairs },
    targets: SAMPLE_RULES,
    reasons,
    // 文案固定：达到门槛也只说「样本充分」，不说「显著」。
    note: sufficient ? '样本充分（不构成统计显著）' : '探索性结论，待验证',
  }
}
