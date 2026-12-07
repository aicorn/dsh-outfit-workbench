# src/pipeline —— 四段流水线（T4）

一次出图 = 一条生成记录（Run）：`P1 模特底图 → P2 逐件换装 → P3 场景 → P4 评审`。
细节见 [`docs/PIPELINE.md`](../../docs/PIPELINE.md)（每段提示词与阈值）与 [`docs/RUNS.md`](../../docs/RUNS.md)（状态机 / 缓存 / 重跑 / 取消 / 预算）。

| 文件 | 管什么 |
|---|---|
| `index.js` | 编排器：步骤表、P1–P4 实现、重跑单段、取消检查点、预算、每段记账与 provenance |
| `prompts.js` | 读 `prompts/*.md`、版本号、占位符渲染 |
| `modelsheet.js` | P1 缓存键（`hash(faceId,poseId,aspect,model,promptVersion)`）与缓存库 |
| `review.js` | P4：调视觉模型、抠 JSON、按阈值判定并给出「该重跑哪一段」 |

## 几条硬规矩

1. **顺序只有一份**：`stepsFor(recipe)` 产出 `P1 → P2×N → P3 → P4`，执行、取消、重跑都读它，不各写一套。
2. **调用走 T3 的队列**：重试 1 次、六类错误分类、mock 注入都在 `src/providers/queue.js`，流水线不重复实现。
3. **每段一条 StageRun、每次调用一条 Attempt**：`cacheHit=true` 的段调用必须是 0；`attemptNo` 是「这一段第几次执行」。
4. **状态由函数说话**：`pending → running → succeeded/failed/skipped`，跳错直接抛 `illegal-transition`，不靠调用方自觉。
5. **取消不花钱**：每个检查点看标记；在途请求的结果丢弃，取消后不再发新调用。
6. **评审不能假装通过**：没配 / 失败 / 两次都拿不到 JSON → `review.available=false` 并写明原因。

## 产物落在哪

```text
<数据目录>/runs/<runId>/p1-1.png、p2-product-top-1.png、p3-1-1.png…
<数据目录>/modelsheets/<hash>.png（模特底图缓存，P1 命中就用它）
<数据目录>/index.json 的 runs / stageRuns 两张表（T1 就有的表，T4 开始真的写）
<数据目录>/settings.json（评审模型：端点 / 模型名 / 密钥 / 开关）
```
