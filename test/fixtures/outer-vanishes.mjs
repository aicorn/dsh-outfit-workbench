/**
 * 固定样例：「外套起初正确、加上装后消失」（验收主线的唯一数据来源）。
 *
 * 为什么要一个固定样例：这条 bug 的形态是**跨段**的——P1 与 P2 外套都对，P2 上装之后外套没了。
 * 只盖单段评分测不出来；必须有一条能重复生成的完整记录（mock 出图 + 假评审模型），
 * 让「定位到 P2 上装第 1 次 / 返工前后对照 / 九项指标」都能断言。
 *
 * 样例里的「图」是 mock 生成的 32×32 PNG（不联网、不花钱），
 * 「评审结论」由 `reviewStub()` 根据提示词里的标记返回——确定性、可复现。
 *
 * 三种剧情开关（`scenario`）：
 * - `outer-vanishes`（默认）：P2 上装之后外套消失，P3 看起来正常；
 * - `all-good`：每段都正常（用来验证「诊断说无缺陷」）；
 * - `contradictory`：证据自相矛盾（用来验证「诊断说无法确定」）。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GenerationQueue } from '../../src/providers/queue.js'
import { createPipeline } from '../../src/pipeline/index.js'
import { openChannels } from '../../src/store/channels.js'
import { openSettings } from '../../src/store/settings.js'
import { openStore } from '../../src/store/index.js'

/** 提示词目录（真实模板，不另造一份）。 */
export const PROMPTS_DIR = fileURLToPath(new URL('../../prompts', import.meta.url))

/** 一张合法的 1×1 PNG（够 sniffImageMime 认出来）。 */
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * 假评审模型：按提示词里的标记返回确定性结论。
 * @param {{ scenario?: 'outer-vanishes'|'all-good'|'contradictory', seen?: any[] }} [options]
 * @returns {typeof fetch}
 */
export function reviewStub(options = {}) {
  const scenario = options.scenario ?? 'outer-vanishes'
  const seen = options.seen ?? []
  return async (_url, init) => {
    const body = JSON.parse(init.body)
    const text = body.messages[0].content.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
    seen.push({ text, images: body.messages[0].content.filter((part) => part.type === 'image_url').length })
    /** @returns {Response} */
    const answer = (payload) => Response.json({ choices: [{ message: { content: JSON.stringify(payload) } }] })

    // 全流程诊断（提示词里有「完整过程」）
    if (text.includes('完整过程')) {
      if (scenario === 'all-good') {
        return answer({ defectType: 'none', defectStage: 'unknown', evidence: '各段产物都正常', likelyCause: '无', reworkSuggestion: '不需要返工', confidence: 'certain' })
      }
      if (scenario === 'contradictory') {
        return answer({ defectType: 'garment_gone', defectStage: 'unknown', evidence: '外套既在又不在', likelyCause: '看不准', reworkSuggestion: '以人工判断为准', confidence: 'uncertain' })
      }
      return answer({
        defectType: 'garment_gone',
        defectStage: 'P2',
        evidence: 'P2 外套那一段产物里外套还在；加上装之后外套消失',
        likelyCause: '上装生成覆盖了已有外套区域',
        reworkSuggestion: '从 P2 上装那一段返工，或在提示词里强调保留已有衣物',
        confidence: 'certain',
      })
    }
    // 逐段评分
    if (text.includes('人脸、姿势和人体')) {
      return answer({ score: 4, note: '身份与姿势基本一致', defectType: 'none', defectStage: 'unknown', evidence: '脸与姿势都在', reworkSuggestion: '不需要', confidence: 'certain' })
    }
    if (text.includes('款式颜色、原有衣物和人物保留')) {
      if (scenario !== 'all-good' && text.includes('上装')) {
        return answer({
          score: 2,
          note: '新上装对，但之前的外套不见了',
          defectType: 'garment_gone',
          defectStage: 'P2',
          evidence: '外套阶段产物里有外套；这一轮之后外套没了',
          reworkSuggestion: '从这一轮返工（保留已有外套）',
          confidence: 'certain',
        })
      }
      return answer({ score: 5, note: '这一件与商品图一致，已有衣物与人物都在', defectType: 'none', defectStage: 'unknown', evidence: '款式颜色一致', reworkSuggestion: '不需要', confidence: 'certain' })
    }
    if (text.includes('环境、光照及主体保留')) {
      return answer({ score: 4, note: '背景与光照接近环境图，人物没变', defectType: 'none', defectStage: 'unknown', evidence: '主体完好', reworkSuggestion: '不需要', confidence: 'certain' })
    }
    // P4 整单评审
    return answer({
      face_match: scenario === 'all-good' ? 0.92 : 0.8,
      garment_fidelity: [{ category: '外套', score: scenario === 'all-good' ? 0.9 : 0.5 }],
      pose_match: 0.9,
      artifacts: [],
      verdict: scenario === 'all-good' ? 'pass' : 'fail',
      reason: scenario === 'all-good' ? '整体可用' : '外套不像 / 丢失',
    })
  }
}

