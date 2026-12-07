/**
 * 槽位解析：一句话需求 → 「槽位 → 素材」+ 缺哪些（T5，架构 §9.2）。
 *
 * 分工（架构 §9.1）：**理解自然语言是 agent 的活**，这里只做确定性匹配——
 * 按槽位过滤 + 标签 / 文件名关键词打分 + 最近上传兜底。
 * 好处：不调模型、不产生额外调用、可以在测试里逐条断言；策略（缺件怎么问、怎么降级）写在
 * `skills/outfit-designer/SKILL.md` 里，改风格不用改这里。
 */
import { SLOTS } from '../domain/slots.js'

/** 缺了就跑不起来的槽位（没有脸 / 没有姿势，P1 无从下手）。 */
export const AUTO_SLOTS = Object.freeze(['person.face', 'person.pose'])

/** 可有可无：缺了只降级，不算「缺件」，也不该拿它去问用户。 */
export const OPTIONAL_SLOTS = Object.freeze(['scene.env', 'style.ref'])

/**
 * 槽位中文名。与 `src/pipeline/index.js` 的 `SLOT_LABELS` 保持字面一致
 * （那边只管商品槽位；`test/tools.test.js` 有一条断言防止两边漂移）。
 */
export const SLOT_TEXT = Object.freeze({
  'product.outer': '外套',
  'product.top': '上装',
  'product.bottom': '下装',
  'product.shoes': '鞋',
  'product.hat': '帽',
  'product.socks': '袜',
  'product.bag': '包',
  'product.accessory': '配饰',
  'person.face': '正脸',
  'person.pose': '姿势',
  'scene.env': '环境',
  'style.ref': '风格参考',
  output: '结果',
})

/** 商品槽位（P2 换装的对象，能拿来说「用这件顶上」的只有它们）。 */
export const PRODUCT_SLOTS = Object.freeze(SLOTS.filter((slot) => slot.startsWith('product.')))

/**
 * 需求里出现这些词，就认为用户点名了这个槽位——**哪怕图库里一张都没有**。
 * 为什么：用户说「用这件上装配这条裤子」，上装没图时必须问一句，
 * 而不是悄悄只拿裤子去跑（那是替用户改需求）。
 */
export const SLOT_HINTS = Object.freeze([
  { slot: 'product.outer', re: /外套|大衣|夹克|风衣|羽绒|马甲/ },
  { slot: 'product.top', re: /上装|上衣|衬衫|t恤|Ｔ恤|毛衣|卫衣|polo|针织衫|打底/i },
  { slot: 'product.bottom', re: /下装|裤子|黑裤|牛仔褲|牛仔裤|短裤|长裤|西裤|裙/ },
  { slot: 'product.shoes', re: /鞋|靴/ },
  { slot: 'product.hat', re: /帽/ },
  { slot: 'product.socks', re: /袜/ },
  { slot: 'product.bag', re: /包|手袋/i },
  { slot: 'product.accessory', re: /配饰|项链|耳环|围巾|腰带|墨镜/ },
])

/**
 * @param {unknown} slot
 * @returns {string}
 */
export function slotText(slot) {
  return SLOT_TEXT[/** @type {string} */ (slot)] ?? String(slot ?? '')
}

/**
 * 把一句中文 / 中英混合需求拆成比对用的词：拉丁词 + 中文二元组。
 *
 * 为什么用二元组：「蓝色牛仔外套」拆成 蓝色/色牛/牛仔/仔外/外套，
 * 标签里只写了「牛仔」也能对上；不用分词库（零依赖）。
 *
 * @param {unknown} input
 * @returns {string[]}
 */
export function tokenize(input) {
  const text = String(input ?? '')
    .toLowerCase()
    .trim()
  if (text === '') return []
  const latin = text.split(/[^a-z0-9]+/).filter((token) => token.length >= 2)
  const runs = text.match(/[\u4e00-\u9fff]+/g) ?? []
  /** @type {string[]} */
  const grams = []
  for (const run of runs) {
    if (run.length <= 2) {
      grams.push(run)
      continue
    }
    for (let index = 0; index + 2 <= run.length; index += 1) grams.push(run.slice(index, index + 2))
  }
  return [...new Set([...latin, ...grams])]
}

