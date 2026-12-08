# dsh-outfit-workbench

穿搭图片设计与生成能力的工作仓库。当前阶段只有设计文档（架构 + 流水线 + 任务链），产品代码按任务链逐步实现。

定位：本能力是「个人工作台」下的一个**场景**——任务、日历、提醒、验收归工作台管，本场景负责素材、出图、评审，靠一层显式契约对接（见架构 §13）。

## 现在有什么

- 插件骨架（T1）：`package.json` + `cordis.patch.yml` + `src/`（`domain` / `store` / `providers` / `pipeline` / `tools` / `web`）+ `prompts/` + `skills/`。
- 素材图库 + 标签管理（T2）：拖拽 / 多选导入 → 8 个分区归位、三档文件（原图 / preview≤1024 / thumb=256，可重建）、受控维度 + 自由标签（单个与批量）、标签组合 + 槽位 + 文件名筛选、标签改名 / 合并 / 删除（级联、显示使用数）、批量移动槽位 / 打标 / 删除（二次确认）；被历史生成记录引用的素材删除走**归档**（`archived=true`），历史仍能打开原图。
- 渠道配置 + 第三方生图适配层（T3）：面板「渠道」页签可配多个平台（endpoint + 密钥脱敏显示 + 多模型目录 + 连通性测试），三个协议族（OpenAI Images `/images/edits` 多图 + mask、Seedream JSON `image` 数组、nanobanana `aspect_ratio`/`image_size`）+ 不联网的 mock；能力声明 `{text2img, multiRef, refMax, mask, sizeStyle, maxCount}` 与降级；队列并发 1–2、错误六分类、`timeout`/`upstream` 各重试 1 次；出图结果落盘 + 同源 URL 预览。详见 [渠道与适配层](docs/CHANNELS.md)。
- 四段流水线 + 任务中心（T4）：面板「任务中心」页签里新建一条**生成记录（Run）**，按 `P1 模特底图（带缓存）→ P2 逐件换装（外套→上装→下装→鞋→帽→袜→包）→ P3 场景（无环境图则跳过）→ P4 评审` 跑完；列表看状态与「正在第几段」，详情看每段输入输出 / 调用次数 / 耗时 / 错误原文；可**只重跑某一段**（后面各段跟着重算）、整单重跑、取消（取消后不再发新调用）、归档结果进图库（带 provenance）。没配评审模型时 P4 明说「未做质检」，不假装通过。详见 [生成记录与任务中心](docs/RUNS.md)。
- Agent 工具 + skill（T5）：会话里说一句话（「用蓝色牛仔外套配黑裤，站在雨夜街头」）就出图——`outfit_resolve_slots` 先挑素材（不花钱）并在缺件时**只问 1 个问题**，`outfit_create_run` 建记录开跑，`outfit_get_run` 每 30–60 秒报一段进度，跑完给 2~4 张候选并说清用了哪些素材 / 命中缓存没有 / 哪段重跑过 / 评审分。策略（槽位降级、模板引用、模型与比例、**QA 阈值 0.7 / 0.65 / 0.6**、返工上限 2、只问 1 个问题）全在 [`skills/outfit-designer/SKILL.md`](skills/outfit-designer/SKILL.md)，改风格不用改代码。工具层见 [`src/tools/README.md`](src/tools/README.md)。
- 领域模型与本地存储（T1）：槽位、素材、标签、配方、生成记录（`Run` / `StageRun` / `Attempt`），`data/index.json` + `data/assets/<id>/`，原子写 + 单写队列。
- 10 组真实样例集 + 使用手册（T6）：[`docs/SAMPLES.md`](docs/SAMPLES.md) 记录 10 组真跑结果（调用 / 缓存 / 耗时 / QA / 失败原文），结论是**这套流水线能用但要挑素材**（详见「三段流水线真实表现」）；`scripts/outfit-samples.mjs` 一条命令跑完全集（含预算硬上限）；README 补成「装插件 → 配渠道 → 传素材打标 → 建记录 → 排错」五步手册。
- [架构](docs/ARCHITECTURE.md)：四类素材怎么建模、为什么必须分段出图、第三方 API 怎么适配、agent 与 skill 各自负责什么、「任务（Run）」怎么记录每一次执行。
- [流水线细节](docs/PIPELINE.md)：每段的提示词模板、缓存键与失效条件、重试与预算、QA 判分、10 组验收样例、排错手册。
- [任务链](docs/TASKS.md)：7 张任务卡（T1 无依赖），每张都写了「做到什么算完成」。