/**
 * 起一个临时世界（store / channels / settings / pipeline）。
 * @param {{ scenario?: 'outer-vanishes'|'all-good'|'contradictory', promptsDir?: string }} [options]
 * @returns {Promise<any>}
 */
export async function createWorld(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-evaluate-'))
  const store = await openStore({ dir })
  const channels = await openChannels({ dir })
  const settings = await openSettings({ dir })
  const seen = []
  const queue = new GenerationQueue({ store: channels, concurrency: 2 })
  const pipeline = await createPipeline({
    store,
    channels,
    settings,
    queue,
    dataDir: dir,
    promptsDir: options.promptsDir ?? PROMPTS_DIR,
    fetchImpl: reviewStub({ scenario: options.scenario ?? 'outer-vanishes', seen }),
  })
  await settings.setReview({ endpoint: 'https://review.local/v1', model: 'stub-vision', key: 'k', enabled: true })

  let counter = 0
  const addAsset = async (slot) => {
    counter += 1
    const id = `asset-${slot.replace(/\./g, '-')}-${counter}`
    await store.addAsset({
      id,
      slot,
      tags: [],
      files: { original: 'original.png', preview: 'original.png', thumb: 'original.png' },
      fileName: `${slot}.png`,
      source: 'upload',
      createdAt: new Date().toISOString(),
    })
    await store.putAssetFile(id, 'original.png', PNG)
    return id
  }

  const slots = {
    'person.face': await addAsset('person.face'),
    'person.pose': await addAsset('person.pose'),
    'product.outer': await addAsset('product.outer'),
    'product.top': await addAsset('product.top'),
  }

  /**
   * 建一条记录并跑完。
   * @param {{ count?: number, withEnv?: boolean, slotsOverride?: Record<string, string> }} [input]
   * @returns {Promise<{ run: any, detail: any }>}
   */
  const runOnce = async (input = {}) => {
    const useSlots = input.slotsOverride ?? { ...slots }
    if (input.withEnv === true && input.slotsOverride === undefined) {
      useSlots['scene.env'] = await addAsset('scene.env')
    }
    const created = await pipeline.createRun({
      slots: useSlots,
      channelId: 'channel-mock',
      modelId: 'mock-ok',
      aspect: '3:4',
      count: input.count ?? 1,
    })
    await pipeline.start(created.run.id)
    await pipeline.whenSettled(created.run.id)
    return { run: store.getRun(created.run.id), detail: pipeline.detail(created.run.id) }
  }

  return {
    dir,
    store,
    channels,
    settings,
    queue,
    pipeline,
    slots,
    seen,
    addAsset,
    runOnce,
    close: async () => {
      await rm(dir, { recursive: true, force: true })
    },
  }
}
