import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GenerationQueue } from '../src/providers/queue.js'
import { openChannels } from '../src/store/channels.js'
import { MOCK_CHANNEL_ID } from '../src/domain/channel.js'

/** @returns {Promise<{ dir: string, store: any, queue: any, channel: any, model: any }>} */
async function harness(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'outfit-queue-'))
  const store = await openChannels({ dir })
  const queue = new GenerationQueue({ store, concurrency: options.concurrency ?? 2 })
  const channel = store.getChannel(MOCK_CHANNEL_ID)
  const model = channel.models.find((item) => item.id === (options.modelId ?? 'mock-ok'))
  return { dir, store, queue, channel, model }
}

test('队列：mock 并发 2 跑 10 次，10 个独立目录、10 张不同字节、不串不覆盖', async () => {
  const h = await harness()
  try {
    /** @type {any[]} */
    const jobs = []
    for (let index = 0; index < 10; index += 1) {
      jobs.push(
        await h.queue.submit({
          channel: h.channel,
          model: h.model,
          prompt: `第 ${index} 张测试图`,
          refs: [],
          count: 1,
          latencyMs: 5,
        }),
      )
    }
    const settled = await Promise.all(jobs.map((job) => h.queue.whenSettled(job.id)))

    // 全部成功、每人一条独立目录、目录里正好 1 张图
    assert.equal(settled.filter((job) => job.status === 'succeeded').length, 10)
    const ids = new Set(settled.map((job) => job.id))
    assert.equal(ids.size, 10)
    const hashes = new Set()
    for (const job of settled) {
      const files = await readdir(join(h.dir, 'generations', job.id))
      assert.deepEqual(files.sort(), ['job.json', 'out-1.png'])
      const bytes = await readFile(join(h.dir, 'generations', job.id, 'out-1.png'))
      hashes.add(createHash('sha256').update(bytes).digest('hex'))
    }
    // 10 张图字节互不相同 —— 真的没有互相覆盖
    assert.equal(hashes.size, 10)

    const stats = h.queue.stats()
    assert.equal(stats.started, 10)
    assert.equal(stats.finished, 10)
    assert.ok(stats.peakInFlight <= 2, `并发峰值不该超过 2，实际 ${stats.peakInFlight}`)
    assert.ok(stats.peakInFlight >= 2, '应该真的并发跑过 2 个（否则并发没生效）')
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('队列：timeout 自动重试 1 次（共 2 次尝试），最终 failed 且分类保留', async () => {
  const h = await harness()
  try {
    const job = await h.queue.submit({ channel: h.channel, model: h.model, prompt: '注入超时', refs: [], simulate: 'timeout' })
    const settled = await h.queue.whenSettled(job.id)
    assert.equal(settled.status, 'failed')
    assert.equal(settled.error.kind, 'timeout')
    assert.equal(settled.attempts.length, 2)
    assert.equal(settled.attempts[0].ok, false)
    assert.equal(settled.attempts[1].kind, 'timeout')
    assert.match(settled.error.message, /超时|timeout/i)
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('队列：quota / auth / unsupported 一律不重试（只 1 次尝试）', async () => {
  const h = await harness()
  try {
    for (const kind of ['quota', 'auth', 'unsupported', 'policy']) {
      const job = await h.queue.submit({ channel: h.channel, model: h.model, prompt: '注入失败', refs: [], simulate: kind })
      const settled = await h.queue.whenSettled(job.id)
      assert.equal(settled.status, 'failed', `${kind} 应该失败`)
      assert.equal(settled.error.kind, kind, `${kind} 分类不该被改写`)
      assert.equal(settled.attempts.length, 1, `${kind} 不该重试`)
    }
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('队列：并发被夹在 1–2（传 9 也只放 2 个）', async () => {
  const h = await harness({ concurrency: 9 })
  try {
    assert.equal(h.queue.concurrency, 2)
    const job = await h.queue.submit({ channel: h.channel, model: h.model, prompt: 'one', refs: [] })
    const settled = await h.queue.whenSettled(job.id)
    assert.equal(settled.status, 'succeeded')
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('队列：一次出 3 张 → 3 个文件，序号连续，任务状态可查', async () => {
  const h = await harness()
  try {
    const job = await h.queue.submit({ channel: h.channel, model: h.model, prompt: '三张', refs: [], count: 3, size: '1024x1024' })
    const settled = await h.queue.whenSettled(job.id)
    assert.equal(settled.status, 'succeeded')
    assert.deepEqual(settled.files.map((file) => file.file), ['out-1.png', 'out-2.png', 'out-3.png'])
    const again = await h.queue.status(job.id)
    assert.equal(again.status, 'succeeded')
    assert.ok(Array.isArray(again.notes) && again.notes.length > 0, 'mock 应该说明「没联网、没花钱」')
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})

test('队列：重启后执行中的任务被标成 interrupted（不假成功）', async () => {
  const h = await harness()
  try {
    const job = await h.queue.submit({ channel: h.channel, model: h.model, prompt: '留个中间态', refs: [] })
    await h.queue.whenSettled(job.id)
    // 手改成一个「执行中」的现场，再重新 open 一次（模拟插件重启）
    await h.store.updateJob(job.id, { status: 'running', files: [] })
    const reopened = await openChannels({ dir: h.dir })
    const after = await reopened.readJob(job.id)
    assert.equal(after.status, 'interrupted')
    assert.match(after.error.message, /重启/)
  } finally {
    await rm(h.dir, { recursive: true, force: true })
  }
})
