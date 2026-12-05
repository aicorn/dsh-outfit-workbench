# prompts/ —— 提示词模板（T4 填内容）

提示词与策略外置，改风格不改代码。T4 会在这里放 `p1-base.md`、`p2-garment.md`、`p3-scene.md`、`p4-review.md`，
每个模板带版本号（`promptVersion`）；**模板版本变了，模特底图缓存就失效**（架构 §5.4、流水线 §3）。

T1 只建目录并把 `prompts/` 打进安装包，保证 T4 加模板时不用改打包配置。