## 从零开始（30 分钟）

> 第一次用就照这五步走，每步都写了「看到什么算成功」。只想看结论的跳到 [`docs/SAMPLES.md`](docs/SAMPLES.md)。

### 1. 装插件（5 分钟）

```sh
npm pack                                  # 仓库根目录产出 dsh-outfit-studio-<版本>.tgz
mkdir -p ~/.dsh/plugin-packages/outfit    # 放稳定目录，别放临时目录（file: 依赖会断）
mv dsh-outfit-studio-*.tgz ~/.dsh/plugin-packages/outfit/
cd ~/.dsh/profiles/desktop
pnpm add file:$HOME/.dsh/plugin-packages/outfit/dsh-outfit-studio-<版本>.tgz
```

再把 `dsh-outfit-studio` 加进该 profile `package.json` 的 `dsh.profile.bundles`，重启 DSH。

**看到什么算成功**：侧栏「场景」里出现「穿搭图工作室」；`curl http://127.0.0.1:10023/api/outfit/health` 返回 `{"ok":true,"version":"…"}`。

### 2. 配渠道 + 评审模型（5 分钟）

面板「渠道」页签 → 新建一条：名称、endpoint、API Key、模型目录（一行一个模型 id）。
两件事必须分开配：

| 配什么 | 要什么样的 | 没配会怎样 |
|---|---|---|
| 生图渠道 | 支持**图生图 / 多图参考**的模型（一次能塞 2 张参考图）。本机实测 `doubao-seedream-5-0-flash-260915` 可用 | 只有 `refMax=0` 的文生图模型时，建记录会被**直接拒绝**（不花钱），提示换渠道 |
| 评审模型 | 能看图的 chat 模型（本机 `deepseek-flash`） | 照常出图，但 P4 只报「未做质检」，不给通过结论 |

**看到什么算成功**：「连通性测试」返回 ok；「评审模型」抽屉里显示 `ready`。

### 3. 传素材并打标（10 分钟）

面板「图库」→ 拖入图片 → 按分区归位。**必需的是脸和姿势**，上装/下装至少各一张：

| 分区 | 收哪些槽位 | 少了会怎样 |
|---|---|---|
| 上装 / 下装 / 外套 | `product.top` / `product.bottom` / `product.outer` | 一件衣服都没有 → 建不了记录；上装下装可互相顶替 |
| 帽袜鞋 | `product.hat` / `product.socks` / `product.shoes` / `product.bag` / `product.accessory` | 该轮 P2 直接跳过，不影响出图 |
| 脸 / 姿势 | `person.face` / `person.pose` | 脸缺 → 拒绝；姿势缺 → 按预设姿势兜底 |
| 环境 | `scene.env` / `style.ref` | 没有环境图 → P3 标 `skipped`，出的是棚拍底图 |

**打标影响出图**：颜色 / 材质 / 版型写在标签里，P2 的提示词直接用这些词；**没打标时模型只能靠参考图猜**（T6 实测：全是未打标素材，颜色基本能对上、图案/小件经常认不出，见 [`SAMPLES.md`](docs/SAMPLES.md) §3）。

**看到什么算成功**：每个分区里能看到缩略图，选中一张能看到「颜色 / 材质 / 版型」标签。

### 4. 建生成记录（5 分钟）

三条路，选一条：

