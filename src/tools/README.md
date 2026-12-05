# src/tools —— agent 工具（T5）

本轮（T1）只有目录占位。T5 在这里挂 agent 工具：

| 工具 | 作用 |
|---|---|
| `outfit_list_assets` | 按槽位 / 标签列素材 |
| `outfit_resolve_slots` | 自然语言 → 槽位素材 + 缺失项 |
| `outfit_create_run` | 建生成记录（返回 runId，默认等到结束） |
| `outfit_get_run` | 状态 / 每段产物 / 错误原文 |
| `outfit_rerun_stage` | 只重跑某一段 |
| `outfit_archive` | 结果归档进 `output` 槽位 |

策略（缺槽位只问 1 个问题、QA 阈值、返工上限）写在 `skills/outfit-designer/SKILL.md`，不进代码硬编码。
