# 穿搭图工作室 T2：图库页面 + 标签管理

> 状态：**未确认**
> 日期：2026-12-05
> 目标变更记录：无
>
> 所有改动（含微改）都写完整 SPEC；微改可短。

- 范围（本任务可写）：`package.json`、`src/index.js`、`src/http.js`、`src/routes/assets.js`、`src/routes/tags.js`、`src/domain/asset.js`、`src/domain/slots.js`、`src/domain/tag.js`、`src/domain/image.js`、`src/store/store.js`、`src/store/index.js`、`src/web/client.js`、`test/gallery.test.js`、`test/gallery-routes.test.js`、`test/client-image.test.js`、`README.md`、`docs/tasks/719cc9d9-b8fd-4f70-98b5-a16aebf2bbbd/SPEC.md`、`test/plugin.test.js`、`cordis.patch.yml`

## 用户目标

接着 T1 的地基，把「素材从哪儿来、怎么归类、怎么打标、怎么筛」做出来：一个图库页面，拖拽 /多选把图导进来（上装、下装、脸、姿势、环境…），按槽位分区摆好，每张图能打「颜色 / 材质 / 版型」这类标签——**这些标签就是后面出图时服装描述的唯一来源**（`docs/ARCHITECTURE.md` §6），标签能改名、能合并、能删，筛选能按标签组合 + 槽位 + 文件名。

**成功判据**（用户自己怎么看得出做到了）：

- 一次拖 6 张图进来，上装 / 下装 / 脸 / 姿势 / 环境 / 帽子各自落进对应分区，卡片上能看到小缩略图，不用等。
- 给一张上装打「牛仔 / 蓝色 / 秋季」，在标签筛选里点这三个词只剩这一张；把「蓝色」改名成「藏蓝」，这张图上的标签同步变成「藏蓝」；把「藏蓝」并进别的标签，使用数相加、不重复。
- 删掉一个标签，图片上不再留下空标签、筛选不报错；关掉面板再打开，素材、标签、筛选结果都还在。
- 塞一个 `.txt` 或 0 字节文件进去，明确报错「不是图片」并拒绝入库，磁盘上不留半个文件。
- 删掉一张被历史生成记录用过的素材 → 变成「已归档」，列表默认看不到，但历史记录点开还能看到当时的图。

**目标变更记录**：

| 日期 | 变更 | 用户原话 |
|---|---|---|
| 2026-12-05 | 目标 A 收窄：商品图「自动去白边 + 居中 + 统一画布」本卡**不做**，移到 v1.5；商品图按原图入库（仍生成 preview / thumb）。原成功判据第 2 条与验收第 3 条同步改写 | 「这个流程中先不做这个」 |
| 2026-12-06 | 追加目标 D：让场景**有入口**。装包后侧栏「场景」里要出现「穿搭图工作室」，点进去落到图库首页（原来只注册了面板，没有任何入口 → 验收第 1 条实际点不到） | 「在工作台中有接入契约」（按 `docs/ARCHITECTURE.md` §13.6：预设 `[scene] [home]` + 面板 key `workbench.scene-home.outfit`） |

**目标核对记录**（一条目标一行，已逐条向用户核对）：

| 目标（一句话） | 当时给的选项 | 已选 / 原话 |
|---|---|---|
| A. 导入多张图 → 按槽位分区、生成三档文件 | ①只做自动处理 ②自动 + 可手动微调 ③要自动抠图。追问后确认「去边这件事做不做」：①自动去边照做、手动微调不做 ②连自动去边也不做 | **连自动去边也不做**（「这个流程中先不做这个」）：商品图原图入库，只生成 preview / thumb |
| B. 打标 + 标签组合筛选 | ①按卡上写的（受控 7 维度 + 自由标签；标签多选 AND + 槽位 + 文件名） ②卡上 + 收藏常用筛选 ③只要自由标签 | ①按卡上写的 |
| C. 删除素材 / 批量删除 | ①按卡上写的（被引用 → 归档；无引用 → 物理删） ②一律软删除 ③一律物理删 | ①按卡上写的 |

## 非目标（这次不做）

1. 商品图自动去白边 / 居中 / 统一画布——本卡不做，移到 v1.5（用户 2026-12-05 拍板）。
2. 真实生图、渠道配置、任务中心（T3 / T4）；本卡不调任何外部 API。
3. 素材版本历史、回收站恢复 UI（软删除只做「归档/取消归档」，不做整站回收站）。
4. 把图库接成工作台任务卡的附件（T7）。

## 最小可运行版本

面板打开 → 拖 6 张图 → 8 个分区各归其位 → 给一张打 3 个标签 → 用标签筛出它 → 标签改名 / 合并 / 删除生效 → 关掉再打开数据还在。做到这些就算这张卡能用。

