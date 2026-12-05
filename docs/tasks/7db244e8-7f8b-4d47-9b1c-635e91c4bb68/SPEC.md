# 穿搭图工作室：先把能力架构与实现任务链定下来

> 状态：**已确认**
> 日期：2026-12-05
> 确认：已确认 2026-12-05，用户原话「添加一个任务概念，每个任务都是执行流程一遍」
>
> 所有改动（含微改）都写完整 SPEC；微改可以短，但下面结构不能少。

- 范围（机器可读，可选；并行 / 多任务时填）：`README.md` `docs/ARCHITECTURE.md` `docs/PIPELINE.md` `docs/TASKS.md` `docs/tasks/7db244e8-7f8b-4d47-9b1c-635e91c4bb68/SPEC.md`
- 完成：2026-12-05

## 用户目标

我想在这个新仓库里做「穿搭图片的设计与生成」：素材分四类——商品图（上衣 / 裤子 / 帽子 / 袜子等）、模特脸图、姿势图、环境图；要有一个页面让我管理这些图库、给图片打标签；真正出图靠第三方生图 API，怎么出图靠 agent + skill。另外要有「任务」这个概念：**每一次出图就是完整走一遍执行流程（模特底图 → 换装 → 场景 → 评审），任务是我能看到、能重跑、能取消、能翻历史的最小单位**。而且它是「个人工作台」下的一个**场景**：任务、日历、提醒、验收归工作台管，本场景负责执行，两边要能对接（从任务卡发起、进度回写、结果挂回任务）。本轮先不写产品代码，只要把这些点子做成一份**能照着实施的架构 + 流程**，再拆成我能直接在 vibe coding 里逐个接单实现的任务链。

**成功判据**（用户自己怎么看出做到了）：

- 打开 `docs/ARCHITECTURE.md` 能看到：四类素材怎么建模、图库页面管什么、出图为什么必须分几段做、每段喂几张图、第三方 API 怎么适配、agent 和 skill 各自负责什么，以及「任务」这一层怎么记录每一次执行。
- 打开 `docs/TASKS.md` 能看到 6 个可开工的任务，每个都写了「做到什么算完成」，并且第一个任务不需要前面任何代码就能开始。
- 个人工作台里出现 7 条待确认的任务草稿，标题和文档一一对应，确认后能直接拿来开工。
- 架构里能回答：一个任务从创建到出图经历了哪几段、失败重跑会不会重算整条、历史任务怎么翻。
- 打开 `docs/ARCHITECTURE.md` 第 13 节能看到和工作台的对接契约：谁存任务、谁存图、从任务卡怎么发起、进度与验收怎么回写、没有工作台时怎么降级，以及同类场景踩过的技术坑。
- 打开 `docs/TASKS.md` 能看到 7 张卡，其中 T7 专门做工作台对接，验收要求真机走一遍「点执行 → 新会话 → 提交验收」。
- 全程没有一个文件是在没有架构依据的情况下先写代码的（本轮不含产品代码）。

**目标核对记录**（一条目标一行；给过哪些选项、你选了哪个。核对是当场的，别事后补）：

| 目标（一句话） | 当时给的选项 | 你的选择 / 原话 |
|---|---|---|
| 先有架构，再有任务链 | 用户派发语即确认，未再展开选项核对（用户明确要求「直接完成、不要反复确认」） | 「先设计这个能力的架构 … 想帮我把这些点子转换成可实现的流程，然后再生成对应的任务」 |
| 四类素材 + 图库 + 标签 | 同上 | 「商品图…模特脸图…姿势图…环境图」「一个页面帮助用户管理这些不同用途的图库，用户可以给图片打标签」 |
| 出图靠第三方 API，编排靠 agent + skill | 同上 | 「生成图片靠第三方的api。怎么生成图片靠agent和skill」 |
| 引入「任务」：每次出图 = 走一遍执行流程 | 用户追加需求，未展开选项核对 | 「添加一个任务概念，每个任务都是执行流程一遍」 |
| 它是工作台下的场景，要能和工作台对接 | 用户追加需求，未展开选项核对 | 「它是工作台下的一个场景，所以需要能跟工作台对接」 |

