# 穿搭图工作室 · 能力架构

> 状态：设计稿 v0.1（2026-12-05）。本文件是后续 7 张任务卡的共同依据；实现中发现的偏差回写到对应章节。
> 参考实现：本机已安装的「团团TV」（`dsh-imagegen`）插件——多渠道配置、文生图 / 图生图、无限画布与技能体系。本仓库在它的经验上重新组织**穿搭**这一垂直场景，不复制它的代码。

## 1. 一句话定位

把「商品图 + 模特脸图 + 姿势图 + 环境图」四类素材，通过一条**可分段的合成流水线**交给第三方生图 API，产出穿搭效果图；素材管理在本地图库页面完成，出图编排交给 agent + skill，每一次出图是一个可回看的**任务**。

## 2. 先讲清三个硬约束（决定了整个架构长什么样）

| 约束 | 事实 | 架构上的后果 |
|---|---|---|
| 参考图数量有限 | 主流生图 API 单次只吃 1–5 张（gpt-image 系最多 5 张；MiniMax `image-01` 只吃 1 张主体图；智谱 `glm-image` 目前只有文生图） | **不能把 8 张素材一次丢进去**，必须分段、每段 ≤3 张 |
| 多图没有槽位语义 | 模型不知道「第 3 张是裤子」，只会把它当风格 / 材质参考 | 每段必须是「明确的一句话指令 + 少量图」，靠**串行叠加**而不是并列堆图 |
| 商品图是白底平铺 | 平铺图与真人照的构图、光照、比例完全不同，直接合成容易得到「飘着的一件衣服」 | 先造一个**模特底图**，再逐件「换装」；底图可缓存复用 |

这三条也是「为什么不能一句话直出」的答案。把它写进产品说明里，能挡掉大量不切实际的期待。

## 3. 领域模型

### 3.1 素材槽位（Slot）

槽位是「这张图用来干什么」的唯一标识，图库页面按它分区，生成时按它取图。

| 槽位 | 说明 | 必需性 |
|---|---|---|
| `product.top` | 上装商品图（衬衫 / 卫衣 / 针织） | 至少一件上装或下装 |
| `product.bottom` | 下装（裤 / 裙） | 同上 |
| `product.outer` | 外套 | 可选 |
| `product.hat` / `product.socks` / `product.shoes` | 帽子 / 袜子 / 鞋 | 可选 |
| `product.bag` / `product.accessory` | 包 / 配饰 | 可选 |
| `person.face` | 模特正脸（无遮挡、自然光） | 必需 |
| `person.pose` | 全身姿势参考 | 必需（无则用预设姿势库兜底） |
| `scene.env` | 环境 / 背景 | 可选 |
| `style.ref` | 风格参考穿搭图 | 可选 |
| `output` | 生成结果（带来源信息） | 自动产生 |

### 3.2 实体

```text
Asset   素材
  id, slot, tags[], files{original, preview(1024), thumb(256)},
  width/height, aspect, dominantColor,
  meta{brand, sku, season, fit, material, note},   // 商品图专用，其余可空
  source(upload|seed|generated), createdAt, usageCount

Tag     标签
  id, name, dimension(季节/风格/场合/性别/颜色/材质/品牌/自由), color?, count
  // 重命名 / 合并要级联更新所有 Asset.tags

Recipe  一次出图的配方（创建任务时的不可变快照）
  id, slots{top,bottom,outer,hat,socks,shoes,face,pose,env}, styleHint,
  aspect, count, stages[P1,P2,P3,P4], providerId, model, promptVersion

Run     任务（一次出图 = 完整走一遍执行流程）
  id, title, recipeId, status, stage, createdAt, startedAt, endedAt,
  outputs[assetId], calls, cacheHits, costNote, error{kind,message}

StageRun  段执行记录（Run 1:N StageRun 1:N Attempt）
  id, runId, stage(P1|P2|P3|P4), inputAssetIds[], outputPath,
  cacheHit, attemptNo, providerId, model, startedAt, endedAt, error

ModelSheet  模特底图（缓存的中间产物，不展示为素材）
  id, key = hash(faceId, poseId, aspect, model, promptVersion),
  basePath, createdAt, lastUsedAt, hitCount

Provenance  结果溯源（写在 output 素材上）
  runId, recipeId, stage, inputAssetIds[], providerId, model, createdAt
```

