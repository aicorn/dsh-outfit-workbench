import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('plugin: 宿主半导出 name / inject / apply，apply 注册健康检查路由', async () => {
  const host = await import('../src/index.js')
  assert.equal(host.name, 'outfit-studio')
  assert.deepEqual(host.inject, ['webServer'])
  assert.equal(typeof host.apply, 'function')
  assert.equal(host.HEALTH_PATH, '/api/outfit/health')

  const registered = []
  const disposers = []
  let effectLabel = ''
  const ctx = {
    webServer: {
      register(route) {
        registered.push(route)
        const dispose = () => {}
        disposers.push(dispose)
        return dispose
      },
    },
    effect(fn, label) {
      effectLabel = label
      fn()
    },
  }

  host.apply(ctx)
  assert.equal(registered.length, host.createRoutes({ getStore: async () => null }).length, 'apply 必须注册 createRoutes 的全部路由')
  assert.ok(registered.some((route) => route.path === '/api/outfit/health'), '健康检查必须在路由表里')
  assert.ok(registered.some((route) => route.path === '/api/outfit/gallery'), '图库快照必须在路由表里（T2）')
  assert.ok(registered.every((route) => route.kind === 'exact'), 'DSH webServer 只支持 exact 路径')
  assert.match(effectLabel, /outfit-studio/)
})

test('plugin: 健康检查返回 ok + 版本，非回环地址 403', async () => {
  const { healthHandler, VERSION } = await import('../src/index.js')

  const makeRes = () => {
    const res = {
      statusCode: 0,
      headers: {},
      body: '',
      writeHead(status, headers) {
        this.statusCode = status
        this.headers = headers ?? {}
      },
      end(body) {
        this.body += body ?? ''
      },
    }
    return res
  }

  const okRes = makeRes()
  healthHandler({ method: 'GET', socket: { remoteAddress: '127.0.0.1' } }, okRes)
  assert.equal(okRes.statusCode, 200)
  const payload = JSON.parse(okRes.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.version, VERSION)

  const forbidden = makeRes()
  healthHandler({ method: 'GET', socket: { remoteAddress: '10.0.0.8' } }, forbidden)
  assert.equal(forbidden.statusCode, 403)
})

test('plugin: 场景注册契约（§13.6）：预设 id / [scene] [home] / 面板 key 三处必须一致', async () => {
  const patch = await readFile(join(REPO_ROOT, 'cordis.patch.yml'), 'utf8')
  const clientSource = await readFile(join(REPO_ROOT, 'src', 'web', 'client.js'), 'utf8')

  // 预设：id=outfit，description 以 [scene] 开头并带 [home]
  assert.match(patch, /id:\s*outfit\b/, 'cordis.patch.yml 里要有 config.id: outfit')
  assert.match(patch, /description:\s*'\[scene\] \[home\]/, "description 必须以 '[scene] [home]' 开头")
  assert.match(patch, /name:\s*'@deepseek-ai\/dsh-agent-preset'/, '场景必须插 agent-preset')
  // 面板 key 跟预设 id 对上，否则点场景落回普通聊天窗口（白屏都没提示）
  assert.match(clientSource, /workbench\.scene-home\.outfit/, 'client 面板 key 必须是 workbench.scene-home.<预设 id>')
  assert.match(clientSource, /width: '100%'/, '面板要自己撑满（§13.6）')
  assert.match(clientSource, /alignSelf: 'stretch'/, '面板要自己撑满（§13.6）')
})

test('plugin: 客户端模块能加载并注册图库面板（T2 起不再是占位）', async () => {
  const clientPath = join(REPO_ROOT, 'src', 'web', 'client.js')
  const source = await readFile(clientPath, 'utf8')
  assert.match(source, /__ModuleLoader__/, '客户端必须通过 __ModuleLoader__.load 注册')
  assert.match(source, /穿搭图库/, '面板标题应是真图库')

  /** @type {any} */
  let captured = null
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) {
        captured = definition
      },
    },
  }

  try {
    await import(`${pathToFileURL(clientPath).href}?t=${Date.now()}`)
  } finally {
    // 保留 window 到断言完再清，避免模块内后续访问报错
  }

  assert.ok(captured, '模块没有被 __ModuleLoader__ 接住')
  assert.equal(captured.id, 'dsh-outfit-studio')

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
  }
  const moduleReturn = captured.factory((id) => {
    if (id === 'react') return React
    throw new Error(`客户端不该 require 其他模块：${id}`)
  })

  assert.deepEqual(moduleReturn.inject, ['slots'])

  const panels = []
  const ctx = {
    slots: {
      inject(name, factory) {
        return factory()
      },
      register(slot, component) {
        panels.push({ slot, component })
        return () => {}
      },
    },
    effect(fn) {
      fn()
    },
  }

  moduleReturn.apply(ctx)
  assert.equal(panels.length, 1)
  assert.equal(panels[0].slot.name, 'main')
  assert.equal(panels[0].slot.key, 'workbench.scene-home.outfit')
  assert.equal(typeof panels[0].component, 'function', '注册进来的应该是图库组件')
  assert.equal(typeof moduleReturn.__internals.fitWithin, 'function', '图像算法要能被 Node 单测引用')

  delete globalThis.window
})
