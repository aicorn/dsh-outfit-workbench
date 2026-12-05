# 穿搭工作室 T1：插件骨架 + 素材域模型 + 本地存储

> 状态：**已确认**
> 日期：2026-12-05
> 确认：已确认 2026-12-05，用户原话「请直接完成下面这个任务，不要反复确认已知信息」（任务卡描述已逐条写明目标与验收，等同目标确认）

- 范围（机器可读）：`package.json` `cordis.patch.yml` `src/index.js` `src/domain/errors.js` `src/domain/slots.js` `src/domain/asset.js` `src/domain/tag.js` `src/domain/recipe.js` `src/domain/run.js` `src/domain/index.js` `src/store/atomic.js` `src/store/store.js` `src/store/index.js` `src/web/client.js` `src/providers/README.md` `src/pipeline/README.md` `src/tools/README.md` `prompts/README.md` `skills/README.md` `scripts/seed.mjs` `test/domain.test.js` `test/store.test.js` `test/seed.test.js` `test/plugin.test.js` `.gitignore` `README.md` `docs/tasks/6cc1549c-7813-4cf3-8b8f-1d3a75094810/SPEC.md`
- 完成：2026-12-05

## 用户目标

我要按 `docs/TASKS.md` 的 T1 把「穿搭图工作室」的地基打出来：仓库里有一个能装进 DSH 的插件骨架（manifest + 入口 + 约定的几个目录 + 一个占位面板），有一套零副作用的领域模型（槽位、素材、标签、配方，以及「一次出图 = 一个 Run、每段一条 StageRun、每段可重试 Attempt」），有一份本地的 `data/index.json` 存储（原子写 + 单写队列，assets / tags / runs 可增删改查），有种子数据（12 条占位素材 + 2 个假任务一成一败）和清理命令，还有 `pnpm test` 能跑的那几组测试。这一轮不做页面、不做缩略图、不调用真实 API。

**成功判据**（用户自己怎么看出做到了）：

- 仓库根目录能看懂：`package.json` 有 `dsh.bundle` / `dsh.client` 声明、`cordis.patch.yml` 有插件条目、`src/domain` `src/store` `src/providers` `src/pipeline` `src/tools` `src/web` `prompts/` 都在。
- 跑 `pnpm test` → 绿；里面至少覆盖「非法 slot 抛错」「并发 10 次写不损坏」「Run 非法状态跳转被拒」。
- 跑 `node scripts/seed.mjs` → `data/index.json` 里 12 条素材、2 个任务（1 成 1 败），标签计数对得上；跑 `node scripts/seed.mjs --clean` → 数据清干净。
- 插件入口与客户端模块能被加载（宿主侧 `apply(ctx)` 注册健康检查路由、客户端侧注册占位面板）且不报错；打成 `.tgz` 后包里有 `cordis.patch.yml`、`src/`、`prompts/`、`skills/`，安装包放稳定目录（不放任务临时目录）。

**目标核对记录**（一条目标一行）：

| 目标（一句话） | 当时给的选项 | 你的选择 / 原话 |
|---|---|---|
| 插件骨架 + 占位面板 | 用户派发语即确认，未展开选项核对（任务卡要求「直接完成、不要反复确认已知信息」，且 TASKS.md T1 已逐条写明） | 「插件骨架：manifest + 入口 + 目录（src/domain、src/store …），能装进 DSH profile 并显示占位面板」 |
| 领域模型（Slot/Asset/Tag/Recipe + Run/StageRun/Attempt） | 同上 | 「领域模型（零副作用）：Slot 枚举、Asset、Tag、Recipe，以及任务：Run + StageRun + 每段重试的 Attempt」 |
| 本地存储 + CRUD + 原子写 + 单写队列 | 同上 | 「本地存储：data/index.json + data/assets/<id>/；原子写 + 单写队列；assets / tags / runs 的 CRUD」 |
| 种子数据 + `--clean` | 同上 | 「种子脚本：12 条占位素材（带标签）+ 2 个假任务（一成一败）」「提供清种子数据的命令 --clean」 |
| 测试与打包 | 同上 | 「pnpm test 全绿：slot 校验、并发 10 次写不损坏、Run 状态机非法跳转被拒」「能打成 .tgz 装进 profile（包放稳定目录）」 |