### 3.3 存储

- v1：`data/index.json`（素材 / 标签 / 配方 / 任务索引）+ `data/assets/<id>/original.png|preview.webp|thumb.webp`；原子写（临时文件 + rename）+ 单写队列，避免并发写坏。
- 理由：与参考插件同构、零依赖、便于备份与迁移；素材量过千或需要检索时再迁 SQLite（表结构已按 3.2 设计，迁移是一次性脚本）。
- 原始图一律保留，缩略图可重建（`rebuild-thumbs` 命令）。
- 素材删除 = **软删除**（`archived=true`）：文件保留在磁盘，列表默认隐藏，历史 Run 的 provenance 仍然指得到原图。真要物理删除走「清理未使用素材」的维护命令，并明确告知会断掉历史链。

## 4. 三段合成流水线（核心）

```text
P0 入库       上传 → 规范化（白底归一 / 人脸裁剪 / 全身检测）→ 打标 → 索引
P1 模特底图   face + pose (+ ratio)            → base.png        缓存：ModelSheet
P2 换装       base + 1~3 件商品 (+ styleHint)  → outfit.png      可串行叠多轮
P3 场景       outfit + env (+ 光照提示)         → final.png       可跳过
P4 评审/返工  视觉检查 → 通过则归档 output；不通过 → 局部 edit 或单段重跑（上限 2 次）
```

### 4.1 P1：模特底图

- 输入：`person.face` 1 张 + `person.pose` 1 张。输出：同姿势、正脸清晰的全身人像，穿素色紧身内搭（便于后续换装）。
- 提示词要点：`full body photo of the person in the reference pose, plain fitted neutral base layer, soft studio light, no pattern, no text`；负向：`extra fingers, warped hands, text, watermark`。
- 缓存键 `hash(faceId, poseId, aspect, model, promptVersion)`：换一套穿搭不用重算，这是成本能压下来的关键（N 套穿搭 = 1 次底图 + N 次换装）。

### 4.2 P2：换装（串行叠加，不是一次塞完）

- 顺序固定：外套 → 上装 → 下装 → 鞋 → 帽 → 袜 → 包/配饰。每轮只加**一件**，指令写成「把 X 换成图里的这件 / 给人物穿上这件 Y」。
- 每轮输入 ≤3 张图（上一轮结果 + 本件商品图 + 可选的同件细节图）；每轮输出成为下一轮输入。
- 为什么串行：单次多图时模型会把裤子画到上半身；串行每轮只有一个明确改动，出问题时**能定位是哪一件坏了**，也能只重跑坏的那一轮。

### 4.3 P3：场景

- 输入：`outfit.png` + `scene.env`（可有可无）+ 环境标签推出的光线描述（雨天霓虹 / 午后窗边 / 纯白棚拍）。
- 只允许改背景与光，不允许改人物与服装；指令里明确 `keep the person and clothes identical, only change the background and lighting`。
- 没有环境图时：按 `scene=studio` 出纯色或渐变棚拍背景，不阻塞；任务详情里该段标记 `skipped`。

### 4.4 P4：评审与返工

| 检查项 | 判定 | 不过怎么办 |
|---|---|---|
| 脸是否还是同一个人 | 与 face 素材比对（`face_match`） | 重跑 P1（换 seed / 换模型） |
| 服装颜色 / 图案是否对 | 与商品图比对（逐件 `garment_fidelity`） | 只重跑该件的 P2 轮次 |
| 姿势是否守住 | 与 pose 比关节走向（`pose_match`） | 重跑 P1 |
| 手 / 文字 / 多余人脸 | 视觉模型检查（`artifacts`） | 局部 edit 修，或重跑该段 |
| 输出是否被裁切 | 轮廓贴边检测 | 调 ratio 重跑 |

评审用视觉模型（多模态）打 JSON 分，阈值、返工上限写在 skill 里（见 §9），不进代码硬编码。

## 5. 任务（Run）：每次出图 = 走一遍执行流程

这一层是用户的操作单位，也是唯一能「重放」的东西。

> **命名**：工作台里的「任务」是排期与验收的单位；本场景里一次出图叫「**生成记录（Run）**」，场景里的「任务中心」列的就是这些生成记录。两者不是一回事，UI 与文档统一按这个叫法，避免「任务里的任务」。