**目标变更记录**：
- 2026-12-05 新增目标「任务概念」：一次出图 = 一个任务 = 完整走一遍 P1→P2→P3→P4；影响：领域模型新增 `Run`（用户可见的任务实例）与 `StageRun`（每段执行记录），任务链 T1 增加 Run 模型、T4 增加任务中心（列表 / 重跑单段 / 取消 / 历史）。
- 2026-12-05 新增目标「工作台场景对接」：定位从独立插件改为工作台下的场景；影响：架构新增 §13（边界划分 / 五个对接点 / 数据契约 / 降级 / 技术约束），任务链新增 T7（场景注册 + 会话绑定 + 进度与验收回写），T5 依赖加上 T7。

## 非目标（这次不做）

- 不写产品代码：没有插件脚手架、没有页面、没有真实 API 调用、没有安装包。
- 不做 UI 高保真设计稿，不出视觉稿（架构里只有文字草图）。
- 不做素材的自动抠图 / 自动打标模型训练，只在文档里写明可选的第三方能力。

## 最小可运行版本

- 本轮：一份架构文档（数据模型 + 分层合成流水线 + 适配层 + agent/skill 契约 + 页面草图 + 风险）+ 一份任务链文档 + 工作台里 7 条任务草稿。
- 下一轮（可选）：按任务 T1 开始真正写代码。

## 关键交互 / 页面

```text
图库页
  [商品-上装] [商品-下装] [帽子/袜子/鞋] [模特脸] [姿势] [环境] [结果]
  上传/拖拽 → 自动生成缩略图 → 选标签（季节/风格/场合/颜色…）→ 保存
  点标签可筛选；标签可重命名、合并

任务页（每次出图 = 一个任务）
  新建任务：选槽位素材 → 比例/数量/模型/风格 → 创建
  任务列表：待执行 / 执行中（当前第几段）/ 成功 / 失败 / 已取消
  任务详情：四段进度条、每段输入输出、调用次数、耗时、错误原文
  操作：重跑某一段（不重算前面）、整单重跑、取消、把结果归档进结果库

生成页
  槽位：上装 / 下装 / 帽子 / 袜子 / 鞋 / 脸 / 姿势 / 环境（每槽位选 1 张）
  比例、数量、模型、风格提示 → 生成 → 任务列表（排队/进度/失败原因）→ 结果对比
  结果可「换姿势」「换环境」「局部改」再生成

对话里
  「用这件夹克配那条裤子，站在雨夜街头」→ skill 选素材 → 建任务 → 三段生成 → 2~4 张候选
```

## 验收步骤（用户可照着做）

1. 打开 `docs/ARCHITECTURE.md` → 预期：能看到第 4 节「三段流水线」写清每段的输入（≤3 张图）、输出、缓存键，第 8 节的 agent 工具清单，以及第 5 节「任务（Run）」的状态机与「重跑哪一段」的粒度。
2. 打开 `docs/PIPELINE.md` → 预期：能看到每段的提示词模板片段、失败重试与 QA 检查项，能照着实现。
3. 打开 `docs/TASKS.md` → 预期：7 个任务，每个都有「验收」，且 T1 无前置依赖。
4. 打开个人工作台 → 预期：7 条 pending 任务草稿，标题 = TASKS.md 里的标题。
5. 读 SPEC 的「实现记录」→ 预期：写明了本轮没有产品代码、哪些结论尚未经真实 API 验证。
6. 打开 `docs/ARCHITECTURE.md` 第 13 节 → 预期：能看到「谁存任务 / 谁存图」的边界表、五个对接点、`WorkbenchLink` 契约、无工作台时的降级，以及场景注册与会话绑定的具体做法。
7. 打开 `docs/TASKS.md` → 预期：7 张卡，T7 的验收写着「真机上点执行 → 新会话 → 进度与验收能回写，不做绑定应被拒（反证）」。

## 边界与失败