**目标变更记录**：
- 无（本轮按 T1 卡片原文实施，未增减目标）。

## 非目标（这次不做）

- 不做图库 / 任务 / 生成页面（T2、T4 的活），本轮只有一块占位面板。
- 不做缩略图生成、图片规范化、上传流程（T2）。
- 不调用任何真实第三方 API，不写渠道配置与适配器实现（T3）；`src/providers` 本轮只有目录与说明。
- 不做三段流水线的真实编排与视觉 QA（T4、T5）；`src/pipeline` 本轮只有目录与说明。
- 不做工作台场景注册与会话绑定（T7）。

## 最小可运行版本

插件能被宿主 import 且 `apply(ctx)` 不报错（注册 `/api/outfit/health`）+ 客户端模块注册一块占位面板；`Store` 能创建 / 列出 / 更新 / 删除 assets、tags、runs；`scripts/seed.mjs` 灌 12 条素材 + 2 个任务，`--clean` 清掉；`pnpm test` 全绿。

## 关键交互 / 页面

```text
DSH 侧边栏 / 面板位
  └─ 穿搭工作室（占位面板）
       「穿搭图工作室 · 占位面板」
       下一张卡（T2）在这里做图库与标签管理
       当前素材 12 条 / 生成记录 2 条（读 data/index.json 概览，仅展示不编辑）

终端
  pnpm test                    → 跑四组测试（领域 / 存储 / 种子 / 插件加载）
  node scripts/seed.mjs        → 建 data/ 并灌种子
  node scripts/seed.mjs --clean→ 删掉 data/ 里的种子数据（index.json + assets/）
```

## 验收步骤（用户可照着做）

1. `pnpm install`（首次）后 `pnpm test` → 预期：全部用例通过，0 失败。
2. 看测试名能对上三条硬要求：`invalid slot is rejected`、`10 concurrent writes keep the index valid`、`illegal status transition is rejected`。
3. `node scripts/seed.mjs` → 预期：终端打印 `seeded: 12 assets, 2 runs, N tags`；`data/index.json` 里 `assets` 12 条、`runs` 2 条（`succeeded` 1、`failed` 1），标签 `count` 与素材引用数一致。
4. `node scripts/seed.mjs --clean` → 预期：打印 `cleaned: data/`；`data/` 不再有 `index.json` 与 `assets/`。
5. 打开 `data/` 之外的改动清单（`git diff --stat`）→ 预期：只有 SPEC 范围里的文件，`data/` 未入库（`.gitignore` 拦住）。
6. 装包验证（需要重启 DSH 才看得到面板）：按 README「装进 profile」一节把那一次生成的 `.tgz` 装进 profile 并重启 → 预期：面板出现占位文案，启动日志无插件报错。**本轮我只会生成 `.tgz` 并验证包内容与模块加载，不做真机重启**（见「未验证」）。

## 边界与失败

| 情况 | 预期 |
|---|---|
| 传入不存在的 slot（如 `product.pants`） | 抛 `OutfitError('invalid-slot')`，内存与磁盘都不变 |
| Run 非法状态跳转（如 `succeeded → running`） | 抛 `OutfitError('illegal-transition')`，索引不变 |
| 10 个写操作同时发起 | 全部串进单写队列，`index.json` 解析成功、条数 = 10，无半截 JSON |
| 进程在写索引时崩掉 | 只可能留下 `.tmp` 临时文件，`index.json` 仍是上一次完整内容（不会读到半个 JSON） |
| 索引文件损坏 / 不存在 | 不存在 → 自动建默认索引；JSON 解析失败 → 抛 `index-corrupt` 并保留原文件，不覆盖 |
| 删除素材 | 本轮走硬删除（软删除 `archived` 是 T2 的验收项），同时清掉 `usageCount` 无关引用；历史 Run 只存 id 不校验存在性 |
| 标签重名 | 拒绝并抛 `duplicate-tag`（重命名 / 合并是 T2） |
| 宿主没有 `webServer` 服务 | 插件按 `inject: ['webServer']` 挂起，不崩宿主（与 `dsh-scene-webnovel` 同构） |
| 同一目录重复 seed | 幂等：先清后灌，不会变成 24 条 |