/**
 * 给一张素材按「标签 + 文件名」打分：标签命中 2 分（完全相同 3 分），文件名命中 1 分。
 *
 * 标签双向包含：用户说「黑裤」，标签只写了「黑」也要算命中；用户说「牛仔」，标签「牛仔外套」也算。
 * 不做同义词典（零依赖），同义词靠 agent 在 need 里换措辞。
 *
 * @param {any} asset
 * @param {string[]} tagNames 该素材的标签名（小写）
 * @param {string[]} tokens
 * @returns {{ score: number, matched: string[] }}
 */
export function scoreAsset(asset, tagNames, tokens) {
  const fileName = String(asset?.fileName ?? '').toLowerCase()
  const tags = tagNames.map((name) => String(name).toLowerCase()).filter((name) => name !== '')
  /** @type {string[]} */
  const matched = []
  let score = 0
  for (const token of tokens) {
    const tagHit = tags.find((name) => name === token || name.includes(token) || token.includes(name))
    if (tagHit !== undefined) {
      score += tagHit === token ? 3 : 2
      matched.push(token)
      continue
    }
    if (fileName.includes(token)) {
      score += 1
      matched.push(token)
    }
  }
  return { score, matched }
}

/**
 * 槽位里挑一张：分高者胜，同分取最近上传的（用户刚拖进来的通常就是想用的那张）。
 * @param {any[]} candidates
 * @param {string[]} tokens
 * @param {(asset: any) => string[]} tagNamesOf
 * @returns {{ asset: any, score: number, matched: string[] } | null}
 */
export function pickForSlot(candidates, tokens, tagNamesOf) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null
  let best = null
  for (const asset of candidates) {
    const { score, matched } = scoreAsset(asset, tagNamesOf(asset), tokens)
    const candidate = { asset, score, matched }
    if (best === null) {
      best = candidate
      continue
    }
    if (score > best.score) best = candidate
    else if (score === best.score && String(asset.createdAt ?? '') > String(best.asset.createdAt ?? '')) best = candidate
  }
  return best
}

/**
 * 解析需求：要哪些槽位、每个用哪张、缺哪些、和「只问 1 个问题」的那一句话。
 *
 * @param {{
 *   need: string,
 *   slots?: string[],
 *   assets: any[],
 *   tagNamesOf: (asset: any) => string[],
 * }} input `assets` 里应当已排除归档素材；`slots` 是 agent 明确点名的槽位。
 * @returns {{
 *   picks: Array<{ slot: string, assetId: string, name: string, tags: string, score: number, matched: string, auto: boolean }>,
 *   missing: Array<{ slot: string, text: string, reason: string }>,
 *   degraded: Array<{ slot: string, text: string, note: string }>,
 *   notes: string[],
 *   question: string,
 *   ready: boolean,
 * }}
 */