## 关键交互 / 页面

面板（侧边栏「穿搭图工作室」，key 仍是 `outfit.studio`）分三块：

```text
┌ 顶栏： [导入图片] [显示已归档] 搜索文件名…  ──  标签筛选：季节 风格 场合 性别 颜色 材质 品牌 自由（可多选）
├ 主体： 8 个分区（空分区显示「还没有…」占位，不消失）
│        上装 / 下装 / 外套 / 帽袜鞋 / 脸 / 姿势 / 环境 / 结果
│        每张卡片：缩略图 + 文件名 + 槽位 + 标签小片 + 勾选框
├ 底栏（有勾选时出现）：已选 N 张 │ 移动槽位 ▾ │ 批量打标 │ 取消 │ 删除（二次确认）
└ 抽屉「标签管理」：按维度列出标签 + 使用数，行内改名 / 合并到… / 删除（二次确认，显示会影响几张图）
```

- 导入：拖拽到任意分区或点「导入图片」多选；拖到分区时该分区槽位作为默认槽位。每张图生成三档：原图（按上传原样保留）+ preview（长边 ≤1024）+ thumb（长边 256）。本卡不做自动去白边 / 居中（v1.5）。
- 打标：点卡片打开右侧小编辑器，受控维度用下拉（含已有标签建议）+ 自由标签输入；一个卡片改完立即生效。
- 筛选：标签可多选（AND 关系）+ 槽位 + 文件名子串；筛选条件记在面板本地（重开面板回来还在），一键「清空筛选」。
- 删除素材：被生成记录引用过 → 归档（软删除）；没被引用 → 直接删除（连文件）。两者都给二次确认，回执说清是哪一种。
- 缩略图重建：卡片菜单「重建缩略图」→ 从原图重算 preview / thumb（原图始终不动）。

## 验收步骤（用户照着点 / 照着跑）

> 勾选口径：`[x]` = 已用真 HTTP 链路 / 单测验过；`[ ]` = 需要你在装好的界面里点一遍（我这边没有浏览器可操作）。

1. [ ] 装包 + 重启（步骤见 README「装进 DSH profile」）→ 侧栏「场景」里出现「穿搭图工作室」，点进去落到图库首页：顶部有「导入图片」、8 个分区都在、空分区有占位文案。
2. [ ] 拖 6 张图（上装 / 下装 / 脸 / 姿势 / 环境 / 帽子）→ 分区正确、每张卡片有缩略图；拖到「上装」分区的图默认进上装槽位。
3. [x] 三档文件：原图（= 导入时的字节与像素尺寸）、preview 长边 ≤1024、thumb 长边 256；重建后原图字节不变。证据：`test/gallery-routes.test.js`「重建缩略图不动原图」+ 端到端冒烟。
4. [x] 打「牛仔 / 蓝色 / 秋季」→ 三标签 AND 筛选只剩这一张；叠加槽位筛选结果正确。证据：`test/gallery-routes.test.js`、冒烟（`?tag=…&tag=…&tag=…`）。
5. [x] 「蓝色」改名「藏蓝」→ 素材引用同步（引用的是 id）；「藏蓝」并入「牛仔」→ 使用数相加、被并标签消失。证据：同上。
6. [x] 删标签 → 素材上该标签消失、筛选返回空列表、HTTP 200。证据：同上。
7. [x] 导入 `.txt` / 0 字节 → 400 `not-an-image` / `empty-file`，图库数量不变、`data/assets/` 无新目录。证据：`test/gallery-routes.test.js`、冒烟。
8. [x] 关掉再打开：新开一个 store 实例读同一目录，素材 / 标签 / 归档标记都在。证据：`test/gallery.test.js`「重开数据还在」+ 冒烟。（筛选项存 localStorage 属浏览器侧，随第 1、2 条一起验。）
9. [x] 有生成记录引用的素材删除 → `archived=true`、默认列表隐藏、原图仍可读；无引用 → 物理删除且目录消失。证据：`test/gallery.test.js`、`test/gallery-routes.test.js`、冒烟。
10. [ ] **真实素材导入**：用 4 类真实图（商品上装、商品下装、模特正脸、全身姿势，另加环境图）各导 1–2 张并打标，标签能筛出来 —— 这一步之后 T3 才有「能拿去调真实 API 的素材」。**只能由你来导**（我没有你的照片）。
11. [x] 命令验证：`node --test test/*.test.js` → 55 条全通过（含「场景注册契约」一条：预设 id / `[scene] [home]` / 面板 key 三处一致）；另跑真 `http.Server` + 真 `fetch` 端到端冒烟 26/26。