| 情况 | 预期 |
|---|---|
| 上游 API 参考图上限只有 1 张 | 适配层按能力降级为串行叠图，架构文档写明；不报错 |
| 商品图是白底平铺、直接参与合成会糊 | 流水线先做模特底图，再逐件换装；文档写明为什么不能一步到位 |
| 用户没上传环境图 | 场景段可跳过，用纯色/棚拍背景兜底 |
| 用户只有脸没有姿势 | 用预设姿势库兜底，文档列出 |
| 标签为空 | 允许提交，生成时提示「服装描述会缺失」 |
| 第三方 API 额度不足 / 超时 | 任务状态置 failed 并保留错误分类，结果不落库；架构文档列错误分类 |
| 文档与真实 API 不一致 | 在任务 T3 用 mock provider + 1 个真实渠道实测回写文档 |

## 我已代定（用户可见层面等价的实现选择）

| 决定 | 理由 | 推翻成本 |
|---|---|---|
| 交付物是「仓库内文档 + 工作台任务草稿」，本轮不写代码 | 用户要的是架构与任务链，代码属于后续任务卡 | 低 |
| 出图走「模特底图 → 换装 → 场景」三段，而不是一次多图 | 第三方 API 单次参考图 1–5 张且无槽位语义，一次塞 8 张必然糊；分段还能缓存模特底图摊薄成本 | 中 |
| 数据先 JSON 索引 + 文件目录，不直接上数据库 | 与参考插件（团团TV 生图）同构，v1 够用，后续可迁 SQLite | 低 |
| 任务链拆成 7 张独立任务卡，而不是本卡的子任务 | 子任务会随父任务验收被级联完成，未来工作会被误标完成 | 低 |
| agent 编排用「工具 + SKILL.md」而不是把逻辑写死在代码里 | 与插件体系的技能机制对齐，提示词和策略可改不改代码 | 低 |
| 「任务」= 领域模型里的 `Run`，每次执行建一个不可变快照；内部每段的执行记成 `StageRun` | 只有分开这两层，才能做到「只重跑坏的那一段」和「翻历史看当时用了哪些素材」 | 低 |

## 待你拍板（最多 3 条）

> 已按派发语全部代定，见上表；如需改动请在验收时指出。

1. ~~交付形态~~ → 已代定：文档 + 任务草稿。
2. ~~是否一段出图~~ → 已代定：三段流水线。

## 回滚

- 本轮只新增文件：删除 `docs/` 下四个文档与 `README.md` 即可回到空仓；仓库无提交前可直接 `git clean -fd`。

## 实现记录（交付前填）

- 改了什么：`docs/ARCHITECTURE.md`（14 节，含 §13 工作台场景对接）、`docs/PIPELINE.md`（8 节）、`docs/TASKS.md`（7 张卡）、`README.md`、`.gitignore`、本 SPEC。
- 怎么运行：纯文档，无运行命令；`git log` 可看本轮提交。
- 验收证据（命令 + 输出 / 点击路径 + 截图）：`spec_check` 0 error；`spec_scope_check` locked=false；工作台已提交 7 条任务草稿；`git show --stat` 见提交。
- 反向验证（改坏了什么、哪条验收发现、恢复后结果）：未做——本交付无运行时代码，注入错误不适用；替代为结构校验（核对章节标题、任务标题是否真实存在）。
- 未验证 / 已知限制：三段流水线的真实出图质量、各渠道参考图上限、费用与时延均未经真实 API 验证；任务 T3/T4 会实测并回写。

---

## 附录 A：能力架构（执行阶段拆成 `docs/ARCHITECTURE.md`）

### A1 三个硬约束决定了架构

| 约束 | 事实 | 后果 |
|---|---|---|
| 参考图数量有限 | 主流生图 API 单次只吃 1–5 张（gpt-image 系 ≤5；MiniMax `image-01` 只吃 1 张主体图；智谱 `glm-image` 只有文生图） | 不能把 8 张素材一次丢进去，必须分段、每段 ≤3 张 |
| 多图没有槽位语义 | 模型不知道「第 3 张是裤子」，只当风格参考 | 每段 = 一句明确指令 + 少量图，靠**串行叠加** |
| 商品图是白底平铺 | 与真人照构图/光照完全不同 | 先造模特底图，再逐件换装；底图可缓存复用 |

### A2 槽位（Slot）

