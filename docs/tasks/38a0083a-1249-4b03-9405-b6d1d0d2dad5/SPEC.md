# 穿搭图工作室 T4：三段流水线 + 任务中心（Run / 重跑单段 / 取消）

> 状态：**已确认**
> 日期：2026-12-07
> 确认：已确认 2026-12-07，用户原话「按此实施」（同时一次性授权本任务分支的 commit / push / PR(draft) / 验收后 squash 合并 main / worktree 清理）
>
> 所有改动（含微改）都写完整 SPEC；微改可以短，但下面结构不能少。

- 范围（本任务可写）：`package.json`、`src/index.js`、`src/domain/run.js`、`src/domain/index.js`、`src/domain/recipe.js`、`src/store/store.js`、`src/store/settings.js`、`src/pipeline/index.js`、`src/pipeline/prompts.js`、`src/pipeline/modelsheet.js`、`src/pipeline/review.js`、`src/pipeline/README.md`、`src/routes/runs.js`、`src/routes/settings.js`、`src/web/client.js`、`prompts/README.md`、`prompts/p1-base.md`、`prompts/p2-garment.md`、`prompts/p3-scene.md`、`prompts/p4-review.md`、`test/pipeline.test.js`、`test/modelsheet.test.js`、`test/runs-routes.test.js`、`test/settings.test.js`、`test/plugin.test.js`、`docs/RUNS.md`、`docs/PIPELINE.md`、`README.md`、`docs/tasks/38a0083a-1249-4b03-9405-b6d1d0d2dad5/SPEC.md`、`test/domain.test.js`
- 完成：2026-12-07

## 用户目标

前一张卡（T3）能「拿参考图 + 提示词换一张图」，但还不能真的做出一套穿搭：一次直出会把裤子画到上半身，也说不出哪一件坏了。这一卡把**四段流水线**接上，并且把每次出图变成一个能复查、能重跑、能取消的**生成记录（Run）**：同一张脸同一姿势换第二套穿搭时，模特底图直接复用（不花钱）；某一件衣服不对，只重跑那一件；背景不对只重跑场景；跑一半反悔可以取消。

**成功判据**（用户自己怎么看出做到了）：

- 面板出现第三个页签「任务中心」：新建一条生成记录 → 列表里能看到「执行中 · P2 第 2 件」→ 跑完变「成功」，点开详情看到四段进度、每段输入素材缩略图、调用次数、耗时。
- 同一张脸、同一姿势跑第二套穿搭：第二次 P1 那行显示「命中缓存」，**调用次数 0**，总调用数比第一套少 1 次。
- 只换下装再跑：P1 与其它件复用，详情里只多出下装那一段；调用数只增加 1（+ P3，如开了场景）。
- 关掉环境图（不选 `scene.env`）：照样出图，P3 那行标「跳过（无环境图，棚拍兜底）」。
- 跑到一半点「取消」→ 状态变「已取消」，之后**不再有新调用**；已产出的段落仍能点开看。
- 故意用一个错密钥跑一次：详情里能看到错误分类「密钥」+ 上游原文，按钮「重跑这一段」可点，改对密钥后只重跑这一段就恢复。
- 配了「评审模型」时，详情里出现打分（脸像不像 / 每件服装像不像 / 姿势）+ 结论；没配时该段明写「未做质检（没配评审模型）」，**不会假装通过**。

**目标核对记录**（一条目标一行，已逐条向用户核对）：

| 目标（一句话） | 当时给的选项 | 已选 / 原话 |
|---|---|---|
| A. 一次出图怎么发起 | ①面板加「任务中心」页签：表单 + 列表 + 详情 ②面板只做列表详情、发起靠命令 ③面板只做发起表单 | **①面板加「任务中心」页签：表单发起 + 列表 + 详情（推荐）** |
| B. 真实调用跑多少、谁跑 | ①我只跑最小验证集（约 6–8 次）②按任务卡上限 15–25 次全跑 ③真实调用全由用户自己点 | **①我只跑最小验证集（推荐）** |
| C. P4 评审模型怎么处理 | ①本卡做配置位 + 真打分，没配时明说 unavailable ②只做 unavailable 占位 + mock 评审 ③强制要求先配 | **①本卡做评审模型配置位 + 真打分，没配时明说 unavailable（推荐）** |

**目标变更记录**：无（本卡首次起草，目标是任务卡原文 + 上面三条核对记录，至今未变更）。