### 5.1 用户眼里

- 一个任务 = 一次完整执行（P1 → P2 → P3 → P4），产出 1~N 张候选图。
- 任务有名字、状态、时间、用了哪些素材、哪段失败、花了多少次调用、命中几次缓存。
- 列表里一眼能看到：待执行 / 执行中（正在第几段）/ 成功 / 失败 / 已取消。

### 5.2 状态机

```text
draft ──创建──> queued ──开始──> running(P1) → running(P2) → running(P3) → running(P4)
                   │                  │
                   ├──取消──> canceled └──任一段失败──> failed ──重跑该段──> running(该段)
                   └──成功──> succeeded
```

- 取消只对 `queued` / `running` 有效；已成功的任务不能取消，只能新建。
- 失败不是终点：任务停在失败的那一段，可以从那一段继续，前面的段落产物照常用。

### 5.3 粒度与重跑

- `Run` 1 : N `StageRun` 1 : N `Attempt`（同段重试）。
- **重跑某一段** = 为该段新建一条 StageRun，读上一段的产物，后面的段全部重算。
- **整单重跑** = 新建 Run，复制输入快照（素材 id、模型、比例、promptVersion），历史任务不动。
- 只换一件下装时，P1 与其它件都不用重算——这是三层粒度存在的原因。

### 5.4 不可变快照

任务创建时把「槽位素材 id、模型、比例、promptVersion」固化进 Recipe；素材之后被改名、换图、删除，都不影响历史任务，只影响新任务。历史任务详情里点开任意一段，能看到当时真正喂进去的那几张图。

### 5.5 缓存与成本记账

- P1 命中 ModelSheet 时，StageRun 记 `cacheHit=true`、`calls=0`。
- 任务详情显示「本次调用 N 次 / 命中缓存 M 次 / 用时 X 秒」，用于回答「这套图花了多少钱」。
- 单任务调用上限 = `1(P1，可能为 0) + 件数 + 1(P3) + 2(返工预留)`；超限即停并给「预算用尽」错误。

## 6. 标签为什么是必需品（不只是整理癖）

商品图本身不会说话。P2 的指令必须有文字描述服装：

```text
"put this washed denim jacket on the model — light blue, oversized fit, cropped hem, brass buttons"
```

这段文字只能来自 `product.top` 的标签（颜色 / 材质 / 版型）+ 商品名。标签为空时模型只能靠像素猜，常见结果是颜色偏、版型错。

标签词表分两档：**受控维度**（季节 / 风格 / 场合 / 性别 / 颜色 / 材质 / 品牌）用于筛选和提示词；**自由标签**给用户随手用。受控维度在提示词里映射成固定措辞，保证不同人打的标产出同样的 prompt。

## 7. 第三方 API 适配层

### 7.1 概念

- **渠道（Channel）**：一个 API 端点 + 一个密钥 + 一份模型目录（图片模型 / 视频模型分开）。
- **适配器（Adapter）**：把「配方」翻译成该渠道的请求，再把响应翻译成统一的 `{files[], error?}`。
- **能力声明**：`{text2img, multiRef, refMax, mask, sizeStyle(ratio|wh_px|tier), maxCount}`，流水线据此决定能怎么用。

### 7.2 协议族（现状，按参考插件的实测经验）

| 族 | 代表模型 | 图生图协议要点 |
|---|---|---|
| OpenAI Images | `gpt-image-*` | `/images/edits`，多图 + mask，参考图 ≤5 |
| OpenAI 兼容 + 额外字段 | `gemini-*-image`（nanobanana） | 尺寸走 `aspect_ratio` / `image_size` 放额外字段 |
| Seedream | `doubao-seedream-*` | 统一 `/images/generations`，参考图放 JSON `image` 数组 |
| 智谱 | `glm-image` | 仅文生图，不能用于换装 |
| DashScope 原生 | `qwen-image-*` | 非 OpenAI 兼容，尺寸映射成 `宽*高` |
| MiniMax 原生 | `image-01` | 单张 `subject_reference`（主体参考，非像素级编辑），一次最多 9 张输出 |
| 其他 | — | 尽力按 OpenAI 兼容适配，明确标注「未实测」 |

### 7.3 能力降级（必须实现，不是可选项）

