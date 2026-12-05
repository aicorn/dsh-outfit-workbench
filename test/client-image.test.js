import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { IMAGE_POLICY, fitWithin as hostFitWithin } from '../src/domain/image.js'
import { SLOT_GROUPS } from '../src/domain/slots.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_PATH = join(REPO_ROOT, 'src', 'web', 'client.js')

/**
 * 用一个足够小的 React 垫片把客户端模块加载起来：不渲染，只取 `__internals` 与注册信息。
 * @returns {Promise<any>}
 */
async function loadClient() {
  /** @type {any} */
  let definition = null
  globalThis.window = {
    __ModuleLoader__: {
      load(value) {
        definition = value
      },
    },
  }
  await import(`${pathToFileURL(CLIENT_PATH).href}?t=${Date.now()}`)

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
  }
  assert.ok(definition, '客户端没有通过 __ModuleLoader__ 注册')
  assert.equal(definition.id, 'dsh-outfit-studio')
  const moduleReturn = definition.factory((id) => {
    if (id === 'react') return React
    throw new Error(`客户端不该 require 其他模块：${id}`)
  })
  return { definition, moduleReturn }
}

test('客户端：注册到 main 槽位、面板 key 不变、只依赖 react', async () => {
  const { moduleReturn } = await loadClient()
  try {
    assert.deepEqual(moduleReturn.inject, ['slots'])
    assert.equal(moduleReturn.PANEL_KEY, 'workbench.scene-home.outfit')
    const panels = []
    moduleReturn.apply({
      slots: {
        inject: (_name, factory) => factory(),
        register: (slot, component) => {
          panels.push({ slot, component })
          return () => {}
        },
      },
      effect: (fn) => fn(),
    })
    assert.equal(panels.length, 1)
    assert.equal(panels[0].slot.key, 'workbench.scene-home.outfit')
    assert.equal(typeof panels[0].component, 'function')
  } finally {
    delete globalThis.window
  }
})

test('客户端与宿主共用同一份缩略图尺寸口径（常量不许漂移）', async () => {
  const { moduleReturn } = await loadClient()
  try {
    const { FALLBACK_POLICY, fitWithin } = moduleReturn.__internals
    assert.equal(FALLBACK_POLICY.previewMaxEdge, IMAGE_POLICY.previewMaxEdge)
    assert.equal(FALLBACK_POLICY.thumbMaxEdge, IMAGE_POLICY.thumbMaxEdge)
    assert.equal(FALLBACK_POLICY.maxUploadBytes, IMAGE_POLICY.maxUploadBytes)
    for (const [width, height, maxEdge] of [
      [2048, 1024, 1024],
      [300, 900, 256],
      [200, 100, 256],
      [1, 5000, 256],
    ]) {
      assert.deepEqual(fitWithin(width, height, maxEdge), hostFitWithin(width, height, maxEdge), `${width}×${height} @${maxEdge}`)
    }
    assert.throws(() => fitWithin(0, 10, 256))
  } finally {
    delete globalThis.window
  }
})

test('客户端：筛选条件拼查询串（标签多值 / 槽位 / 文件名 / 含归档）', async () => {
  const { moduleReturn } = await loadClient()
  try {
    const { toQuery } = moduleReturn.__internals
    assert.equal(toQuery({}), '')
    assert.equal(toQuery({ q: '   ' }), '')
    const query = toQuery({ tags: ['tag-a', 'tag-b'], slots: ['product.top'], q: ' 牛仔 ', includeArchived: true })
    const params = new URLSearchParams(query.slice(1))
    assert.deepEqual(params.getAll('tag'), ['tag-a', 'tag-b'])
    assert.deepEqual(params.getAll('slot'), ['product.top'])
    assert.equal(params.get('q'), '牛仔')
    assert.equal(params.get('includeArchived'), '1')
  } finally {
    delete globalThis.window
  }
})

test('客户端：平均色与上传体字段（缺原图 / 缺槽位直接报错）', async () => {
  const { moduleReturn } = await loadClient()
  try {
    const { dominantColorFromRgba, buildUploadPayload } = moduleReturn.__internals

    const rgba = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255, 9, 9, 9, 0])
    assert.equal(dominantColorFromRgba(rgba), '#800080', '半透明像素不参与平均')
    assert.equal(dominantColorFromRgba(new Uint8ClampedArray([0, 0, 0, 0])), '#8a8a8e', '全透明时给兜底色')

    const payload = buildUploadPayload({
      fileName: '上装.png',
      slot: 'product.top',
      original: 'data:image/png;base64,AAAA',
      preview: 'data:image/webp;base64,BBBB',
      thumb: 'data:image/webp;base64,CCCC',
      width: 1200,
      height: 1600,
      dominantColor: '#123456',
    })
    assert.equal(payload.fileName, '上装.png')
    assert.equal(payload.slot, 'product.top')
    assert.deepEqual(payload.tags, [])
    assert.equal(payload.width, 1200)

    assert.throws(() => buildUploadPayload({ slot: 'product.top' }), /original/)
    assert.throws(() => buildUploadPayload({ original: 'data:image/png;base64,AAAA' }), /slot/)
  } finally {
    delete globalThis.window
  }
})

test('客户端：8 个分区与宿主同源（标签维度不含未知值）', async () => {
  const { moduleReturn } = await loadClient()
  try {
    const { DIMENSION_ORDER, API } = moduleReturn.__internals
    assert.deepEqual(DIMENSION_ORDER, ['season', 'style', 'occasion', 'gender', 'color', 'material', 'brand', 'free'])
    assert.equal(SLOT_GROUPS.length, 8)
    for (const key of ['gallery', 'assets', 'asset', 'assetFile', 'batch', 'tags', 'tag', 'tagMerge']) {
      assert.match(API[key], /^\/api\/outfit\//, `${key} 必须指向插件自己的接口`)
    }
  } finally {
    delete globalThis.window
  }
})