- **面板**：「任务中心」→ 新建（选素材 + 渠道 + 模型 + 比例 + 张数）→ 开始；详情里能看 P1–P4 每段的输入输出、调用次数、耗时、错误原文。
- **会话**：直接说「用蓝色牛仔外套配黑裤，站在雨夜街头」，agent 用 `outfit_*` 工具挑素材、建记录、报进度。
- **命令行**：见下面「命令行跑样例集」。

**看到什么算成功**：列表里那条记录从「排队中」走到「成功」，详情里四段都有产物（无环境图时 P3 显示 `skipped`）。

### 5. 排错：看到什么 → 先查什么 → 怎么绕

| 报错分类（面板原文） | 先查什么 | 怎么绕 |
|---|---|---|
| `auth` 密钥不对或没权限（401/403） | 渠道页的 API Key 有没有多余空格、endpoint 是否带了 `/v1`、这把 key 是否开通过该模型 | 换一把 key 重试；**不会自动重试**，重试也没用 |
| `quota` 额度不够或已用完 | 对应平台的余额 / 配额页 | 充值或换 key；先跑 1 张 1:1 小图确认是不是真没额度 |
| `unsupported` 能力做不到（参考图太多 / 要 mask） | 渠道的 `refMax`、模型是否支持多图编辑 | 减少参考图（P2 一件一轮）、去掉 mask、或换支持多图的模型；**不会自动重试** |
| `policy` 内容被上游拒绝 | 提示词里有没有敏感词、参考图是否踩线 | 换措辞 / 换素材重跑；**不会自动重试**，原文会留在详情里 |
| `timeout` 单次超时 | 网络、参考图体积、模型档位 | 已自动重试 1 次；仍失败就降档（换 flash 系列）或调 `OUTFIT_GEN_TIMEOUT_MS` |
| `upstream` 上游服务器错（5xx） | 平台状态页 | 已自动重试 1 次；持续失败就换时间或换渠道 |


## 开发 / 运行

```sh
pnpm install          # 零运行时依赖；首次需要（pnpm 会自动补）
pnpm test             # 十七组测试（领域 / 存储 / 种子 / 插件 / 图库 / 图库路由 / 客户端算法 / 渠道领域 / 适配器 / 队列 / 渠道与出图路由 / 流水线 / 模特底图缓存 / 生成记录路由 / 评审模型配置 / 样例集脚本）；串行跑，避开 Windows 下并行文件 IO 抖动
node scripts/seed.mjs            # 灌种子：12 条占位素材 + 2 个假生成记录（一成一败）
node scripts/seed.mjs --clean    # 清数据：删掉 data/index.json 与 data/assets/
```

出图相关的环境变量：

| 变量 | 默认 | 干什么 |
|---|---|---|
| `OUTFIT_DATA_DIR` | `~/.dsh/outfit-studio/data` | 数据目录（素材 / 标签 / `channels.json` / `generations/` 都在这） |
| `OUTFIT_GEN_CONCURRENCY` | `2` | 出图并发，夹在 1–2 |
| `OUTFIT_GEN_TIMEOUT_MS` | `120000` | 单次上游调用超时（毫秒） |


数据目录：**插件运行时默认写 `~/.dsh/outfit-studio/data`**（`OUTFIT_DATA_DIR` 可覆盖）。不要用包内目录——插件装进 profile 后位于 `node_modules/dsh-outfit-studio/`，升级会把整目录换掉，素材会跟着丢。仓库里的 `data/` 只给开发 / 测试用；种子图是 1×1 占位 PNG，**不能拿去调真实 API**。

```sh
# 想给「已装进 profile 的插件」灌种子 / 清空：
node scripts/seed.mjs --data "$HOME/.dsh/outfit-studio/data"
node scripts/seed.mjs --clean --data "$HOME/.dsh/outfit-studio/data"
```

### 图库接口（本机回环，全部只在 127.0.0.1）

