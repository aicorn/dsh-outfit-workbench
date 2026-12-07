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

test('plugin: 渠道页签的组件能在假 React 里渲染出来（不崩、文案对）', async () => {
  const clientPath = join(REPO_ROOT, 'src', 'web', 'client.js')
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
    assert.ok(captured, '模块没有被 __ModuleLoader__ 接住')
    const React = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
      useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect: () => {},
      useMemo: (factory) => factory(),
      useCallback: (fn) => fn,
    }
    const moduleReturn = captured.factory((id) => {
      if (id === 'react') return React
      throw new Error(`客户端不该 require 其他模块：${id}`)
    })
    const { StudioPanel, GeneratePanel, ChannelSettingsDrawer, ChannelRow, ChannelFormDrawer, capabilityChips, modelOptions, jobStatusText, isJobActive } = moduleReturn.__internals

    /** 渲染出来的文本节点（用来断言文案真的出现了）。 */
    const texts = []
    /**
     * 递归「渲染」：函数组件直接调用，字符串继续下钻。
     * @param {any} node
     */
    const render = (node) => {
      if (node === null || node === undefined || node === true || node === false) return
      if (Array.isArray(node)) {
        for (const child of node) render(child)
        return
      }
      if (typeof node !== 'object') {
        texts.push(String(node))
        return
      }
      if (typeof node.type === 'function') {
        render(node.type({ ...node.props, children: node.children }))
        return
      }
      for (const child of node.children) render(child)
    }

    const capability = { text2img: true, multiRef: true, refMax: 5, mask: true, sizeStyle: 'tier', maxCount: 4 }
    const snapshot = {
      channels: [
        {
          id: 'channel-mock',
          name: '内置 mock',
          endpoint: 'mock://no-network',
          keyMasked: '',
          hasKey: true,
          isMock: true,
          enabled: true,
          usable: true,
          models: [
            { id: 'mock-ok', family: 'mock', capability, capabilityNote: '文生图 · 参考图 ≤5 · 多图 · mask · 一次 ≤4 张' },
            {
              id: 'mock-ref1',
              family: 'mock',
              capability: { text2img: true, multiRef: false, refMax: 1, mask: false, sizeStyle: 'tier', maxCount: 1 },
              capabilityNote: '文生图 · 参考图 ≤1 · 一次 ≤1 张',
            },
          ],
        },
        {
          id: 'channel-real',
          name: '我的代理',
          endpoint: 'https://api.example.com/v1',
          keyMasked: 'sk-****mnop',
          hasKey: true,
          isMock: false,
          enabled: true,
          usable: true,
          models: [{ id: 'gpt-image-2.6', family: 'openai-images', capability, capabilityNote: '文生图 · 参考图 ≤5 · 多图 · mask' }],
        },
      ],
      families: [
        { id: 'openai-images', label: 'OpenAI Images' },
        { id: 'seedream', label: 'Seedream' },
      ],
      familyDefaults: { 'openai-images': capability, seedream: { ...capability, refMax: 4, mask: false, sizeStyle: 'wh_px' } },
      sizeOptions: { tier: ['1024x1024', '1024x1536'], wh_px: ['1024x1024'], ratio: ['1:1', '3:4'] },
      retryKinds: ['timeout', 'upstream'],
      retryNote: '只有 timeout / upstream 自动重试 1 次',
      concurrency: 2,
      mockChannelId: 'channel-mock',
    }

    render(React.createElement(StudioPanel))
    assert.ok(texts.includes('图库') && texts.includes('生图'), '顶部两个页签要都在')

    // 生图主窗：有渠道快照时，舞台占位 + 右侧控制栏都在（含「出图」按钮与参考图上限提示）
    render(React.createElement(GeneratePanel, { initialSnapshot: snapshot }))
    assert.ok(texts.includes('出图'), '主窗要有出图按钮')
    assert.ok(texts.some((text) => text.includes('还没有出图')), '没出过图时舞台要给占位')
    // 任务还在跑的时候，舞台不能显示「失败」（之前的假失败就是这么来的）
    const runningJob = { id: 'gen-running', status: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), attempts: [], files: [], notes: [] }
    texts.length = 0
    render(React.createElement(GeneratePanel, { initialSnapshot: snapshot, initialJob: runningJob }))
    assert.ok(texts.some((text) => text.includes('出图中')), '进行中要显示「出图中」')
    assert.ok(!texts.some((text) => text.includes('出图失败')), '进行中不许显示失败')

    const failedJob = { id: 'gen-failed', status: 'failed', createdAt: new Date().toISOString(), attempts: [{ attemptNo: 1, ok: false, kind: 'quota' }], files: [], error: { kind: 'quota', message: '额度不足或余额用尽', suggestion: '充值或换渠道' } }
    texts.length = 0
    render(React.createElement(GeneratePanel, { initialSnapshot: snapshot, initialJob: failedJob }))
    assert.ok(texts.some((text) => text.includes('额度不足或余额用尽')), '失败要显示人话')
    assert.ok(texts.some((text) => text.includes('quota')), '失败要显示分类')

    assert.ok(texts.some((text) => text.includes('已选 0 张')), '参考图要显示已选张数')
    assert.ok(texts.some((text) => text.includes('上限 5')), '参考图要显示模型上限')
    for (const slotLabel of ['全身照', '正脸', '上装', '下装', '外套', '环境']) {
      assert.ok(texts.includes(slotLabel), `参考图要按槽位选：缺「${slotLabel}」`)
    }

    render(React.createElement(ChannelSettingsDrawer, {
      snapshot,
      tests: {},
      busy: false,
      onClose: () => {},
      onTest: () => {},
      onEdit: () => {},
      onRemove: () => {},
      onNew: () => {},
      onStress: () => {},
    }))
    assert.ok(texts.includes('渠道设置'))
    assert.ok(texts.some((text) => text.includes('sk-****mnop')), '渠道设置里要显示脱敏密钥')
    assert.ok(texts.includes('测试连通性'))

    render(React.createElement(ChannelFormDrawer, { channel: null, snapshot, onClose: () => {}, onSaved: async () => {} }))
    assert.ok(texts.includes('新增平台'))
    assert.ok(texts.includes('模型目录'))

    render(React.createElement(ChannelFormDrawer, { channel: snapshot.channels[1], snapshot, onClose: () => {}, onSaved: async () => {} }))
    assert.ok(texts.some((text) => text.includes('sk-****mnop')), '编辑抽屉要显示脱敏密钥')

    render(React.createElement(ChannelRow, { channel: snapshot.channels[1], test: { ok: false, kind: 'auth', message: '密钥不对或没权限', suggestion: '核对 key' }, onTest: () => {}, onEdit: () => {}, onRemove: () => {} }))
    assert.ok(texts.includes('auth'), '连通失败要显示分类')

    assert.deepEqual(capabilityChips({ text2img: true, multiRef: true, refMax: 5, mask: true, sizeStyle: 'tier', maxCount: 4 }), [
      '文生图',
      '参考图 ≤5',
      '多图',
      'mask',
      '一次 ≤4',
      '尺寸：档位',
    ])
    assert.deepEqual(
      modelOptions(snapshot).map((option) => option.key),
      ['channel-mock::mock-ok', 'channel-mock::mock-ref1', 'channel-real::gpt-image-2.6'],
    )

    assert.ok(jobStatusText({ status: 'succeeded', files: [{}], durationMs: 1200 }).includes('成功'))
    assert.ok(jobStatusText({ status: 'failed', error: { kind: 'quota', message: '额度不足' }, attempts: [{}] }).includes('quota'))
    assert.ok(isJobActive({ status: 'running' }))
    assert.equal(isJobActive({ status: 'succeeded' }), false)
  } finally {
    delete globalThis.window
  }
})
