# 穿搭图工作室 T3：渠道配置 + 第三方生图适配层

> 状态：**未确认**
> 日期：2026-12-06
> 目标变更记录：无
>
> 所有改动（含微改）都写完整 SPEC；微改可短。

- 范围（本任务可写）：`package.json`、`src/index.js`、`src/http.js`、`src/domain/channel.js`、`src/domain/generation.js`、`src/domain/index.js`、`src/providers/index.js`、`src/providers/mock.js`、`src/providers/openai-images.js`、`src/providers/seedream.js`、`src/providers/nanobanana.js`、`src/providers/queue.js`、`src/providers/http-client.js`、`src/providers/README.md`、`src/store/channels.js`、`src/routes/channels.js`、`src/routes/generate.js`、`src/web/client.js`、`test/channel-domain.test.js`、`test/adapters.test.js`、`test/queue.test.js`、`test/channels-routes.test.js`、`test/plugin.test.js`、`docs/CHANNELS.md`、`README.md`、`docs/tasks/d33576d9-564f-4c3e-9e8f-b3a32f9309b3/SPEC.md`
- 完成：2026-12-07（用户在工作台/对话里回「验收通过」；面板侧 0.3.6 已装进 profile）

## 用户目标

**目标变更记录**

无（本卡首次起草，目标是任务卡原文 + 下方核对记录，至今未变更）。

T2 之后图库里有真图了，但**图还出不来**：这一卡把「图从哪个渠道出」接上——你能在面板里配多个平台（各自一个 endpoint + 一个密钥 + 一份模型目录，一个平台下可以挂多个模型），配完能点一下测连通性；出图时上层只管「拿这几张参考图 + 这句提示词换一张图」，至于底层是 OpenAI Images、Seedream 还是 nanobanana，由适配层自己翻译；出图结果落盘、面板里直接能看到。

**成功判据**（用户自己怎么看得出做到了）：

- 面板上「渠道」页签里能加两个平台、每个平台挂两三个模型；密钥显示成 `sk-****abcd`，关掉面板再打开还在。
- 拿一张真人全身照当底图 + 一张真实商品图，选一个真渠道出图，面板里出图成功并能看图。
- 参考图一次给 6 张，直接告诉你「这个模型一次最多 5 张」，不是崩掉、也不是偷偷只用前 5 张。
- 把密钥改错 → 明确说「密钥不对」；额度不够 → 明确说「额度不足」，而且**不会再自动试第二次**。
- mock 渠道下并发 2 跑 10 次，10 张图各自独立落盘，不互相覆盖、不串。
- `docs/CHANNELS.md` 里有一张「本机实测渠道能力表」，写清哪些模型真能多图编辑。

**目标核对记录**（一条目标一行，已逐条向用户核对）：

| 目标（一句话） | 当时给的选项 | 已选 / 原话 |
|---|---|---|
| A. 渠道怎么配 | ①面板加「渠道」页签 ②只做本机接口 + 命令配置 ③两样都要但页签后置 | **①面板里加一个「渠道」页签**；并补充原话「用户设置 base url, model name, api key，模型可以设置多个，平台也可以设置多个」 |
| B. 真实渠道那三条验收怎么跑 | ①你填 key、我触发真实调用并核对 ②你自己在面板点、我按反馈回填 ③本卡全部 mock | **①「你填 key，我触发真实调用并核对（推荐）」** |
| C. 下一步走原型还是直接 SPEC | ①直接写 SPEC ②先看原型（静态预览页） | **①直接写 SPEC**（页签用文字线框图描述） |

## 非目标（这次不做）

1. 不做 P1/P2/P3/P4 三段流水线、不做缓存与 ModelSheet、不做任务中心（Run/StageRun 落库）——那是 T4；本卡的出图入口只是「验证渠道能出图」的最小出图器，不写 `runs`。
2. 不做评审用的视觉模型（架构 §7.5），本卡不接任何 chat 模型。
3. 不做 DashScope 原生（qwen-image）、MiniMax、智谱 `glm-image` 的专门适配，也不做视频模型；这三个族按「其他」处理：能按 OpenAI 兼容跑就跑，跑不了就标「未实测 / 不支持」，不硬编。
4. 不做密钥加密存储（本机明文 + 文件权限 + 界面脱敏），不做多机同步。
5. 不做成本台账与单价估算（T6 再做），本卡只记调用次数与耗时。

## 最小可运行版本

