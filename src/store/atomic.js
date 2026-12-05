/**
 * 原子写：先写同目录临时文件并 fsync，再 rename 覆盖目标文件。
 * 进程在写一半时崩掉，只会留下一个 `.tmp-*` 垃圾，目标文件仍是上一次完整内容。
 */
import { open, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join, basename } from 'node:path'

/**
 * 同目录临时文件路径（必须同目录，跨盘 rename 不是原子操作）。
 * @param {string} filePath
 * @returns {string}
 */
export function tempPathFor(filePath) {
  return join(dirname(filePath), `${basename(filePath)}.tmp-${process.pid}-${randomUUID()}`)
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
    await rename(tempPath, filePath)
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
    await rename(tempPath, filePath)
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
