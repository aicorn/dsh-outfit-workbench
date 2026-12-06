# dsh-outfit-workbench

穿搭图片设计与生成能力的工作仓库。当前阶段只有设计文档（架构 + 流水线 + 任务链），产品代码按任务链逐步实现。

定位：本能力是「个人工作台」下的一个**场景**——任务、日历、提醒、验收归工作台管，本场景负责素材、出图、评审，靠一层显式契约对接（见架构 §13）。

## 现在有什么

- 插件骨架（T1）：`package.json` + `cordis.patch.yml` + `src/`（`domain` / `store` / `providers` / `pipeline` / `tools` / `web`）+ `prompts/` + `skills/`。
- 素材图库 + 标签管理（T2）：拖拽 / 多选导入 → 8 个分区归位、三档文件（原图 / preview≤1024 / thumb=256，可重建）、受控维度 + 自由标签（单个与批量）、标签组合 + 槽位 + 文件名筛选、标签改名 / 合并 / 删除（级联、显示使用数）、批量移动槽位 / 打标 / 删除（二次确认）；被历史生成记录引用的素材删除走**归档**（`archived=true`），历史仍能打开原图。
- 领域模型与本地存储（T1）：槽位、素材、标签、配方、生成记录（`Run` / `StageRun` / `Attempt`），`data/index.json` + `data/assets/<id>/`，原子写 + 单写队列。
- [架构](docs/ARCHITECTURE.md)：四类素材怎么建模、为什么必须分段出图、第三方 API 怎么适配、agent 与 skill 各自负责什么、「任务（Run）」怎么记录每一次执行。
- [流水线细节](docs/PIPELINE.md)：每段的提示词模板、缓存键与失效条件、重试与预算、QA 判分、10 组验收样例、排错手册。
- [任务链](docs/TASKS.md)：7 张任务卡（T1 无依赖），每张都写了「做到什么算完成」。

## 开发 / 运行

```sh
pnpm install          # 零运行时依赖；首次需要（pnpm 会自动补）
pnpm test             # 领域 / 存储 / 种子 / 插件加载 / 图库 / 图库路由 / 客户端算法 七组测试
node scripts/seed.mjs            # 灌种子：12 条占位素材 + 2 个假生成记录（一成一败）
node scripts/seed.mjs --clean    # 清数据：删掉 data/index.json 与 data/assets/
```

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

图像缩放不在宿主做（零依赖）：面板用浏览器 canvas 生成 preview / thumb，宿主只按**文件头**判断是不是图、读宽高、原子落盘——非图片 / 0 字节 / 超 24 MB 一律 400 且一个字节都不写。

### 装进 DSH profile

```sh
# 1) 打包（在仓库根目录）
npm pack                        # 产出 dsh-outfit-studio-0.1.0.tgz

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

## 未验证

三段流水线的真实出图质量（脸像不像、服装颜色图案准不准）、各渠道参考图上限、单套成本与耗时，都还没有真实 API 实测；T3 与 T6 会把结论回写到上面两份文档。