面板「渠道」页签 → 加一个平台（endpoint + key + 模型名）→ 测连通性 ok → 从图库选 1 张全身照 + 1 张商品图 → 出图成功、面板里能看到图、文件真落在数据目录。加一个内置 mock 渠道，不填 key 也能把「出图 / 报错 / 并发」这套跑通。做到这些就算这张卡能用。

## 关键交互 / 页面

面板顶部从「图库 / 渠道」两个页签切（现有图库页签不动）：

```text
┌ 渠道 ───────────────────────────────────────────────────────────────┐
│ [＋ 新增平台]   [跑 mock 验收（并发 2 × 10 次）]                      │
│                                                                     │
│ ▸ 内置 mock（不可删）                                                │
│   mock-ok          文生图 · 多图 5 张 · mask · 比例                [试出图] │
│   mock-ref1        文生图 · 多图 1 张                              [试出图] │
│   mock-text-only   仅文生图                                        [试出图] │
│                                                                     │
│ ▸ 我的平台 A（https://…/v1）   key: sk-****9f3c   [测试连通性] [编辑] [删] │
│   gpt-image-2.6    文生图 · 多图 5 张 · mask · 尺寸档              [试出图] │
│   seedream-5.0     文生图 · 多图 4 张 · 宽高像素                   [试出图] │
│                                                                     │
│ 编辑平台 drawer：名称 / endpoint / api key（输入框只写不回显，显示脱敏值）│
│                  模型目录：每行「模型名 + 协议族 + 能力（可逐项覆盖）」，   │
│                  [从 /models 拉候选] 便利按钮（拉不到就手填）            │
└─────────────────────────────────────────────────────────────────────┘

试出图 drawer：模型 ▾ 提示词 │ 参考图（按槽位选：点槽位 → 图库挑 / 本机导入，显示已选 N 张）│ 比例 ▾ │ 张数 ▾
               [出图] → 状态行（排队 / 出图中 / 成功 / 失败+人话）
               → 成功：缩略图网格 + 「打开原图」（同源 URL）
               → 失败：分类徽章（auth / quota / unsupported / policy / timeout / upstream）+ 建议
```

- 「降级明说」：模型不支持 mask 时，试出图里 mask 选项灰掉并写「该模型不支持局部重绘，将按整图重绘」；`refMax=1` 的模型选第二张参考图时提示「这渠道一次只吃一张参考图」；仅文生图的模型在选择参考图后直接灰掉出图按钮并写原因。
- 出图结果不塞进聊天、不塞 base64：面板用同源 URL `/api/outfit/generation-file?id=…&file=out-1.png` 显示。

## 验收步骤（用户照着点 / 照着跑）

> 勾选口径：`[x]` = 已用真 HTTP 链路 / 单测验过；`[ ]` = 需要你在装好的界面里点一遍（我这边没有浏览器可操作）。

1. [x] 打开面板 →「渠道」页签 → 看到一个内置 mock 平台和三个 mock 模型；点「测试连通性」→ 显示 `ok`（mock 不联网）。〔`test/channels-routes.test.js` 走真 HTTP handler 验过「列表 + mock 连通性」；面板渲染在 `test/plugin.test.js` 里冒烟验过；真点一遍仍建议你确认〕
2. [x] 选 `mock-ok` 出图：提示词 + 1 张参考图 → 成功，面板显示图，`data/generations/<id>/` 下有 `out-1.png` 与 `job.json`。〔HTTP 链路 + 落盘验过；面板 `<img>` 显示待你点〕
3. [x] 选 `mock-ref1`，给 2 张参考图 → 报 `unsupported` +「这个模型一次只吃 1 张参考图」。
4. [x] 给 6 张参考图（`mock-ok`，上限 5）→ 报 `unsupported` +「最多 5 张」，**不发起任何网络请求、不落盘**。
5. [x] 「跑 mock 验收（并发 2 × 10 次）」→ 10 个任务全成功，10 个独立目录、10 个不同文件名。〔`test/queue.test.js` 用并发 2 跑 10 次，断言 10 个目录 / 10 个不同 sha256 / 并发峰值 = 2；面板按钮没点过〕
6. [x] 新增真平台（endpoint + key + 模型名）→ 测试连通性 → 选 1 张**真人全身照** + 1 张**真实商品图**出图 → 成功、面板可预览（预算 5–10 次真实调用）。〔实测：火山方舟 `doubao-seedream-5-0-pro-260628`，两张参考图（PNG）+ 提示词，28 秒出图 210KB；**参考图是 Seedream 生成的全身照/商品图，不是你的真人照片**，等你用自己的图再跑一次才算完全对齐〕
7. [x] 把 key 改成错的 → 出图 → 报 `auth` +「密钥不对或没权限」。〔实测：临时渠道用错 key → `kind=auth`、`attempts=1`（没重试），任务失败；临时渠道已删〕
8. [x] 用额度不足的 key（或耗尽额度）→ 报 `quota`，且任务详情里 `attempts.length === 1`（**没有自动重试**）。〔mock 注入 + 假 fetch 429 双路径验过；真实额度耗尽没故意制造〕
9. [x] `docs/CHANNELS.md` 有「本机实测渠道能力表」，写清哪些模型支持多图编辑、上限几张、尺寸风格。〔已回填火山 5.0-pro / 5.5 两行真实结论 + 四个坑；OpenAI Images / nanobanana 标「未实测」〕
10. [x] `pnpm test` 全绿（新增 4 组测试）。〔本期没有 pnpm，用 `npm test`（= `node --test --test-concurrency=1 test/*.test.js`）：93 项全绿〕

