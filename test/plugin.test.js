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
    const { StudioPanel, GeneratePanel, ChannelSettingsDrawer, ChannelRow, ChannelFormDrawer, ReviewPanel, StageRating, capabilityChips, modelOptions, jobStatusText, isJobActive } = moduleReturn.__internals

    /** 渲染出来的文本节点（用来断言文案真的出现了）。 */
    const texts = []
    /** 渲染出来的 <img> src（用来断言「送审的图」真的画出来了）。 */
    const images = []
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
      if (node.type === 'img' && typeof node.props?.src === 'string') images.push(node.props.src)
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
    assert.ok(texts.includes('任务中心'), 'T4 要加第三个页签「任务中心」')
    assert.ok(texts.includes('复盘'), '本任务要加「复盘」页签')

    // 复盘页：没数据时也要能渲染（不联网、不崩），并把「本周」块画出来。
    texts.length = 0
    render(React.createElement(ReviewPanel, { onZoom: () => {} }))
    assert.ok(texts.some((text) => text.includes('本周')), '复盘页要有本周指标块')
    assert.ok(texts.some((text) => text.includes('对照实验')), '复盘页要有对照实验块')

    // 阶段评价卡：Agent / 人工两个并列区域；Agent 结果保存后立刻显示分、依据、缺陷与返工建议。
    texts.length = 0
    render(React.createElement(StageRating, {
      stage: {
        id: 'stage-1', stage: 'P2', slot: 'product.top', attemptNo: 1, inputAssetIds: [],
        outputUrl: '/api/outfit/run-file?id=r1&file=a.png',
        ratings: [],
        artifacts: [{
          artifactId: 'stage-1#1', url: '/api/outfit/run-file?id=r1&file=a.png', decisions: [],
          ratings: [{ source: 'agent', score: 2, note: '外套没了', model: 'vision-x', artifactId: 'stage-1#1', finding: { defectType: 'garment_gone', defectStage: 'P2', evidence: '外套消失', reworkSuggestion: '从这一轮返工', confidence: 'certain' } }],
        }],
      },
      runId: 'r1',
      ready: true,
      onChanged: () => {},
      onZoom: () => {},
    }))
    assert.ok(texts.some((text) => text.includes('Agent 评价')), '要有 Agent 评价区')
    assert.ok(texts.some((text) => text.includes('人工评价')), '要有人工评价区')
    assert.ok(texts.some((text) => text.includes('2/5')), 'Agent 分数立刻可见')
    assert.ok(texts.some((text) => text.includes('依据：外套没了')), '要显示评分依据')
    assert.ok(texts.some((text) => text.includes('已有衣物被吃掉')), '要显示缺陷类型')
    assert.ok(texts.some((text) => text.includes('返工建议：从这一轮返工')), '要显示返工建议')
    assert.equal(texts.some((text) => text.includes('提交你的评分后揭晓')), false, '日常阶段评价不再要求先提交人工评分')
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

    // ─── 任务中心（T4） ─────────────────────────────────────────────────
    const { TasksPanel, RunRow, RunDetailDrawer, CreateRunDrawer, ReviewModelDrawer, runLineSummary, runDurationText, reviewLine } =
      moduleReturn.__internals

    // 空态：不装样子，直接告诉用户下一步点哪
    texts.length = 0
    render(React.createElement(TasksPanel))
    assert.ok(texts.includes('任务中心'))
    assert.ok(texts.includes('＋ 新建生成记录'))
    assert.ok(texts.some((text) => text.includes('还没有生成记录')))
    assert.ok(texts.some((text) => text.includes('评审模型：未配置')), '没配评审模型时要显眼地写出来')

    // 一条成功的记录：状态 / 调用次数 / 缓存 / 操作按钮
    const succeededRun = {
      id: 'run-1',
      title: '秋季通勤',
      status: 'succeeded',
      statusLabel: '成功',
      progress: null,
      calls: 3,
      cacheHits: 1,
      durationMs: 41_000,
      error: null,
      archived: false,
    }
    texts.length = 0
    render(React.createElement(RunRow, { run: succeededRun, busy: false, onOpen: () => {}, onCancel: () => {}, onRerun: () => {}, onArchive: () => {} }))
    assert.ok(texts.includes('成功'))
    assert.ok(texts.some((text) => text.includes('3 次调用')))
    assert.ok(texts.some((text) => text.includes('命中 1 次')))
    assert.ok(texts.includes('整单重跑'))
    assert.ok(texts.includes('归档'))
    assert.ok(runLineSummary({ calls: 2, cacheHits: 0, durationMs: 0, error: null }).includes('2 次调用'))
    assert.equal(runDurationText(41_000), '41s')
    assert.equal(runDurationText(130_000), '2m10s')

    // 详情：每段输入输出 + 命中缓存 + 只重跑这一件 + 未做质检
    const detail = {
      run: { ...succeededRun, id: 'run-1', recipeId: 'recipe-1', stage: 'P4' },
      summary: { calls: 3, cacheHits: 1, durationMs: 41_000, outputs: 1 },
      steps: [
        {
          key: 'P1',
          kind: 'P1',
          slot: null,
          label: 'P1 模特底图',
          status: 'succeeded',
          attemptNo: 1,
          outputPath: 'modelsheets/abc.png',
          outputUrl: '/api/outfit/run-file?id=run-1&file=p1-1.png',
          cacheHit: true,
          calls: 0,
          durationMs: 0,
          inputAssetIds: ['asset-face', 'asset-pose'],
          notes: ['模特底图命中缓存（同脸同姿势）——这次没调用，也没花钱'],
          review: null,
          error: null,
        },
        {
          key: 'P2:product.bottom',
          kind: 'P2',
          slot: 'product.bottom',
          label: 'P2 第 2 件 · 下装',
          status: 'succeeded',
          attemptNo: 2,
          outputPath: 'runs/run-1/p2-product-bottom-2.png',
          outputUrl: '/api/outfit/run-file?id=run-1&file=p2-product-bottom-2.png',
          cacheHit: false,
          calls: 1,
          durationMs: 9000,
          inputAssetIds: ['runs/run-1/p2-product-top-1.png', 'asset-bottom'],
          notes: [],
          review: null,
          error: null,
        },
        {
          key: 'P4',
          kind: 'P4',
          slot: null,
          label: 'P4 评审',
          status: 'succeeded',
          attemptNo: 1,
          outputPath: null,
          outputUrl: null,
          cacheHit: false,
          calls: 0,
          durationMs: 0,
          inputAssetIds: [],
          notes: ['没配评审模型'],
          review: { available: false, reason: '没配评审模型；这张图未做质检，请人工看', verdict: 'unknown', note: '', faceMatch: null, garmentFidelity: [], poseMatch: null, artifacts: [], reworkStage: null, reworkSlot: null },
          error: null,
        },
      ],
      history: [],
    }
    texts.length = 0
    render(React.createElement(RunDetailDrawer, {
      detail,
      busy: false,
      onClose: () => {},
      onCancel: () => {},
      onArchive: () => {},
      onRerunRun: () => {},
      onRerunStage: () => {},
      onRefresh: () => {},
    }))
    assert.ok(texts.includes('命中缓存'), '命中缓存那一段要标出来')
    assert.ok(texts.includes('只重跑这一件'), 'P2 要能只重跑这一件')
    assert.ok(texts.includes('只重跑这一段'), 'P1/P3/P4 要能只重跑这一段')
    assert.ok(texts.some((text) => text.includes('第 2 次')), '重跑过的段要显示第几次')
    assert.ok(texts.some((text) => text.includes('未做质检')), '没配评审模型要明说未质检')
    assert.ok(texts.includes('整单重跑（新建一条）'))
    assert.ok(reviewLine({ available: true, verdict: 'pass', faceMatch: 0.86, garmentFidelity: [{ category: '上装', score: 0.78 }], poseMatch: 0.91, note: '' }).includes('通过'))
    assert.ok(reviewLine({ available: false, reason: '没配评审模型' }).includes('没配评审模型'))

    // 新建抽屉：缺料时按钮灰掉并写明缺什么
    texts.length = 0
    render(React.createElement(CreateRunDrawer, { onClose: () => {}, onCreated: async () => {} }))
    assert.ok(texts.includes('新建生成记录'))
    assert.ok(texts.some((text) => text.includes('还缺：')), '缺素材要说清缺什么')
    assert.ok(texts.includes('开始执行'))

    // 评审模型抽屉：填三项 + 测试连通性
    texts.length = 0
    render(React.createElement(ReviewModelDrawer, {
      review: { endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini', keyMasked: '****abcd', hasKey: true, ready: true },
      onClose: () => {},
      onSaved: async () => {},
    }))
    assert.ok(texts.includes('评审模型（P4）'))
    assert.ok(texts.includes('测试连通性'))
    assert.ok(texts.some((text) => text.includes('****abcd')), '已存的密钥只显示尾号')

    // T5：评审模型只能从已配渠道的模型里下拉选（生图模型 / mock 过滤掉）——
    // 选 B 的实现：不再有「端点」「模型名」两个手填框，改成下拉。
    const { reviewModelOptions, IMAGE_FAMILIES } = moduleReturn.__internals
    const reviewOptions = reviewModelOptions([
      { id: 'channel-mock', name: '内置 mock', endpoint: 'mock://x', isMock: true, models: [{ id: 'mock-ok', family: 'mock' }] },
      {
        id: 'channel-ds',
        name: 'deepseek',
        endpoint: 'https://api.deepseek.com/',
        isMock: false,
        // 渠道表单会给每个模型都填一份能力（连 chat 模型也带 sizeStyle）——不能被它筛掉
        models: [{ id: 'deepseek-flash', family: 'openai-compatible', capability: { sizeStyle: 'tier' } }],
      },
      {
        id: 'channel-ark',
        name: '火山',
        endpoint: 'https://ark.cn-beijing.volces.com/api/v3',
        isMock: false,
        models: [{ id: 'doubao-seedream-5-5', family: 'seedream', capability: { sizeStyle: 'wh_px' } }],
      },
    ])
    assert.deepEqual(reviewOptions.map((option) => option.model.id), ['deepseek-flash'], '生图模型与 mock 不能当评审模型')
    assert.equal(reviewOptions[0].key, 'https://api.deepseek.com::deepseek-flash', '选中后要能带出端点')
    assert.ok(IMAGE_FAMILIES.includes('seedream'))

    // T5：调试模式——notes 里的 `debug:` 行要能被拆出来（默认不显示，开了才渲染）
    const { splitNotes } = moduleReturn.__internals
    const debugInfo = { stage: 'P2', slot: 'product.top', prompt: 'The person in image 1 …', model: 'seedream', size: '3:4', count: 1, refs: [{ label: 'p1-1.png' }] }
    const split = splitNotes(['这件商品的标签不全', `debug:${JSON.stringify(debugInfo)}`, '不是 JSON 的 debug:xx'])
    assert.deepEqual(split.plain, ['这件商品的标签不全', '不是 JSON 的 debug:xx'], '坏掉的 debug 行要退回普通说明，不能吞掉')
    assert.equal(split.debug.length, 1)
    assert.equal(split.debug[0].prompt, debugInfo.prompt)

    // T5：P4「送审的图」要能看见——输入里 `runs/<id>/xxx.png` 这种段产物以前被直接跳过。
    const { StageRow } = moduleReturn.__internals
    const p4Step = {
      key: 'P4',
      kind: 'P4',
      slot: null,
      label: 'P4 评审',
      status: 'succeeded',
      attemptNo: 1,
      inputAssetIds: ['runs/run-1/p3-1-1.png', 'asset-face'],
      outputPath: null,
      outputUrl: null,
      cacheHit: false,
      calls: 0,
      durationMs: 0,
      notes: ['评审模型 deepseek-flash：通过', `debug:${JSON.stringify({ kind: 'review', stage: 'P4', slot: null, prompt: '打分模板', model: 'deepseek-flash', refs: [{ label: 'p3-1-1.png' }] })}`],
      review: null,
      error: null,
    }
    texts.length = 0
    images.length = 0
    render(React.createElement(StageRow, { step: p4Step, run: { id: 'run-1', status: 'succeeded', recipeId: 'r' }, busy: false, active: false, onRerunStage: () => {}, debug: true }))
    assert.ok(
      images.some((src) => src.includes('/api/outfit/run-file') && src.includes('p3-1-1') && src.includes('run-1')),
      `送审的图要画出来，实际 images=${JSON.stringify(images)}`,
    )
    assert.ok(texts.some((text) => text.includes('评审提示词')), '开了调试要有提示词折叠块')

    texts.length = 0
    images.length = 0
    render(React.createElement(StageRow, { step: p4Step, run: { id: 'run-1', status: 'succeeded', recipeId: 'r' }, busy: false, active: false, onRerunStage: () => {}, debug: false }))
    assert.ok(!texts.some((text) => text.includes('评审提示词')), '关掉调试就不显示提示词块')
    assert.ok(!texts.some((text) => text === '打分模板'), '关掉调试连提示词正文也不渲染')

    // T5：新建记录默认不能停在 mock（真机上就是它导致「以为选了真模型，其实出了假图」）
    const { sortCreateModelOptions } = moduleReturn.__internals
    const createOptions = sortCreateModelOptions([
      { key: 'mock::mock-ok', channel: { id: 'mock', name: '内置 mock', isMock: true }, model: { id: 'mock-ok', capability: {} } },
      { key: 'c::real-swap', channel: { id: 'c', name: '火山', hasKey: true }, model: { id: 'real-swap', capability: { multiRef: true, refMax: 4 } } },
      { key: 'c::real-no-swap', channel: { id: 'c', name: '智谱', hasKey: true }, model: { id: 'real-no-swap', capability: { multiRef: false, refMax: 0 } } },
    ])
    assert.equal(createOptions[0].model.id, 'real-swap', '默认应落在能做换装的真实渠道上')
    assert.equal(createOptions[createOptions.length - 1].channel.isMock, true, 'mock 排最后')

    // 详情里要能看出「这条记录用的是哪个渠道 · 模型」
    texts.length = 0
    render(React.createElement(RunDetailDrawer, {
      detail: { run: { ...succeededRun, id: 'run-2', status: 'succeeded', recipeId: 'r-2' }, recipe: { providerId: 'channel-mock', model: 'mock-ok', aspect: '3:4', count: 2 }, summary: { calls: 1, cacheHits: 0, durationMs: 1000, outputs: 1 }, steps: [], history: [] },
      busy: false,
      debug: false,
      channelOf: () => ({ id: 'channel-mock', name: '内置 mock', isMock: true }),
      onClose: () => {},
      onCancel: () => {},
      onArchive: () => {},
      onRerunRun: () => {},
      onRerunStage: () => {},
      onRefresh: () => {},
    }))
    assert.ok(texts.some((text) => text.includes('渠道 内置 mock')), `详情要显示渠道，实际 ${JSON.stringify(texts.slice(0, 12))}`)
    assert.ok(texts.some((text) => text.includes('假图')), 'mock 记录要标出来')

    // T5：点图要能放大——面板内灯箱，不依赖 window.open（宿主 webview 会拦）
    const { ZoomOverlay } = moduleReturn.__internals
    texts.length = 0
    images.length = 0
    render(React.createElement(ZoomOverlay, { url: '/api/outfit/run-file?id=run-1&file=p3-1-1.png', onClose: () => {} }))
    assert.ok(images.some((src) => src.includes('p3-1-1.png')), `灯箱里要有那张图，实际 ${JSON.stringify(images)}`)

    // StageRow 的图点击后要调 onZoom（而不是 window.open）
    let zoomed = ''
    texts.length = 0
    images.length = 0
    const zoomTree = StageRow({
      step: { ...p4Step, notes: [], review: null, outputUrl: '/api/outfit/run-file?id=run-1&file=p3-1-1.png', outputPath: 'runs/run-1/p3-1-1.png' },
      run: { id: 'run-1', status: 'succeeded', recipeId: 'r' },
      busy: false,
      active: false,
      onRerunStage: () => {},
      debug: false,
      onZoom: (url) => {
        zoomed = url
      },
    })
    const findImages = (node, out = []) => {
      if (node === null || node === undefined || typeof node !== 'object') return out
      if (Array.isArray(node)) {
        for (const child of node) findImages(child, out)
        return out
      }
      if (node.type === 'img') out.push(node)
      for (const child of node.children ?? []) findImages(child, out)
      return out
    }
    const imgNodes = findImages(zoomTree)
    assert.ok(imgNodes.length >= 1)
    for (const node of imgNodes) node.props.onClick?.()
    assert.ok(zoomed.includes('p3-1-1.png'), `点图应该调 onZoom，实际 zoomed=${zoomed}`)
  } finally {
    delete globalThis.window
  }
})

