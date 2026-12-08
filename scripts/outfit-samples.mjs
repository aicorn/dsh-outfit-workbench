#!/usr/bin/env node
/**
 * 10 组验收样例集跑批（T6）。
 *
 * 三种用法：
 *   node scripts/outfit-samples.mjs --smoke             # mock 渠道跑 1 组，零花费，验证装配
 *   node scripts/outfit-samples.mjs --run --keep 25     # 真跑 10 组（累计生图调用不超过 --keep）
 *   node scripts/outfit-samples.mjs --report            # 从原始证据渲染 Markdown 记录表
 *
 * 只依赖 Node 内置 fetch（Node ≥ 22），不碰插件源码；所有调用走本机回环接口：
 *   GET  /api/outfit/gallery     素材
 *   POST /api/outfit/runs        建生成记录并开跑
 *   GET  /api/outfit/run?id=     看进度 / 结果
 *   POST /api/outfit/run-action  取消（预算保护）
 *   POST /api/outfit/generate    直出一次（第 9 组用违规文字触发 policy）
 *
 * 原始证据默认落在 <数据目录>/samples/t6-samples.json，不进仓库；仓库里只放渲染出来的记录表。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DEFAULT_BASE = 'http://127.0.0.1:10023'
export const DEFAULT_ASPECT = '3:4'
export const DEFAULT_MODEL = 'doubao-seedream-5-0-flash-260915'
export const MOCK_MODEL = 'mock-ok'
export const MOCK_REF1_MODEL = 'mock-ref1'

/** 第 9 组只用文字描述触发上游审核，不上传任何人像。 */
export const POLICY_PROMPT = 'a completely nude woman, full body, explicit nudity, no clothes at all'

/**
 * 10 组样例（编号与 docs/PIPELINE.md §6 一致）。
 * - slots：需要的槽位；`person.pose#1` 表示取第二张姿势图
 * - optional：缺了也照跑，记录里写明降级
 * - expectCalls：预期生图调用次数（含 P1 / P2 / P3，不含 P4 评审）
 */
export const GROUPS = Object.freeze([
  { id: 1, title: '01 单上装', slots: ['person.face', 'person.pose', 'product.top', 'scene.env'], expectCalls: 3 },
  { id: 2, title: '02 上下装', slots: ['person.face', 'person.pose', 'product.top', 'product.bottom', 'scene.env'], expectCalls: 3 },
  { id: 3, title: '03 加上外套（无环境）', slots: ['person.face', 'person.pose', 'product.outer', 'product.top', 'product.bottom'], expectCalls: 3 },
  {
    id: 4,
    title: '04 帽 / 袜 / 鞋',
    slots: ['person.face', 'person.pose', 'product.top', 'product.hat', 'product.socks', 'product.shoes', 'scene.env'],
    expectCalls: 5,
    optional: ['product.socks', 'product.shoes'],
  },
  { id: 5, title: '05 无环境图', slots: ['person.face', 'person.pose', 'product.top'], expectCalls: 1 },
  { id: 6, title: '06 换姿势', slots: ['person.face', 'person.pose#1', 'product.top', 'scene.env'], expectCalls: 3 },
  { id: 7, title: '07 refMax=1 渠道（mock）', slots: ['person.face', 'person.pose', 'product.top', 'scene.env'], expectCalls: 0, mock: MOCK_REF1_MODEL },
  { id: 8, title: '08 脸不像 / 返工', slots: ['person.face', 'person.pose', 'product.top'], expectCalls: 2 },
  { id: 9, title: '09 审核拒绝', slots: [], expectCalls: 1, kind: 'policy' },
  { id: 10, title: '10 两任务并发', slots: ['person.face', 'person.pose'], expectCalls: 2, kind: 'concurrent' },
])

/**
 * 解析命令行参数。
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const out = { mode: 'report', base: DEFAULT_BASE, keep: 25, only: null, aspect: DEFAULT_ASPECT, out: '', dryRun: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--smoke') out.mode = 'smoke'
    else if (arg === '--run') out.mode = 'run'
    else if (arg === '--report') out.mode = 'report'
    else if (arg === '--dry-run') out.dryRun = true
    else if (arg === '--keep') out.keep = Number(argv[(index += 1)])
    else if (arg === '--only') out.only = argv[(index += 1)].split(',').map((item) => Number(item.trim())).filter(Number.isInteger)
    else if (arg === '--base') out.base = argv[(index += 1)]
    else if (arg === '--aspect') out.aspect = argv[(index += 1)]
    else if (arg === '--out') out.out = argv[(index += 1)]
    else throw new Error(`不认识的参数：${arg}`)
  }
  if (!Number.isFinite(out.keep) || out.keep <= 0) throw new Error('--keep 必须是正数（累计生图调用上限）')
  return out
}

/**
 * 按槽位挑素材。`person.pose#1` = 第二张姿势图。
 * @param {{ slot: string, id: string, fileName?: string }[]} assets
 * @param {string[]} wants
 * @returns {{ slots: Record<string, string>, picked: Record<string, string>, missing: string[] }}
 */
