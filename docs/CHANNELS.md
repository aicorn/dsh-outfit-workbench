# 渠道与生图适配层（T3）

这一页回答三个问题：**渠道怎么配**、**各家协议怎么被翻译**、**出错时到底是谁的问题**。
面板上的「渠道」页签是同一套东西的界面，文档与代码不另说一套。

---

## 1. 渠道是什么

一个渠道 = **一个 endpoint + 一个密钥 + 一份模型目录**：

```text
渠道「字节 · 火山方舟」
  endpoint  https://ark.cn-beijing.volces.com/api/v3
  api key   sk-****9f3c        ← 只存本机，界面只显示这一串
  models
    doubao-seedream-5-0-pro   协议族 Seedream    参考图 ≤4 · 无 mask · 尺寸按像素
    doubao-seedream-5-0-flash 协议族 Seedream    参考图 ≤4 · 无 mask · 尺寸按像素
渠道「OpenAI 代理」
  endpoint  https://api.openai.com/v1
  models
    gpt-image-2.6             协议族 OpenAI Images  参考图 ≤5 · 有 mask · 尺寸按档位
```

要点：

- **一个平台挂多个模型**：同一 endpoint 下的模型能力可以逐个改（上限、mask、尺寸风格）。
- **密钥只在渠道这一层**：换模型不用重填 key。
- 内置一个 `内置 mock` 渠道：不联网、不花钱、不能删，用来跑通流程和做验收（并发、报错注入都靠它）。

## 2. 密钥存在哪

- 文件：`<数据目录>/channels.json`（默认 `~/.dsh/outfit-studio/data/channels.json`），首次写入会 `chmod 0600`。
- 接口永远只回**脱敏值**：`sk-****9f3c`（头 3 位 + 末 4 位，短的整段打码）。
- 改渠道时**不传 key 就保持原值**（面板显示的是脱敏值，回传它不会把密钥清空）。
- 不加密、不同步、不出这台机器：本机的明文文件 + 文件权限 + 界面脱敏。要更强就等后续卡（不在这张卡的范围内）。

> 为什么单独一个文件而不是塞进 `index.json`：索引是素材 / 标签 / 生成记录的库，导出、备份、测试夹具都不该带上密钥。

## 3. 三种协议族（请求长什么样）

| 族 | 什么时候用 | 图生图怎么发 | 尺寸怎么发 |
|---|---|---|---|
| `openai-images` | `gpt-image-*` 这类官方接口 | `POST /images/edits`，multipart：`image[]` 多份 + `mask`（可选） | `size: "1024x1024"` 三档 |
| `seedream` | 火山方舟 `doubao-seedream-*` | `POST /images/generations`，JSON：`image: [dataURL, …]` | `size: "1440x1920"` 或 `2K` |
| `nanobanana` | `gemini-*-image` 这类走兼容外壳的 | `POST /images/generations`，JSON：`image: [dataURL, …]` | `aspect_ratio: "3:4"` + `image_size: "1K"` |
| `openai-compatible` | 其它家兜底 | 同 `openai-images` | 同 `openai-images` |

没有参考图时三个族都走 `POST /images/generations`（纯文生图）。
返回一律按 `data[].b64_json` / `data[].url` / `images[]` / `output[]` 解析，取回来的字节先按文件头认图，认不出就当 `upstream` 错。

## 4. 能力声明与降级（不许静默）

每个模型都带一份能力：`{ text2img, multiRef, refMax, mask, sizeStyle, maxCount }`。
协议族给默认值，可以逐模型覆盖。上层（面板 / 将来的流水线）只按这份声明决定怎么用：

| 情况 | 行为 | 用户看到什么 |
|---|---|---|
| 参考图 > `refMax` | **发请求之前**就拒（`unsupported`） | 「这个模型一次最多 5 张参考图，你给了 6 张」+ 建议 |
| `refMax = 0`（仅文生图）却给了参考图 | 拒（`unsupported`） | 「只能文生图，不吃参考图」 |
| `multiRef = false` 却给了 2 张以上 | 拒（`unsupported`） | 「不支持多图参考，一次只能吃 1 张」 |
| `mask = false` 却给了蒙版 | **不报错**，丢掉蒙版并在结果 `notes` 里写明 | 「不支持 mask：已丢掉蒙版，按整图重绘」 |
| 一次要的张数 > `maxCount` | 提交时就拒（`invalid-generation`） | 「一次最多出 N 张」 |

## 5. 错误分类与重试

| 分类 | 触发 | 自动重试 | 面板给的建议 |
|---|---|---|---|
| `auth` | 401 / 403（正文不含审核词）、渠道没配密钥 | ❌ | 核对 api key 与 endpoint 是否配套 |
| `quota` | 402；429 且正文含 `insufficient_quota` / `billing` / `balance` / 额度 | ❌ | 充值 / 换 key / 换渠道（重试也没用） |
| `unsupported` | 400/422 且正文含 `unsupported` / `maximum` / `too many` / `mask` / 参考图 等 | ❌ | 减参考图、去 mask、换支持多图的模型 |
| `policy` | 400/403 且正文含 `safety` / `moderation` / `policy` / 审核 | ❌ | 换提示词或换参考图 |
| `timeout` | 请求超时（默认 120 秒，`OUTFIT_GEN_TIMEOUT_MS` 可改） | ✅ 1 次 | 稍后重试 / 减张数 / 换更快渠道 |
| `upstream` | 5xx、连不上、DNS 失败、纯限流 429 | ✅ 1 次 | 过几分钟再试；持续就换渠道 |

