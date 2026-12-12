# 穿搭图流水线细节（P1–P4）

> 配套 [`docs/ARCHITECTURE.md`](ARCHITECTURE.md)。这张纸回答的是实现问题：每段怎么拼提示词、喂几张图、什么时候缓存命中、失败怎么重来、什么算不合格。

## 1. 端到端时序

```text
用户/agent: 「用蓝色牛仔外套配黑裤，站在雨夜街头」
   │
   ├─ resolve_slots   → {outer: a12, bottom: a07, face: f3, pose: p2, env: e9}
   ├─ create_run      → Run(status=queued)  + Recipe 快照（模型/比例/promptVersion）
   │
   ├─ P1 face+pose    → base.png        [命中 ModelSheet 则跳过]
   ├─ P2 外套         → outfit_1.png
   ├─ P2 下装         → outfit_2.png
   ├─ P3 env          → final.png
   ├─ P4 QA 打分      → pass? 归档 : 重跑该段（≤2 次）
   └─ Run(status=succeeded) → 2~4 张候选
```

每段都写一条 `StageRun`：输入素材 id、模型、产出路径、是否命中缓存、耗时、错误。

## 2. 提示词模板（外置 `prompts/`，按版本号管理）

### P1 模特底图

```text
refs: [face, pose]
prompt: full body fashion photo of the person in image 1, standing exactly in the pose of
        image 2, wearing a plain fitted light-grey base layer (tshirt + leggings), neutral
        expression, soft even studio light, seamless light-grey background, sharp focus on
        face, natural skin texture, no text, no logo
negative: extra fingers, deformed hands, cropped feet, extra limbs, text, watermark,
          busy background, heavy makeup
size: ratio 3:4（渠道按档位映射）
```

### P2 换装（一件一轮）

```text
refs: [上一轮产物, 本件商品图]  (可选第三张：细节图)
prompt: the person in image 1 is now wearing the garment from image 2.
        Replace the {category} completely: {color}, {material}, {fit}, {details}.
        Keep the face, body shape, pose, background and all other garments unchanged.
        Natural drape and folds, realistic fabric texture, correct proportions.
        No text, no watermark.
```

顺序：`outer → top → bottom → shoes → hat → socks → bag → accessory`。
`{color}/{material}/{fit}/{details}` 来自商品图标签；标签缺失时退回「按图判断」并在任务详情标注 `description=partial`。

### P3 场景

```text
refs: [outfit, env]   // env 可缺省
prompt: keep the person and the clothes in image 1 exactly the same; replace the background
        with the scene in image 2. Match light direction, color temperature and shadow
        direction. Add realistic contact shadow. Cinematic depth of field, no text.
```

缺 env 时：`studio seamless backdrop, soft key light from 45° left, subtle shadow`。

### P4 视觉评分（要求返回 JSON）

```json
{
  "face_match": 0.0,
  "garment_fidelity": [{"category": "outer", "score": 0.0}, {"category": "bottom", "score": 0.0}],
  "pose_match": 0.0,
  "artifacts": ["extra finger", "warped shoe"],
  "verdict": "pass | fail",
  "reason": "一句话"
}
```

判定：`face_match < 0.7` 或任一 `garment_fidelity.score < 0.65` 或 `pose_match < 0.6` → `fail`；`artifacts` 里出现严重项（多指、多脸、文字）也判 fail。

打分用设置里的「评审模型」（架构 §7.5）。没配就跳过评分并把该段标 `review=unavailable`，不许默认放行。

## 3. 缓存与失效

| 缓存 | 键 | 失效条件 |
|---|---|---|
| ModelSheet（P1） | `hash(faceId, poseId, aspect, model, promptVersion)` | 换脸图 / 换姿势图 / 改比例 / 换模型 / P1 模板版本变 |
| P2 段产物 | 隐含在 StageRun 链里 | 上一段产物变、本件商品图变、本件模板版本变 |

只换一件下装时：P1 命中缓存、其它件复用，只有下装那段及其后的 P3/P4 重算。

## 4. 重试、预算与取消

| 情况 | 处理 |
|---|---|
| `timeout` / `upstream` | 自动重试 1 次（同段同参数） |
| `auth` / `quota` | 不重试，任务停在该段，提示处理密钥 / 额度 |
| `unsupported` | 不重试，走能力降级（见架构 §7.3）或提示换渠道 |
| `policy` | 不重试，保留审核原文，建议换素材 / 换措辞 |
| QA 判 fail | 最多返工 2 次：脸不像→重跑 P1；某件不对→重跑该件 P2；背景不对→重跑 P3 |
| 超预算 | 调用数超过 `1 + 件数 + 候选张数 + 2` 即停，错误 `budget_exhausted` |
| 用户取消 | `queued`/`running` 可取消；当前在途请求丢弃结果，状态 `canceled`，已产出的段保留可查 |

## 5. 任务详情要展示什么