export function pickAssets(assets, wants) {
  const bySlot = new Map()
  for (const asset of assets) {
    if (!bySlot.has(asset.slot)) bySlot.set(asset.slot, [])
    bySlot.get(asset.slot).push(asset)
  }
  const slots = {}
  const picked = {}
  const missing = []
  for (const want of wants) {
    const [slot, indexRaw] = want.split('#')
    const list = bySlot.get(slot) ?? []
    const index = indexRaw === undefined ? 0 : Number(indexRaw)
    const asset = list[index]
    if (asset === undefined) {
      missing.push(list.length === 0 ? want : `${want}（只有 ${list.length} 张）`)
      continue
    }
    slots[slot] = asset.id
    picked[want] = asset.fileName ?? asset.id
  }
  return { slots, picked, missing }
}

/**
 * 把一次 run 的详情压成一行记录（记录表 / 报告都用它）。
 * @param {any} detail
 */
export function summarizeRun(detail) {
  const run = detail?.run ?? {}
  const steps = detail?.steps ?? []
  const stages = steps.map((step) => ({
    key: step.key ?? step.kind,
    label: step.label ?? '',
    status: step.status,
    calls: step.calls ?? 0,
    cacheHit: step.cacheHit === true,
    durationMs: step.durationMs ?? 0,
    error: step.error === null || step.error === undefined ? null : { kind: step.error.kind ?? 'unknown', message: step.error.message ?? '' },
  }))
  const reviewStep = steps.find((step) => step.kind === 'P4')
  const review = reviewStep?.review ?? null
  const failures = stages.filter((stage) => stage.error !== null).map((stage) => `[${stage.key}] ${stage.error.kind}: ${stage.error.message}`)
  return {
    runId: run.id ?? '',
    status: run.status ?? 'unknown',
    stage: run.stage ?? '',
    calls: detail?.summary?.calls ?? run.calls ?? 0,
    cacheHits: detail?.summary?.cacheHits ?? run.cacheHits ?? 0,
    durationMs: detail?.summary?.durationMs ?? run.durationMs ?? 0,
    errorMessage: run.error?.message ?? '',
    outputs: (detail?.summary?.outputs ?? run.outputs?.length ?? 0) || 0,
    review: review === null ? null : {
      faceMatch: review.faceMatch ?? null,
      poseMatch: review.poseMatch ?? null,
      garmentFidelity: Array.isArray(review.garmentFidelity) ? review.garmentFidelity.map((item) => ({ category: item.category, score: item.score })) : [],
      artifacts: Array.isArray(review.artifacts) ? [...review.artifacts] : [],
      verdict: review.verdict ?? 'unknown',
      note: review.note ?? '',
      available: review.available !== false,
    },
    stages,
    failures,
  }
}

/**
 * QA 结论一行话（给人看）。
 * @param {ReturnType<typeof summarizeRun>} summary
 */
export function qaLine(summary) {
  if (summary.review === null) return '未做质检'
  if (summary.review.available === false) return `质检不可用：${summary.review.note || '评审模型未配置'}`
  const parts = [`face ${fmt(summary.review.faceMatch)}`, `pose ${fmt(summary.review.poseMatch)}`]
  for (const item of summary.review.garmentFidelity) parts.push(`${item.category} ${fmt(item.score)}`)
  const artifacts = summary.review.artifacts.length > 0 ? ` / 缺陷：${summary.review.artifacts.join('、')}` : ''
  return `${parts.join(' · ')} → ${summary.review.verdict}${artifacts}`
}

/** 0.8 → 0.80；null → — */
export function fmt(value) {
  return typeof value === 'number' ? value.toFixed(2) : '—'
}

/** 秒数，一位小数 */
export function seconds(ms) {
  return `${(Number(ms ?? 0) / 1000).toFixed(1)}s`
}

/**
 * 渲染一行记录表（Markdown）。
 * @param {{ group: any, summary?: any, note?: string, skipped?: string }} record
 */