- `refMax=1`（MiniMax）：P2 不能「底图 + 商品图」同时给 → 退化为「先文生图描述 + 单图参考」的两步，或提示用户换渠道。
- 无 mask：局部返工改为「重跑该轮 + 更强指令」。
- 只有文生图：该渠道只可用于 P3 纯文本场景或直接拒绝，UI 上灰掉。
- 所有降级必须在 UI 与任务详情里**明说**，不允许静默。

### 7.4 错误分类

`auth`（密钥错）/ `quota`（额度不足）/ `unsupported`（参考图超限 / 不支持编辑）/ `policy`（内容审核）/ `timeout`（超时）/ `upstream`（5xx）。任务置 `failed` 并记录出错段，保留原文，UI 给一句人话 + 处理建议；`timeout` / `upstream` 自动重试 1 次。

### 7.5 评审用的视觉模型（P4 的前提）

- P4 打分需要一个**能看图的聊天模型**，它不是生图模型：在设置里单独指定「评审模型」，可复用已配渠道里的 chat 模型，也可单独配一个 OpenAI 兼容 chat 端点。
- **没配就不假装通过**：P4 降级为 `review=unavailable`，生成记录照常产出，但状态行明说「未做质检，请人工看」。
- 评审 token 成本一并计入生成记录的 `costNote`，避免「以为只有生图花钱」。

## 8. 模块与目录

```text
src/
  domain/        Slot / Asset / Tag / Recipe / Run / StageRun 的类型与不变量（零副作用）
  store/         index.json + 文件读写、原子写、迁移
  media/         缩略图、白底归一、人脸/全身检测（可选第三方）
  providers/     适配器 + 渠道配置 + 能力声明 + mock provider（测试用）
  pipeline/      P1/P2/P3/P4 编排、ModelSheet 缓存、prompt 模板、provenance
  http/          同源 API：/api/assets /api/tags /api/runs /api/generate /api/files
  tools/         agent 工具注册（见 §9.2）
  web/           图库页 / 任务页 / 结果页（前端）
skills/outfit-designer/SKILL.md   skill 契约（见 §9）
prompts/        prompt 模板（按 stage 与 promptVersion 分文件）
```

## 9. Agent + Skill 编排

### 9.1 分工

- **Skill（`outfit-designer`）管「怎么想」**：意图 → 槽位需求 → 缺槽位如何降级 → 每段指令模板 → 模型与比例选择 → QA 阈值与返工上限 → 什么时候该问用户。
- **Agent 管「怎么跑」**：调用工具建任务、串起 P1→P2→P3→P4、看 QA 结果决定重跑哪段、把候选图交给用户挑。
- **代码只管「怎么调」**：适配器、队列、缓存、文件。**提示词与策略一律外置**，改风格不改代码。

### 9.2 Agent 工具（最小集）

| 工具 | 输入 | 输出 |
|---|---|---|
| `outfit_list_assets` | slot, tags, limit | 素材摘要（id / 缩略图 / 标签） |
| `outfit_resolve_slots` | 自然语言需求 | 建议的槽位 → 素材 id 映射 + 缺失项 |
| `outfit_create_run` | recipe（槽位、比例、数量、风格） | runId，默认等到结束 |
| `outfit_get_run` | runId | 状态 / 每段产物 / 调用次数 / 错误 |
| `outfit_rerun_stage` | runId + stage | 新 StageRun（只重算该段及其后） |
| `outfit_archive` | runId + 选的图 | 归档进 `output` 槽位（带 provenance） |

### 9.3 Skill 契约（SKILL.md 必须写清）

- 触发条件：用户提到「穿搭 / 上身效果 / 换装 / look」且已配置渠道。
- 输入：一句话需求（可能包含风格、场合、地点）、用户偏好（比例、数量）。
- 步骤：`resolve_slots` → 缺项时问 1 个问题（最多 1 个，不连环追问）→ `create_run`（P1 命中缓存则跳过）→ 按段汇报进度 → QA → 不通过按 §4.4 重跑该段 ≤2 次 → 出 2~4 张候选。
- 输出：图片路径 + 一句话说明（用了哪些素材、哪段重跑过）；不给用户看内部 prompt。
- 失败：渠道不支持 / 额度不足 / 脸不像 → 明确说原因 + 建议（换渠道 / 换脸图 / 换姿势），不静默重试。

## 10. 页面

