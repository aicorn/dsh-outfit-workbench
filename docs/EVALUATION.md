# 分阶段评分 · 定向返工 · 盲评复盘（操作说明）

> 配套：[`docs/PIPELINE.md`](PIPELINE.md)（流水线）、[`docs/RUNS.md`](RUNS.md)（生成记录）、
> 任务 SPEC：`docs/tasks/78b01289-dbcc-49dd-aed2-175a7a67795e/SPEC.md`
>
> 一句话：**每次人工评分都是下一轮优化的数据**——但它必须真实（盲评）、可定位（阶段 + 尝试 + 候选）、
> 可复现（流程版本 + 素材批次快照）。

## 1. 是什么

| 能力 | 一句话 |
|---|---|
| 阶段评分 | P1 / P2 每件 / P3 每张候选各打 1–5 分 + 依据；Agent 另外给「缺陷类型 / 首次出现阶段 / 返工建议」 |
| 盲评 | 人工提交自己的评分**之前**，所有出口都拿不到 agent 的分数 / 依据 / 定位；提交后只揭晓那一张候选 |
| 两级揭晓 | 阶段评分按候选揭晓；**全流程诊断**要等它覆盖的每段、每个候选都完成人工首评 + 裁决才揭晓 |
| 人工评估模式 | 默认「人工确认后才返工」：P4 判 fail 只标「待裁决」，不自动再花钱 |
| 定向返工 | 从「缺陷首次出现的阶段」返工：复用前序产物、重算当前及后续、保留全部历史与前后对照 |
| 流程版本 | 不可变快照（模型 / 参数 / 四段提示词正文 / 换装顺序 / 评审规则 / 返工策略）；可原样重跑、对比、恢复默认 |
| 素材批次 | 素材 id + 文件名 + sha256 + 标签 + 属性；**换素材只换批次，不出新流程版本** |
| 对照实验 | 同批次一对一配对，**只允许一个主变化项**；预算按实际请求数预扣（生图与评审分账） |
| 九项指标 | 各阶段人工均分 / 人机一致率 / 定位一致率 / 整套可用率 / 候选可用率 / 返工改善率 / 返工挽回率 / 单套可用成本 / 版本盲评胜率 |

## 2. 五分钟上手

### 2.1 一条命令看完整条链路（零成本）

```bash
node scripts/demo-evaluate.mjs
```

它用 mock 出图 + 假评审模型，复现固定样例「外套起初正确、加上装后消失」：

1. 定位到 **P2 · 上装 · 第 1 次**（外套那一段产物里还在，加上装之后没了）；
2. 人工 2/5 + 判「需返工」；返工后第 2 次 4/5；
3. 九项指标算出来（含整套 / 候选两个可用率口径）；
4. 同批次 A/B 各 3 对（探索）→ 追加到 8 对（样本充分，仍标「不构成统计显著」）；
5. 人点「采用新版」→ 默认流程版本变新版，写审计；
6. 旧版本 + 原批次**原样重跑**成功（P2 提示词来自快照）。

### 2.2 面板里怎么做

**任务中心 → 打开一条记录 → 展开某一段**：

- 每张候选一行：`选择评分` + `评分依据` → **保存人工评分**；
- 想先让 Agent 评：点 **请 Agent 评图**（只回「评分已完成」，不显示分数）；
- 保存后（或揭晓后）会看到：Agent 分/依据、人工**首评**（已锁定）、当前判定、`分差`、评分一致 / 定位一致；
- 选 `缺陷类型` + `首次出现在 P1/P2/P3` → **可用** / **这需返工**；
- 判「需返工」后出现 **从这里返工**：只重算这一段及之后，前面复用；P1 被否决时**不复用底图**（`cacheHit=false`）。

**全流程诊断**（记录详情里的按钮 / `outfit_diagnose_run`）：

- 还没裁决完 → 只告诉你「还差哪几段」；
- 全部首评 + 裁决完 → 露出缺陷 / 首次出现 / 证据 / 可能原因 / 返工建议；判不准会写「无法确定」。

**复盘页签**（顶部第三个页签）：

- 本周九项指标 + 高频问题；
- **让 Agent 提优化方案** → 草稿（问题 / 假设 / 唯一主变化项 / 目标指标 / 配对套数 / 预算）；
- **对照实验**：选批次 + A 版 + B 版 + 假设 + 配对套数 → 建实验 → 逐对「左更好 / 右更好 / 差不多」→ 揭盲 → 填理由后「采用新版 / 拒绝」；
- **流程版本**：展开看快照（模型 / 参数 / 顺序 / 各段提示词版本与 hash / 评审规则 / 返工策略）、恢复为默认、用此版本 + 当前批次重跑。

## 3. 规则（容易踩的点）