- 四段进度条（P1/P2×N/P3/P4），当前段高亮；
- 每段一行：输入素材缩略图、模型、`cacheHit`、调用次数、耗时、错误；
- 汇总：调用 N 次 / 缓存 M 次 / 总耗时 / 估算成本；
- 操作：重跑该段、整单重跑、取消（未结束）、归档结果。

## 6. 验收样例集（T6 用这 10 组）

| # | 场景 | 关键观察 |
|---|---|---|
| 1 | 单上装 | 基础链路通，脸像不像 |
| 2 | 上下装 | 下装是否穿在腿上而不是画到上身 |
| 3 | 加上外套 | 三层叠加后比例是否失真 |
| 4 | 帽 / 袜 / 鞋 | 小件是否被忽略或画错位置 |
| 5 | 无环境图 | P3 走棚拍兜底、任务详情标 `skipped` |
| 6 | 换姿势 | 同一套衣服换姿势后服装是否还一致 |
| 7 | `refMax=1` 渠道 | 降级路径是否按预期、是否明说 |
| 8 | 脸不像 | QA 是否判 fail、返工后是否如实报告 |
| 9 | 审核拒绝 | `policy` 错误是否保留原文、是否不重试 |
| 10 | 两任务并发 | 队列串行、结果不串、缓存不互相污染 |

每组记录：调用次数、缓存命中、总耗时、QA 结论、失败原因原文。跑不了的组（例如本机没有 `refMax=1` 的渠道）标 `skipped` 并写明原因，不许悄悄删组。

> **实测结果（2026-12-08，44 次真实调用）已落在 [`SAMPLES.md`](SAMPLES.md)**：10 组每组一行（含生成记录 id）、三段流水线真实表现、成本时延、下一步建议。
> 一句话版：单件/两件 + 有姿势图时稳（34–143 秒、1–6 次调用）；外套/帽子被 QA 判 0.00 分，自动返工 2 轮后仍 fail（8–9 次调用）；脸分 0.55–0.86 波动；`unsupported` 与 `policy` 两条错误路径如期触发且不重试。
> 跑批脚本：`node scripts/outfit-samples.mjs --run --keep <上限>`（`--smoke` 零花费自检、`--report` 重渲染记录表）。

## 7. 排错手册

| 现象 | 先看什么 | 常见原因 |
|---|---|---|
| 出图糊 / 像平铺图 | 是否走了 P1→P2 而不是一步直出 | 跳段或素材槽位选错 |
| 裤子画到上半身 | P2 是否一次塞多件 | 没按一件一轮 |
| 脸不像 | P1 的脸图质量、`face_match` 分数 | 脸图遮挡 / 分辨率低 / 模型不擅长人脸 |
| 服装颜色偏 | 商品图标签是否有颜色 | 标签缺失，模型只能猜 |
| `unsupported` | 渠道 `refMax` | 参考图超过上限，需降级 |
| 同一个任务第二次跑结果不同 | 是否命中缓存 | 未命中（换了模型 / 模板版本）属正常 |

## 8. 未决问题

1. ~~是否需要引入换脸 / 换装专用模型做后处理（依赖 T6 实测结论）~~ → **T6 结论：需要**。同一张正脸图，10 组里脸分 0.55–0.86 波动，靠 P1 生成保不住脸；建议固定一张已验证的底图复用（缓存）或接换脸后处理，详见 [`SAMPLES.md`](SAMPLES.md) §6。
2. P3 是否可以与 P2 最后一轮合并成一次调用（省一次钱，但会削弱「只改背景」的约束）。
3. 素材是否需要「授权 / 版权」字段（商用前需要，v1 暂不做）。

## 9. 实现记录（T4 落地）

- **缓存键**：`sha256(faceId, poseId, aspect, model, promptVersion)` 前 16 位；`promptVersion` 取 `prompts/p1-base.md` 的 `version`。换五项里任何一个都不命中（`src/pipeline/modelsheet.js`）。
- **P2 顺序**：写死在 `GARMENT_ORDER`（外套→上装→下装→鞋→帽→袜→包→配饰），只对配方里真有的槽位出轮次。
- **P3 跳过**：没选 `scene.env` 时该段标 `skipped`、不动图、不花钱，成品直接用最后一轮换装（与 §4.3 的「不阻塞」一致）。
- **P4 阈值**：与本文 §2 一致，落在 `src/pipeline/review.js` 的 `REVIEW_THRESHOLDS`；返工上限 `REWORK_LIMIT = 2`。
- **预算**：`1 + 件数 + 候选张数 + 2`，超限抛 `budget_exhausted` 并把记录置 `failed`（不吞掉已经产出的段）。
  候选张数进预算是因为 P3 可能要补调：实测火山 seedream 带参考图时「请求 n=2 只回 1 张」，所以 `count` 张候选最多要调 `count` 次。
- **失败重试**：仍由 T3 队列执行（`timeout` / `upstream` 各重试 1 次，其余不重试），流水线只负责把分类与原文写进段记录。
- 状态机、缓存命中、重跑单段、取消、预算的实测证据见 [`docs/RUNS.md`](RUNS.md)。

## 10. 实现记录（T5：agent 工具 + skill）