test('plugin: apply 注册 agent 工具，且每个都带 output.schema + render（T5）', async () => {
  const host = await import('../src/index.js')
  const registered = []
  /** @type {any[]} */
  const definitions = []
  const ctx = {
    webServer: { register: () => () => {} },
    effect(fn) {
      fn()
    },
    tools: {
      register(tool) {
        registered.push(tool)
      },
    },
  }
  host.apply(ctx, {
    defineTool(definition) {
      definitions.push(definition)
      return definition
    },
  })

  assert.deepEqual(
    registered.map((tool) => tool.name),
    [...host.TOOL_NAMES],
    '所有工具必须全挂上，名字与 TOOL_NAMES 一致',
  )
  assert.equal(registered.length, 10)
  for (const definition of definitions) {
    // 架构 §13.6 的硬约束：output 必须是 { schema, render }，否则安装直接失败。
    assert.equal(typeof definition.output?.schema, 'object')
    assert.equal(typeof definition.output?.render, 'function')
    assert.equal(typeof definition.execute, 'function')
    assert.equal(typeof definition.description, 'string')
  }
  assert.equal(host.VERSION, '0.5.7')
})
test('plugin: 阶段评图 / 诊断有等待态与防重复，按候选独立反馈（模拟评审）', async () => {
  const clientPath = join(REPO_ROOT, 'src', 'web', 'client.js')
  /** @type {any} */
  let captured = null
  globalThis.window = { __ModuleLoader__: { load(definition) { captured = definition } } }
  await import(`${pathToFileURL(clientPath).href}?t=${Date.now()}-interactive`)
  assert.ok(captured, '模块没有被 __ModuleLoader__ 接住')

  // 可交互的假 React：useState 真的会改值，靠 rerender 重新算树。
  let hookState = []
  let cursor = 0
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: (initial) => {
      const index = cursor
      cursor += 1
      if (!(index in hookState)) hookState[index] = typeof initial === 'function' ? initial() : initial
      const set = (value) => {
        hookState[index] = typeof value === 'function' ? value(hookState[index]) : value
      }
      return [hookState[index], set]
    },
    useEffect: () => {},
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
  }
  const mod = captured.factory((id) => {
    if (id === 'react') return React
    throw new Error(`客户端不该 require 其他模块：${id}`)
  })
  const { StageRating, DiagnosisCard } = mod.__internals

  const texts = []
  const buttonNodes = []
  const render = (node) => {
    if (node === null || node === undefined || node === true || node === false) return
    if (Array.isArray(node)) { for (const child of node) render(child); return }
    if (typeof node !== 'object') { texts.push(String(node)); return }
    if (node.type === 'button') buttonNodes.push(node)
    if (typeof node.type === 'function') { render(node.type({ ...node.props, children: node.children })); return }
    for (const child of node.children) render(child)
  }
  const flatten = (node) => {
    if (node === null || node === undefined || node === true || node === false) return ''
    if (Array.isArray(node)) return node.map(flatten).join('')
    if (typeof node !== 'object') return String(node)
    return (node.children ?? []).map(flatten).join('')
  }
  const mount = (element) => {
    hookState = []
    const rerender = () => {
      cursor = 0
      texts.length = 0
      buttonNodes.length = 0
      render(element)
    }
    rerender()
    return rerender
  }
  const findButton = (label) => buttonNodes.find((node) => flatten(node).includes(label))
  const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) }

  // 可控的 fetch：先挂起，测试决定何时成功 / 失败
  const calls = []
  let pendingResolvers = []
  globalThis.fetch = () => new Promise((resolve, reject) => {
    calls.push({ resolve, reject })
    pendingResolvers.push(resolve)
  })
  const okResponse = () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        ok: true,
        rated: true,
        rating: {
          source: 'agent',
          score: 3,
          model: 'vision-x',
          artifactId: 'stage-1#1',
          note: '袖口有点糊',
          at: '2026-12-13T08:00:00.000Z',
          finding: { defectType: 'garment_wrong', defectStage: 'P3', evidence: '袖口糊', reworkSuggestion: '重跑 P3', confidence: 'certain' },
        },
      }
    },
  })
  const errResponse = () => ({ ok: false, status: 500, async json() { return { message: '评审模型回 500' } } })

  const artifact = (id) => ({ artifactId: id, url: `/api/outfit/run-file?id=r1&file=${id}.png`, ratings: [], decisions: [] })
  const stage = {
    id: 'stage-1', stage: 'P3', slot: null, attemptNo: 1, inputAssetIds: [], outputUrl: '/api/outfit/run-file?id=r1&file=a.png',
    agentRated: false, ratings: [], artifacts: [artifact('stage-1#1'), artifact('stage-1#2')],
  }

  try {
    const rerender = mount(React.createElement(StageRating, { stage, runId: 'r1', ready: true, onChanged: async () => {}, onZoom: () => {} }))
    const reviewButtons = buttonNodes.filter((node) => flatten(node).includes('请 Agent 评图'))
    assert.equal(reviewButtons.length, 2, '两个候选各有一个评图按钮')

    // ① 点击第 1 个候选：立刻进入「Agent 评审中…」并禁用；连点只发一次请求
    reviewButtons[0].props.onClick()
    rerender()
    assert.ok(texts.some((text) => text.includes('Agent 评审中…')), '点完立刻显示等待文案')
    assert.equal(findButton('Agent 评审中…').props.disabled, true, '等待期间按钮禁用')
    assert.equal(calls.length, 1, '第一次点击发一次请求')
    findButton('Agent 评审中…').props.onClick?.()
    assert.equal(calls.length, 1, '连点不会重复提交')

    // ② 另一个候选仍可独立点击
    const secondButton = buttonNodes.filter((node) => flatten(node).includes('请 Agent 评图'))
    assert.equal(secondButton.length, 1, '第 2 个候选还在等点击')
    secondButton[0].props.onClick()
    rerender()
    assert.equal(calls.length, 2, '两个候选各发一次')

    // ③ 第 1 个成功：只更新它自己的反馈，第 2 个仍在等待
    calls[0].resolve(okResponse())
    await flush()
    rerender()
    assert.ok(texts.some((text) => text.includes('本次评审已保存（左侧已更新）')), '成功后给完成反馈')
    assert.equal(texts.filter((text) => text.includes('本次评审已保存（左侧已更新）')).length, 1, '提示只出现在 Agent 区，不串到人工区')
    // ★ 用户报的 bug：评审成功后页面上要立刻出现结果（不等刷新）
    assert.ok(texts.some((text) => text.includes('3/5')), 'Agent 分数立刻显示')
    assert.ok(texts.some((text) => text.includes('依据：袖口有点糊')), '评分依据立刻显示')
    assert.ok(texts.some((text) => text.includes('缺陷：新件款式/颜色错')), '缺陷类型立刻显示')
    assert.ok(texts.some((text) => text.includes('返工建议：重跑 P3')), '返工建议立刻显示')
    assert.ok(texts.some((text) => text.includes('Agent 评审中…')), '第 2 个候选还在等待（状态互不影响）')
    // 盲评：没有人工评分时，界面上不出现 Agent 分数
    assert.equal(texts.some((text) => /Agent · .*\/5/.test(text)), false, '人工没评分前不显示 Agent 分数')

    // ④ 第 2 个失败：错误显示在它旁边，按钮恢复可点
    calls[1].resolve(errResponse())
    await flush()
    rerender()
    assert.ok(texts.some((text) => text.includes('评审模型回 500')), '失败要显示具体错误')
    assert.equal(buttonNodes.filter((node) => /请 Agent 评图|重新评审/.test(flatten(node)) && node.props.disabled !== true).length, 2, '失败后两个候选的按钮都可再点')
    assert.equal(calls.length, 2)
  } finally {
    delete globalThis.fetch
  }

  // ⑤ 全流程诊断：等待态 + 防重复 + 成功后展开结果
  const diagnosisCalls = []
  globalThis.fetch = () => new Promise((resolve) => {
    diagnosisCalls.push(resolve)
  })
  try {
    const detail = {
      diagnosis: {
        defectType: 'garment_gone', defectTypeLabel: '已有衣物被吃掉', defectStage: 'P2',
        evidence: '外套没了', likelyCause: '上装覆盖', reworkSuggestion: '从 P2 上装返工', confidence: 'certain',
      },
      pendingDiagnosisStages: ['P2:product.top'],
    }
    const rerender = mount(React.createElement(DiagnosisCard, { detail, runId: 'r1', ready: true, onRefresh: async () => {} }))
    findButton('全流程诊断').props.onClick()
    rerender()
    assert.ok(texts.some((text) => text.includes('诊断中…')), '诊断要有等待态')
    assert.equal(findButton('诊断中…').props.disabled, true, '诊断中禁用')
    findButton('诊断中…').props.onClick?.()
    assert.equal(diagnosisCalls.length, 1, '连点只发一次诊断请求')
    diagnosisCalls[0]({ ok: true, status: 200, async json() { return { ok: true, diagnosed: true } } })
    await flush()
    rerender()
    assert.ok(texts.some((text) => text.includes('诊断已完成')), '成功后提示已完成')
    assert.ok(texts.some((text) => text.includes('还需裁决 P2:product.top')), '盲评期间只给待裁决阶段')
  } finally {
    delete globalThis.fetch
  }
})