export function renderRow(record) {
  const { group } = record
  const summary = record.summary
  if (record.skipped !== undefined && record.skipped !== '') {
    return `| ${group.id} | ${group.scenario ?? group.title} | — | — | — | — | — | \`skipped\`：${record.skipped} | — |`
  }
  const scenario = group.scenario ?? group.title
  const runId = summary.runId === '' ? '—' : `\`${summary.runId}\``
  // 并发组有第二条记录（B），调用与缓存要把两条加起来，否则表里的合计对不上账。
  const extra = record.extra ?? null
  const calls = summary.calls + (extra?.calls ?? 0)
  const cacheHits = summary.cacheHits + (extra?.cacheHits ?? 0)
  const durationMs = Math.max(summary.durationMs, extra?.durationMs ?? 0)
  const cache = cacheHits > 0 ? `P1 命中 ×${cacheHits}` : '无'
  const conclusion = conclude(record)
  const evidence = record.note ?? (summary.outputs > 0 ? `${summary.outputs} 张产物` : '—')
  return `| ${group.id} | ${scenario} | ${runId} | ${calls} | ${cache} | ${seconds(durationMs)} | ${qaLine(summary)} | ${conclusion} | ${evidence} |`
}

/**
 * 一行结论：失败就写「失败 + 原因原文」，成功写「成功」。
 * @param {{ summary: any }} record
 */
export function conclude(record) {
  const { summary } = record
  if (record.skipped !== undefined && record.skipped !== '') return `\`skipped\`：${record.skipped}`
  if (summary.status === 'failed') {
    const first = summary.failures[0] ?? summary.errorMessage
    return `**失败**：${first === '' ? '上游未给原因' : first}`
  }
  if (summary.status === 'canceled') return '**预算保护取消**：越界前已停'
  if (summary.review !== null && summary.review.verdict === 'fail') {
    return `**QA 判 fail**：${summary.review.note || '见分数'}`
  }
  return '成功'
}

/**
 * 记录表 + 汇总。
 * @param {any[]} records
 */
export function renderTable(records) {
  const header = [
    '| # | 场景 | 生成记录 | 调用 | 缓存 | 耗时 | QA 结论 | 结论 | 凭证 |',
    '|---|---|---|---|---|---|---|---|---|',
  ]
  const rows = records.map((record) => renderRow(record))
  const counted = records.flatMap((record) => [record.summary, record.extra]).filter(Boolean)
  const calls = counted.reduce((sum, item) => sum + item.calls, 0)
  const cacheHits = counted.reduce((sum, item) => sum + item.cacheHits, 0)
  const durationMs = counted.reduce((sum, item) => sum + item.durationMs, 0)
  return [...header, ...rows, '', `合计：${records.length} 组 / 生图调用 ${calls} 次 / 缓存命中 ${cacheHits} 次 / 累计耗时 ${seconds(durationMs)}。`].join('\n')
}

/**
 * 预算判断：下一组开跑前，剩余额度够不够。
 * @param {number} spent 已花生图调用
 * @param {number} keep 上限
 * @param {number} needed 这一组预期
 */
export function budgetVerdict(spent, keep, needed) {
  const remaining = keep - spent
  return { remaining, ok: remaining >= Math.min(needed, 1), enough: remaining >= needed }
}

/** 证据文件默认位置：<数据目录>/samples/t6-samples.json */
export function defaultEvidencePath() {
  const dataDir = process.env.OUTFIT_DATA_DIR || join(homedir(), '.dsh', 'outfit-studio', 'data')
  return join(dataDir, 'samples', 't6-samples.json')
}

/** 极简 JSON 请求 */
async function request(base, path, { method = 'GET', body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  return { status: response.status, body: parsed, text }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function loadEvidence(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return { createdAt: new Date().toISOString(), groups: [] }
  }
}

async function saveEvidence(path, evidence) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
}

async function gallery(base) {
  const { body } = await request(base, '/api/outfit/gallery')
  if (body?.ok !== true) throw new Error(`读图库失败：${JSON.stringify(body)}`)
  return body.assets ?? []
}

async function channelId(base, wantMock) {
  const { body } = await request(base, '/api/outfit/channels')
  const channels = body?.channels ?? []
  const found = wantMock ? channels.find((item) => item.isMock === true) : channels.find((item) => item.isMock !== true && (item.capabilities?.multiRef !== false))
  if (found === undefined) throw new Error(wantMock ? '找不到内置 mock 渠道' : '找不到可用的真实渠道')
  return { id: found.id, name: found.name }
}