- **分工落地**：工具在 `src/tools/index.js`（怎么调），策略在 `skills/outfit-designer/SKILL.md`（怎么想）。阈值与返工上限两处各写一份（`src/pipeline/review.js` 的 `REVIEW_THRESHOLDS`、`src/pipeline/index.js` 的 `REWORK_LIMIT` + skill 文档），`test/tools.test.js` 断言 skill 里确实出现 `0.70 / 0.65 / 0.60` 与「返工上限 2」，防止只改一边。
- **语义拆解不调模型**：`src/tools/resolve.js` 只做确定性匹配——槽位关键词表（外套/上装/裤/鞋/帽/袜/包/配饰）+ 标签双向包含打分 + 同分取最近上传。好处：零额外调用、可测；「理解一句话」仍是 agent 的活。
- **缺件只问 1 个问题**：`buildQuestion()` 只针对第一个缺件给 2–3 个可回答选项，一个问号；剩下的缺件按降级处理（无环境 → P3 棚拍兜底，不追第二问）。
- **渠道能力闸门提前**：`checkCapability()` 在 `outfit_create_run` 建记录**之前**跑，`multiRef !== true || refMax < 2` 直接拒绝（换装每轮要「底图 + 商品图」两张），错误文案给出换渠道建议——对应架构 §7.3「所有降级必须明说」。
- **默认不等结果**：`create_run` 默认 `wait=false`（阻塞一次调用要 1–3 分钟，容易撞工具超时），返回 `runId` + 「下一步调 get_run」；skill 规定每 30–60 秒查一次、每段报一句短句。
- **不新增运行时依赖**：`@deepseek-ai/dsh-tools` 由宿主提供，`src/tools/dsh.js` 里动态 import；加载不到只记一条日志，数据路由照常工作。测试通过 `apply(ctx, { defineTool })` 注入假实现覆盖注册路径。
- **候选张数改成按需补调**（T5 真机发现）：火山 seedream 带参考图时「请求 `n=2` 只回 1 张」（`generations/<job>/job.json` 的 `files` 只有一条）。`#runP3` 现在循环补调，直到够 `count` 张或上游不再给；补不到就在段记录里写明「上游只回了 N 张」。预算公式相应改为 `1 + 件数 + 候选张数 + 2`。
- **seedream 比例映射**（T5 真机发现）：`resolveSeedreamSize('3:4')` 以前认不出就退成 `1024x1024`（竖构图变方图）。现在 `SIZE_ASPECTS` 把 `3:4 / 4:3 / 9:16 / 16:9 / 1:1` 映射成像素（`3:4 → 1152x1536`，短边 ≥1024），实测出图就是 1152×1536。
- **评审模型改下拉**（T5）：面板「评审模型」不再手打端点 / 模型名，改成从「渠道」页签里已配的模型下拉选（自动带出该渠道端点），mock 渠道与生图协议族（`seedream` / `nanobanana` / `openai-images`）过滤掉；密钥仍需粘一次（渠道密钥在面板是脱敏的）。实测 DeepSeek `deepseek-flash` 能按模板回 JSON：`face_match 0.50 / outer 0.90 / bottom 0.82 / pose 0.72 / artifacts ["text"] → fail`。
- **原子写在 Windows 上加退避重试**（T5 真机）：`rename` 覆盖「此刻被打开着」的 `index.json` 会回 `EPERM`，以前会一路冒到流水线把整条记录判失败。现在 `src/store/atomic.js` 的 `replaceFile()` 对 `EPERM / EACCES / EBUSY / ENOTEMPTY / EEXIST` 退避重试（≈1.6s 内 8 次），仍失败就退化「复制覆盖 + 删临时文件」，最后才抛带错误码的话。
- **收尾不再把已成功的记录改成 failed**（T5 稳定性）：后台收尾与「成功后重跑某段」交错时会撞非法迁移（`succeeded → failed`）；现在收尾先看状态，已落定就直接返回。


## 9. 分阶段评分 / 定向返工 / 盲评复盘（本任务新增）

P1–P4 之外多了三样东西，细节见 [`EVALUATION.md`](EVALUATION.md)：

1. **逐段评分**：每段每个候选（`段id#序号`）可打 1–5 分 + 依据；Agent 同时给缺陷四要素（类型 / 首次出现阶段 / 依据 / 返工建议）。人工提交前一律盲评（接口层脱敏）。
2. **人工评估模式**：`settings.evaluate.reworkMode` 默认 `manual`——P4 判 fail 只标「待裁决」，人点「从这里返工」才跑（`auto` 保留旧行为）。
3. **流程版本 + 素材批次**：流程快照（模型 / 参数 / 四段提示词正文 / 换装顺序 / 评审规则 / 返工策略）与素材批次（id + sha256 + 标签 + 属性）分开存；换素材不出新流程版本，改流程一定出。历史版本可原样重跑、对比、恢复默认。

预算口径也跟着改了：**按实际上游请求数**（含自动重试）在**发出前预扣**，生图池与评审池分开记账。