## 非目标（这次不做）

1. 不做 Agent 工具与 `outfit-designer` skill、不接工作台任务卡（进度回写、验收申请、缩略图挂任务详情）——那是 T5 / T7；本卡的 Run 只活在插件自己的数据目录里。
2. 不做 10 组验收样例集与成本单价台账（T6），本卡只记调用次数、缓存命中、耗时与「评审 token 已花」的备注。
3. 不做局部 mask 修图 / 换脸模型 / 图层拆分；P4 判 fail 时的返工只有「重跑该段」一种手段。
4. 不改 T1/T2/T3 已定的数据契约（`index.json` 版本仍为 1，`assets/` `channels.json` `generations/` 结构不动）；不迁移历史数据。
5. 不做多机同步、不做后台常驻队列跨进程恢复（重启后未完成的 Run 标 `failed` 并注明「进程重启中断」，可重跑该段）。

## 最小可运行版本

面板「任务中心」页签 → 新建一条生成记录（选正脸 + 姿势 + 至少一件商品 + 可选环境、比例、渠道模型）→ 点「开始」→ 列表里看到它从「待执行」变「执行中（P1）→（P2 第 1 件）→（P3）→ 成功」→ 点开详情能看每段输入/输出/调用次数/耗时 → 点「只换下装后整单重跑」验证 P1 命中缓存 → 点「取消」能停下。全程在 mock 渠道下可跑通、不花钱。做到这些这张卡就算能用；真实渠道只用最小验证集抽验（见验收步骤 6–8）。

## 关键交互 / 页面

面板顶部从「图库 / 生图」两个页签变成三个，新增「任务中心」（现有两个页签不动）：

```text
┌ 任务中心 ───────────────────────────────────────────────────────────────┐
│ [＋ 新建生成记录]   [评审模型：未配置 → 去配置]        调用 6 · 缓存 1 · 12s │
│                                                                          │
│ ▸ 已取消  · 雨夜牛仔  · 渠道：火山 seedream  · 3 次调用 · 失败在 P2        │
│ ▸ 执行中  · 秋季通勤  · 第 2 件（下装）                                    │
│ ▸ 成功    · 雨夜牛仔  · 5 次调用 · 命中 1 · 41s · 评审 通过      [详情][归档] │
│ ▸ 失败    · 白棚测试  · 失败在 P1 · 密钥错误（原文见详情）        [详情][重跑] │
└──────────────────────────────────────────────────────────────────────────┘
```

新建表单（抽屉式，字段就这些）：

```text
标题 [秋季通勤            ]
正脸 [从图库选 ▾]   姿势 [从图库选 ▾]   环境 [不选 = 棚拍兜底 ▾]
上装 [选]  下装 [选]  外套 [选]  鞋 [选]  帽 [选]  袜 [选]  包 [选]   （每件最多 1 张）
比例 [3:4 ▾]   渠道模型 [火山 · seedream-5-0-pro ▾]   出几张候选 [2 ▾]
[开始执行]  （缺正脸/姿势/至少一件商品时按钮灰掉并写明缺什么）
```

详情面板：

```text
雨夜牛仔 · 成功 · 调用 5 · 命中 1 · 41s
P1 模特底图  ✔ 命中缓存（0 次调用）  [正脸][姿势]   → 看图
P2 外套      ✔ 1 次 · 9s            [P1 产物][外套]  → 看图
P2 下装      ✔ 1 次 · 11s           [上一轮][下装]   → 看图        [只重跑这一件]
P3 场景      ✔ 1 次 · 14s           [P2 产物][环境]  → 看图        [只重跑场景]
P4 评审      ✔ 脸 0.86 / 外套 0.78 / 姿势 0.91 · 通过   （未配则：未做质检）
[整单重跑]  [取消]（仅在跑时可点）  [归档结果到图库]
```

## 验收步骤（用户可照着做）