| 方法 | 路径 | 干什么 |
|---|---|---|
| GET | `/api/outfit/gallery` | 图库快照：素材 + 标签 + 8 个分区 + 图片策略（支持 `slot` / `tag` / `q` / `includeArchived`） |
| GET·POST | `/api/outfit/assets` | 按条件列素材 / 导入一张（`original` + `preview` + `thumb` 的 data URL） |
| GET·PATCH·DELETE | `/api/outfit/asset?id=` | 单条素材：查（含被哪些历史记录引用）/ 改槽位·标签·归档·重建缩略图 / 删（有引用 → 归档，无引用 → 连文件删） |
| GET | `/api/outfit/asset-file?id=&which=` | 读三档文件之一（`original` / `preview` / `thumb`） |
| POST | `/api/outfit/assets/batch` | 批量：`slot` / `tags` / `archive` / `restore` / `delete` |
| GET·POST | `/api/outfit/tags` | 标签列表（带使用数）/ 新建（同维度同名自动复用） |
| GET·PATCH·DELETE | `/api/outfit/tag?id=` | 单个标签：查 / 改名·改色 / 删除（级联清引用） |
| POST | `/api/outfit/tag-merge` | 合并：`{ from: [id...], into: id }`，使用数相加 |

### 渠道与出图接口（T3，同样只在 127.0.0.1）

| 方法 | 路径 | 干什么 |
|---|---|---|
| GET·POST | `/api/outfit/channels` | 渠道列表（密钥脱敏 + 面板枚举）/ 新建（name + endpoint + key + models） |
| GET·PATCH·DELETE | `/api/outfit/channel?id=` | 单个渠道：查 / 改（不给 key 就保持原值）/ 删（内置 mock 不可删） |
| POST | `/api/outfit/channel-test?id=` | 连通性测试：真渠道打 `/models`（不花生图额度），mock 直接 ok |
| POST | `/api/outfit/generate` | 提交出图 → `202` + 任务记录（参考图可给图库 id / 本地路径 / data URL） |
| GET | `/api/outfit/generate?id=` | 查任务：状态、每次尝试、错误分类与建议、产出图 URL |
| GET | `/api/outfit/generations?limit=` | 最近任务 + 队列数字（并发 / 峰值 / 已跑） |
| GET | `/api/outfit/generation-file?id=&file=` | 读产出图（同源 URL，面板 `<img>` 直接用） |

渠道存在 `<数据目录>/channels.json`（写入后 `chmod 0600`），出图产物在 `<数据目录>/generations/<jobId>/`（`job.json` + `out-N.png`）。协议细节、错误分类、实测能力表见 [渠道与适配层](docs/CHANNELS.md)。

### 生成记录接口（T4，同样只在 127.0.0.1）

| 方法 | 路径 | 干什么 |
|---|---|---|
| GET | `/api/outfit/runs` | 生成记录列表（默认不含归档；带状态中文名 / 正在第几段 / 调用与缓存次数） |
| POST | `/api/outfit/runs` | 新建一条记录；`start:true` 立刻开跑（mock 渠道可带 `latencyMs` / `simulate`） |
| GET | `/api/outfit/run?id=` | 详情：四段进度、每段输入素材与产物 URL、调用次数、耗时、错误原文、评审结论 |
| POST | `/api/outfit/run-action` | `start` / `cancel` / `rerun-stage`（P2 需带 `slot`）/ `rerun-run` / `archive` |
| GET | `/api/outfit/run-file?id=&file=` | 每段产物图（同源 URL，面板 `<img>` 直接用） |
| GET·POST | `/api/outfit/review-model` | P4 评审模型配置（读时密钥脱敏） |
| POST | `/api/outfit/review-model-test` | 探评审端点的 `/models`（不产生评审费用） |

记录与段落在 `index.json` 的 `runs` / `stageRuns`，产物在 `<数据目录>/runs/<runId>/`，模特底图缓存在 `<数据目录>/modelsheets/`，评审模型配置在 `<数据目录>/settings.json`。状态机、缓存键、预算与排错见 [生成记录与任务中心](docs/RUNS.md)。

### Agent 工具与 skill（T5）

装好插件后，**任意会话**里都有这六个工具（名字统一 `outfit_` 前缀），配合 `outfit-designer` 技能就能一句话出图：

