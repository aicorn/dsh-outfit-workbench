# skills/ —— 技能

| 目录 | 内容 |
|---|---|
| `outfit-designer/SKILL.md` | 一句话出穿搭图的完整策略：触发条件、标准流程、槽位规则与降级、模板引用、模型与比例、只问 1 个问题、进度汇报、**QA 阈值（0.7 / 0.65 / 0.6）与返工上限 2**、最终报告格式、失败怎么说 |

`skills/` 会随 `npm pack` 打进安装包，并由 `cordis.patch.yml` 的 `dsh-skill-filesystem`（`bundledSkillDir`）挂载——装进 profile 后不用改打包配置。

改策略只改 `SKILL.md`：阈值在代码里另有一份（`src/pipeline/review.js` 的 `REVIEW_THRESHOLDS`），`test/tools.test.js` 有一条断言盯着两边的数字，别只改一边。