## 我已代定（用户可见层面等价的实现选择）

| 决定 | 理由 | 推翻成本 |
|---|---|---|
| 纯 ESM JavaScript（无 TypeScript 编译步骤），源码就在 `src/`，`exports` 直接指向源码 | T1 要的是骨架 + 可跑测试，多一层构建只会多一处会坏的地方；后续要上类型再加 | 低 |
| 测试用 `node --test`（Node 自带），不引 jest/vitest | 零依赖、`pnpm test` 一条命令；本机 Node 24 自带 `--test` | 低 |
| 占位面板注册在客户端的 `main` 槽位，key 用 `outfit.studio` | 与 `dsh-scene-webnovel` 的 `ctx.slots.register({name:'main', key})` 同构；T7 再升级成 `workbench.scene-home.<preset>` | 低 |
| 插件包名 `dsh-outfit-studio`，宿主 side `inject: ['webServer']` | 与仓库名区分（仓库叫 dsh-outfit-workbench）；`webServer` 注入让插件在没有 webserver 时安静挂起 | 低 |
| 索引结构：`{version, assets{}, tags{}, recipes{}, runs{}, stageRuns{}}`（对象表按 id 索引） | 与架构 §3.3 一致，读改写简单，迁移 SQLite 时表结构一一对应 | 低 |
| 单写队列 = 一次 `mutate()` 串行 + 原子写（临时文件 + rename） | 满足「并发 10 次写不损坏」，且不需要锁文件 | 低 |
| 生成记录状态机 `draft → queued → running → succeeded\|failed\|canceled`，`failed → running` 允许（重跑该段） | 照架构 §5.2；非法跳转统一抛错 | 低 |
| 种子素材文件用内置 1×1 PNG 占位图（不引依赖） | 种子只是让索引有 12 条带标签素材，不参与出图 | 低 |
| `--clean` 只删 `data/index.json` 与 `data/assets/`（不删整个 `data/` 里别的东西） | 保守，避免误删以后别的数据 | 低 |
| 安装包输出到 `~/.dsh/plugin-packages/<任务ID>/` | 任务临时目录收尾会被删，`file:` 依赖会断；这是宿主约定的稳定目录 | 低 |

## 待你拍板（最多 3 条）

> 已按任务卡全部代定；如需改动请在验收时指出。

1. ~~是否先做页面~~ → 已代定：不做（T2）。
2. ~~测试框架~~ → 已代定：`node --test`。

## 回滚

- 本轮全是新增文件：`git revert <T1 提交>`，或直接删掉 `src/` `test/` `scripts/` `prompts/` `skills/` `package.json` `cordis.patch.yml` 与 `docs/tasks/6cc1549c-.../SPEC.md`。
- 本地产物：`data/`（未入库，随时可删）；安装包在 `~/.dsh/plugin-packages/6cc1549c-7813-4cf3-8b8f-1d3a75094810/`，卸载插件后删目录即可。

## 实现记录（交付前填）