| 工具 | 干什么 | 花钱 |
|---|---|---|
| `outfit_list_assets` | 按槽位 / 标签名 / 文件名列素材（id / 文件名 / 标签） | 否 |
| `outfit_resolve_slots` | 一句话 → 挑了哪几张、缺哪些、**要问的那一句**（不建记录） | 否 |
| `outfit_create_run` | 建生成记录并开跑（默认不等结果，返回 `runId`）；缺件 / 渠道不支持换装会被拦住 | 是 |
| `outfit_get_run` | 状态 / 每段产物 / 调用与缓存次数 / 评审分 / 候选图绝对路径 | 否 |
| `outfit_rerun_stage` | 只重跑某一段（P2 要带 slot） | 是 |
| `outfit_archive` | 成功记录的全部候选归档进图库 `output` 槽位（带 provenance） | 否 |

```text
你：用蓝色牛仔外套配黑裤，站在雨夜街头
agent：打算用 外套「牛仔外套-浅蓝」/ 下装「黑直筒裤」/ 环境「雨夜街景」/ 正脸 + 姿势，比例 3:4，出 2 张 → 开始跑
       P1 ✅（命中缓存）→ P2 外套 ✅ → P2 下装 ⏳ …
```

- 缺素材：**只问 1 个问题**（"上装没了，先用外套顶上还是你补一张？"），不连环追问。
- 渠道不支持换装（例如只有文生图的 `glm-image`，`refMax=0`）：在建记录**之前**拒绝，说清原因并建议换渠道，不产生任何调用。
- 没配评审模型：照常出图，报告里明写「未做质检，请人工看」，不给「通过」结论。
- 每次出图只建一条记录；不合格只重跑坏的那一段，返工上限 2 次。

策略细节（阈值、降级表、报告格式、失败怎么说）在 [`skills/outfit-designer/SKILL.md`](skills/outfit-designer/SKILL.md)；工具实现与契约在 [`src/tools/README.md`](src/tools/README.md)。

### 命令行跑样例集（T6）

没有浏览器、或者想批量跑同一批素材时用这个脚本（零依赖、只走本机回环接口）：

```sh
node scripts/outfit-samples.mjs --smoke            # mock 渠道跑一组，零花费，验证装配
node scripts/outfit-samples.mjs --run --keep 42    # 真跑 10 组（累计生图调用硬上限；越界前自动取消）
node scripts/outfit-samples.mjs --run --only 3,8   # 只重跑某几组
node scripts/outfit-samples.mjs --report           # 从原始证据重新渲染 Markdown 记录表
```

- 素材按**槽位自动挑**（`person.face` / `person.pose` / `product.*` / `scene.env`），缺必需槽位就标 `skipped` 并写明缺什么，不会硬跑。
- 原始证据落在 `<数据目录>/samples/t6-samples.json`（`OUTFIT_DATA_DIR` 可覆盖），不进仓库；仓库里只放渲染出来的记录表 [`docs/SAMPLES.md`](docs/SAMPLES.md)。
- 一次真跑的结果与结论（10 组、44 次调用、¥4.4–8.8）见 [`SAMPLES.md`](SAMPLES.md)。

图像缩放不在宿主做（零依赖）：面板用浏览器 canvas 生成 preview / thumb，宿主只按**文件头**判断是不是图、读宽高、原子落盘——非图片 / 0 字节 / 超 24 MB 一律 400 且一个字节都不写。

### 装进 DSH profile

```sh
# 1) 打包（在仓库根目录）
npm pack                        # 产出 dsh-outfit-studio-0.3.6.tgz

# 2) 把包放到稳定目录（不要放任务临时目录，否则 file: 依赖会断）
#    ~/.dsh/plugin-packages/<任务ID>/

# 3) 在 profile 里装上
cd ~/.dsh/profiles/desktop
pnpm add file:<上一步的 .tgz 绝对路径>
# 然后把 dsh-outfit-studio 加进 profile package.json 的 dsh.profile.bundles，重启 DSH
```

