/**
 * 提示词模板：外置 `prompts/*.md`，按版本号管理（架构 §5.4、流水线 §2）。
 *
 * 文件格式（第一段是元信息，`---` 之后是模板正文）：
 *
 * ```text
 * model: P1
 * version: p1-v1
 * ---
 * 正文，可用 {{aspect}} 这样的占位符
 * ```
 *
 * 为什么版本号写在文件里而不是代码里：改风格只需改 md，改完把 `version` 动一下，
 * 模特底图缓存自动失效（否则会拿到旧底图却不知道该重跑）。
 */
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { STAGES } from '../domain/recipe.js'
import { OutfitError } from '../domain/errors.js'

/** 段 → 模板文件名（顺序固定，缺一个就报错，不猜）。 */
export const PROMPT_FILES = Object.freeze({
  P1: 'p1-base.md',
  P2: 'p2-garment.md',
  P3: 'p3-scene.md',
  P4: 'p4-review.md',
})

/**
 * 解析一个模板文件（纯函数，测试直接喂字符串）。
 * @param {string} text
 * @param {string} [fileName]
 * @returns {{ model: string, version: string, body: string }}
 */
export function parsePromptTemplate(text, fileName = 'prompt.md') {
  const normalized = String(text).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const meta = {}
  let index = 0
  let sawSeparator = false
  for (; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line === '---') {
      sawSeparator = true
      index += 1
      break
    }
    if (line === '' || line.startsWith('#')) continue
    const match = /^([a-zA-Z][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (match === null) {
      throw new OutfitError('prompt-invalid', `${fileName} 的头部不是「key: value」：${line}`, { fileName, line })
    }
    meta[match[1].toLowerCase()] = match[2].trim()
  }
  if (!sawSeparator) {
    throw new OutfitError('prompt-invalid', `${fileName} 缺少元信息分隔行「---」`, { fileName })
  }
  const version = meta.version ?? ''
  if (version === '') {
    throw new OutfitError('prompt-invalid', `${fileName} 缺少 version（缓存靠它失效）`, { fileName })
  }
  const body = lines.slice(index).join('\n').trim()
  if (body === '') {
    throw new OutfitError('prompt-invalid', `${fileName} 正文是空的`, { fileName })
  }
  return { model: meta.model ?? '', version, body }
}

/**
 * 读一整套模板（四个文件；少一个就报错）。
 * @param {string} dir prompts 目录
 * @returns {Promise<Record<string, { model: string, version: string, body: string }>>}
 */
export async function loadPromptSet(dir) {
  /** @type {Record<string, any>} */
  const set = {}
  for (const stage of STAGES) {
    const fileName = PROMPT_FILES[stage]
    let text
    try {
      text = await readFile(join(dir, fileName), 'utf8')
    } catch (error) {
      throw new OutfitError(
        'prompt-missing',
        `取不到提示词模板 ${fileName}（${dir}）：${/** @type {Error} */ (error).message}`,
        { dir, fileName },
      )
    }
    set[stage] = parsePromptTemplate(text, fileName)
  }
  return set
}

/**
 * 整套模板的版本串（放进 Recipe 快照，作为「这次用的是哪版」的证据）。
 * @param {Record<string, { version: string }>} set
 * @returns {string}
 */
export function promptVersionOf(set) {
  return STAGES.map((stage) => set[stage]?.version ?? '?').join('+')
}

/**
 * 某一段的模板版本（P1 的缓存键只用 P1 的版本）。
 * @param {Record<string, { version: string }>} set
 * @param {string} stage
 * @returns {string}
 */
export function stagePromptVersion(set, stage) {
  return set[stage]?.version ?? '?'
}

/**
 * 渲染占位符：`{{name}}` → vars[name]。没给值的占位符原样留着（一眼能看出漏填）。
 * @param {string} body
 * @param {Record<string, string|number>} vars
 * @returns {string}
 */
export function renderTemplate(body, vars = {}) {
  return String(body).replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (whole, name) => {
    const value = vars[name]
    return value === undefined || value === null ? whole : String(value)
  })
}

/**
 * 模板目录里的文件名清单（面板「模板版本」一栏与测试用）。
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
export async function listPromptFiles(dir) {
  const names = await readdir(dir).catch(() => [])
  return names.filter((name) => name.endsWith('.md')).sort()
}