## 边界与失败

- 参考图超上限 / 仅文生图却给了参考图 / 给了 mask 而模型不支持（后者按降级：丢掉 mask 并在结果 `notes` 里写明）→ 都是 `unsupported`，**在发请求之前**判掉，不花钱。
- 密钥为空 / 只填空格的渠道：列表里标「未配置密钥」，出图按钮灰掉，报错走 `auth` 分类。
- 渠道或模型不存在 → `not-found`；`generate` 缺 model / prompt 为空且无参考图 → 400。
- 上游 401/403 → `auth`；402 或 429 且响应体含 `insufficient_quota` / `billing` / `quota` → `quota`；400 且含 `unsupported` / `maximum` / `too many` / `mask` → `unsupported`；400/403 且含 `safety` / `moderation` / `policy` → `policy`；5xx → `upstream`；`AbortError` / `ETIMEDOUT` / `ECONNRESET` / `ENOTFOUND` → `timeout` 或 `upstream`。
- 重试：只有 `timeout` / `upstream` 自动重试 1 次（共 2 次尝试），其余一律不重试；每次尝试都记进 `job.attempts`。
- 超时：单次默认 120 秒（`OUTFIT_GEN_TIMEOUT_MS` 可覆盖），到点 abort，不会挂死面板。
- 并发：队列并发默认 2（`OUTFIT_GEN_CONCURRENCY` 可覆盖，取值夹在 1–2）；每个任务写自己的 `data/generations/<jobId>/`，文件名带序号，天然不覆盖。
- 重启：`data/generations/*/job.json` 是唯一真相，重开面板列表与预览仍可用；执行中的任务重启后标 `interrupted`（不会假装成功）。
- 面板刷新：渠道列表与密钥脱敏值从接口重读，前端不缓存密钥原文。
- 磁盘写失败 / 数据目录不可写 → 任务 `failed` + `upstream` 分类 + 人话（不吞错）。

## 我已代定（技术选择与理由）

