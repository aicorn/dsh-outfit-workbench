/**
 * 原子写：先写同目录临时文件并 fsync，再 rename 覆盖目标文件。
 * 进程在写一半时崩掉，只会留下一个 `.tmp-*` 垃圾，目标文件仍是上一次完整内容。
 *
 * **Windows 注意（T5 真机踩到）**：`rename` 覆盖一个「此刻被别的句柄打开着」的文件会回
 * `EPERM` / `EACCES` / `EBUSY`（杀软扫描、面板轮询读取、另一个进程刚好在写都可能撞上）。
 * 这个错误以前会一路冒到流水线，把整条生成记录判成失败。所以这里：
 *   1. 对这几个错误**退避重试**；
 *   2. 还不行就退化「复制覆盖 + 删临时文件」（不是原子的，但比失败强，且数据一致）；
 *   3. 最后才抛错，并把错误码留在消息里，方便下次排错。
 */
import { copyFile, open, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join, basename } from 'node:path'

/** 这些错误码说明「目标文件被占用」，重试有意义。 */
export const RETRYABLE_RENAME_CODES = Object.freeze(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY', 'EEXIST'])

/** 默认重试参数（总等待 ≈ 25+50+100+200+400+400+400 ≈ 1.6s）。 */
export const RENAME_RETRY = Object.freeze({ attempts: 8, baseDelayMs: 25, maxDelayMs: 400 })

/**
 * 同目录临时文件路径（必须同目录，跨盘 rename 不是原子操作）。
 * @param {string} filePath
 * @returns {string}
 */
export function tempPathFor(filePath) {
  return join(dirname(filePath), `${basename(filePath)}.tmp-${process.pid}-${randomUUID()}`)
}

/**
 * 睡一会儿（重试退避用）。
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 把临时文件搬到目标路径：先重试 rename，再退化复制覆盖。
 *
 * @param {string} from 临时文件
 * @param {string} to 目标文件
 * @param {{
 *   attempts?: number,
 *   baseDelayMs?: number,
 *   maxDelayMs?: number,
 *   renameImpl?: (from: string, to: string) => Promise<void>,
 *   copyImpl?: (from: string, to: string) => Promise<void>,
 *   sleepImpl?: (ms: number) => Promise<void>,
 * }} [options] 测试可注入假实现
 * @returns {Promise<{ mode: 'rename' | 'copy', retries: number }>}
 */
export async function replaceFile(from, to, options = {}) {
  const attempts = Math.max(1, Number(options.attempts ?? RENAME_RETRY.attempts))
  const baseDelayMs = Math.max(0, Number(options.baseDelayMs ?? RENAME_RETRY.baseDelayMs))
  const maxDelayMs = Math.max(baseDelayMs, Number(options.maxDelayMs ?? RENAME_RETRY.maxDelayMs))
  const renameImpl = options.renameImpl ?? rename
  const copyImpl = options.copyImpl ?? copyFile
  const sleepImpl = options.sleepImpl ?? sleep

  /** @type {any} */
  let lastError = null
  let retries = 0
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await renameImpl(from, to)
      return { mode: 'rename', retries }
    } catch (error) {
      lastError = error
      const code = /** @type {any} */ (error)?.code
      if (!RETRYABLE_RENAME_CODES.includes(code)) break
      retries += 1
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(attempt, 6))
      if (delay > 0) await sleepImpl(delay)
    }
  }

  // rename 一直被占用：退化「复制覆盖」（内容正确，只是短暂不原子）。
  try {
    await copyImpl(from, to)
    await rm(from, { force: true })
    return { mode: 'copy', retries }
  } catch (copyError) {
    lastError = copyError
  }

  const code = /** @type {any} */ (lastError)?.code
  const message = /** @type {any} */ (lastError)?.message ?? String(lastError)
  throw new Error(
    `写文件失败（${code ?? '未知错误'}）：临时文件搬到 ${to} 时一直被占用，已经重试 ${retries} 次并尝试复制覆盖。原始错误：${message}`,
    { cause: lastError },
  )
}

/**
 * 原子写文本。
 * @param {string} filePath
 * @param {string} text
 * @returns {Promise<void>}
 */
export async function writeTextAtomic(filePath, text) {
  const tempPath = tempPathFor(filePath)
  const handle = await open(tempPath, 'w')
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
  await handle.close()
  try {
    await replaceFile(tempPath, filePath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * 原子写二进制（素材原图 / 缩略图）。
 * @param {string} filePath
 * @param {Buffer|Uint8Array|string} data
 * @returns {Promise<void>}
 */
export async function writeBinaryAtomic(filePath, data) {
  const tempPath = tempPathFor(filePath)
  const handle = await open(tempPath, 'w')
  try {
    await handle.writeFile(data)
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
  await handle.close()
  try {
    await replaceFile(tempPath, filePath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * 原子写 JSON（2 空格缩进 + 结尾换行，diff 友好）。
 * @param {string} filePath
 * @param {unknown} value
 * @returns {Promise<void>}
 */
export async function writeJsonAtomic(filePath, value) {
  await writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`)
}
