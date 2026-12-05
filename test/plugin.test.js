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
  assert.equal(registered.length, 1)
  assert.equal(registered[0].path, '/api/outfit/health')
  assert.equal(registered[0].handler, host.healthHandler)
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

test('plugin: 客户端模块能加载并注册占位面板', async () => {
  const clientPath = join(REPO_ROOT, 'src', 'web', 'client.js')
  const source = await readFile(clientPath, 'utf8')
  assert.match(source, /__ModuleLoader__/, '客户端必须通过 __ModuleLoader__.load 注册')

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
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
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
  assert.equal(panels[0].slot.key, 'outfit.studio')

  // 组件能渲染出占位文案
  const tree = panels[0].component({})
  const texts = []
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (typeof node === 'string') {
      texts.push(node)
      return
    }
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (node.children) for (const child of node.children) walk(child)
  }
  walk(tree)
  const rendered = texts.join(' ')
  assert.match(rendered, /占位面板/)
  assert.match(rendered, /T1/)

  delete globalThis.window
})
