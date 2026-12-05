# 任务链：7 张卡，按顺序做

> 配套 [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) 与 [`docs/PIPELINE.md`](PIPELINE.md)。
> 每张卡都能独立开工、独立验收。T1 无依赖；后面每张只依赖它上一层的产物。
> 定位：本能力是「个人工作台」下的一个**场景**（架构 §13），所以 T7 专门做对接。
> 工作台里这些卡是**独立任务**（不是父任务的子任务）——父任务验收会级联完成子任务，未来工作会被误标完成。

| # | 标题 | 估时 | 依赖 | 优先级 |
|---|---|---|---|---|
| T1 | 插件骨架 + 素材域模型（含任务 Run/StageRun）+ 本地存储 | 300 | 无 | p1 |
| T2 | 图库页面 + 标签管理 | 360 | T1 | p2 |
| T3 | 渠道配置 + 第三方生图适配层 | 420 | T1 | p2 |
| T4 | 三段流水线 + 任务中心（重跑单段 / 取消） | 480 | T3 | p2 |
| T7 | 工作台场景对接（场景注册 + 会话绑定 + 进度/验收回写） | 360 | T1、T4 | p2 |
| T5 | Agent 工具 + `outfit-designer` skill | 420 | T2、T4、T7 | p2 |
| T6 | 10 组样例集 + 成本时延记录 + 使用文档 | 240 | T5 | p2 |

---

## T1 插件骨架 + 素材域模型（含任务 Run/StageRun）+ 本地存储

**做什么**
1. 插件骨架：manifest + 入口 + 目录（`src/domain`、`src/store`、`src/providers`、`src/pipeline`、`src/tools`、`src/web`、`prompts/`），能装进 DSH profile 并显示空白面板。
2. 领域模型（零副作用）：Slot 枚举、Asset、Tag、Recipe，以及**任务**：`Run`（一次出图 = 走一遍 P1→P2→P3→P4）+ `StageRun`（每段一条记录）+ 每段重试的 Attempt。
3. 本地存储：`data/index.json` + `data/assets/<id>/`；原子写（临时文件 + rename）+ 单写队列；assets / tags / runs 的 CRUD。
4. 种子脚本 `scripts/seed.mjs`：12 条假素材（四类各若干，带标签）+ 2 个假任务（一个成功、一个失败）。

**不做什么**：页面、缩略图生成、真实 API 调用。

**验收**
- `pnpm test` 全绿：slot 非法校验、并发 10 次写不损坏、Run 状态机非法跳转被拒。
- `node scripts/seed.mjs` 后索引有 12 条素材、2 个任务，标签计数正确。
- 传非法 slot / 非法状态跳转 → 抛错且不落盘。
- 插件能被宿主加载，面板显示占位文案、无报错。

---

## T2 图库页面 + 标签管理

**做什么**
1. 上传：拖拽 / 多选；入库生成 original / preview(1024) / thumb(256)，原图保留、缩略图可重建。
2. 图库分区：上装 / 下装 / 外套 / 帽袜鞋 / 脸 / 姿势 / 环境 / 结果；空分区显示占位不消失。
3. 打标：受控维度（季节 / 风格 / 场合 / 性别 / 颜色 / 材质 / 品牌）+ 自由标签；单个与批量。
4. 筛选：标签组合 + 槽位 + 文件名搜索；刷新后条件可回退。
5. 标签管理：重命名 / 合并（A 并入 B）/ 删除（级联清理素材引用），显示使用数。
6. 批量操作：移动槽位、批量打标、删除（二次确认）。

**验收**
- 上传 6 张（上装 / 下装 / 脸 / 姿势 / 环境 / 帽子）→ 各归其位，缩略图正常。
- 打「牛仔 / 蓝色 / 秋季」→ 标签筛选只剩这一张。
- 「蓝色」重命名为「藏蓝」→ 相关素材同步；合并后使用数相加、无重复。
- 删除标签后无悬空引用，筛选不报错。
- 重开面板数据仍在；非图片 / 0 字节文件明确报错、不落半截文件。

---

## T3 渠道配置 + 第三方生图适配层

**做什么**
1. 渠道 CRUD：endpoint / key（只存本机）/ 模型目录 / 连通性测试；密钥脱敏显示。
2. 适配器：mock provider（无网络、可注入失败）+ 三个真实协议族——OpenAI Images（`/images/edits`，多图）、Seedream（`/images/generations` + JSON `image` 数组）、nanobanana（`aspect_ratio` / `image_size` 额外字段）。
3. 能力声明 `{text2img, multiRef, refMax, mask, sizeStyle, maxCount}` + 降级路径（`refMax=1`、无 mask、仅文生图）。
4. 队列：串行、并发 1–2、状态可查；错误分类 `auth/quota/unsupported/policy/timeout/upstream`；`timeout`/`upstream` 自动重试 1 次。
5. 结果落盘 + 同源 URL 预览。

**验收**
- mock 下并发 2 跑 10 次任务，结果互不串、无文件覆盖。
- 真实渠道：底图 + 1 件商品图 → 出图成功、落盘可预览。
- 参考图给 6 张 → `unsupported` + 人话提示，不崩。
- 错密钥 → `auth`；额度不足 → `quota` 且不重试。
- 文档里补一份「本机实测渠道能力表」（哪些模型支持多图编辑）。

**前置**：需要至少一个可用渠道的密钥（由用户提供，只进本机设置）。

---

## T4 三段流水线 + 任务中心