1. `pnpm test` → 预期：新增的三组测试（流水线 / 模特底图缓存 / 生成记录接口）全绿，原有十一组不倒。
2. 装进 profile（`npm pack` → profile 里 `pnpm add file:<包>` → 重启）→ 侧栏进「穿搭图工作室」→ 顶部出现第三个页签「任务中心」。
3. 用**内置 mock 渠道**新建一条生成记录（正脸 + 姿势 + 上装 + 下装，环境留空）→ 预期：列表几秒内走完 P1→P2→P2→P3→P4，状态「成功」，详情里 P3 标「跳过（棚拍兜底）」、P4 标「未做质检（没配评审模型）」。
4. 详情里点「只重跑下装那一件」→ 预期：只新出一行「P2 下装（第 2 次）」，前面几段记录不变、未花钱。
5. 再点「取消」之前先新建一条带 mock 时延（表单里的「模拟耗时」只在 mock 下有）的记录，跑起来后点取消 → 预期：状态「已取消」，之后调用次数不再增加。
6. 换成真实渠道（火山 seedream），同脸同姿势跑第一套 → 记录调用次数与耗时；再跑第二套（只改商品）→ 预期：第二条详情里 P1 显示「命中缓存」、P1 调用 0 次。
7. 在第二套上「只换下装」重跑 → 预期：只新增下装那段（+ P3），P1 仍是缓存命中。
8. 配「评审模型」（渠道页签下方新增一块：填 OpenAI 兼容 chat 端点 + 模型名 + 密钥），回到某条记录点「重跑评审」→ 预期：出现 `face_match / garment_fidelity / pose_match / verdict`，若判 fail 会在详情里给出建议重跑哪一段。
9. 故意把密钥改错跑一次 → 预期：状态「失败」，错误分类「密钥」+ 上游原文可复制；改回正确密钥后点「重跑这一段」→ 预期：只重跑失败那段并成功。

## 验收结果（交付前回填）

| # | 验收步骤 | 结果 | 证据 |
|---|---|---|---|
| 1 | `pnpm test` | ✅ | `node --test --test-concurrency=1 test/*.test.js` → 116 passed / 0 failed |
| 2 | 装进 profile、出现第三个页签 | ⏳ 待你确认 | 已装 0.4.0；`GET /api/outfit/health` 回 `version: 0.4.0`，`/api/outfit/runs`、`/api/outfit/review-model` 均 200；页签需重启后眼看 |
| 3 | mock 全链路（含 P3 skipped / P4 未质检） | ✅ 自动化 | `test/pipeline.test.js` 第 1 条；面板点一遍待你抽空 |
| 4 | 只重跑下装 | ✅ | 自动化 + 真机 C 记录（下装 `attemptNo` 1→2，P1 仍 1 条） |
| 5 | 取消执行中的记录 | ✅ 自动化 | `test/pipeline.test.js` 取消那条（取消后 400ms 调用数不再增长） |
| 6 | 真实渠道：第二套 P1 命中缓存、调用 0 | ✅ | 火山 seedream 真跑：A 2 次 / B 1 次（P1 cacheHit=true, calls=0） |
| 7 | 真实渠道：只换下装只新增那段 | ✅ | C 记录重跑下装，只多出 `p2-product-bottom-2.png` |
| 8 | 配评审模型后真打分 | ⏳ 未验 | 本机没配评审模型（三条记录如实标「未做质检」）；配上后可点「只重跑这一段（P4）」补验 |
| 9 | 错密钥失败 + 单段重跑恢复 | ✅ mock / 未做真机 | mock 注入 `auth` 验过分类与原文；真机为避免改你的 key 没做 |

## 边界与失败
| 情况 | 预期 |
|---|---|
| 没选正脸 / 姿势 / 一件商品都不选 | 「开始」灰掉，写明缺什么；接口返回 400 与同一句话 |
| 选了不存在 / 已归档的素材 | 400，指出是哪张素材；不建 Run、不花钱 |
| 渠道没配或密钥为空 | 直接失败在 P1，分类「密钥」，保留原文，可重跑 |
| 超参考图上限（如某模型只吃 1 张） | 按能力降级并在详情里明说降级方式，不静默丢图 |
| 跑一半点取消 | 状态 `canceled`；在途那次调用结果丢弃；已产出段落仍可看；不再发新调用 |
| 跑到一半插件进程重启 | 记录标 `failed`，错误写明「进程重启中断」；可重跑该段 |
| 评审模型返回的不是 JSON | 重试 1 次；仍不是 JSON → 该段 `review=unavailable` 并写明原因，不默认放行 |
| 调用数超预算（`1 + 件数 + 1 + 2`） | 停止并标 `budget_exhausted`，已产出段落保留 |
| 同一段连续重跑多次 | 每次新建一条 StageRun（`attemptNo` 递增），旧记录不删，详情按时间列出 |
| 删素材 / 改素材 | 历史 Run 仍能打开当时喂的图（快照按 id 记录，文件按 id 取；素材被删则显示「素材已删除」占位） |
| 刷新页面 | 列表与详情从接口重读，状态不丢；执行中的记录仍会更新 |