1. **盲评是接口层的**：详情、列表摘要、agent 工具、周报、导出、实验对比全部走同一个 `redactForBlind()`；前端隐藏不算数。
2. **首评锁定**：同一候选的第一条人工分标 `firstHuman`，改分只追加；一致率 / 可用率只认首评（避免「看完 agent 再改分」污染统计）。
3. **揭晓粒度**：评分按候选（`段id#序号`）；段级摘要等段内全部候选揭晓；诊断等覆盖段全部「首评 + 裁决」。
4. **P2 固定单张**：多候选只发生在 P3；P3 按需补调，成本按实际请求数与补调次数算。
5. **预算发出前预扣**：队列每发一次 HTTP 请求（含自动重试）先扣一次；用完的请求**根本发不出去**；生图池与评审池分开，评审超了不影响出图。
6. **「可用」只有一个定义**：分 ≥4 **且** 人工判可用。所以「2→3 分」算改善但不算挽回。
7. **流程版本只看流程**：换模型 / 改模板 / 调顺序 / 改参数 / 改评审规则 / 改返工策略 → 新版本；换素材 → 只出新批次。
8. **实验只改一处**：两个版本差不止一项会被拒绝，并列出全部差异项。
9. **样本门槛**：每版 ≥8 套已人工评估且有效配对 ≥8 才算「样本充分」；达到也只说「样本充分（不构成统计显著）」，不写「显著」。
10. **左右顺序猜不出来**：每对的「左 / 右」由**服务端随机种子**生成一次并落盘（`experiment.order`），公开接口只回不透明标签；响应里没有 seed / order / runId。
11. **实验预算可以补额**：追加配对时可以同时调高实验预算池（只能调高、不能低于已用）；不补额就加不动——新 run 的第一笔请求会在发出前被拦，如实标 `budget_exhausted`。
10. **人才能拍板**：采纳 / 拒绝、恢复默认版本、人工评分与裁决都只有面板入口，agent 没有这些工具。

## 4. 数据长什么样

```jsonc
// data/index.json（新增集合）
{
  "stageRuns": {
    "stage-…": {
      "ratings": [
        { "source": "human", "score": 2, "note": "外套没了", "artifactId": "stage-…#1", "attemptNo": 1,
          "finding": { "defectType": "garment_gone", "defectStage": "P2", "evidence": "…", "reworkSuggestion": "…", "confidence": "certain" },
          "firstHuman": true, "at": "2026-12-12T…" },
        { "source": "agent", "score": 4, "model": "vision-x", "artifactId": "stage-…#1", "firstHuman": false }
      ],
      "decisions": [{ "artifactId": "stage-…#1", "verdict": "rework", "finding": { "…": "…" }, "at": "…" }],
      "outputs": ["runs/run-…/p3-1-1.png"],
      "attempts": [{ "prompt": "…最终渲染提示词…", "request": { "model": "…", "size": "3:4", "n": 1, "refs": [], "extra": null } }]
    }
  },
  "flowVersions": { "flow-1": { "fingerprint": "…", "snapshot": { "model": {}, "params": {}, "prompts": {}, "garmentOrder": [], "review": {}, "rework": {} }, "frozen": true, "isDefault": true } },
  "batches": { "batch-…": { "fingerprint": "…", "assets": [{ "slot": "product.top", "assetId": "…", "fileName": "…", "sha256": "…", "tags": [], "attrs": {} }] } },
  "experiments": { "exp-…": { "batchId": "batch-…", "versionA": "flow-1", "versionB": "flow-2", "primaryChange": "prompts.P2", "pairs": [], "votes": [], "decision": null } },
  "audit": [{ "kind": "flow-version-restore", "from": "flow-1", "to": "flow-2", "at": "…" }]
}
```

老记录缺这些字段 → 照常打开，标「历史数据，无快照」，可以补评但不能原样重跑。

## 5. 接口速查

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/api/outfit/run-action` | `rate-stage`（人工）/ `review-stage`（agent，只回「已完成」）/ `verdict-stage` / `rework-from` / `diagnose` / 原有 start·cancel·rerun·archive |
| GET | `/api/outfit/evaluate?view=weekly&since=` | 周报（九项指标 + 高频问题） |
| GET | `/api/outfit/evaluate?view=library` | 流程版本 / 批次 / 实验 / 审计 |
| POST | `/api/outfit/evaluate` | `experiment.create` / `experiment.append`（可带 `budgetRequests` 补额）/ `experiment.vote` / `experiment.reveal` / `experiment.decide` / `flow.restore` / `flow.rerun` / `propose` |
| GET | `/api/outfit/blind-file?token=` | 盲评看图（令牌反查，响应不带文件名与 runId） |
| GET/POST | `/api/outfit/evaluate-config` | 返工方式（manual / auto）+ 评审请求预算 |

## 6. 已知限制

- 这一版**不做**自动采用（采纳必须人点）、不做统计显著性检验（只给样本量与「待验证」标记）、不做 P2 多候选。
- Agent 优化方案是**草稿**：仍需人选版本对、人建实验、人裁决。
- 成本按「实际请求次数 × 单价」估算；单价没配时只显示次数，不瞎算金额。
- 盲评令牌只认当前库里的实验；删掉实验后旧令牌失效。