`product.top/bottom/outer/hat/socks/shoes/bag/accessory`、`person.face`、`person.pose`、`scene.env`、`style.ref`、`output`。至少一件上装或下装 + 脸 + 姿势才能开工；无姿势用预设库兜底，无环境用棚拍兜底。

### A3 实体

```text
Asset  素材    id, slot, tags[], files{original,preview,thumb}, meta{brand,sku,season,fit,material}, source, usageCount
Tag    标签    id, name, dimension(季节/风格/场合/性别/颜色/材质/品牌/自由), count
Recipe 配方    slots{}, styleHint, aspect, count, stages[], providerId, model, promptVersion（创建任务时的不可变快照）
Run    任务    id, title, recipeId, status, createdAt, startedAt, endedAt, outputs[], costNote, error
StageRun 段    id, runId, stage(P1|P2|P3|P4), inputAssetIds[], outputPath, cacheHit, attempts[], startedAt, endedAt, error
ModelSheet 模特底图缓存  key=hash(faceId,poseId,aspect,model,promptVersion), basePath, hitCount
Provenance 溯源  recipeId, stage, inputAssetIds[], providerId, model, createdAt（写在 output 素材上）
```

### A4 存储

`data/index.json`（素材/标签/配方/任务索引）+ `data/assets/<id>/`（原图 + preview 1024 + thumb 256）；原子写（临时文件 + rename）+ 单写队列。素材过千再迁 SQLite，表结构已按 A3 设计。

### A5 三段流水线

```text
P1 模特底图  face + pose              → base.png    缓存 ModelSheet
P2 换装      base + 1~3 件商品        → outfit.png  一件一轮：外套→上装→下装→鞋→帽→袜→包
P3 场景      outfit + env             → final.png   只改背景与光，没环境图则棚拍
P4 评审      视觉模型打分              → 归档 / 返工（单段返工，上限 2 次）
```

P2 串行的理由：一次塞多件时模型会把裤子画到上半身；串行每轮只有一个改动，坏了能定位、能只重跑那一轮。

### A6 任务（Run）——每次出图 = 走一遍执行流程

- **用户视角**：一个任务 = 一次完整执行（P1→P2→P3→P4），产出 1~N 张候选；任务能看到状态、时间、用了哪些素材、哪段失败、花了多少次调用。
- **状态机**：`draft → queued → running(P1|P2|P3|P4) → succeeded | failed | canceled`；失败可「重跑这一段」回到 running；取消只对 queued/running 有效。
- **粒度**：Run 1:N StageRun 1:N Attempt。重跑某段 = 新建该段 StageRun、复用前面产物；整单重跑 = 新 Run、复制输入快照。
- **不可变快照**：任务创建时固化槽位素材 id、promptVersion、模型、比例；素材后续被删改不影响历史任务。
- **缓存与成本**：P1 命中 ModelSheet 时 StageRun 记 `cacheHit=true`、不计调用次数；任务详情显示「本次调用 N 次 / 命中缓存 M 次」。
- **为什么重要**：Run 是唯一能「重放」的东西——没有它就无法回答「上周那套图是怎么来的」，也无法只修坏掉的那一件。

### A7 标签 → 提示词

商品图不会说话，P2 指令必须有文字描述：`put this {color} {material} {fit} {category} on the model, keep everything else identical`。这段文字只能来自标签。受控维度（季节/风格/场合/性别/颜色/材质/品牌）映射固定措辞，自由标签给用户随手用。

### A8 第三方 API 适配层

- **渠道** = endpoint + key + 模型目录；**适配器** = 配方 → 该渠道请求 → 统一 `{files[], error?}`。
- **能力声明**：`{text2img, multiRef, refMax, mask, sizeStyle(ratio|wh_px|tier), maxCount}`。
- **协议族**：OpenAI Images（`/images/edits`，多图 + mask）、OpenAI 兼容 + 额外字段（nanobanana：`aspect_ratio`/`image_size`）、Seedream（`/images/generations` + JSON `image` 数组）、智谱（仅文生图）、DashScope 原生（`宽*高`）、MiniMax（单张 `subject_reference`）。
- **降级**：`refMax=1` → 两步「文生图 + 单图参考」或提示换渠道；无 mask → 重跑该轮 + 更强指令；仅文生图 → UI 灰掉换装入口。降级必须明说。
- **错误分类**：`auth / quota / unsupported / policy / timeout / upstream`；任务失败保留原文；timeout、upstream 自动重试 1 次。

