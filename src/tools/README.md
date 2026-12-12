# src/tools —— agent 工具（T5）

| 文件 | 干什么 |
|---|---|
| `resolve.js` | 槽位解析（纯函数）：一句话 → 「槽位 → 素材」+ 缺哪些 + **只问 1 个问题**的那一句。不调模型、不花钱 |
| `index.js` | 六个工具的定义与处理逻辑（`createOutfitTools`）、渠道 / 模型选取、能力闸门、记录渲染（`describeRun`）、宿主格式转换（`toHostTool`） |
| `dsh.js` | 宿主适配：动态 import `@deepseek-ai/dsh-tools`，把工具挂到 `ctx.tools.register`（仓库零依赖，测试注入假 `defineTool`） |

| 工具 | 作用 |
|---|---|
| `outfit_list_assets` | 按槽位 / 标签名 / 文件名列素材（id / 文件名 / 标签） |
| `outfit_resolve_slots` | 解析一句话需求 → 挑了哪几张、缺哪些、要问的那一句；不建记录、不花钱 |
| `outfit_create_run` | 建生成记录并开跑（默认**不等**结果，返回 runId）；缺件不硬跑、渠道不支持换装在建记录前就拒绝 |
| `outfit_get_run` | 状态 / 每段产物 / 调用与缓存次数 / 评审分 / 候选图绝对路径 |
| `outfit_rerun_stage` | 只重跑某一段（P2 要带 slot），后面各段跟着重算 |
| `outfit_review_stage` | 按 stageId 对一次 P1、P2 或 P3 产物调用视觉评审，保存 1–5 分与依据 |
| `outfit_archive` | 把成功记录的全部候选归档进图库 `output` 槽位（带 provenance） |

## 分工（架构 §9.1）

- 这里只管「怎么调」：查素材、建记录、看进度、重跑、归档。
- 「怎么想」全在 [`skills/outfit-designer/SKILL.md`](../../skills/outfit-designer/SKILL.md)：槽位降级、模板引用、模型与比例、**QA 阈值（0.7 / 0.65 / 0.6）**、**返工上限 2**、最多问 1 个问题。
- 阈值在代码里另有一份算术（`src/pipeline/review.js`），`test/tools.test.js` 断言两边一致，防止改一边忘另一边。

## 输出约定

每个工具都返回**扁平标量 + 一段 `text`**：`text` 给人看、给 agent 念，标量（`runId` / `status` / `done` / `candidateCount` …）给 agent 判断。刻意不用深层 JSON，避免与宿主 schema 方言打架。

## 测试

`test/tools.test.js` 用内置 mock 渠道跑整条链路（不联网、不花钱）：解析、缺件只问一句、能力闸门、建记录 → 查进度 → 重跑单段 → 归档，以及「skill 与代码阈值一致」。