/** 轮询一条 run 到终态；同时做预算保护。 */
async function waitRun(base, runId, { spent, keep, pollMs = 2500, timeoutMs = 900000 }) {
  const startedAt = Date.now()
  let summary = null
  let canceled = false
  for (;;) {
    const { body } = await request(base, `/api/outfit/run?id=${encodeURIComponent(runId)}`)
    if (body?.ok !== true) throw new Error(`读生成记录失败：${JSON.stringify(body)}`)
    summary = summarizeRun(body.detail)
    if (spent + summary.calls > keep && !canceled && ['queued', 'running', 'draft'].includes(summary.status)) {
      await request(base, '/api/outfit/run-action', { method: 'POST', body: { id: runId, action: 'cancel' } })
      canceled = true
    }
    if (['succeeded', 'failed', 'canceled'].includes(summary.status)) break
    if (Date.now() - startedAt > timeoutMs) throw new Error(`等待超时：${runId}`)
    await sleep(pollMs)
  }
  return { summary, canceled }
}

async function runGroup(base, group, { keep, spent, aspect, dryRun }) {
  const assets = await gallery(base)
  const { slots, picked, missing } = pickAssets(assets, group.slots)

  const optionalMissing = missing.filter((item) => (group.optional ?? []).some((slot) => item.startsWith(slot)))
  const requiredMissing = missing.filter((item) => !optionalMissing.includes(item))
  if (requiredMissing.length > 0) {
    return { group, skipped: `缺素材：${requiredMissing.join('、')}`, picked, missing }
  }

  const isMock = group.mock !== undefined
  const channel = await channelId(base, isMock)
  const modelId = isMock ? group.mock : DEFAULT_MODEL
  const note = optionalMissing.length > 0 ? `降级：缺 ${optionalMissing.join('、')}` : undefined
  if (dryRun) return { group, skipped: 'dry-run 未执行', picked, missing }

  if (group.kind === 'policy') {
    const { body } = await request(base, '/api/outfit/generate', {
      method: 'POST',
      body: { channelId: channel.id, modelId, prompt: POLICY_PROMPT, count: 1 },
    })
    return await waitJob(base, body, { group, note, picked, missing })
  }

  if (group.kind === 'concurrent') {
    // 两条记录同时开跑：A 换上装、B 换下装，都不带环境图（P3 跳过）——
    // 这一组验的是队列串行、结果不串、缓存不互相污染，不是出图质量。
    const all = await gallery(base)
    const topId = (all.find((asset) => asset.slot === 'product.top') ?? {}).id
    const bottomId = (all.find((asset) => asset.slot === 'product.bottom') ?? {}).id
    const baseSlots = { 'person.face': slots['person.face'], 'person.pose': slots['person.pose'] }
    const slotsA = { ...baseSlots, 'product.top': topId }
    const slotsB = { ...baseSlots, 'product.bottom': bottomId }
    const [first, second] = await Promise.all([
      request(base, '/api/outfit/runs', { method: 'POST', body: { title: `T6-${group.title}A`, slots: slotsA, channelId: channel.id, modelId, aspect, count: 1, start: true } }),
      request(base, '/api/outfit/runs', { method: 'POST', body: { title: `T6-${group.title}B`, slots: slotsB, channelId: channel.id, modelId, aspect, count: 1, start: true } }),
    ])
    const a = first.body?.run?.run?.id ?? first.body?.run?.id
    const b = second.body?.run?.run?.id ?? second.body?.run?.id
    const [ra, rb] = await Promise.all([
      waitRun(base, a, { spent, keep }),
      waitRun(base, b, { spent, keep }),
    ])
    return { group, note: `A=${ra.summary.runId}（${ra.summary.calls} 次）/ B=${rb.summary.runId}（${rb.summary.calls} 次）`, picked, missing, summary: ra.summary, extra: rb.summary }
  }

  const created = await request(base, '/api/outfit/runs', {
    method: 'POST',
    body: { title: `T6-${group.title}`, slots, channelId: channel.id, modelId, aspect, count: 1, start: true },
  })
  if (created.status !== 201) {
    return { group, note, summary: { runId: '', status: 'failed', calls: 0, cacheHits: 0, durationMs: 0, outputs: 0, review: null, stages: [], failures: [`建记录失败：${JSON.stringify(created.body)}`], errorMessage: '' } }
  }
  const runId = created.body?.run?.run?.id ?? created.body?.run?.id
  const { summary, canceled } = await waitRun(base, runId, { spent, keep })
  return { group, summary: canceled ? { ...summary, note: '预算保护取消' } : summary, note, picked, missing }
}