每次尝试都记在 `job.attempts[]`；`quota` 这类**永远只有 1 条尝试记录**——这是验收要看的证据。

## 6. 本机接口

| 方法 | 路径 | 干什么 |
|---|---|---|
| GET·POST | `/api/outfit/channels` | 渠道列表（脱敏）/ 新建 |
| GET·PATCH·DELETE | `/api/outfit/channel?id=` | 单个渠道：查 / 改（key 可省）/ 删 |
| POST | `/api/outfit/channel-test?id=` | 连通性测试（真渠道打 `/models`，不花生图额度） |
| POST | `/api/outfit/generate` | 提交一次出图 → 202 + 任务记录 |
| GET | `/api/outfit/generate?id=` | 查任务：状态 / 尝试记录 / 产出图 URL |
| GET | `/api/outfit/generations?limit=` | 最近任务列表 + 队列数字 |
| GET | `/api/outfit/generation-file?id=&file=` | 读产出图（同源 URL，面板 `<img>` 直接用） |

出图请求体：

```json
{
  "channelId": "channel-…",
  "modelId": "doubao-seedream-5-0-pro",
  "prompt": "把商品图穿到模特身上，保持脸与姿势不变",
  "refs": [{ "assetId": "asset-…" }, { "path": "D:/refs/body.png" }, { "dataUrl": "data:image/png;base64,…" }],
  "size": "1440x1920",
  "count": 1,
  "simulate": "quota",
  "latencyMs": 0
}
```

- `refs` 三种来源都行：图库素材 id / 本机绝对路径 / data URL。
- `simulate` / `latencyMs` **只对 mock 渠道有效**（验收要能复现六类错误）。
- 提交时就会做能力预检：被拦下的请求不写任务记录、不发网络请求。

产出落盘：`<数据目录>/generations/<jobId>/job.json` + `out-1.png`、`out-2.png`…
每个任务一个目录、文件名带序号，所以并发也不会互相覆盖。插件重启时还在跑的任务会被标成 `interrupted`（不会假装成功）。

## 7. 本机实测渠道能力表

> 这张表是本卡验收的一部分：**只记录真跑过的结论**，没跑过的写「未实测」，不要猜。
> 环境：本机 Windows / 2026-12-06 首测（约 9 次真实调用）；2026-12-08 T6 样例集再测（44 次真实调用，见 [`SAMPLES.md`](SAMPLES.md)）。

| 渠道 | 模型 | 协议族 | 文生图 | 多图参考 | 参考图上限 | mask | 尺寸风格 | 单次张数 | 结论 / 备注 |
|---|---|---|---|---|---|---|---|---|---|
| 内置 mock | mock-ok | mock | ✅ | ✅ | 5 | ✅ | 档位 | 4 | 不联网、不花钱；并发 2 × 10 次不覆盖已验证 |
| 内置 mock | mock-ref1 | mock | ✅ | ❌ | 1 | ❌ | 档位 | 1 | 用于验证「单图模型给 2 张 → unsupported」；T6 第 7 组实测：P1 给 2 张参考图 → `unsupported`，不重试、不降级 |
| 内置 mock | mock-text-only | mock | ✅ | ❌ | 0 | ❌ | 档位 | 1 | 用于验证「仅文生图给参考图 → unsupported」 |
| 火山 方舟 | doubao-seedream-5-0-pro-260628 | seedream | ✅ 实测 43s / 25s / 15s | ✅ 实测（2 张一起给，28s 出图） | 声明 4；实测 2 张通过，**3–4 张未测** | ❌ 不支持 | 像素 | 声明 4；实测 1 | 见下方四条坑 |
| 火山 方舟 | **doubao-seedream-5-0-flash-260915** | seedream | ✅ **T6 实测 35 次**：单次 P2 换装 9–12s、P3 换背景 10–11s、P1 底图 12s | ✅ 实测（P1 给 2 张 = 脸 + 姿势；P2 给 2 张 = 上一段产物 + 商品图，全部 200） | 声明 4；实测 2 张通过 | 未测 | 像素 | 未测（每组固定 1 张） | 10 组样例集全程用它：稳定出图、不报错、不超时；质量结论见 [`SAMPLES.md`](SAMPLES.md) §4 |
| 火山 方舟 | doubao-seedream-5-5-261028 | seedream | ✅ 实测（单图参考 200） | 未测（>1 张） | 声明 4 | 未测 | 像素 | 未测 | 与 5.0-pro 同端点同参数形态 |
| 火山 方舟 | doubao-seedream-4-0 / 4-5 | seedream | 未测 | 未测 | — | — | — | — | 本账号 `InvalidEndpointOrModel.NotFound`（没开通 / 没权限） |
| DeepSeek | deepseek-flash（评审用） | OpenAI chat | — | 🟡 **能看图但品类会串** | — | — | — | — | T6 实测：能描述画面细节（组 6 说出「粉色连帽衫、抽绳」），但组 8 只有上装却返回 `outer 0.95` → `garment_fidelity` 分数只能当参考 |

