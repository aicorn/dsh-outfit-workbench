# 生成记录（Run）与任务中心

> 配套 [`docs/PIPELINE.md`](PIPELINE.md)（每段怎么拼提示词）与 [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) §5（为什么是 1 Run : N StageRun : N Attempt）。
> 这份回答实现问题：一次出图在数据里是什么、状态怎么走、缓存怎么命中、重跑 / 取消 / 预算各自影响什么、面板能点什么。

## 1. 一次出图 = 一条生成记录

```text
Recipe（快照：槽位素材 id / 渠道模型 / 比例 / 候选张数 / promptVersion）
   └── Run（一次执行；状态机见 §3）
          ├── StageRun P1              模特底图（可能 cacheHit=true，调用 0 次）
          ├── StageRun P2:product.outer 换装第 1 轮
          ├── StageRun P2:product.top   换装第 2 轮 …
          ├── StageRun P3              场景（没有环境图时 skipped）
          └── StageRun P4              评审（没配评审模型时 available=false）
                 └── Attempt[]         每次真实调用一条（重试 / 重跑都追加）

产物：<数据目录>/runs/<runId>/p1-1.png、p2-product-top-1.png、p3-1-1.png …
模特底图缓存：<数据目录>/modelsheets/<hash>.png + modelsheets.json
```

配方快照的意义：素材之后改名 / 换图 / 删除，历史记录仍能打开**当时**喂进去的那几张图（按 id 记，文件按 id 取；素材真被删掉时面板显示「素材已删除」占位）。

## 2. 状态与界面

| Run 状态 | 面板文案 | 能做什么 |
|---|---|---|
| `draft` | 待执行 | 开始 |
| `queued` | 排队中 | 取消 |
| `running` | 执行中（显示正在第几段 / 第几件） | 取消 |
| `succeeded` | 成功 | 详情 / 重跑单段 / 整单重跑 / 归档结果 |
| `failed` | 失败（保留错误分类 + 上游原文） | 详情 / 重跑失败那段 / 整单重跑 |
| `canceled` | 已取消 | 详情 / 整单重跑 |

- **成功之后仍可重跑单段**：`succeeded → running` 是 T4 明确放开的唯一一条「回头路」（其余仍在 T1 的状态机里，成功不能被改成失败 / 取消）。
- 每段的状态：`pending` → `running` → `succeeded` / `failed`；没有环境图的 P3 从 `pending` 直接 `skipped`。
- `attemptNo` 表示「这一段第几次执行」：第一次是 1，点一次「只重跑这一件」就是 2、3…（详情里显示「第 2 次」）。

## 3. P1 缓存（省钱的地方）

键 = `sha256(faceId, poseId, aspect, model, promptVersion)` 取前 16 位。

- 五项任一变动都不命中：换脸 / 换姿势 / 改比例 / 换模型 / P1 模板版本变。
- 命中时：`StageRun.cacheHit=true`、`calls=0`、耗时 0，产物指向缓存文件，**不发请求、不花钱**。
- 返工重跑 P1 时同样会命中缓存（同脸同姿势），所以「脸不像 → 重跑 P1」在缓存下几乎不额外花钱；
  真要换一张底图，得改姿势图 / 换模型 / 改 `prompts/p1-base.md` 的 `version`。

## 4. 重跑与返工

| 操作 | 做什么 | 花几次钱 |
|---|---|---|
| 只重跑某一段 | 为该段**新建一条 StageRun**（`attemptNo+1`），并把它**后面**的各段全部重算 | 该段 + 后面各段（P1 命中缓存则为 0） |
| 整单重跑 | **新建一条 Run**（复制配方快照），历史记录不动 | 另一套完整预算（P1 可能命中缓存） |
| P4 判 fail | 自动返工建议的段（脸/姿势 → P1；某件 → 那件 P2；背景/缺陷 → P3），最多 2 次 | 每次返工重算该段及之后 |

「只重跑下装」为什么后面的段也要重算：下装换了，后面叠上去的鞋 / 帽 / 包都画在旧图上，不重算就会对着两张不一致的图继续改。

## 5. 取消