### A9 模块

`src/domain`（类型与不变量）、`src/store`（索引 + 原子写）、`src/media`（缩略图/归一）、`src/providers`（适配器 + mock）、`src/pipeline`（三段编排 + 缓存 + 版本）、`src/http`（同源 API）、`src/tools`（agent 工具）、`src/web`（图库/任务/生成/结果）、`skills/outfit-designer`、`prompts/`。

### A10 Agent + Skill

| 工具 | 作用 |
|---|---|
| `outfit_list_assets` | 按槽位/标签列素材 |
| `outfit_resolve_slots` | 自然语言 → 槽位素材 + 缺失项 |
| `outfit_create_run` | 建任务（返回 runId，默认等到结束） |
| `outfit_get_run` | 任务状态/每段产物/错误 |
| `outfit_rerun_stage` | 只重跑某段 |
| `outfit_archive` | 结果归档进 output 槽位 |

Skill（`outfit-designer`）管策略：缺槽位只问 1 个问题、模板引用、模型与比例选择、QA 阈值与返工上限；代码只管调用。**提示词与策略外置，改风格不改代码。**

### A11 页面

图库（分区/上传/打标/筛选/批量）、标签管理（重命名/合并/删除级联）、任务页（新建/列表/详情/重跑单段/取消/归档）、生成页（槽位选择器 + 结果对比）、渠道设置（endpoint/key/模型/连通性测试）。

### A12 风险

脸与服装保真度未知（T3 先跑 10 组小样本）；三段 = 3 倍调用（靠 ModelSheet 缓存与 P3 可跳过）；各家参考图上限差异（能力声明 + 降级）；商品图版权与肖像权（仅本地、导出提示）；审核拒绝（`policy` 不重试）；存储增长（缩略图可重建 + 清理命令）。

## 附录 B：流水线细节（执行阶段拆成 `docs/PIPELINE.md`）

### B1 各段提示词骨架

P1：`full body fashion photo of the person in image 1, standing exactly in the pose of image 2, wearing a plain fitted light-grey base layer, neutral expression, soft even studio light, seamless light-grey background, sharp focus on face, no text, no logo`；负向 `extra fingers, deformed hands, cropped feet, text, watermark`。

P2（一件一轮）：`wearing the garment from image 2 on the person in image 1. Replace the {category} completely: {color}, {material}, {fit}, {pattern}. Keep the face, body shape, pose and all other garments unchanged. Natural drape, realistic lighting. No text, no watermark.`；顺序 外套→上装→下装→鞋→帽→袜→包。

P3：`keep the person and clothes in image 1 exactly the same; replace the background with image 2 ({scene tags}), match light direction and color temperature, add contact shadow, cinematic depth of field. No text.`

P4（视觉模型打 JSON）：`{"face_match":0-1,"garment_fidelity":[{"category":"top","score":0-1}],"pose_match":0-1,"artifacts":["extra finger"],"verdict":"pass|fail"}`；`face_match<0.7` 或任一件 `score<0.65` 判 fail。

### B2 缓存与失效

`ModelSheet.key = hash(faceId, poseId, aspect, model, promptVersion)`；素材替换、模型更换、promptVersion 变化 → 失效。P2 的 StageRun 只依赖「上一段产物 + 本件商品图 + promptVersion」，所以重跑某件不影响其它件。

### B3 重试与预算

timeout/upstream 重试 1 次；policy 不重试；质量不合格最多返工 2 次。单任务调用上限 = `1(P1，可命中缓存) + 件数 + 1(P3) + 2(返工预留)`，超限即停并报「预算用尽」。

### B4 验收样例集（T6）

10 组：单上装；上下装；加外套；帽袜鞋；无环境图；换姿势；`refMax=1` 渠道；脸不像触发返工；审核拒绝；两任务并发。每组记录调用次数、耗时、失败原因。

## 附录 C：任务链（执行阶段拆成 `docs/TASKS.md`）

