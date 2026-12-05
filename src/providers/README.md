# src/providers —— 生图渠道适配层（T3）

本轮（T1）只有目录占位：渠道 CRUD、能力声明（`text2img / multiRef / refMax / mask / sizeStyle / maxCount`）、
协议族适配（OpenAI Images、Seedream、nanobanana）、mock provider 与错误分类都在 T3 落地。

约定（T3 用，先写死在这里免得每张卡各说一套）：

- 一个渠道 = endpoint + 密钥（只存本机）+ 模型目录；
- 适配器只做「配方 → 该渠道请求 → 统一 `{ files[], error? }`」，不碰业务规则；
- 错误分类固定为 `auth / quota / unsupported / policy / timeout / upstream`，
  `timeout` 与 `upstream` 自动重试 1 次，其余不重试；
- 降级必须明说（例如 `refMax=1` 时提示「这个渠道一次只吃一张参考图」），不许静默糊过去。