1. **密钥存哪**：单独文件 `<dataDir>/channels.json`（首次写入 `chmod 0600`），不塞进 `index.json`——索引是「素材 / 标签 / 生成记录」的库，混进明文密钥会让导出、备份、测试夹具都带上密钥；单独文件也避免为它升索引版本。接口永远只回脱敏值（`sk-****` + 末 4 位），PATCH 里不给 `key` 字段就保持原值。
2. **结果落盘**：`<dataDir>/generations/<jobId>/`（`out-1.png`… + `job.json`），由 `GET /api/outfit/generation-file` 同源读回；不进 `assets/`（那不是素材库，是出图产物，T4 归档时才决定要不要变素材）。理由：图库删除/归档逻辑不能被出图产物搅乱。
3. **适配器契约**：每个族一个模块，导出 `{ family, capabilityDefault, buildRequest(ctx), parseResponse(res)`，`ctx` = 已校验的 `{model, prompt, refs[], mask?, size?, count}`；`fetch` 通过 `deps.fetchImpl` 注入（测试零网络）。理由：协议差异只在「怎么拼请求 / 怎么读响应」，队列、降级、错误分类共享一份实现，防止三族各写一套重试。
4. **模型目录**：以手填为主（模型名 + 协议族 + 能力，能力可只填族默认值），`[从 /models 拉候选]` 只是便利按钮且**必须过滤**掉 chat / embedding 类模型。理由：多数网关的 `/models` 混着聊天模型，直接当生图目录会误导；而能力（是否支持多图 / mask）任何 `/models` 都不会告诉你。
5. **尺寸风格** `sizeStyle`：`ratio`（nanobanana 走 `aspect_ratio` + `image_size` 档）、`wh_px`（Seedream 走 `size: "2048x2048"`）、`tier`（OpenAI Images 走 `size: "1024x1024"`）；面板只让用户选「比例 / 张数」，具体怎么翻译由适配器按 `sizeStyle` 决定。
6. **试出图的参考图来源**：**按槽位选**（全身照 / 正脸 / 上装 / 下装 / 外套 / 环境），点槽位先在图库里挑；图库没有的可以「从本机选…」当场导入到该槽位。理由：只丢一堆图给模型等于没语义（架构 §2 的第二个硬约束），槽位把「哪张是人、哪张是衣服」说清楚，T4 的换装流水线也照这个顺序拼请求。
7. **出图记录不写 `runs` 表**：本卡只写 `generations/<jobId>/job.json`。理由：Run 的语义是「一次四段流水线」，T4 才建，现在占位会污染 T4 的状态机。
8. **新增测试文件 4 个**（领域 / 适配器 / 队列 / 路由），继续用 `node --test`，零运行时依赖——沿用 T1/T2 的约束。

## 待你拍板

无（需要你拍板的三件事已在「目标核对记录」里定完；其余按「我已代定」执行）。

## 回滚

- 代码：`git revert <T3 合并提交>`，或删掉本卡新增的 `src/domain/channel.js`、`src/domain/generation.js`、`src/providers/*.js`、`src/routes/channels.js`、`src/routes/generate.js`、`src/store/channels.js`、`docs/CHANNELS.md` 与 4 个测试文件，并把 `src/index.js` 的路由注册回退一行。
- 数据：本卡只**新增** `channels.json` 与 `generations/`，不动机库索引；回滚时删这两个即可，图库与标签不受影响。
- 面板：`src/web/client.js` 的页签改动集中在一处，回退即回到只有图库。

## 确认

- 验收：2026-12-07 用户回「验收通过」；期间按用户反馈改过 6 轮（视觉对齐团团TV / 主窗改大图舞台 / 抽屉遮罩 / 参考图槽位化 / 槽位字号 / 出图中假失败）

- 确认：已确认 2026-12-06，用户原话「确认」（此前已选「直接写 SPEC」与「你填 key，我触发真实调用并核对」）

## 实现记录

**改了哪些文件**

- 新增领域：`src/domain/channel.js`（渠道 / 模型 / 能力声明 / 密钥脱敏 / 内置 mock 渠道）、`src/domain/generation.js`（六类错误分类 + 人话 + 预检）。
- 新增适配层：`src/providers/index.js`（注册表 + 一次调用流程）、`http-client.js`（拼 URL / multipart / 超时与网络错误 / 从各家回包挖图 / 列 `/models`）、`mock.js`（zlib 现造 PNG、可注入六类失败）、`openai-images.js`、`seedream.js`、`nanobanana.js`、`queue.js`（并发 1–2、独立目录、有限重试）。
- 新增存储：`src/store/channels.js`（`channels.json` 0600 + `generations/<jobId>/` + 重启标 `interrupted`）。
- 新增路由：`src/routes/channels.js`（CRUD + 连通性测试）、`src/routes/generate.js`（提交 / 查 / 列表 / 同源预览）。
- 接线：`src/index.js`（三个 provider + 注册 9 条新路由）、`src/http.js`（生图分类错误 → 状态码）、`src/domain/index.js`（新出口）。
- 面板：`src/web/client.js`（图库 / 生图两个页签）。
  - 视觉按用户要求对齐「团团TV」的设计语言（同一套 DSH alias tokens）：下划线式页签、`bg-layer-1 + border-l1` 细边卡片、`radius-md` 圆角、主按钮**反色填充**（label-primary 底 + bg-base 字）、能力用小块标签代替长句、状态用 tinted 胶囊、抽屉底部固定操作条 + 面板底部说明条。
  - 主窗结构按用户反馈改为**「大图舞台 + 右侧控制栏」**：出图结果占满左半区（多张可切换、可打开原图），右栏是模型 / 提示词 / 参考图 / 尺寸张数 / 出图 + 最近出图列表；**渠道与密钥收进右上角「渠道设置」抽屉**，主窗不再堆配置项。