- 只对 `queued` / `running` 有效；`succeeded` / `canceled` 再点取消会被拒（会告诉你该整单重跑）。
- 取消立刻把记录置 `canceled`，正在跑的那段标 `failed`（错误 `canceled`：在途请求结果被丢弃）。
- 执行循环在每个检查点（每段开始、每次调用前、调用返回后）看取消标记：**取消之后不会再发新调用**；已产出的段保留可查。

## 6. 预算

单条记录调用上限 = `1(P1) + 件数 + 1(P3) + 2(返工预留)`。超限即停，记录置 `failed`、错误码 `budget_exhausted`（不是上游六类之一，面板会照原文显示）。想继续就给「整单重跑」——那是新记录、预算重新算。

## 7. 评审（P4）

- 评审模型在「任务中心 → 评审模型」里配：OpenAI 兼容端点 + 模型名 + 密钥（存 `<数据目录>/settings.json`，界面只显示 `****abcd`）。
- 配了：把「成品 + 正脸 + 姿势 + 最多 3 件商品」当 data URL 发给 `/chat/completions`，要求只回 JSON；
  阈值 `face_match < 0.7` / 任一件 `garment_fidelity < 0.65` / `pose_match < 0.6` / 严重缺陷（多指、多脸、文字…）→ `fail`。
- 没配 / 请求失败 / 连两次拿不到 JSON：该段 `review.available=false` 并写明原因（「未做质检，请人工看」），**不会默认放行**。
- 评审失败不算出图失败：图还在，记录照常 `succeeded`，只是没有质检结论。

## 8. 归档

成功记录的成品图归档进图库：槽位 `output`、`source=generated`，`meta.provenance` 写入 `runId / recipeId / providerId / model / promptVersion / slots / createdAt`。归档后记录 `archived=true`，默认列表不再显示（`includeArchived=true` 能翻出来）。

## 9. 接口（本机回环，全部只在 127.0.0.1）

| 方法 | 路径 | 干什么 |
|---|---|---|
| GET | `/api/outfit/runs?limit=&status=&includeArchived=` | 列表：状态中文名、正在第几段、调用 / 缓存 / 耗时、错误摘要 |
| POST | `/api/outfit/runs` | 新建；`start:true` 立刻开跑；mock 渠道可带 `latencyMs` / `simulate` |
| GET | `/api/outfit/run?id=` | 详情：四段（含历史尝试）、每段输入素材 id 与产物 URL、调用次数、耗时、错误原文、评审结论 |
| POST | `/api/outfit/run-action` | `start` / `cancel` / `rerun-stage`（+`stage`、P2 需 `slot`）/ `rerun-run` / `archive` |
| GET | `/api/outfit/run-file?id=&file=` | 每段产物图（同源 URL，面板 `<img>` 直接用；文件名白名单防穿越） |
| GET·POST | `/api/outfit/review-model` | 评审模型配置（读时密钥脱敏） |
| POST | `/api/outfit/review-model-test` | 探 `/models`，不产生评审费用 |

## 10. 排错

| 现象 | 先看什么 | 常见原因 |
|---|---|---|
| P1 没命中缓存 | 缓存键的五项 | 换了模型 / 比例 / 姿势图，或改过 P1 模板版本 |
| 记录停在 P2 某件 | 详情里的错误分类 | 参考图超限（`unsupported`）→ 换模型或减少同轮输入 |
| P4 一直「未做质检」 | 「评审模型」是否配齐三项 | 少端点 / 模型名 / 密钥时 `enabled` 自动为 false |
| 取消后还在花钱 | 详情里最后一次尝试的时间 | 上游请求已在途，结果被丢弃；取消不会中止已发出的那一次 |
| `budget_exhausted` | 调用次数与件数 | 返工次数吃掉了预留额度，整单重跑重新计数 |

## 11. 未验证 / 已知限制

- 真实渠道下的出图质量（像不像、服装准不准）与 P4 阈值是否合适，需要真实素材跑一轮（[`docs/CHANNELS.md`](CHANNELS.md) §7 会一起回填）。
- 一次多条候选时只有第一张进评审，其余当备选（逐张评审留到 T6）。
- 插件进程重启后，未完成的记录不会被续跑（下次打开为「执行中」的旧记录需整单重跑）。
