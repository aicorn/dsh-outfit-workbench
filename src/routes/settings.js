/**
 * 评审模型配置接口（P4 的前提，架构 §7.5）。
 *
 * - `GET  /api/outfit/review-model`   当前配置（密钥脱敏，只回 `****abcd`）
 * - `POST /api/outfit/review-model`   保存（不给 key 就保持原值；给空串就清空）
 * - `POST /api/outfit/review-model-test` 探一次 `/models`（不产生评审费用）
 *
 * 为什么单独一条路由：评审模型是 chat 模型，不属于「生图渠道」；混在渠道里会让面板出现
 * 一条根本不能出图的条目，也会让「删渠道」误删评审配置。
 */
import { GenerationError, classifyFailure } from '../domain/generation.js'
import {
  RequestError,
  allowMethod,
  bodyText,
  isLoopbackRequest,
  readJsonBody,
  respondError,
  sendError,
  writeJson,
} from '../http.js'
import { publicReviewConfig } from '../store/settings.js'

/** 配置读写。 */
export const REVIEW_MODEL_PATH = '/api/outfit/review-model'
/** 连通性测试。 */
export const REVIEW_MODEL_TEST_PATH = '/api/outfit/review-model-test'
/** 评估配置（返工方式 / 评审预算）。 */
export const EVALUATE_CONFIG_PATH = '/api/outfit/evaluate-config'

/**
 * 造评审模型路由。
 * @param {{ getSettings: () => Promise<any>, fetchImpl?: typeof fetch }} deps
 * @returns {Array<{ kind: 'exact', path: string, handler: (req: any, res: any) => Promise<void> }>}
 */
export function makeSettingsRoutes(deps) {
  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleReviewModel(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    const method = req.method ?? 'GET'
    if (!allowMethod(res, method, ['GET', 'POST'])) return
    try {
      const settings = await deps.getSettings()
      if (method === 'GET') {
        writeJson(res, 200, { ok: true, review: publicReviewConfig(settings.getReview()) })
        return
      }
      const body = await readJsonBody(req)
      if (body?.clear === true) {
        const cleared = await settings.clearReview()
        writeJson(res, 200, { ok: true, review: publicReviewConfig(cleared) })
        return
      }
      const saved = await settings.setReview({
        endpoint: bodyText(body, 'endpoint', { max: 300 }),
        model: bodyText(body, 'model', { max: 200 }),
        key: bodyText(body, 'key', { max: 400 }),
        enabled: body?.enabled === undefined ? undefined : body.enabled === true,
        timeoutMs: Number.isFinite(Number(body?.timeoutMs)) ? Number(body.timeoutMs) : undefined,
      })
      writeJson(res, 200, { ok: true, review: publicReviewConfig(saved) })
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleReviewModelTest(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    if (!allowMethod(res, req.method ?? 'POST', ['POST'])) return
    try {
      const settings = await deps.getSettings()
      const config = settings.getReview()
      if (config.endpoint === '' || config.key === '') {
        throw new RequestError('missing-field', 400, '端点或密钥还没填，测不了')
      }
      const fetchImpl = deps.fetchImpl ?? fetch
      const url = `${config.endpoint.replace(/\/+$/, '')}/models`
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), Math.min(config.timeoutMs ?? 120_000, 20_000))
      try {
        const response = await fetchImpl(url, {
          method: 'GET',
          headers: { authorization: `Bearer ${config.key}` },
          signal: controller.signal,
        })
        const text = await response.text()
        if (!response.ok) {
          const kind = classifyFailure({ status: response.status, bodyText: text })
          const message = new GenerationError(kind, `评审端点回 ${response.status}`, { status: response.status, detail: text.slice(0, 300) })
          writeJson(res, 200, { ok: false, kind, message: message.message, detail: text.slice(0, 300) })
          return
        }
        const models = []
        try {
          const parsed = JSON.parse(text)
          for (const item of parsed?.data ?? []) {
            if (typeof item?.id === 'string') models.push(item.id)
          }
        } catch {
          // 不是 OpenAI 兼容的 /models 响应也算通（只要 2xx）；面板只提示「没解析出模型名」。
        }
        writeJson(res, 200, {
          ok: true,
          models: models.slice(0, 60),
          configured: config.model,
          note: models.includes(config.model) ? '' : models.length > 0 ? '配置的模型名不在端点返回的列表里，确认一下拼写' : '端点通了，但没解析出模型列表',
        })
      } finally {
        clearTimeout(timer)
      }
    } catch (error) {
      respondError(res, error)
    }
  }

  /**
   * 评估配置：返工方式（manual 默认 = 人工确认后才返工）+ 评审请求预算。
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleEvaluateConfig(req, res) {
    if (!isLoopbackRequest(req)) return sendError(res, 403, 'forbidden', '只允许本机访问')
    const method = req.method ?? 'GET'
    if (!allowMethod(res, method, ['GET', 'POST'])) return
    try {
      const settings = await deps.getSettings()
      if (method === 'GET') {
        writeJson(res, 200, { ok: true, evaluate: settings.getEvaluate() })
        return
      }
      const body = await readJsonBody(req)
      const saved = await settings.setEvaluate({
        reworkMode: bodyText(body, 'reworkMode', { max: 20 }) || undefined,
        reviewBudgetPerRun: Number.isFinite(Number(body?.reviewBudgetPerRun)) ? Number(body.reviewBudgetPerRun) : undefined,
      })
      writeJson(res, 200, { ok: true, evaluate: saved })
    } catch (error) {
      respondError(res, error)
    }
  }

  return [
    { kind: 'exact', path: REVIEW_MODEL_PATH, handler: handleReviewModel },
    { kind: 'exact', path: REVIEW_MODEL_TEST_PATH, handler: handleReviewModelTest },
    { kind: 'exact', path: EVALUATE_CONFIG_PATH, handler: handleEvaluateConfig },
  ]
}