### 这个渠道踩到的四个坑（都已写进适配器或文档）

1. **`sequential_image_generation` 不能用**：带上就 400 `InvalidParameter ... is not supported by the current model`。适配器默认**不发**这个字段，一次出几张只靠 `n`。
2. **某些 JPEG 编码变体会被拒**：同一张 1080×1920 图，Seedream 自己产出的 JPEG 报 `the image format is not supported by the API`，转成 PNG 就过（1.6MB PNG 也照样过，所以不是体积问题）。适配器把这条 400 翻成「转成 PNG 再试」的人话。
3. **参考图既收公网 URL，也收 base64 data URL**（两种都实测 200）。所以「本机图片直接发给方舟」这条路是通的，不需要先传到某个图床。
4. **输出格式是 JPEG**（Seedream 回 `b64_json`，解出来是 JPEG），落盘文件名因此是 `out-1.jpg`，预览按文件头识别，不受扩展名影响。

### 还没实测的

- 3–4 张参考图同时给（声明上限 4，T6 里最多给到 2 张，全部通过）。
- mask 相关（Seedream 族本身没有 mask 参数，面板上给这类模型开 mask 只会被丢掉并在 `notes` 里写明）。
- OpenAI Images（`/images/edits` 多图 + mask）与 nanobanana（`aspect_ratio`/`image_size`）两条路**一次真实调用都没跑过**：本机只配了火山渠道。它们的请求形态有单测锁着，但上游是否照单全收要等有对应渠道时再补。
- 真实 `refMax=1` 渠道（例如只有单图编辑能力的平台）：T6 第 7 组只用 `mock-ref1` 验证了降级链路，真渠道未接入。


## 8. 不经过面板怎么跑一次真实调用

> 面板里点「试出图」是给日常用的。没有浏览器时，走本机接口就行——**密钥不要贴在聊天里**，
> 把它写进一个只有你看得到的临时文件，脚本读文件、从不上屏、也不写进任何日志。

```powershell
# key 只在一个本机文件里（示例路径，自己换；用完删掉）
Set-Content -Path "$env:USERPROFILE\.dsh\outfit-key.txt" -Value "sk-你的真实key" -NoNewline
```

然后由 agent 用一次性脚本（放在任务临时目录，不落仓库）做三件事：

1. `POST /api/outfit/channels` 建渠道（key 从那个文件读）；
2. `POST /api/outfit/channel-test?id=` 测连通性；
3. `POST /api/outfit/generate` 提交出图 → `GET /api/outfit/generate?id=` 看状态与产出图。

等价的最小 Node 片段（在插件仓库根目录跑，`OUTFIT_DATA_DIR` 指到你的数据目录）：

```js
import { openChannels } from './src/store/channels.js'
import { GenerationQueue } from './src/providers/queue.js'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const dataDir = join(homedir(), '.dsh', 'outfit-studio', 'data')
const channels = await openChannels({ dir: dataDir })
const key = (await readFile(join(homedir(), '.dsh', 'outfit-key.txt'), 'utf8')).trim()
const created = await channels.addChannel(
  { name: '我的平台', endpoint: 'https://api.xxx.com/v1', key, models: [{ id: 'gpt-image-2.6', family: 'openai-images' }] },
  { id: `channel-${Date.now()}` },
)

const queue = new GenerationQueue({ store: channels })
const channel = channels.getChannel(created.id)
const model = channel.models[0]
const refs = [{ bytes: await readFile('D:/refs/body.png'), mime: 'image/png' }]
const job = await queue.submit({ channel, model, prompt: '把商品图穿到模特身上', refs, count: 1 })
console.log(await queue.whenSettled(job.id)) // status / files / attempts / error
```

真跑完把结论回填到上面第 7 节的表里。

## 9. 常见问题

**「测试连通性」说 `/models` 404，但出图能成？**
有些代理不实现 `/models`。连通性测试只探这个接口，404 不代表不能出图——直接试出图更准。

**为什么 mock 出的图是 32×32 的小方块？**
mock 不联网，只负责证明「流程、并发、落盘、报错」都对；真图请配真渠道。

**为什么 6 张参考图被拒，而不是自动只用前 5 张？**
偷偷丢图会让结果对不上你的意图（你以为给了 6 张）。宁可报错说清楚，也不静默降级（架构 §7.3）。

**额度和限流怎么区分？**
429 且正文出现 `insufficient_quota` / `billing` / `balance` / 额度 → `quota`（不重试）；只是 `rate limit` → `upstream`（重试 1 次是合理的）。