> 下面是摘要；**以 `docs/TASKS.md` 为准**——那里还有前置准备（真实素材 / 标签 / 密钥 / 预算）、每卡预计调用次数、打包与 skipped 规则。

> 每张卡独立开工、独立验收；T1 无依赖。卡片进工作台后按 p1/p2 排优先级。

**T1 插件骨架 + 素材域模型 + 本地存储**（300 分钟，无依赖）
产出：可加载的插件骨架 + `Asset/Tag/Recipe/Run/StageRun` 类型与不变量 + `index.json` 原子写存储 + 种子脚本（12 条素材、2 个任务）。
验收：`pnpm test` 全绿；种子后索引 12 条、标签计数正确；非法 slot 抛错不落盘；并发 10 次写不坏；插件加载无报错。

**T2 图库页 + 标签管理**（360 分钟，依赖 T1）
产出：上传（拖拽/多选）+ 三档图（原图/1024/256）+ 按槽位分区 + 受控维度与自由标签 + 标签筛选 + 重命名/合并/删除级联 + 批量移动。
验收：6 张各类素材各归其位；打「牛仔/蓝色/秋季」后筛选只剩它；「蓝色」改名「藏蓝」后同步；删除标签无悬空引用；重开面板数据还在；非图片文件明确报错不落半截。

**T3 渠道配置 + 生图适配层**（420 分钟，依赖 T1）
产出：渠道 CRUD（endpoint/key/模型目录/连通性测试）+ mock provider + 三个协议族适配 + 能力声明与降级 + 串行队列（并发 1–2）+ 错误分类 + 结果落盘同源预览。
验收：mock 下并发 2 跑 10 次不串；真实渠道用「任意真人全身照当底图 + 1 件商品图」出图成功；参考图给 6 张时返回 `unsupported` 并给人话；错 key → `auth`；额度不足 → `quota` 且不重试。

**T4 三段流水线 + 任务中心**（480 分钟，依赖 T2、T3）
产出：P1 底图 + ModelSheet 缓存、P2 串行换装（可单件重跑）、P3 场景（可跳过）、P4 评审与返工；`Run/StageRun` 落库；任务页（列表/详情/四段进度/重跑单段/取消/归档）；provenance；prompt 模板外置 `prompts/`。
验收：同脸同姿势第二套命中缓存（日志 `cacheHit=true`，P1 调用 0 次）；换下装只重跑下装那段；关掉环境图仍出图；任务详情能看到每段输入素材与调用次数；改模板后 promptVersion 变化导致缓存失效；取消执行中的任务后状态为 canceled 且不再继续。

**T5 Agent 工具 + `outfit-designer` skill**（420 分钟，依赖 T2、T4、T7）
产出：6 个工具 + SKILL.md（触发条件/槽位规则/模板引用/QA 阈值/返工 ≤2）+ 视觉 QA 打分 + 一句话建任务到出候选。
验收：说「用蓝色牛仔外套配黑裤，站在雨夜街头」→ 自动选素材 → 建任务 → 出 2 张候选 → 说明用了哪些素材；故意用不像的脸 → QA 判 fail、返工 1 次后如实报告；缺上装时只问 1 个问题。

**T6 10 组样例集 + 成本时延记录 + 使用文档**（240 分钟，依赖 T5）
产出：B4 的 10 组样例跑完并记录调用次数/耗时/失败原因；README（安装、配渠道、传素材、建任务、排错）。
验收：10 组全部有结论；README 能被另一个会话照着跑通至少 1 组；记录表至少 1 行是失败并写明原因。

**T7 工作台场景对接**（360 分钟，依赖 T1、T4；T5 依赖它）
产出：场景注册（`cordis.patch.yml` + `[scene] [home]` + 面板 key `workbench.scene-home.<preset>`）、场景工作区解析、会话绑定（`POST /api/workbench/scenes/<id>/sessions`）、`WorkbenchLink` 关联、进度与验收回写、结果挂回任务、无工作台降级。
验收：真机走「工作台点执行 → 新会话 → 跑 Run → 缩略图挂回任务 → 提交验收」；不做绑定时 `workbench_*` 应被拒（反证一次）；场景不能把任务自己标成已完成；关掉工作台仍能单独出图。