装好后侧栏「场景」里出现「穿搭图工作室」（`cordis.patch.yml` 里的预设 `outfit`，`[scene] [home]`），点进去落到图库首页；健康检查 `GET /api/outfit/health` 返回 `{ ok: true, version }`。

> 契约（架构 §13.6）：预设 `config.id` 必须等于面板 key 的后缀 `workbench.scene-home.<id>`。改了一处没改另一处 = 点场景落回普通聊天窗口，白屏都没提示；`test/plugin.test.js` 有一条测试锁住这三处一致。

数据落在 `~/.dsh/outfit-studio/data`（`OUTFIT_DATA_DIR` 可覆盖），不在包内 —— 升级重装不会动它。

## 一句话说清这个能力

给我商品图（上衣 / 裤子 / 帽子 / 袜子…）+ 模特脸 + 姿势 + 环境，产出一张能用的穿搭效果图：素材在图库页面管理、打标签；出图走「模特底图 → 逐件换装 → 场景 → 评审」四段；每一次出图是一个任务，能看进度、只重跑坏的那一段、取消、翻历史。

## 端到端流程（从装插件到出图，闭环）

```text
① 装插件（T1）                      → 工作台侧边栏出现「穿搭」入口（T7 场景注册）
② 配渠道 + 评审模型（T3 / 架构 §7.5）
③ 导入四类素材并打标（T2）
        ↓
④ 在工作台建任务「秋季上新 10 套」→ 点「用穿搭场景执行」（T7）
⑤ 开新会话并绑定场景（T7）→ agent 加载 outfit-designer（T5）
⑥ 解析需求、选槽位素材；缺东西只问 1 个问题（T5）
⑦ 建生成记录 Run，并挂到任务详情（T4 + T7）
⑧ P1 模特底图（缓存命中则跳过）→ P2 逐件换装 → P3 场景 → P4 评审（T4）
⑨ 每完成一段回写进度到工作台（T7）
⑩ 不合格 → 只重跑坏的那一段，最多 2 次（T4）
        ↓
⑪ 出 2~4 张候选 → 你挑 → 归档进结果库（T4）
⑫ 场景提交验收申请，你在工作台点通过（T7）
⑬ 任务详情出现缩略图 + 生成记录链接，可回看每段输入输出（T7 + T4）
        ↓
⑭ 同一张脸同一姿势拍下一套：P1 命中缓存，只花换装的钱（T4）
⑮ 换姿势 / 换场景：新建生成记录，历史不动（T4）
```

### 断点自检：每一步的输入都由谁提供

| 步骤 | 需要的输入 | 谁给 | 缺了会怎样 |
|---|---|---|---|
| ② | 渠道 endpoint + 密钥 | 你 | 停在 mock，T4 之后全部做不了 |
| ③ | 四类真实素材 | 你（T2 负责导入与打标） | P2 没有服装描述，只能靠猜 |
| ④ | 工作台任务 | 工作台 | 没有任务也能在场景里单跑（降级） |
| ⑤ | 会话 + 场景绑定 | 工作台执行按钮 + T7 | 不绑定则 `workbench_*` 全部被拒 |
| ⑥ | 已打标的素材 | T2 | 缺槽位时只问一个问题，不连环追问 |
| ⑦ | 配方快照 | T4 | 素材 later 改动不影响历史记录 |
| ⑧ | 提示词模板 + 模型 | T4 的 `prompts/` + T3 的模型目录 | 模板版本变则缓存失效 |
| ⑨ | 进度数值 | T7 调工作台工具 | 任务卡看不到进展，只能等结果 |
| ⑪ | 结果图 | T4 归档 | 只能留在生成记录里，不进图库 |
| ⑫ | 验收申请 | 工作台（场景不得自己标完成） | 任务永远停在执行中 |
| ⑬ | 缩略图 + runId | T7 写 `task_artifacts` | 任务详情看不到产出 |
| ⑭ | ModelSheet 缓存 | T4 | 每套都从头算，成本 ×N |

## 三条硬约束（决定了为什么不能一句话直出）