| 页面 | 关键能力 | v1 必须 |
|---|---|---|
| 图库 | 按槽位分区、上传/拖拽、缩略图、打标、按标签筛选、批量移动槽位 | 是 |
| 标签管理 | 重命名 / 合并 / 删除（级联）、受控维度词表 | 是 |
| 生成记录（Run） | 新建（槽位选择器）、列表（状态 + 第几段）、详情（四段进度、每段输入输出、调用次数）、重跑单段、整单重跑、取消、归档 | 是 |
| 结果 | 候选对比、溯源信息（用了哪些素材）、换姿势 / 换环境 / 局部改、导出 | 是 |
| 渠道设置 | 渠道 / 密钥 / 模型目录 / 连通性测试 | 是 |
| 工作台入口 | 侧边栏「穿搭」场景页；任务卡上的「用穿搭场景执行」；结果缩略图挂回任务详情 | 是 |

## 11. 里程碑 → 任务

| 里程碑 | 内容 | 任务卡 |
|---|---|---|
| M0 | 插件骨架 + 素材与任务域模型 + 本地存储 | T1 |
| M1 | 图库页 + 标签管理，能真实存放和检索素材 | T2 |
| M2 | 渠道配置 + 适配层 + 队列，能单图出图 | T3 |
| M3 | 三段流水线 + ModelSheet 缓存 + 任务中心 | T4 |
| M3.5 | 工作台场景对接：场景注册、会话绑定、进度与验收回写 | T7 |
| M4 | agent 工具 + skill，一句话出穿搭图 | T5 |
| M5 | 样例集、成本时延记录、使用文档 | T6 |

详见 [`docs/TASKS.md`](TASKS.md)。

## 12. 风险与未决

| 风险 | 影响 | 处置 |
|---|---|---|
| 上游模型的脸 / 服装保真度未知 | 可能三段做完仍「不像本人」 | T3 先做 10 组小样本实测，再决定是否需要换脸类后处理 |
| 三段 = 3 倍调用 | 单套成本与时长上升 | ModelSheet 缓存 + P3 可跳过 + 只对选中方案做全套 |
| 各渠道参考图上限差异大 | 换装能力因渠道而异 | 能力声明 + 降级路径（§7.3），UI 明确标注 |
| 商品图版权 / 模特肖像权 | 法务风险 | 仅本地存储、默认不外传第三方库；导出时提示用户自担 |
| 生成内容合规 | 审核失败 / 误判 | 错误分类 `policy` + 保留原文，不反复重试 |
| 标签体系设计不好用 | 提示词质量差 | 受控维度 MVP 只做 4 个（季节 / 风格 / 颜色 / 材质），按实际使用再扩 |
| 存储增长 | 磁盘 | 原图 + 可重建缩略图；提供清理未使用素材的维护命令 |

## 13. 与个人工作台对接（场景化定位）

穿搭工作室不是独立应用，而是「个人工作台」下的一个**场景插件**：工作台负责任务、日历、提醒、验收；本场景负责素材、出图、评审。两者靠一层显式契约对接，不互相改库。

### 13.1 边界划分

| 数据 | 谁负责 | 说明 |
|---|---|---|
| 任务（标题 / 状态 / 优先级 / 截止 / 子任务） | 工作台 | 本场景**不另造任务系统**，只在任务上挂执行记录 |
| 素材、配方、Run / StageRun、生成图片 | 本场景（本地 `data/`） | 图片体积大，不走工作台数据库 |
| 关联关系 | 双方各存一份引用 | 工作台存 `runId + 缩略图`，场景存 `workbenchTaskId` |
| 进度 / 验收 | 工作台 | 场景通过工作台的 `workbench_update_progress` / `workbench_request_completion` 回写 |

### 13.2 五个对接点

1. **场景注册**：插件 manifest 声明 `scene`（id=`outfit`、入口名「穿搭」、图标、允许的任务类型），工作台侧边栏出现入口；任务卡详情出现「用穿搭场景执行」。
2. **从任务发起执行**：点执行 → 打开 DSH 会话并加载 `outfit-designer` skill → 会话按工作任务建 Run（`run.workbenchTaskId = task.id`）。若任务描述里已有「款式 / 场合 / 预算」，skill 直接用它填配方。
3. **进度与验收回写**：每完成一段调 `workbench_update_progress`（P2 每完成一件报一次）；整单完成调 `workbench_request_completion`，由用户在工作台验收——**场景不能自己把任务标完成**。
4. **结果回挂**：Run 成功后把候选图缩略图 + runId 挂到任务详情；点缩略图跳回场景的该 Run 看四段详情。
5. **复用工作台既有能力**：到期提醒（拍摄 / 上新）、日历（拍摄排期）、日报（本周出图数 / 调用次数）、知识库（哪些提示词组合有效）、点子（爆款款式收集）。