**做什么**
1. P1 模特底图：face + pose → 全身像；ModelSheet 缓存 `hash(faceId,poseId,aspect,model,promptVersion)`，命中则 `cacheHit=true`、调用 0 次。
2. P2 换装：一件一轮，固定顺序，每轮 ≤3 张图；支持只重跑某一轮。
3. P3 场景：outfit + env，只改背景与光；无环境图按棚拍兜底、可跳过。
4. P4 评审：视觉模型打 JSON（`face_match` / `garment_fidelity` / `pose_match` / `artifacts` / `verdict`），不过则单段返工，上限 2 次。
5. **任务中心**：`Run`/`StageRun` 落库；任务列表（待执行 / 执行中第几段 / 成功 / 失败 / 取消）、详情（四段进度、每段输入输出、调用次数、耗时、错误原文）、重跑单段、整单重跑、取消、归档进结果库。
6. provenance 写进 output 素材；prompt 模板外置 `prompts/`，版本号影响缓存。

**验收**
- 同脸同姿势跑两套穿搭：第二次 P1 日志 `cacheHit=true`、调用次数 0。
- 只换下装：只新增下装那段 StageRun，前面的段复用。
- 关掉环境图仍能出图；P3 标 `skipped`。
- 任务详情能看到每段输入素材 id 与每次调用；改模板后缓存失效。
- 取消执行中的任务 → 状态 `canceled` 且不再继续调用。
- 失败任务保留错误分类原文，可「重跑这一段」。

---

## T5 Agent 工具 + outfit-designer skill

**做什么**
1. 工具集：`outfit_list_assets`、`outfit_resolve_slots`、`outfit_create_run`、`outfit_get_run`、`outfit_rerun_stage`、`outfit_archive`。
2. `skills/outfit-designer/SKILL.md`：触发条件、槽位规则（缺什么怎么降级）、模板引用、模型与比例选择、QA 阈值、返工上限 2、只问 1 个问题的规矩。
3. 视觉 QA：多模态模型按 [`PIPELINE.md`](PIPELINE.md) §2 的 JSON 打分并按阈值判定。
4. 端到端：一句话 → 选素材 → 建任务 → 分段进度 → 2~4 张候选 → 说明用了哪些素材、哪段重跑过。

**验收**
- 说「用蓝色牛仔外套配黑裤，站在雨夜街头」→ 自动选素材 → 建任务 → 出 ≥2 张候选 → 说明素材与返工情况。
- 故意用不像的脸 → QA 判 fail、返工 1 次后**如实报告**「脸仍不像」，不谎称成功。
- 缺上装时只问 1 个问题，不连环追问。
- 渠道不支持换装（如 `glm-image`）时明确说原因并建议换渠道，不静默降级。

---

## T6 10 组样例集 + 成本时延记录 + 使用文档

**做什么**
1. 按 [`PIPELINE.md`](PIPELINE.md) §6 跑 10 组样例。
2. 每组记录：调用次数、命中缓存次数、总耗时、QA 结论、失败原因原文。
3. README：装插件、配渠道、传素材打标、建任务、排错（`auth`/`quota`/`unsupported`/`policy` 各怎么办）。
4. 汇总一节「三段流水线真实表现」：脸保真、服装颜色图案保真、典型翻车场景。

**验收**
- 10 组全部有结论（成功或失败并写明原因），记录表完整。
- 记录表至少 1 行是失败案例，不许只挑成功的写。
- 另一个会话照 README 能跑通至少 1 组。
- 给出下一步建议（换模型 / 加换脸后处理 / 调模板）。

**注意**：会消耗上游 API 额度（10 组 × 3~6 次调用），执行前先与用户确认预算。

---

## T7 工作台场景对接（建议在 T4 之后、T5 之前做）

**做什么**
1. 场景注册：`cordis.patch.yml` 插 `@deepseek-ai/dsh-agent-preset`，description 带 `[scene] [home]`；客户端面板 key = `workbench.scene-home.<preset id>`；工作台侧边栏出现「穿搭」入口。开工前先检测已装工作台是否含 `scene-home` / `homePanelId`，没有就退化为菜单入口并明确告知用户。
2. 场景工作区：读 `GET /api/workbench/scenes`，按 `presetId` 取 `workspacePath`（无则 `current`），保证会话与素材同处一个工作区。
3. 会话绑定：从任务卡「用穿搭场景执行」开的会话，必须补 `POST /api/workbench/scenes/<sceneId>/sessions { sessionId }`；绑定失败要把原因写进状态行（否则 agent 侧所有 `workbench_*` 全被拒，只报「没有绑定场景」）。
4. 任务 ↔ Run 关联：`WorkbenchLink{taskId, runId, role, thumbPath}`；一个任务可挂多个 Run，任务详情显示缩略图 + 最新状态。
5. 回写：每完成一段调 `workbench_update_progress`；整单完成调 `workbench_request_completion`（由用户验收，场景不得自己标完成）；成功后把候选图缩略图挂回任务详情。
6. 降级：工作台离线时场景仍可单独用（自带 Run 列表），不报错、不出现「执行 / 回挂」入口。

**不做什么**：不改工作台表结构、不复刻日历与提醒、不把图片塞进工作台库。

**验收（真机，不允许只断言代码里有调用）**
- 工作台侧边栏出现「穿搭」入口，点进去是场景页面而不是聊天窗口。
- 在某个工作任务卡点「用穿搭场景执行」→ 新会话里 agent 能调用 `workbench_update_progress` 成功、`workbench_save_task_memory` 成功；不做绑定时这两条应被拒（先做一次反证）。
- 场景里跑完一个 Run → 任务详情出现缩略图，状态与最新 Run 一致；多轮 Run 按时间倒序。
- 场景调 `workbench_request_completion` 后，任务进入待验收，**不会被场景自己标成已完成**。
- 关掉工作台插件 → 场景仍能建 Run 出图，不报错。