## 我已代定（用户可见层面等价的实现选择）

| 决定 | 理由 | 推翻成本 |
|---|---|---|
| 每段调用复用 T3 的 `GenerationQueue`（重试 1 次、六类错误、mock 注入），Run 只负责编排与记账 | 错误分类与重试规则只能有一份，否则面板与流水线说法不一致 | 中 |
| Run / StageRun 存在现有 `index.json`（`runs` / `stageRuns` 两张表），产物图另落 `<数据目录>/runs/<runId>/<stage>-<n>.png` | 不引入 SQLite、不改 INDEX_VERSION；产物与 generations 分开，编号可读 | 低 |
| P2 每件商品一条 StageRun：`attemptNo` 表示第几轮（`1..N`），新增字段 `slot` 标是哪一件 | 复用现有 1:N 结构，详情天然能按轮次展示、单轮重跑 | 低 |
| 模板外置 `prompts/*.md`，文件头部 `version:` 行即 `promptVersion`；改了版本号缓存自动失效 | 满足「改模板缓存失效」又不引入构建步骤 | 低 |
| 评审模型配置存 `<数据目录>/settings.json`（endpoint / model / key / enabled），密钥只存本机、界面脱敏显示 | 与 `channels.json` 语义分开，评审是「chat 模型」不是生图渠道 | 低 |
| 取消走「段间检查 + 在途结果丢弃」，不做上游 abort | 各家生图 API 对 abort 支持不一；保证「取消后不再有新调用」这条验收即可 | 低 |
| 静态的 P2 顺序与槽位名照架构 §4.2（外套→上装→下装→鞋→帽→袜→包→配饰）写死在 `src/pipeline/index.js`，不读配置 | 顺序是业务约定，不是用户可调项 | 低 |

## 待你拍板

（无。三条决策已逐条确认，结论见「目标核对记录」。）

## 回滚

- 代码：本卡改动集中在新增文件 + 少量注册行；回滚 = `git revert` 本次合并提交，或直接删掉 `src/pipeline/`、`src/routes/runs.js`、`src/routes/settings.js` 与 `prompts/*` 并把 `src/index.js` 的路由注册恢复成 T3 版本。
- 数据：新表已存在但为空（`runs` / `stageRuns` 是 T1 就有的空表），回滚后旧数据不受影响；`runs/` 与 `settings.json` 是新增目录/文件，直接删掉即可。
- 面板：三个页签改回两个（`src/web/client.js` 一处 tabs 改动）。

## 实现记录（交付前填）

- 改了哪些文件：
  - 新增：`src/pipeline/index.js`（编排器：步骤表、P1–P4、重跑单段、取消检查点、预算、记账）、`src/pipeline/prompts.js`（模板加载 + 版本 + 渲染）、`src/pipeline/modelsheet.js`（缓存键 + 缓存库）、`src/pipeline/review.js`（视觉评审 + 判定 + 返工建议）、`src/routes/runs.js`（记录接口）、`src/routes/settings.js`（评审模型配置）、`src/store/settings.js`（`settings.json`）、`prompts/p1-base.md`~`p4-review.md`、`docs/RUNS.md`、`test/pipeline.test.js`、`test/modelsheet.test.js`、`test/runs-routes.test.js`、`test/settings.test.js`
  - 改了：`src/domain/run.js`（`archived` / `slot` / `notes` / `review` / `durationMs` 字段 + `patchRunRecord` / `patchStageRunRecord` / `normalizeReview`；**`succeeded → running` 唯一放开的一条回头路**，用途是「成功之后重跑某一段」）、`src/domain/index.js`、`src/store/store.js`（`patchRun` / `patchStageRun` / 列表过滤）、`src/index.js`（路由与流水线 provider、导出、版本 0.4.0）、`src/web/client.js`（第三个页签「任务中心」：列表 / 详情 / 新建 / 评审模型）、`package.json`、`README.md`、`docs/PIPELINE.md`（§9 实现记录）、`prompts/README.md`、`src/pipeline/README.md`、`test/plugin.test.js`（三页签 + 任务中心渲染断言）、`test/domain.test.js`（状态机那条断言按新规则改）