## 边界与失败

| 情况 | 行为 |
|---|---|
| 非图片（`.txt` / 伪造扩展名） | 按文件头（PNG/JPEG/WebP/GIF）判断，不是就 400 `not-an-image`，一个字节都不落盘 |
| 0 字节 / 空请求体 | 400 `empty-file` / `empty-body`，不落盘 |
| 单张超过 24 MB | 400 `file-too-large`，提示压缩后再导 |
| 同名文件重复导入 | 允许（各自独立 id），列表按时间排序；文件名只用于搜索 |
| 标签重名（同维度） | 复用已有标签，不建重复；改名撞上同维度同名 → 400 `duplicate-tag` |
| 合并到自己 / 循环 | 拒绝 `invalid-merge`；合并目标不存在 → 404 |
| 删除标签 | 级联清掉所有素材上的引用（`store` 已有逻辑，本卡补重命名 / 合并的级联） |
| 索引损坏 / 数据目录不可写 | 照 T1：报错不覆盖原文件；面板显示一行人话错误 |
| 浏览器不支持 `createImageBitmap` | 退回 `<img>` + canvas，仍能出三档文件；都不支持时明确提示换浏览器 |
| 面板关闭再打开 | 数据来自 `data/index.json`，筛选条件存 `localStorage`（键 `outfit.gallery.filters`） |
| 已归档素材被筛选 | 默认不出现；勾「显示已归档」才出现，卡片标「已归档」 |

## 我已代定（用户可见层面等价的实现选择）

1. **图像处理放浏览器（canvas），宿主只做校验 + 落盘。** 理由：仓库零运行时依赖（架构 §3.3），Node 端没有解码器；预览 / 缩略图在面板里生成，宿主按文件头校验后原子落盘，重建也是浏览器从原图重算 → 不加依赖、不加体积。代价：缩略图重建必须在面板里点（不提供 CLI）。
2. **三档尺寸：原图原样、preview 长边 ≤1024、thumb 长边 256，均保留原宽高比。** 理由：卡片网格要小图、点开要清楚的大图，原图必须能拿去调 API。
3. **删除素材默认软删除（`archived=true`），只有「没有任何生成记录引用」时才物理删。** 理由：卡上验收要求历史记录不断链；未引用的图物理删可避免磁盘越来越脏。
4. **筛选条件存 localStorage，不进 `index.json`。** 理由：筛选是「我这台机器上次看到哪儿」，不是素材数据；避免 INDEX_VERSION 变更。
5. **标签按维度 + 名字唯一，不做标签 id 暴露给用户。** 理由：用户只认名字，重复名会让人打错标。
6. **路由沿用 T1 / 网文场景的形态：只有 `kind:'exact'` 路径，id 走 query（`?id=`）。** 理由：DSH `webServer.register` 只支持 exact 路径，路径参数解析在 handler 里做。
7. **素材记录新增 `fileName` 字段（原文件名，不参与路径拼接）。** 理由：卡上要求按文件名搜索，而 T1 的 Asset 没存文件名。
8. **场景 id 用 `outfit`，面板 key 用 `workbench.scene-home.outfit`，场景排在侧栏 order 920。** 理由：`outfit` 与 `TASKS.md` / 架构 §13.2 里写的 id 一致；`[scene] [home]` + 该 key 是 §13.6 写死的契约，两处不一致会点进空聊天窗口。
9. **数据目录默认 `~/.dsh/outfit-studio/data`（`OUTFIT_DATA_DIR` 可覆盖）。** 理由：插件装进 profile 后位于 `node_modules/`，把数据放包内会在升级 / 重装时被整目录替换 → 素材丢失。

## 待你拍板（≤ 3 条）

- 无（三条目标已逐条核对完毕；真实素材由用户装好插件后自己导入）。

## 回滚

- 代码：`git revert <本任务提交>` 或合并前直接弃用任务分支。
- 数据：本卡只新增 `data/assets/<id>/` 与 `index.json` 里的记录；回滚后把 `data/index.json` 与 `data/assets/` 一起删掉即可（`node scripts/seed.mjs --clean` 的等价操作），种子可重灌。
- 面板：`src/web/client.js` 回退到 T1 占位面板即恢复原状。

## 实现记录（交付前回填）

**改了哪些文件**