### 13.3 数据契约（关联实体）

```text
WorkbenchLink（场景侧存）
  taskId          工作台任务 id
  runId           本场景的 Run id
  role            plan（排期）| generate（出图）| review（返工）
  thumbPath       挂回任务详情的缩略图
  createdAt

工作台侧对应表（已存在，不要新建）
  task_artifacts(task_id, session_id, kind_code, title, path, category_code, meta_json)  ← 挂缩略图走这里
  task_sessions(task_id, session_id, role_code, workspace)                               ← 会话登记走这里
  scene_bindings(preset_id, workspace_path)                                              ← 场景工作区从这里读
```

- 一个工作台任务可关联多个 Run（同一套衣服换姿势、换场景各跑一轮），任务详情按时间倒序，列表状态取**最新 Run** 的阶段。
- 删除工作台任务：只解绑，不删图（默认策略；可在设置里改成「一并归档」）。
- 删除 Run：工作台任务状态不变，只把缩略图替换为占位。

### 13.4 降级：没有工作台时

场景必须能单独跑（自带的 Run 列表就是最小任务列表），对接层是可选增强。判断方式：检测工作台插件是否在线；离线时不报错，只是不出现「执行 / 回挂」入口。

### 13.5 不做什么

- 不改工作台的表结构、不绕过它的验收规则、不在场景里伪造任务完成。
- 不把图片 base64 塞进工作台数据库。
- 不复制工作台的日历与提醒逻辑。

### 13.6 对接的技术约束（来自本机同类场景的实测踩坑）

| 约束 | 具体做法 | 不这么做的后果 |
|---|---|---|
| 场景入口 | `cordis.patch.yml` 里插 `@deepseek-ai/dsh-agent-preset`，description 带 `[scene] [home]`；client 面板 key 必须是 `workbench.scene-home.<preset id>` | 点场景落回普通聊天窗口，白屏都没提示 |
| 工作台构建能力 | 先检测已装工作台是否含 `scene-home` / `homePanelId`；没有就别指望默认首页，退化为菜单入口并明确告知 | 菜单点了没反应，最难排查的一类 |
| 会话绑定 | 自己 `sessions.create` 开的会话必须补 `POST /api/workbench/scenes/<sceneId>/sessions { sessionId }`；工作台「执行」按钮内部就是这么做的 | 该会话里所有 `workbench_*`（进度 / 记忆 / 验收 / 知识）全部被拒，只报「没有绑定场景」 |
| 场景工作区 | 读 `GET /api/workbench/scenes`，按 `presetId` 取 `workspacePath`（无则 `current`） | 会话与资料不在同一工作区，素材找不到 |
| 工具定义 | `output` 必须是 `{ schema, render }`；`@deepseek-ai/dsh-tools` 用静态 import | 安装直接失败（unsupported JSON schema），或注册成裸对象 |
| 面板撑满 | 根节点 `width:100%; align-self:stretch`，Shadow DOM 内 `.wrap` 也 `width:100%` | 面板只占一条窄边 |
| 打包 | 插件自成一体（`src/core/*` 一并打进 tgz 并改路径），别只留在任务 worktree 的 `dist/` | profile 的 `file:` 依赖指向已删除路径，装不上也卸不掉 |

**验收要求**：这类对接不能只断言「代码里有这行调用」，必须在真机上走一遍「工作台点执行 → 开新会话 → 跑完 → 提交验收」，因为场景绑定的判定在运行时。

## 14. 与参考插件的边界

- 借鉴：多渠道 + 模型目录、图生图的多协议适配、skill 的「轻任务直接调 / 重任务跑流水线」、结果落盘 + 同源预览。
- 不复用：它的画布与模板库（穿搭场景用不上）、它的设置文档格式。
- 不复制代码：本仓库从零实现，只在文档里记录协议要点与踩坑。
