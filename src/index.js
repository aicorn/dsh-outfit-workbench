/**
 * 穿搭图工作室 · 宿主半（Node 侧）。
 *
 * 职责（T1）：
 * - 提供 `GET /api/outfit/health`，面板状态条与验收都用它确认「插件真的装上了」；
 * - 把领域模型与本地存储出口透出去，供后续卡片（T2 图库、T4 任务中心）复用；
 * - 没有 `webServer` 时按 `inject` 挂起，不把宿主搞崩（与 dsh-scene-webnovel 同构）。
 *
 * 真正的素材 / 出图接口在 T2、T4 加，本轮不提供写入路由。
 */
export { openStore, OutfitStore } from './store/index.js'
export * from './domain/index.js'

/** 插件名（cordis.patch.yml 里的 id 与 package.json 的 name 之外，宿主日志用这个）。 */
export const name = 'outfit-studio'

/** 本包版本：与 package.json 的 version 一致。 */
export const VERSION = '0.1.0'

/** 健康检查路径。 */
export const HEALTH_PATH = '/api/outfit/health'

/** 没有 webServer 就不注册路由（插件挂起，不报 broken）。 */
export const inject = ['webServer']

/**
 * 只允许本机回环访问（本插件所有数据都只属于这台机器）。
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isLoopbackRequest(req) {
  const address = req?.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  const payload = `${JSON.stringify(body)}\n`
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/**
 * `GET /api/outfit/health`。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
export function healthHandler(req, res) {
  if (!isLoopbackRequest(req)) {
    sendJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
    return
  }
  const method = req.method ?? 'GET'
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'GET, HEAD' })
    res.end(JSON.stringify({ ok: false, error: 'method-not-allowed' }))
    return
  }
  sendJson(res, 200, { ok: true, name, version: VERSION })
}

/** 本插件注册的路由（apply 与测试共用一份，避免两处漂移）。 */
export const ROUTES = Object.freeze([
  { kind: 'exact', path: HEALTH_PATH, handler: healthHandler, method: 'GET' },
])

/**
 * 插件体：注册数据路由，随插件卸载自动摘掉。
 * @param {any} ctx cordis 上下文
 */
export function apply(ctx) {
  const routes = ROUTES
  ctx.effect(
    () => {
      const disposers = routes.map((route) => ctx.webServer.register(route))
      return () => {
        for (const dispose of disposers) dispose?.()
      }
    },
    'outfit-studio: data routes',
  )
}
