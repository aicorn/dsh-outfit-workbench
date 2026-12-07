# src/providers —— 生图渠道适配层（T3）

一个渠道 = endpoint + 密钥（只存本机）+ 模型目录；上层只管「配方 → 图」，不关心是哪家协议。

| 文件 | 干什么 |
|---|---|
| `index.js` | 适配器注册表 + 一次调用的完整流程（预检 → 组请求 → 发 → 解析 → 攒 notes） |
| `http-client.js` | 拼 URL（不拼出 `/v1/v1`）、组 multipart、超时与网络错误 → 统一分类、从各家回包里挖图 |
| `mock.js` | 不联网、可注入六类失败；每张输出字节都不同（验收「并发不覆盖」靠它） |
| `openai-images.js` | `/images/edits` 多图 + mask（multipart）；无参考图走 `/images/generations` |
| `seedream.js` | 统一 `/images/generations`，参考图放 JSON `image` 数组，尺寸按像素 |
| `nanobanana.js` | 尺寸走 `aspect_ratio` + `image_size` 额外字段 |
| `queue.js` | 并发 1–2、每个任务独立目录、`timeout`/`upstream` 各重试 1 次 |

固定约定（改之前先看 `docs/CHANNELS.md`）：

- 适配器只做「请求 → 统一 `{ files[], notes[], preview }`」，不碰业务规则、不落盘；
- 错误分类只有六种（`auth / quota / unsupported / policy / timeout / upstream`），
  分类函数在 `src/domain/generation.js`，三个族共用一份，不许各写一套；
- 降级必须明说（`refMax=1`、无 mask、仅文生图），一律进结果的 `notes`，不许静默糊过去；
- 不发请求就能判掉的错误（参考图超上限、仅文生图给参考图）在 `preflight` 里判，别浪费额度。