- `cordis.patch.yml`：插 `preset-outfit`（`@deepseek-ai/dsh-agent-preset`，`config.id: outfit`，`description: '[scene] [home] …'`，order 920，带 persona + 只读/可写文件工具），宿主半条目补 `config: {}`。按 §13.6，这是「场景有入口」的唯一合法做法。
- `src/domain/slots.js`：`SLOT_GROUPS`（8 个图库分区）、`SLOT_GROUP_OF`、`groupOfSlot`、`slotsOfGroup`（帽/袜/鞋/包/配饰合并成「帽袜鞋」，风格参考并入「环境」）。
- `src/domain/asset.js`：素材新增 `fileName`（只用于搜索与展示，绝不参与路径拼接）+ `normalizeFileName`。
- `src/domain/tag.js`：`normalizeTagName` / `assertTagName` / `hasSameNameTag`。
- `src/domain/image.js`（新）：`IMAGE_POLICY`（preview 1024 / thumb 256 / 单张 24 MB）、按文件头识别 PNG/JPEG/WebP/GIF、读宽高、`fitWithin`、`inspectImageBytes`、`decodeDataUrl`。
- `src/http.js`（新）：回环校验、JSON 体（48 MB 上限）、query 解析、领域错误 → HTTP 状态码。
- `src/routes/assets.js`（新）：`gallery` / `assets` / `asset` / `asset-file` / `assets/batch`；上传走「先写临时目录 → 整目录 rename → 写索引」，失败即清理。
- `src/routes/tags.js`（新）：标签列表 / 新建（同维度同名复用）/ 改名 / 删除 / 合并。
- `src/store/store.js`：`listAssets` 支持分区 / 多槽位 / 标签 AND / 文件名；新增 `renameTag`、`updateTag`、`mergeTags`、`assetReferences`、`deleteAsset`、`updateAssets`。
- `src/index.js`：注册 9 条路由、`createStoreProvider`（索引变了自动重开）、数据目录默认 `~/.dsh/outfit-studio/data`、版本 0.2.2。
- `src/web/client.js`：占位面板 → 真图库；面板 key 改为 `workbench.scene-home.outfit`、根节点 `width:100%; align-self:stretch`（§13.6 面板撑满）；纯算法放在 `__internals` 供 Node 单测引用。
- `test/gallery.test.js`、`test/gallery-routes.test.js`、`test/client-image.test.js` 新增；`test/plugin.test.js` 跟随新路由数 / 真面板 / 场景契约更新；`README.md` 补接口表与场景入口；`package.json` 版本 0.2.2。

**怎么跑**

```sh
pnpm test
npm pack && cd ~/.dsh/profiles/desktop && pnpm add file:<tgz 绝对路径>   # 装进 profile，重启 DSH
```

**证据**

- `node --test test/*.test.js` → 55 passed / 0 failed。
- 端到端冒烟（真 `http.Server` + 真 `fetch`）：导入 6 张各归其位、三档文件落盘、缩略图可读、`.txt`/0 字节被拒、三标签 AND 筛选、文件名 / 分区筛选、改名同步、合并使用数相加、删标签无悬空、有引用归档 / 无引用物理删、重开数据还在 —— 26/26。
- 真机验证：装 0.2.1 后 `GET /api/outfit/health` 返回 `{ok:true,version:"0.2.1"}`（宿主半确实加载了）；当时**场景入口缺失**，按 §13.6 补了预设与面板 key。
- 真机验证（0.2.2）：场景在宿主 roster 里出现但被标 `broken`（「预设不可用」）——原因是我这份预设给 `@deepseek-ai/dsh-tool-fs-search` 没配 config，而该插件的 schema 要求 `sampleOverCapGlobResults`。0.2.3 补上该 config、并把 `skills` / `tool-skill` 对齐网文写作台那份已知可用的写法后，宿主重启即**激活成功**（用户确认「现在激活了」；`/api/outfit/health` 返回 0.2.3）。另外用工作台正式接口 `POST /api/workbench/scenes/outfit/enable` 启用了该场景（绑定行 `presetId=outfit`，工作区待用户保存）。

**没验证什么**

- 面板在浏览器里的实际渲染与点击（我没有浏览器可操作）：场景入口、导入按钮、拖拽落区、抽屉交互、`localStorage` 回填筛选 —— 验收第 1、2 条需要你装上 0.2.2 后点一遍。
- 真实素材导入（第 10 条）：需要你的照片。
- 大图性能（几百张素材时首屏）：没造这个量级的数据。

## 确认

- 确认：已确认 2026-12-05，用户原话「按此实施」；目标 A 收窄的原话是「这个流程中先不做这个」；目标 D 的原话是「在工作台中有接入契约」。
- 完成：2026-12-06

## 范围变更记录

- 2026-12-06 用户原话「允许加 cordis.patch.yml」→ 加 `cordis.patch.yml`（`vibe_amend_scope`）

- 2026-12-05 用户原话「允许加 test/plugin.test.js」→ 加 `test/plugin.test.js`（`vibe_amend_scope`）