- 怎么运行：`node --test --test-concurrency=1 test/*.test.js`（本机无 pnpm，等价于 `pnpm test`）；装进 profile：`npm pack` → 包放到 `~/.dsh/plugin-packages/38a0083a-.../` → profile 下 `pnpm add file:<包>` → 重启 DSH。
- 验收证据（命令 + 输出 / 点击路径 + 截图）：
  - `node --test --test-concurrency=1 test/*.test.js` → **115 passed / 0 failed**（原有 93 条全绿 + 新增 22 条）。
  - mock 全链路（`test/pipeline.test.js`）：P1→P2×2→P3(skipped)→P4(未做质检) 成功，调用 3 次、缓存 0、成品 1 张。
  - 缓存：同脸同姿势第二套 → P1 `cacheHit=true`、`calls=0`，总调用 2 次；返工重跑 P1 也命中缓存。
  - 只重跑下装：P1 段记录数不变、下装多出 `attemptNo=2`。
  - 取消：`canceled` 后 400ms 内调用数不再增长，无 `running` 残留段。
  - 失败：mock 注入 `auth` → 记录 `failed` + 分类 `auth` + 原文；只重跑该段后成功。
  - 预算：评审一直判 fail 时返工把预算烧到上限 → `budget_exhausted`。
  - 接口层（`test/runs-routes.test.js`）：新建/列表/详情/产物图、取消、重跑单段、归档、评审模型脱敏读写、非本机 403 全通过。
  - 打包：`npm pack` 产出 `dsh-outfit-studio-0.4.0.tgz`（47 个文件，含 `prompts/`），已装进 profile（0.3.4 → 0.4.0）。
- 反向验证（改坏了什么、哪条验收发现、恢复后结果）：
  - 把 P3 的「无环境图 → skipped」临时改成 `running→skipped` 直接跳转 → `test/pipeline.test.js` 立即报 `illegal-transition`（正是它救了这一段）；恢复后通过。
  - 把 `#callImage` 的预算判断从 `OutfitError('budget_exhausted')` 改回 `GenerationError` → 测试报 `actual 'upstream'`，证明错误分类确实被这条断言锁住；恢复后通过。
  - 真机验收时踩到一个真 bug：面板进程缓存着启动时的 `OutfitStore`，脚本另开一份写库后，面板既看不见新记录、**下次写入还会拿旧内存盖回去（会抹掉别人的记录）**。已修：`OutfitStore` 增加磁盘指纹 `refresh()`，每次改索引前先与磁盘对齐、路由每个请求先刷新；补了一条多进程回归测试（`流水线：别的进程写过索引，读得到、也不会被流水线覆盖掉`）。
- 真实渠道最小验证（火山 · `doubao-seedream-5-5-261028`，共 **6 次调用**）：

  | 记录 | 调用 | 缓存 | 结果 |
  |---|---|---|---|
  | A（上装） | P1 1 + P2 1 = **2** | 0 | succeeded，32s |
  | B（下装，同脸同姿势） | P1 **0** + P2 1 = **1** | **1** | `P1 cacheHit=true`、calls=0 ✅ |
  | C（上下装） | P1 **0** + P2 2 = **2** | 1 | succeeded，31s |
  | C 上「只重跑下装」 | +1 | — | 下装 `attemptNo` 1→2，P1 段记录仍只有 1 条 ✅ |

  判定脚本输出：`PASS run1Succeeded / secondP1CacheHit / secondP1CallsZero / rerunBottomNewAttempt / rerunKeptSingleP1`。报告落在任务临时目录 `t4-real-report.json`；产物在 `<数据目录>/runs/<runId>/`（`p1-1.png`、`p2-product-top-1.png`…）。
- 未验证 / 已知限制：
  - **出图质量我没有目检**（沙箱不允许我在本任务里读这两张真图），需要你在面板「任务中心」里自己看一眼脸像不像、下装颜色对不对。
  - P4 评审阈值与打分没有真实跑过：本机没配评审模型，三条记录都如实标「未做质检」；配上 chat 视觉模型后点「只重跑这一段（P4）」即可验。
  - 多条候选时只有第一张进评审；插件进程重启后未完成的记录不续跑。
  - 装进 profile 的包是同一版本号 `0.4.0` 的两次构建（第二次含多进程同步修复），需要重启 DSH 才生效。

## 范围变更记录

- 2026-12-07 用户原话「A 允许原记录重跑（推荐，需授权加 test/domain.test.js）」→ 加 `test/domain.test.js`（`vibe_amend_scope`）