1. 主流生图 API 单次只吃 1–5 张参考图，8 张一起丢必然糊；
2. 模型不知道「第 3 张是裤子」，多图没有槽位语义；
3. 商品图是白底平铺，和真人照构图完全不同。

所以先造模特底图（可缓存复用），再一件一轮换装，最后换场景——细节见流水线文档。

## 本任务

- 设计稿（架构 + 流水线 + 任务链）的 SPEC：[`docs/tasks/7db244e8-7f8b-4d47-9b1c-635e91c4bb68/SPEC.md`](docs/tasks/7db244e8-7f8b-4d47-9b1c-635e91c4bb68/SPEC.md)。
- T1（插件骨架 + 素材域模型 + 本地存储）的 SPEC：[`docs/tasks/6cc1549c-7813-4cf3-8b8f-1d3a75094810/SPEC.md`](docs/tasks/6cc1549c-7813-4cf3-8b8f-1d3a75094810/SPEC.md)。
- T3（渠道配置 + 第三方生图适配层）的 SPEC：[`docs/tasks/d33576d9-564f-4c3e-9e8f-b3a32f9309b3/SPEC.md`](docs/tasks/d33576d9-564f-4c3e-9e8f-b3a32f9309b3/SPEC.md)。
- T4（四段流水线 + 任务中心）的 SPEC：[`docs/tasks/38a0083a-1249-4b03-9405-b6d1d0d2dad5/SPEC.md`](docs/tasks/38a0083a-1249-4b03-9405-b6d1d0d2dad5/SPEC.md)。
- T5（Agent 工具 + `outfit-designer` skill）的 SPEC：[`docs/tasks/82fe8c2f-59c6-4eb2-8961-593855a94b9a/SPEC.md`](docs/tasks/82fe8c2f-59c6-4eb2-8961-593855a94b9a/SPEC.md)。
- T6（10 组样例集 + 成本时延记录 + 使用文档）的 SPEC：[`docs/tasks/059a5bce-f18c-4ca2-a9c2-755fd41ce6e7/SPEC.md`](docs/tasks/059a5bce-f18c-4ca2-a9c2-755fd41ce6e7/SPEC.md)；结果见 [`docs/SAMPLES.md`](docs/SAMPLES.md)。

## 未验证

- **脸保真**：T6 实测 10 组里同一张正脸图拿到 **0.55–0.86**（组 3 掉到 0.55 判 fail，组 5/6 到 0.86 通过）。结论：靠 P1 生成保不住脸，建议固定一张验证过的底图复用或接换脸后处理（[`SAMPLES.md`](SAMPLES.md) §6）。
- **外套 / 帽子 / 袜子 / 鞋的保真度**：外套与帽子被 QA 判 **0.00**，但人工目检外套其实画出来了（只是和底衫糊在一起）、帽子基本没戴上；袜子与鞋**没有素材，未测**（第 4 组只测了帽子）。
- **真实 `refMax=1` 渠道**：只用内置 `mock-ref1` 验过降级链路（`unsupported` + 不重试），真渠道未接入。
- **评审模型可信度**：`deepseek-flash` 确实在读图（能描述画面细节），但品类会串（组 8 只有上装却报 `outer 0.95`）——`garment_fidelity` 分数只能当参考，返工决策别全信它。
- **面板下拉**与**会话里的六个工具**都要重启 DSH 才看得到；下拉选中后真机点一遍仍待用户确认。
- seedream 的尺寸下限只实测了 `1024x1024` 与 `1152x1536`；`9:16 / 16:9` 的像素映射没实测过。
- `docs/ARCHITECTURE.md` §5.5 与 `docs/RUNS.md` §6 里的预算公式仍是旧的 `1 + 件数 + 1 + 2`（T5 已改成 `1 +（件数 + 候选张数）×(1 + 返工上限)`，两份文档待校正）。
- **样例集只有一套素材**（每类 1–2 张，且全部未打标）：结论是「这套素材下的表现」，不代表所有商品图；打标后颜色/图案保真度应会提升，但本卡没做 A/B。