export function resolveSlots(input) {
  const need = String(input?.need ?? '')
  const tokens = tokenize(need)
  const assets = Array.isArray(input?.assets) ? input.assets : []
  const tagNamesOf = input?.tagNamesOf ?? (() => [])
  const named = Array.isArray(input?.slots) ? input.slots.filter((slot) => SLOTS.includes(slot)) : []

  /** @type {Map<string, any>} */
  const bySlot = new Map()
  for (const asset of assets) {
    if (asset?.archived === true) continue
    const list = bySlot.get(asset.slot) ?? []
    list.push(asset)
    bySlot.set(asset.slot, list)
  }

  /** @type {any[]} */
  const picks = []
  /** @type {any[]} */
  const missing = []
  /** @type {any[]} */
  const degraded = []

  /** @type {Set<string>} */
  const targets = new Set()
  for (const slot of named) targets.add(slot)
  // ① 用户话里点名的商品类别（哪怕图里没有，也要算「用户要这件」）。
  for (const hint of SLOT_HINTS) {
    if (hint.re.test(need)) targets.add(hint.slot)
  }
  // ② 没点名时：哪件商品的标签 / 文件名对得上这句话，就认为用户要的就是它（分 > 0 才算）。
  for (const slot of PRODUCT_SLOTS) {
    if (targets.has(slot)) continue
    const best = pickForSlot(bySlot.get(slot) ?? [], tokens, tagNamesOf)
    if (best !== null && best.score > 0) targets.add(slot)
  }
  // 一句话里一件商品都没对上的（例如「这件上衣配这条裤子」而素材没有标签）：
  // 退一步用现有的上装 / 下装（最多两件），并在说明里标出来，别一句话就卡死。
  let garmentFallback = false
  if (![...targets].some((slot) => slot.startsWith('product.'))) {
    for (const slot of ['product.top', 'product.bottom']) {
      if ((bySlot.get(slot) ?? []).length > 0) {
        targets.add(slot)
        garmentFallback = true
      }
    }
  }
  // 提到「街头 / 雨夜 / 场景 / 背景」这类词时才带上环境图；否则不擅自加。
  if (/雨|夜|街|棚|景|背景|外景|室内|咖啡|地铁|海边|雪|阳光|灯/i.test(need)) targets.add('scene.env')
  for (const slot of AUTO_SLOTS) targets.add(slot)

  for (const slot of targets) {
    const candidates = bySlot.get(slot) ?? []
    const best = pickForSlot(candidates, tokens, tagNamesOf)
    if (best === null) {
      if (OPTIONAL_SLOTS.includes(slot)) {
        degraded.push({ slot, text: slotText(slot), note: '没有可用的环境图，P3 走棚拍兜底（不阻塞）' })
      } else {
        missing.push({ slot, text: slotText(slot), reason: candidates.length === 0 ? '图库里一张都没有' : '都不可用' })
      }
      continue
    }
    const auto = AUTO_SLOTS.includes(slot) && !named.includes(slot)
    picks.push({
      slot,
      assetId: best.asset.id,
      name: String(best.asset.fileName ?? best.asset.id),
      tags: tagNamesOf(best.asset).join(' / '),
      score: best.score,
      matched: best.matched.join('、'),
      auto,
    })
  }

  // 一件商品都没有：P2 无从下手（架构 §3.1「至少一件上装或下装」）。
  const hasGarment = picks.some((pick) => pick.slot === 'product.top' || pick.slot === 'product.bottom')
  const garmentMissing = missing.some((item) => item.slot === 'product.top' || item.slot === 'product.bottom')
  if (!hasGarment && !garmentMissing) {
    missing.push({ slot: 'product.top', text: '上装或下装（至少一件商品）', reason: '一件商品都没挑到' })
  }

  /** @type {string[]} */
  const notes = []
  if (garmentFallback) notes.push('没从这句话里认出具体是哪件商品，先按图库里现有的上装 / 下装跑；不对就点名要哪件')
  if (tokens.length === 0) notes.push('需求里没有可比对的关键词，按「最近上传」挑的素材')
  for (const pick of picks) {
    if (pick.tags === '') notes.push(`「${pick.name}」没有标签，颜色 / 版型只能靠模型猜，建议补标签`)
  }
  for (const item of degraded) notes.push(item.note)

  return {
    picks,
    missing,
    degraded,
    notes,
    question: buildQuestion(missing, bySlot, tagNamesOf, picks),
    ready: missing.length === 0,
  }
}

/**
 * 「只问 1 个问题」的生成器：只针对**第一个**缺件，给 2~3 个能直接回答的选项。
 * 一个问号，不连环追问（skill 里写死了这条规矩，这里保证工具只吐一句）。
 *
 * @param {Array<{ slot: string, text: string, reason: string }>} missing
 * @param {Map<string, any[]>} bySlot
 * @param {(asset: any) => string[]} tagNamesOf
 * @param {any[]} picks 已经挑中的
 * @returns {string}
 */
export function buildQuestion(missing, bySlot, tagNamesOf, picks) {
  if (!Array.isArray(missing) || missing.length === 0) return ''
  const first = missing[0]
  const taken = new Set(picks.map((pick) => pick.slot))
  const alternatives = PRODUCT_SLOTS.filter((slot) => slot !== first.slot && !taken.has(slot) && (bySlot.get(slot) ?? []).length > 0)
  if (first.slot === 'product.top' || first.slot === 'product.bottom') {
    const altLabels = alternatives.slice(0, 2).map((slot) => `「${slotText(slot)}」`)
    if (altLabels.length > 0) {
      return `还缺${first.text}：要不要先用已有的${altLabels.join('或')}顶上，还是你先往图库补一张${first.text}？`
    }
    return `图库里还没有${first.text}：先往图库拖一张进来，还是就按现有素材先跑（效果可能不对）？`
  }
  const alternative = alternatives.slice(0, 2).map((slot) => `「${slotText(slot)}」`)
  const tip = alternative.length > 0 ? `，或者先用${alternative.join('或')}凑` : ''
  return `还缺${first.text}（${first.reason}）：你先往图库补一张${first.text}${tip}？`
}
