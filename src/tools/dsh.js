/**
 * 宿主适配层（T5）：把 `./index.js` 的工具定义注册成 DSH 里模型真能调用的工具。
 *
 * 为什么单独一个文件：`@deepseek-ai/dsh-tools` **由 DSH 宿主提供**（仓库零依赖，
 * `package.json` 里没有它），只有真机运行时才解析得到；单元测试跑在纯 Node 里，
 * 所以入口用动态 import，测试通过 `makeOutfitTools()` + 假 `defineTool` 覆盖同一份定义。
 */
import { createOutfitTools, toHostTool } from './index.js'

/** 宿主工具包的名字（唯一一处写死；换宿主只改这里）。 */
export const HOST_TOOLS_PACKAGE = '@deepseek-ai/dsh-tools'

/**
 * 用注入的 `defineTool` 造六个工具（测试与真机共用）。
 * @param {(definition: any) => any} defineTool
 * @param {Parameters<typeof createOutfitTools>[0]} deps
 * @returns {any[]}
 */
export function makeOutfitTools(defineTool, deps) {
  return createOutfitTools(deps).map((spec) => toHostTool(defineTool, spec))
}

/**
 * 真机注册：动态拿宿主的 `defineTool`，把六个工具挂到 `ctx.tools`。
 *
 * 失败不抛给调用方（数据路由 / 面板比工具更重要）：记一条日志，
 * 面板与 `/api/outfit/*` 照常能用，只是会话里看不到这几个工具。
 *
 * @param {any} ctx cordis 上下文
 * @param {Parameters<typeof createOutfitTools>[0]} deps
 * @param {{ defineTool?: (definition: any) => any, warn?: (message: string) => void }} [options]
 * @returns {Promise<number>} 注册成功的工具数
 */
export async function registerOutfitTools(ctx, deps, options = {}) {
  const warn = options.warn ?? (() => {})
  if (typeof ctx?.tools?.register !== 'function') {
    warn('当前宿主没有 tools 注册接口，跳过 agent 工具注册（面板与接口不受影响）')
    return 0
  }
  let defineTool = options.defineTool
  if (typeof defineTool !== 'function') {
    try {
      const host = await import(HOST_TOOLS_PACKAGE)
      defineTool = host.defineTool
    } catch (error) {
      warn(`没有加载到 ${HOST_TOOLS_PACKAGE}（${String(error?.message ?? error)}），跳过 agent 工具注册`)
      return 0
    }
  }
  if (typeof defineTool !== 'function') {
    warn(`${HOST_TOOLS_PACKAGE} 里没有 defineTool，跳过 agent 工具注册`)
    return 0
  }
  const tools = makeOutfitTools(defineTool, deps)
  for (const tool of tools) ctx.tools.register(tool)
  return tools.length
}