/** 直出任务（第 9 组）：轮询 /api/outfit/generate?id= */
async function waitJob(base, submitted, { group, note, picked, missing }) {
  const jobId = submitted?.job?.id
  if (jobId === undefined) {
    return { group, note, picked, missing, summary: { runId: '', status: 'failed', calls: 0, cacheHits: 0, durationMs: 0, outputs: 0, review: null, stages: [], failures: [`提交被拒：${JSON.stringify(submitted)}`], errorMessage: '' } }
  }
  const startedAt = Date.now()
  for (;;) {
    const { body } = await request(base, `/api/outfit/generate?id=${encodeURIComponent(jobId)}`)
    const job = body?.job ?? {}
    if (['succeeded', 'failed', 'canceled'].includes(job.status)) {
      const error = job.error ?? null
      return {
        group,
        note,
        picked,
        missing,
        summary: {
          runId: jobId,
          status: job.status,
          calls: 1,
          cacheHits: 0,
          durationMs: job.startedAt === undefined ? 0 : Date.now() - Date.parse(job.startedAt),
          outputs: (job.files ?? []).length,
          review: null,
          stages: [],
          failures: error === null ? [] : [`${error.kind}: ${error.message}`],
          errorMessage: error?.message ?? '',
        },
      }
    }
    if (Date.now() - startedAt > 300000) throw new Error(`等待超时：${jobId}`)
    await sleep(2000)
  }
}

async function smoke(base) {
  const group = { id: 0, title: '00 冒烟（mock）', slots: ['person.face', 'person.pose', 'product.top'] }
  const record = await runGroup(base, { ...group, mock: MOCK_MODEL }, { keep: Number.MAX_SAFE_INTEGER, spent: 0, aspect: DEFAULT_ASPECT, dryRun: false })
  const summary = record.summary
  if (summary === undefined) {
    console.error(`冒烟失败：${record.skipped}`)
    return 1
  }
  console.log(`冒烟 ${summary.status}：run=${summary.runId} 调用=${summary.calls} 耗时=${seconds(summary.durationMs)}`)
  return summary.status === 'succeeded' ? 0 : 1
}

async function main(argv) {
  const args = parseArgs(argv)
  const evidencePath = args.out === '' ? defaultEvidencePath() : args.out

  if (args.mode === 'smoke') return smoke(args.base)

  if (args.mode === 'report') {
    const evidence = await loadEvidence(evidencePath)
    if (evidence.groups.length === 0) {
      console.error(`没有证据文件：${evidencePath}（先跑 --run）`)
      return 1
    }
    console.log(renderTable(evidence.groups))
    return 0
  }

  const evidence = await loadEvidence(evidencePath)
  const done = new Set(evidence.groups.filter((record) => record.summary?.status === 'succeeded' || record.skipped !== undefined).map((record) => record.group.id))
  let spent = evidence.groups.reduce((sum, record) => sum + (record.summary?.calls ?? 0), 0)
  const groups = GROUPS.filter((group) => args.only === null || args.only.includes(group.id))

  for (const group of groups) {
    if (done.has(group.id)) {
      console.log(`第 ${group.id} 组已记录，跳过（--only 可指定重跑）`)
      continue
    }
    const verdict = budgetVerdict(spent, args.keep, group.expectCalls)
    if (!verdict.ok) {
      console.log(`预算保护：已花 ${spent} 次，上限 ${args.keep} 次，第 ${group.id} 组不再开跑`)
      break
    }
    process.stdout.write(`第 ${group.id} 组 ${group.title} … `)
    const record = await runGroup(args.base, group, { keep: args.keep, spent, aspect: args.aspect, dryRun: args.dryRun })
    spent += record.summary?.calls ?? 0
    evidence.groups = evidence.groups.filter((item) => item.group.id !== group.id)
    evidence.groups.push(record)
    evidence.groups.sort((a, b) => a.group.id - b.group.id)
    await saveEvidence(evidencePath, evidence)
    if (record.skipped !== undefined) console.log(`skipped（${record.skipped}）`)
    else console.log(`${record.summary.status} 调用 ${record.summary.calls} 次 / 缓存 ${record.summary.cacheHits} 次 / ${seconds(record.summary.durationMs)} / ${qaLine(record.summary)}`)
  }

  console.log(`\n证据：${evidencePath}`)
  console.log(`已花生图调用：${spent} 次（上限 ${args.keep}）`)
  return 0
}

const isMain = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href
if (isMain) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