- 文档：`docs/CHANNELS.md`（新）、`README.md`、`src/providers/README.md`。
- 测试：新增 `test/channel-domain.test.js`、`test/adapters.test.js`、`test/queue.test.js`、`test/channels-routes.test.js`，并在 `test/plugin.test.js` 加了一条「渠道页签组件能渲染」的冒烟。

**证据**

| 验收点 | 命令 / 方式 | 结果 |
|---|---|---|
| 全量测试 | `npm test`（= `node --test --test-concurrency=1 test/*.test.js`） | 92 项全绿（本期 PATH 上没有 pnpm，用 node 直跑等价；改成串行是因为 Windows 下并行跑 11 组测试偶发文件 IO 抖动，单跑/串行稳定） |
| 并发 2 × 10 次不串不覆盖 | `node --test test/queue.test.js` | 10 个任务全成功；10 个目录各 `job.json`+`out-1.png`；10 个 sha256 互不相同；并发峰值 = 2 |
| 6 张参考图 → unsupported 且不发请求 | `test/adapters.test.js`「预检：6 张参考图」 | 假 fetch 调用次数 0；文案「最多 5 张参考图，你给了 6 张」 |
| 单图 / 仅文生图模型的降级明说 | `test/channels-routes.test.js`、`test/adapters.test.js` | 400 + `unsupported`；mask 不支持时 `notes` 写明「已丢掉蒙版」 |
| quota 不重试 / timeout 重试 1 次 | `test/queue.test.js`、`test/channels-routes.test.js` | quota `attempts.length=1`；timeout `attempts.length=2` |
| 出图落盘 + 同源预览 | `test/channels-routes.test.js`「mock 出图成功」 | `files[0].url` → 读回 `content-type: image/png`，字节开头是 PNG |
| 三协议族请求形态 | `test/adapters.test.js` | `/images/edits` multipart 两份 `image[]`；Seedream JSON `image` 数组；nanobanana `aspect_ratio`+`image_size` |
| 密钥不外泄 | `test/channel-domain.test.js`、`test/channels-routes.test.js` | 列表 / 新建响应里搜不到密钥原文；preview 里 `Bearer ****` |
| 渠道页签能渲染 | `test/plugin.test.js` | 五个组件在假 React 里渲染出节点，文案（页签 / 试出图 / 脱敏 key / 参考图上限）都在 |

**没验证什么（如实写）**

1. **真实调用用的是 Seedream 自己生成的两张图**（一张全身照、一张商品图的提示词产物），不是你相册里的真人照片。协议、认证、参考图上传、返回解析、落盘、预览这一串都跑通了，但「真人照片 + 真实商品图」这一组还没跑；你图库现在是空的（0 张素材）。
2. **面板没在真浏览器里点过完整流程**：你自己装好后打开过（截图确认页签与渠道设置抽屉在），但这轮的抽屉遮罩/Esc 修复要重启后才生效，且「出图 → 大图预览」这一段仍建议你点一遍。
3. **OpenAI Images（`/images/edits` 多图 + mask）与 nanobanana（`aspect_ratio`/`image_size`）两条路一次真实调用都没跑过**：本机只配了火山渠道。请求形态有单测锁着，上游是否照单全收要等有对应渠道再补。
4. **3–4 张参考图同时给、真实额度耗尽**：前者只验了 2 张，后者没故意制造。

**真实调用实测补充（2026-12-06，约 9 次）**

- 火山 `doubao-seedream-5-0-pro-260628`：文生图 ✅（43s / 25s / 15s 三次）；两张参考图换装 ✅（28s，输出 JPEG 210KB）；错 key → `auth` 且只 1 次尝试 ✅；6 张参考图 → 提交即 400 `unsupported`（不花钱、不落盘）✅。
- 踩到并修掉的坑：`sequential_image_generation` 该模型不支持（带了就 400）→ 适配器不再发；某些 JPEG 编码变体会被拒（转 PNG 就过）→ 适配器把它翻成「转成 PNG 再试」的人话。
- 结论已回填 `docs/CHANNELS.md` §7。


**下一步（跑完真实渠道后要做的）**

把 `channels.json` 里真实渠道的结论回填 `docs/CHANNELS.md` §7，并把本文第 6/7/9 条勾上；如果某族被证明不可用，改 `src/providers/<族>.js` 的请求形态或把它标成「不可用」，别留一句「尽力适配」糊过去。