- 改了什么：
  - 插件骨架：`package.json`（`dsh.bundle.patch` + `dsh.client` + `files` 带 `prompts/` `skills/`）、`cordis.patch.yml`（`id: outfit-studio`）、`src/index.js`（`name` / `inject: ['webServer']` / `apply` 注册 `GET /api/outfit/health`，仅回环）；`src/web/client.js` 在 `main` 槽位注册占位面板（key `outfit.studio`）。
  - 领域模型（零副作用）：`src/domain` 的 `slots`（13 个槽位 + `inspectSlotSet`）、`asset`、`tag`（8 个受控维度 + 使用数重算）、`recipe`（快照 + 必需槽位校验）、`run`（`Run` / `StageRun` / `Attempt`，两套状态机 + 非法跳转抛 `illegal-transition`）。
  - 本地存储：`src/store/atomic.js`（临时文件 + fsync + rename）、`src/store/store.js`（单写队列 `#exclusive`、`save()` 串行、assets / tags / recipes / runs / stageRuns 的 CRUD、索引损坏抛 `index-corrupt` 不覆盖、标签删除级联清引用）。
  - 种子：`scripts/seed.mjs`（16 个标签、12 条素材各带占位 PNG、2 条配方、2 个生成记录：一条 4 段全成功且 P1 `cacheHit=true`、P2 重试 1 次；一条停在 P2 且 `error.kind=quota`；`--clean` 删 `index.json` 与 `assets/`）。
  - 测试：`test/domain.test.js`（12 项）、`test/store.test.js`（9 项）、`test/seed.test.js`（6 项）、`test/plugin.test.js`（3 项），共 29 项。
  - 其他：`.gitignore`（`data/` `node_modules/` `dist/` + `.tgz` `.tmp-*`）、`README.md`（插件现状 / 开发命令 / 装进 profile 的步骤）、`src/providers|pipeline|tools/README.md`、`prompts/README.md`、`skills/README.md`。
- 怎么运行：`pnpm install`（零依赖）→ `pnpm test`；`node scripts/seed.mjs`；`node scripts/seed.mjs --clean`；装包见 README「装进 DSH profile」。
- 验收证据（命令 + 输出）：
  - `pnpm test` → `tests 29 / pass 29 / fail 0`（Node 24.20.0，pnpm 11.7.0）。三处硬要求对应用例名：`slots: invalid slot is rejected`、`store: 10 concurrent writes keep the index valid`、`run: illegal status transition is rejected`。
  - `node scripts/seed.mjs` → `seeded: 12 assets, 2 runs, 16 tags`；`node scripts/seed.mjs --clean` → `cleaned: <data 目录>`，之后 `data/` 为空。
  - 索引内容核对：`assets` 12 条、`runs` 2 条（`succeeded` 1 / `failed` 1，失败单 `stage=P2`、`error.kind=quota`）、`tags` 16 条且每条 `count` = 素材引用数（`tag-blue` 2、`tag-autumn` 4）。
  - 打包：`npm pack` → `dsh-outfit-studio-0.1.0.tgz`（20 个文件）放在 `~/.dsh/plugin-packages/6cc1549c-7813-4cf3-8b8f-1d3a75094810/`，包内确认含 `cordis.patch.yml`、`src/`（domain/store/web/providers/pipeline/tools）、`prompts/`、`skills/`。
  - 装包冒烟（解包后按「已安装插件」加载）：宿主 `apply(ctx)` 注册 `["/api/outfit/health"]`；客户端 `factory(require)` 返回 `inject:['slots']` 并注册面板 key `outfit.studio`；manifest `bundle.patch=./cordis.patch.yml`、`client.platform=web`。
- 反向验证：① 把 `assertRunTransition` 改成「任何跳转都放行」→ `run: illegal status transition is rejected` 与 `store: 非法状态跳转被拒且不落盘` 立刻失败（2 红），改回后 29 绿；② 把 `assertSlot` 改成不校验 → `slots: invalid slot is rejected`、`recipe: 槽位不合法时拒绝建配方`、`store: 非法 slot 抛错且不落盘` 立刻失败（3 红），改回后 29 绿。说明这三条验收确实由测试兜住，不是空跑。
- 未验证 / 已知限制：
  - **真机面板未在 GUI 里肉眼确认**：把 `.tgz` 装进 `~/.dsh/profiles/desktop` 需要改 profile 依赖与 `dsh.profile.bundles` 并重启 DSH，会打断当前会话，所以本轮只做了「解包后按已安装插件加载」的冒烟，没有重启宿主验证面板可见。装法与预期已写进 README。
  - 本轮不生成缩略图：`Asset.files` 只有 `original`，`preview` / `thumb` 留给 T2。
  - 硬删除（`removeAsset`）会清文件；图库默认的软删除 `archived` 已在模型里，UI 选择在 T2。
  - 种子图是 1×1 占位 PNG，不能用于真实出图（TASKS.md 前置准备已写明）。
