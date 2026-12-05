/**
 * 领域错误：所有不变量都用带 code 的错误表达，调用方按 code 判断，不解析文案。
 *
 * code 一览（T1 用到的）：
 * - invalid-slot        槽位不在枚举里
 * - invalid-asset       素材字段不合法
 * - invalid-tag         标签字段不合法
 * - invalid-recipe      配方快照不合法（缺必需槽位等）
 * - invalid-stage       段名不是 P1–P4
 * - invalid-status      状态值不在枚举里
 * - illegal-transition  Run 状态机不允许的跳转
 * - duplicate-id        同一张表里 id 重复
 * - duplicate-tag       标签重名
 * - not-found           按 id 取不到
 * - index-corrupt       索引文件不是合法 JSON
 * - index-version       索引版本不认识
 */
export class OutfitError extends Error {
  /**
   * @param {string} code 机器可读的错误码
   * @param {string} [message] 人话说明
   * @param {Record<string, unknown>} [details] 结构化附带信息
   */
  constructor(code, message, details) {
    super(message ?? code)
    this.name = 'OutfitError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/**
 * 断言失败的统一出口（保持领域函数零副作用：只抛错，不写盘）。
 * @param {boolean} condition
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 */
export function assertOutfit(condition, code, message, details) {
  if (condition !== true) throw new OutfitError(code, message, details)
}
