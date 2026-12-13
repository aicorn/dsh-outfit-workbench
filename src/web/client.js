/**
 * 穿搭图工作室 · 客户端半（浏览器侧）。
 *
 * T2 把 T1 的占位面板换成真图库：
 * - 导入（点选 / 拖拽 / 拖到某个分区）→ 浏览器 canvas 生成 preview(≤1024) / thumb(256)，
 *   原图字节原样上传（宿主按文件头校验后原子落盘）；
 * - 8 个分区按槽位归位，空分区保留占位；
 * - 打标（受控维度 + 自由标签，单个与批量）、按标签组合 + 槽位 + 文件名筛选；
 * - 标签管理：改名 / 合并 / 删除（显示使用数）；
 * - 批量：移动槽位 / 批量打标 / 删除（二次确认）；有历史引用的图走归档。
 *
 * 为什么图像处理在这里：仓库零运行时依赖（架构 §3.3），Node 端没有解码器。
 * 纯算法（fitWithin / toQuery / dominantColorFromRgba / buildUploadPayload）导出在
 * `__internals` 上，Node 侧单测直接引用同一份实现，避免两边漂移。
 */
window.__ModuleLoader__.load({
  id: 'dsh-outfit-studio',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useCallback } = React

    /**
     * 面板 key：`workbench.scene-home.<预设 id>`（架构 §13.6 的硬约定）。
     * 预设 id 在 cordis.patch.yml 里是 `outfit`；两处必须一致，否则点场景落回普通聊天窗口。
     */
    const PANEL_KEY = 'workbench.scene-home.outfit'

    /** 宿主接口（与 src/routes/*.js 的常量一一对应）。 */
    const API = {
      gallery: '/api/outfit/gallery',
      assets: '/api/outfit/assets',
      asset: '/api/outfit/asset',
      assetFile: '/api/outfit/asset-file',
      batch: '/api/outfit/assets/batch',
      tags: '/api/outfit/tags',
      tag: '/api/outfit/tag',
      tagMerge: '/api/outfit/tag-merge',
      channels: '/api/outfit/channels',
      channel: '/api/outfit/channel',
      channelTest: '/api/outfit/channel-test',
      generate: '/api/outfit/generate',
      generations: '/api/outfit/generations',
      generationFile: '/api/outfit/generation-file',
      runs: '/api/outfit/runs',
      run: '/api/outfit/run',
      runAction: '/api/outfit/run-action',
      runFile: '/api/outfit/run-file',
      reviewModel: '/api/outfit/review-model',
      reviewModelTest: '/api/outfit/review-model-test',
      evaluateConfig: '/api/outfit/evaluate-config',
      evaluate: '/api/outfit/evaluate',
      blindFile: '/api/outfit/blind-file',
    }

    /** 筛选条件存这里（面板关掉再打开，条件还在）。 */
    const FILTER_KEY = 'outfit.gallery.filters'

    /** 受控维度的人话名（与 src/domain/tag.js 一致）。 */
    const DIMENSION_LABELS = {
      season: '季节',
      style: '风格',
      occasion: '场合',
      gender: '性别',
      color: '颜色',
      material: '材质',
      brand: '品牌',
      free: '自由',
    }
    const DIMENSION_ORDER = ['season', 'style', 'occasion', 'gender', 'color', 'material', 'brand', 'free']

    /** 兜底策略：宿主没回来之前也能用（值必须与 src/domain/image.js 的 IMAGE_POLICY 一致）。 */
    const FALLBACK_POLICY = { previewMaxEdge: 1024, thumbMaxEdge: 256, maxUploadBytes: 24 * 1024 * 1024 }

    // ─── 纯函数（Node 单测直接引用） ───────────────────────────────────────

    /**
     * 长边缩到 maxEdge 以内，保持宽高比。
     * @param {number} width
     * @param {number} height
     * @param {number} maxEdge
     * @returns {{ width: number, height: number }}
     */
    function fitWithin(width, height, maxEdge) {
      if (!(width > 0) || !(height > 0) || !(maxEdge > 0)) {
        throw new Error(`尺寸必须是正数：${width}×${height} / ${maxEdge}`)
      }
      const longEdge = Math.max(width, height)
      if (longEdge <= maxEdge) return { width: Math.round(width), height: Math.round(height) }
      const scale = maxEdge / longEdge
      return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
    }

    /**
     * 筛选条件 → 查询串（标签多值、槽位多值、文件名、是否含归档）。
     * @param {{ slots?: string[], tags?: string[], q?: string, includeArchived?: boolean }} filters
     * @returns {string} 以 `?` 开头；没有条件时返回空串
     */
    function toQuery(filters) {
      const params = new URLSearchParams()
      for (const slot of filters.slots ?? []) params.append('slot', slot)
      for (const tag of filters.tags ?? []) params.append('tag', tag)
      if ((filters.q ?? '').trim() !== '') params.set('q', filters.q.trim())
      if (filters.includeArchived === true) params.set('includeArchived', '1')
      const text = params.toString()
      return text === '' ? '' : `?${text}`
    }

    /**
     * 从 RGBA 像素里取平均色（跳过全透明像素），给卡片做占位底色。
     * @param {ArrayLike<number>} rgba
     * @param {string} [fallbackHex]
     * @returns {string} `#rrggbb`
     */
    function dominantColorFromRgba(rgba, fallbackHex = '#8a8a8e') {
      let r = 0
      let g = 0
      let b = 0
      let count = 0
      for (let i = 0; i + 3 < rgba.length; i += 4) {
        if (rgba[i + 3] < 16) continue
        r += rgba[i]
        g += rgba[i + 1]
        b += rgba[i + 2]
        count += 1
      }
      if (count === 0) return fallbackHex
      const hex = (value) => Math.round(value / count).toString(16).padStart(2, '0')
      return `#${hex(r)}${hex(g)}${hex(b)}`
    }

    /**
     * 组一次上传请求体（纯函数：方便单测确认字段齐全）。
     * @param {{ fileName: string, slot: string, original: string, preview: string, thumb: string, width: number, height: number, dominantColor?: string, tags?: string[] }} input
     * @returns {Record<string, unknown>}
     */
    function buildUploadPayload(input) {
      if (typeof input?.original !== 'string' || !input.original.startsWith('data:')) {
        throw new Error('缺少 original（原图 data URL）')
      }
      if (typeof input?.slot !== 'string' || input.slot === '') throw new Error('缺少 slot')
      return {
        fileName: typeof input.fileName === 'string' && input.fileName !== '' ? input.fileName : '未命名图片',
        slot: input.slot,
        original: input.original,
        preview: input.preview,
        thumb: input.thumb,
        width: input.width,
        height: input.height,
        dominantColor: input.dominantColor ?? null,
        tags: input.tags ?? [],
      }
    }

    // ─── 浏览器图片处理 ───────────────────────────────────────────────────

    /**
     * 读文件 → 可绘制的位图（先走 createImageBitmap，老浏览器退回 <img>）。
     * @param {File} file
     * @returns {Promise<{ source: any, width: number, height: number, close: () => void }>}
     */
    async function decodeFile(file) {
      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(file)
        return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close?.() }
      }
      const url = URL.createObjectURL(file)
      try {
        const image = await new Promise((resolve, reject) => {
          const node = new Image()
          node.onload = () => resolve(node)
          node.onerror = () => reject(new Error('这张图打不开'))
          node.src = url
        })
        return { source: image, width: image.naturalWidth, height: image.naturalHeight, close: () => URL.revokeObjectURL(url) }
      } catch (error) {
        URL.revokeObjectURL(url)
        throw error
      }
    }

    /**
     * 把位图缩到「长边 ≤ maxEdge」并编码成 data URL。
     * @param {any} source
     * @param {number} sourceWidth
     * @param {number} sourceHeight
     * @param {number} maxEdge
     * @returns {string}
     */
    function renderDataUrl(source, sourceWidth, sourceHeight, maxEdge) {
      const size = fitWithin(sourceWidth, sourceHeight, maxEdge)
      const canvas = document.createElement('canvas')
      canvas.width = size.width
      canvas.height = size.height
      const context = canvas.getContext('2d')
      context.imageSmoothingQuality = 'high'
      context.drawImage(source, 0, 0, size.width, size.height)
      return canvas.toDataURL('image/webp', 0.9)
    }

    /**
     * 取平均色（画到 24×24 的小画布上再算，避免几百万像素全读）。
     * @param {any} source
     * @param {number} width
     * @param {number} height
     * @returns {string}
     */
    function sampleDominantColor(source, width, height) {
      const canvas = document.createElement('canvas')
      canvas.width = 24
      canvas.height = 24
      const context = canvas.getContext('2d', { willReadFrequently: true })
      context.drawImage(source, 0, 0, 24, 24)
      const { data } = context.getImageData(0, 0, 24, 24)
      return dominantColorFromRgba(data)
    }

    /**
     * 文件 → 原图 data URL（原样，不重编码）。
     * @param {File} file
     * @returns {Promise<string>}
     */
    function fileToDataUrl(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(new Error(`读不了这个文件：${file.name}`))
        reader.readAsDataURL(file)
      })
    }

    /**
     * 一个文件 → 一次入库需要的全部字段（含三档图与尺寸）。
     * @param {File} file
     * @param {string} slot
     * @param {{ previewMaxEdge: number, thumbMaxEdge: number }} policy
     */
    async function prepareUploadPayload(file, slot, policy) {
      if (file.size === 0) throw new Error(`${file.name} 是空文件（0 字节）`)
      const limit = policy?.maxUploadBytes ?? FALLBACK_POLICY.maxUploadBytes
      if (file.size > limit) throw new Error(`${file.name} 超过 ${Math.round(limit / (1024 * 1024))} MB，先压一下再导`)
      const decoded = await decodeFile(file)
      try {
        const original = await fileToDataUrl(file)
        const preview = renderDataUrl(decoded.source, decoded.width, decoded.height, policy.previewMaxEdge)
        const thumb = renderDataUrl(decoded.source, decoded.width, decoded.height, policy.thumbMaxEdge)
        const dominantColor = sampleDominantColor(decoded.source, decoded.width, decoded.height)
        return buildUploadPayload({
          fileName: file.name,
          slot,
          original,
          preview,
          thumb,
          width: decoded.width,
          height: decoded.height,
          dominantColor,
        })
      } finally {
        decoded.close()
      }
    }

    // ─── 宿主接口调用 ─────────────────────────────────────────────────────

    /**
     * @param {string} url
     * @param {RequestInit} [options]
     * @returns {Promise<any>}
     */
    async function requestJson(url, options) {
      const response = await fetch(url, options)
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok) {
        const message = payload?.message ?? `请求失败（HTTP ${response.status}）`
        throw new Error(message)
      }
      return payload
    }

    const postJson = (url, body) =>
      requestJson(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const patchJson = (url, body) =>
      requestJson(url, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const deleteJson = (url) => requestJson(url, { method: 'DELETE' })

    // ─── 样式 ─────────────────────────────────────────────────────────────

    /**
     * 设计语言沿用 DSH 的 alias tokens（与团团TV / 宿主其它面板同一套，换主题自动跟着变）：
     * 页面用 bg-base，卡片用 bg-layer-1 + border-l1，输入框 bg-layer-1 + radius-sm，
     * 主按钮用「反色填充」（label-primary 底 + bg-base 字），状态色走 state-*。
     */
    const colors = {
      border: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      layer: 'var(--dsw-alias-bg-layer-1)',
      layer2: 'var(--dsw-alias-bg-layer-2)',
      base: 'var(--dsw-alias-bg-base)',
      primary: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      tertiary: 'var(--dsw-alias-label-tertiary)',
      dimmed: 'var(--dsw-alias-label-dimmed)',
      accent: 'var(--dsw-alias-brand-primary, #3b6ea5)',
      success: 'var(--dsw-alias-state-success-primary, #4caf7d)',
      error: 'var(--dsw-alias-state-error-primary, #e5625e)',
      warn: 'var(--dsw-alias-state-warn-primary, #e0a342)',
      hover: 'var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.05))',
      radiusSm: 'var(--dsw-radius-sm, 6px)',
      radiusMd: 'var(--dsw-radius-md, 10px)',
      radiusLg: 'var(--dsw-radius-lg, 14px)',
      shadow1: 'var(--dsw-shadow-lv1, 0 1px 2px rgba(0,0,0,.24))',
      shadow3: 'var(--dsw-shadow-lv3, 0 16px 44px rgba(0,0,0,.42))',
    }

    const styles = {
      page: {
        display: 'flex',
        flexDirection: 'column',
        flex: '1 1 auto',
        // 面板撑满（架构 §13.6）：宿主给的是窄边时，这里必须自己撑开。
        width: '100%',
        alignSelf: 'stretch',
        minWidth: 0,
        minHeight: 0,
        color: colors.primary,
        background: colors.base,
      },
      header: {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '10px',
        padding: '14px 18px 10px',
      },
      title: { margin: 0, fontSize: '15px', fontWeight: 650, marginRight: '2px' },
      subtitle: { fontSize: '12px', color: colors.tertiary },
      /** 页签条：下划线式（沿用团团TV 的分段导航语言，不用药丸）。 */
      tabStrip: {
        display: 'flex',
        alignItems: 'stretch',
        gap: '22px',
        padding: '0 18px',
        borderBottom: `1px solid ${colors.border}`,
      },
      tab: {
        height: '38px',
        display: 'inline-flex',
        alignItems: 'center',
        fontSize: '13px',
        color: colors.tertiary,
        background: 'none',
        border: 'none',
        padding: 0,
        cursor: 'pointer',
        fontFamily: 'inherit',
      },
      tabOn: {
        height: '38px',
        display: 'inline-flex',
        alignItems: 'center',
        fontSize: '13px',
        color: colors.primary,
        background: 'none',
        border: 'none',
        padding: 0,
        cursor: 'pointer',
        fontFamily: 'inherit',
        boxShadow: `inset 0 -2px 0 ${colors.primary}`,
      },
      /** 主按钮：反色填充（label-primary 底 + bg-base 字），和团团TV 一致。 */
      button: {
        border: `1px solid ${colors.border}`,
        borderRadius: colors.radiusSm,
        background: 'transparent',
        color: colors.primary,
        fontSize: '13px',
        padding: '5px 12px',
        cursor: 'pointer',
        transition: 'background .15s, border-color .15s',
      },
      buttonPrimary: {
        border: '1px solid transparent',
        borderRadius: colors.radiusSm,
        background: colors.primary,
        color: colors.base,
        fontSize: '13px',
        fontWeight: 600,
        padding: '5px 12px',
        cursor: 'pointer',
        transition: 'background .15s, opacity .15s',
      },
      buttonSmall: {
        border: `1px solid ${colors.border}`,
        borderRadius: colors.radiusSm,
        background: 'transparent',
        color: colors.primary,
        fontSize: '12px',
        padding: '3px 9px',
        cursor: 'pointer',
      },
      buttonSmallPrimary: {
        border: '1px solid transparent',
        borderRadius: colors.radiusSm,
        background: colors.primary,
        color: colors.base,
        fontSize: '12px',
        fontWeight: 600,
        padding: '3px 9px',
        cursor: 'pointer',
      },
      buttonDanger: {
        border: `1px solid ${colors.border}`,
        borderRadius: colors.radiusSm,
        background: 'transparent',
        color: colors.error,
        fontSize: '12px',
        padding: '3px 9px',
        cursor: 'pointer',
      },
      input: {
        border: `1px solid ${colors.border}`,
        borderRadius: '8px',
        background: colors.layer,
        color: colors.primary,
        fontSize: '12px',
        padding: '5px 8px',
        minWidth: '120px',
      },
      filterBar: {
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        padding: '8px 16px',
        borderBottom: `1px solid ${colors.border}`,
      },
      filterRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' },
      chip: {
        border: `1px solid ${colors.border}`,
        borderRadius: '999px',
        background: 'transparent',
        color: colors.secondary,
        fontSize: '11px',
        padding: '2px 8px',
        cursor: 'pointer',
      },
      chipOn: {
        border: `1px solid ${colors.accent}`,
        borderRadius: '999px',
        background: colors.accent,
        color: '#fff',
        fontSize: '11px',
        padding: '2px 8px',
        cursor: 'pointer',
      },
      body: { flex: '1 1 auto', minHeight: 0, overflow: 'auto', padding: '12px 16px 96px' },
      group: { marginBottom: '18px' },
      groupHead: { display: 'flex', alignItems: 'baseline', gap: '8px', marginBottom: '6px' },
      groupTitle: { fontSize: '13px', fontWeight: 600 },
      groupCount: { fontSize: '11px', color: colors.secondary },
      grid: { display: 'flex', flexWrap: 'wrap', gap: '10px' },
      empty: {
        border: `1px dashed ${colors.border2}`,
        borderRadius: colors.radiusMd,
        padding: '14px',
        fontSize: '12px',
        color: colors.secondary,
      },
      card: {
        width: '150px',
        border: `1px solid ${colors.border}`,
        borderRadius: colors.radiusMd,
        background: colors.layer,
        overflow: 'hidden',
        cursor: 'pointer',
        transition: 'border-color .15s, transform .15s',
      },
      cardOn: {
        width: '150px',
        border: `2px solid ${colors.accent}`,
        borderRadius: colors.radiusMd,
        background: colors.layer,
        overflow: 'hidden',
        cursor: 'pointer',
      },
      cardImage: { width: '100%', height: '140px', objectFit: 'cover', display: 'block', background: colors.layer2 },
      cardBody: { padding: '6px 10px 10px', display: 'flex', flexDirection: 'column', gap: '6px' },
      cardName: { fontSize: '13px', fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      cardMeta: { fontSize: '11px', color: colors.tertiary, display: 'flex', justifyContent: 'space-between', gap: '4px' },
      /** 模型卡底部的操作条（细上边框 + 与卡片同底色）。 */
      cardFoot: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '8px 10px',
        borderTop: `1px solid ${colors.border}`,
      },
      /** 能力小块（替代一长串句子，扫一眼就知道能不能这么用）。 */
      capChips: { display: 'flex', flexWrap: 'wrap', gap: '4px' },
      capChip: {
        fontSize: '11px',
        color: colors.secondary,
        border: `1px solid ${colors.border}`,
        borderRadius: '4px',
        background: colors.layer2,
        padding: '1px 6px',
      },
      /** 状态胶囊（成功 / 失败 / 中性）。 */
      pill: (kind) => ({
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        fontSize: '11px',
        borderRadius: '999px',
        padding: '1px 8px',
        border: `1px solid ${kind === 'ok' ? 'color-mix(in srgb, ' + colors.success + ' 35%, transparent)' : kind === 'err' ? 'color-mix(in srgb, ' + colors.error + ' 35%, transparent)' : colors.border}`,
        color: kind === 'ok' ? colors.success : kind === 'err' ? colors.error : colors.tertiary,
        background: kind === 'ok' ? 'color-mix(in srgb, ' + colors.success + ' 8%, transparent)' : kind === 'err' ? 'color-mix(in srgb, ' + colors.error + ' 8%, transparent)' : 'transparent',
      }),
      /** 底部说明条（密钥怎么存 / 错误怎么分类）。 */
      footerBar: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px',
        padding: '9px 18px',
        borderTop: `1px solid ${colors.border}`,
        fontSize: '12px',
        color: colors.dimmed,
        flex: 'none',
      },
      tagPill: {
        fontSize: '10px',
        border: `1px solid ${colors.border}`,
        borderRadius: '4px',
        padding: '0 6px',
        color: colors.secondary,
      },
      batchBar: {
        position: 'sticky',
        bottom: 0,
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '8px',
        padding: '10px 16px',
        borderTop: `1px solid ${colors.border}`,
        background: colors.layer,
      },
      banner: (kind) => ({
        margin: '8px 18px',
        padding: '8px 12px',
        borderRadius: colors.radiusSm,
        fontSize: '12px',
        border: `1px solid ${kind === 'error' ? 'color-mix(in srgb, ' + colors.error + ' 30%, transparent)' : colors.border}`,
        color: kind === 'error' ? colors.error : colors.secondary,
        background: kind === 'error' ? 'color-mix(in srgb, ' + colors.error + ' 6%, transparent)' : colors.layer,
      }),
      /** 抽屉的遮罩层：点空白处关掉（点抽屉内部不关）。 */
      drawerLayer: {
        position: 'fixed',
        inset: 0,
        zIndex: 39,
        background: 'var(--dsw-alias-bg-mask-1, rgba(0,0,0,.44))',
      },
      drawer: {
        position: 'fixed',
        top: 0,
        right: 0,
        bottom: 0,
        width: '520px',
        maxWidth: '94vw',
        background: colors.base,
        borderLeft: `1px solid ${colors.border}`,
        boxShadow: colors.shadow3,
        display: 'flex',
        flexDirection: 'column',
        zIndex: 40,
      },
      drawerHead: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        padding: '14px 18px 10px',
        borderBottom: `1px solid ${colors.border}`,
      },
      drawerFoot: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px',
        padding: '12px 18px',
        borderTop: `1px solid ${colors.border}`,
      },
      /** 表单字段：12px 标签 + layer-1 输入框 + radius-sm（与团团TV 设置卡同口径）。 */
      field: { display: 'flex', flexDirection: 'column', gap: '4px' },
      fieldLabel: { fontSize: '12px', color: colors.secondary },
      drawerBody: { flex: '1 1 auto', overflow: 'auto', padding: '14px 18px 18px', display: 'flex', flexDirection: 'column', gap: '12px' },
      /** 参考图选择块（方形缩略图 + 槽位小字，选中用品牌色描边）。 */
      refPick: {
        width: '88px',
        border: `1px solid ${colors.border}`,
        borderRadius: colors.radiusSm,
        background: colors.layer,
        overflow: 'hidden',
        cursor: 'pointer',
      },
      refPickOn: {
        width: '88px',
        border: `1px solid ${colors.accent}`,
        borderRadius: colors.radiusSm,
        background: colors.layer,
        overflow: 'hidden',
        cursor: 'pointer',
        boxShadow: `inset 0 0 0 1px ${colors.accent}`,
      },
      refPickImage: {
        width: '100%',
        aspectRatio: '1 / 1',
        objectFit: 'cover',
        display: 'block',
        background: colors.layer2,
      },
      /** 出图结果（3:4 竖图，和穿搭场景的实际比例一致）。 */
      resultImage: {
        width: '150px',
        aspectRatio: '3 / 4',
        objectFit: 'cover',
        borderRadius: colors.radiusMd,
        border: `1px solid ${colors.border}`,
        background: colors.layer2,
        display: 'block',
      },
      tagRow: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        padding: '4px 0',
        borderBottom: `1px dashed ${colors.border}`,
      },
      rowName: { flex: '1 1 auto', fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      small: { fontSize: '11px', color: colors.secondary },
    }

    // ─── 组件 ─────────────────────────────────────────────────────────────

    /**
     * 一个可勾选的标签小片。
     * @param {{ label: string, active: boolean, onClick: () => void, title?: string }} props
     */
    function Chip(props) {
      return h(
        'button',
        {
          type: 'button',
          style: props.active ? styles.chipOn : styles.chip,
          onClick: props.onClick,
          title: props.title ?? props.label,
        },
        props.label,
      )
    }

    /**
     * 一张素材卡片。
     * @param {any} props
     */
    function AssetCard(props) {
      const { asset, tags, selected, onSelect, onOpen } = props
      const tagNames = asset.tags
        .map((id) => tags.find((tag) => tag.id === id)?.name)
        .filter(Boolean)
        .slice(0, 3)
      return h(
        'div',
        { style: selected ? styles.cardOn : styles.card, 'data-asset-id': asset.id },
        h('img', {
          style: styles.cardImage,
          src: `${API.assetFile}?id=${encodeURIComponent(asset.id)}&which=thumb`,
          alt: asset.fileName ?? asset.id,
          loading: 'lazy',
          onClick: () => onOpen(asset),
        }),
        h(
          'div',
          { style: styles.cardBody },
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: selected, onChange: () => onSelect(asset.id) }),
            h('span', { style: styles.cardName, title: asset.fileName ?? asset.id }, asset.fileName ?? asset.id),
          ),
          h(
            'div',
            { style: styles.cardMeta },
            h('span', null, `${asset.width ?? '?'}×${asset.height ?? '?'}`),
            asset.archived === true ? h('span', { style: { color: '#c0504d' } }, '已归档') : null,
          ),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '3px' } },
            tagNames.length === 0
              ? h('span', { style: styles.small }, '未打标')
              : tagNames.map((name) => h('span', { key: name, style: styles.tagPill }, name)),
          ),
        ),
      )
    }

    /**
     * 分区：标题 + 计数 + 网格；空分区保留占位文案（不消失）。
     * @param {any} props
     */
    function GroupSection(props) {
      const { group, assets, tags, selectedIds, onSelect, onOpen, onDrop, onPickSlot } = props
      const [over, setOver] = useState(false)
      return h(
        'section',
        {
          style: styles.group,
          onDragOver: (event) => {
            event.preventDefault()
            setOver(true)
          },
          onDragLeave: () => setOver(false),
          onDrop: (event) => {
            event.preventDefault()
            setOver(false)
            onDrop(group, event.dataTransfer?.files ?? [])
          },
        },
        h(
          'div',
          { style: styles.groupHead },
          h('span', { style: styles.groupTitle }, group.label),
          h('span', { style: styles.groupCount }, `${assets.length} 张`),
          h(
            'button',
            { type: 'button', style: styles.chip, onClick: () => onPickSlot(group) },
            '导入到这个分区',
          ),
        ),
        assets.length === 0
          ? h('div', { style: { ...styles.empty, borderColor: over ? colors.accent : colors.border } }, group.empty ?? '还没有素材')
          : h(
              'div',
              { style: styles.grid },
              assets.map((asset) =>
                h(AssetCard, {
                  key: asset.id,
                  asset,
                  tags,
                  selected: selectedIds.has(asset.id),
                  onSelect,
                  onOpen,
                }),
              ),
            ),
      )
    }

    /**
     * 素材编辑器（右侧抽屉）：改槽位、逐个维度打标、重建缩略图、删除。
     * @param {any} props
     */
    function AssetEditor(props) {
      const { asset, tags, dimensions, onClose, onSaved, notify } = props
      const [slot, setSlot] = useState(asset.slot)
      const [tagIds, setTagIds] = useState(() => new Set(asset.tags))
      const [busy, setBusy] = useState(false)
      const [newName, setNewName] = useState('')
      const [newDimension, setNewDimension] = useState('color')

      const tagsByDimension = useMemo(() => {
        const map = new Map()
        for (const tag of tags) {
          if (!map.has(tag.dimension)) map.set(tag.dimension, [])
          map.get(tag.dimension).push(tag)
        }
        return map
      }, [tags])

      const toggleTag = (id) => {
        setTagIds((previous) => {
          const next = new Set(previous)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }

      const save = async () => {
        setBusy(true)
        try {
          await patchJson(`${API.asset}?id=${encodeURIComponent(asset.id)}`, { slot, tags: [...tagIds] })
          notify('已保存')
          onSaved()
        } catch (error) {
          notify(error.message, 'error')
        } finally {
          setBusy(false)
        }
      }

      const rebuild = async () => {
        setBusy(true)
        try {
          const originalUrl = `${API.assetFile}?id=${encodeURIComponent(asset.id)}&which=original`
          const response = await fetch(originalUrl)
          const blob = await response.blob()
          const policy = props.policy ?? FALLBACK_POLICY
          const decoded = await decodeFile(new File([blob], asset.fileName ?? 'original.png', { type: blob.type }))
          try {
            const preview = renderDataUrl(decoded.source, decoded.width, decoded.height, policy.previewMaxEdge)
            const thumb = renderDataUrl(decoded.source, decoded.width, decoded.height, policy.thumbMaxEdge)
            await patchJson(`${API.asset}?id=${encodeURIComponent(asset.id)}`, { preview, thumb })
          } finally {
            decoded.close()
          }
          notify('缩略图已重建（原图没动）')
          onSaved()
        } catch (error) {
          notify(`重建失败：${error.message}`, 'error')
        } finally {
          setBusy(false)
        }
      }

      const addTag = async () => {
        if (newName.trim() === '') return
        setBusy(true)
        try {
          const created = await postJson(API.tags, { name: newName.trim(), dimension: newDimension })
          setNewName('')
          setTagIds((previous) => new Set(previous).add(created.tag.id))
          props.onTagsChanged()
        } catch (error) {
          notify(error.message, 'error')
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { style: styles.drawer, role: 'dialog', 'aria-label': '素材详情' },
        h(
          'div',
          { style: styles.drawerHead },
          h('strong', { style: { fontSize: '13px' } }, asset.fileName ?? asset.id),
          h('button', { type: 'button', style: styles.button, onClick: onClose }, '关闭'),
        ),
        h(
          'div',
          { style: styles.drawerBody },
          h('img', {
            src: `${API.assetFile}?id=${encodeURIComponent(asset.id)}&which=preview`,
            alt: asset.fileName ?? asset.id,
            style: { width: '100%', borderRadius: '10px', border: `1px solid ${colors.border}` },
          }),
          h('p', { style: styles.small }, `原图 ${asset.width ?? '?'}×${asset.height ?? '?'} · 导入 ${String(asset.createdAt).slice(0, 19).replace('T', ' ')}`),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px', margin: '10px 0' } },
            h('span', { style: styles.small }, '槽位'),
            h(
              'select',
              { style: styles.input, value: slot, onChange: (event) => setSlot(event.target.value) },
              (props.slotOptions ?? []).map((option) => h('option', { key: option.value, value: option.value }, option.label)),
            ),
          ),
          h('div', { style: { ...styles.small, margin: '12px 0 4px' } }, '标签（勾选即打上）'),
          DIMENSION_ORDER.filter((dimension) => tagsByDimension.has(dimension)).map((dimension) =>
            h(
              'div',
              { key: dimension, style: { marginBottom: '8px' } },
              h('div', { style: { ...styles.small, marginBottom: '2px' } }, DIMENSION_LABELS[dimension] ?? dimension),
              h(
                'div',
                { style: { display: 'flex', flexWrap: 'wrap', gap: '4px' } },
                tagsByDimension.get(dimension).map((tag) =>
                  h(Chip, {
                    key: tag.id,
                    label: `${tag.name}${tag.count > 0 ? ` (${tag.count})` : ''}`,
                    active: tagIds.has(tag.id),
                    onClick: () => toggleTag(tag.id),
                  }),
                ),
              ),
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: '6px', alignItems: 'center', marginTop: '10px' } },
            h('input', {
              style: { ...styles.input, flex: '1 1 auto', minWidth: '90px' },
              placeholder: '新标签，如 牛仔 / 秋季',
              value: newName,
              onChange: (event) => setNewName(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') addTag()
              },
            }),
            h(
              'select',
              { style: styles.input, value: newDimension, onChange: (event) => setNewDimension(event.target.value) },
              (dimensions ?? DIMENSION_ORDER).map((dimension) =>
                h('option', { key: dimension, value: dimension }, DIMENSION_LABELS[dimension] ?? dimension),
              ),
            ),
            h('button', { type: 'button', style: styles.button, disabled: busy, onClick: addTag }, '添加'),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: '8px', marginTop: '16px', flexWrap: 'wrap' } },
            h('button', { type: 'button', style: styles.buttonPrimary, disabled: busy, onClick: save }, '保存'),
            h('button', { type: 'button', style: styles.button, disabled: busy, onClick: rebuild }, '重建缩略图'),
            h(
              'button',
              {
                type: 'button',
                style: styles.buttonDanger,
                disabled: busy,
                onClick: () => props.onDelete([asset.id]),
              },
              '删除这张',
            ),
          ),
        ),
      )
    }

    /**
     * 标签管理抽屉：改名 / 合并 / 删除，带使用数。
     * @param {any} props
     */
    function TagManager(props) {
      const { tags, onClose, onChanged, notify } = props
      const [editing, setEditing] = useState(/** @type {string|null} */ (null))
      const [draft, setDraft] = useState('')
      const [mergeFrom, setMergeFrom] = useState(/** @type {string|null} */ (null))

      const groups = useMemo(() => {
        const map = new Map()
        for (const tag of tags) {
          if (!map.has(tag.dimension)) map.set(tag.dimension, [])
          map.get(tag.dimension).push(tag)
        }
        return [...map.entries()].sort(
          (a, b) => DIMENSION_ORDER.indexOf(a[0]) - DIMENSION_ORDER.indexOf(b[0]),
        )
      }, [tags])

      const rename = async (id) => {
        try {
          await patchJson(`${API.tag}?id=${encodeURIComponent(id)}`, { name: draft })
          setEditing(null)
          notify('已改名，图片上的标签同步更新')
          onChanged()
        } catch (error) {
          notify(error.message, 'error')
        }
      }

      const merge = async (fromId, intoId) => {
        if (fromId === intoId) return
        try {
          const result = await postJson(API.tagMerge, { from: [fromId], into: intoId })
          setMergeFrom(null)
          notify(`已合并，影响 ${result.movedAssets} 张图`)
          onChanged()
        } catch (error) {
          notify(error.message, 'error')
        }
      }

      const remove = async (tag) => {
        if (!window.confirm(`删除标签「${tag.name}」？${tag.count} 张图会同时去掉这个标签。`)) return
        try {
          await deleteJson(`${API.tag}?id=${encodeURIComponent(tag.id)}`)
          notify('已删除')
          onChanged()
        } catch (error) {
          notify(error.message, 'error')
        }
      }

      return h(
        'div',
        { style: styles.drawer, role: 'dialog', 'aria-label': '标签管理' },
        h(
          'div',
          { style: styles.drawerHead },
          h('strong', { style: { fontSize: '13px' } }, `标签管理（${tags.length}）`),
          h('button', { type: 'button', style: styles.button, onClick: onClose }, '关闭'),
        ),
        h(
          'div',
          { style: styles.drawerBody },
          groups.map(([dimension, list]) =>
            h(
              'div',
              { key: dimension, style: { marginBottom: '14px' } },
              h('div', { style: { ...styles.small, fontWeight: 600, marginBottom: '4px' } }, DIMENSION_LABELS[dimension] ?? dimension),
              list.map((tag) =>
                h(
                  'div',
                  { key: tag.id, style: styles.tagRow },
                  editing === tag.id
                    ? h('input', {
                        style: { ...styles.input, flex: '1 1 auto' },
                        value: draft,
                        autoFocus: true,
                        onChange: (event) => setDraft(event.target.value),
                        onKeyDown: (event) => {
                          if (event.key === 'Enter') rename(tag.id)
                          if (event.key === 'Escape') setEditing(null)
                        },
                      })
                    : h('span', { style: styles.rowName, title: tag.name }, tag.name),
                  h('span', { style: styles.small }, `${tag.count} 张`),
                  editing === tag.id
                    ? h('button', { type: 'button', style: styles.button, onClick: () => rename(tag.id) }, '保存')
                    : h(
                        'button',
                        {
                          type: 'button',
                          style: styles.chip,
                          onClick: () => {
                            setEditing(tag.id)
                            setDraft(tag.name)
                          },
                        },
                        '改名',
                      ),
                  h(
                    'select',
                    {
                      style: { ...styles.input, minWidth: '72px' },
                      value: mergeFrom === tag.id ? '' : '',
                      onChange: (event) => {
                        if (event.target.value !== '') merge(tag.id, event.target.value)
                      },
                      title: '合并到…',
                    },
                    h('option', { value: '' }, '合并到…'),
                    tags
                      .filter((target) => target.id !== tag.id)
                      .map((target) => h('option', { key: target.id, value: target.id }, `${target.name}（${target.count}）`)),
                  ),
                  h('button', { type: 'button', style: styles.buttonDanger, onClick: () => remove(tag) }, '删除'),
                ),
              ),
            ),
          ),
        ),
      )
    }

    /**
     * 图库主面板。
     */
    function GalleryPanel() {
      const [snapshot, setSnapshot] = useState(/** @type {any} */ (null))
      const [filters, setFilters] = useState(() => {
        try {
          const raw = window.localStorage.getItem(FILTER_KEY)
          if (raw === null) return { slots: [], tags: [], q: '', includeArchived: false }
          const parsed = JSON.parse(raw)
          return {
            slots: Array.isArray(parsed.slots) ? parsed.slots : [],
            tags: Array.isArray(parsed.tags) ? parsed.tags : [],
            q: typeof parsed.q === 'string' ? parsed.q : '',
            includeArchived: parsed.includeArchived === true,
          }
        } catch {
          return { slots: [], tags: [], q: '', includeArchived: false }
        }
      })
      const [selected, setSelected] = useState(() => new Set())
      const [editorId, setEditorId] = useState(/** @type {string|null} */ (null))
      const [managerOpen, setManagerOpen] = useState(false)
      const [notice, setNotice] = useState(/** @type {{kind: string, text: string}|null} */ (null))
      const [busyText, setBusyText] = useState('')

      const notify = useCallback((text, kind = 'info') => {
        setNotice({ kind, text })
      }, [])

      const policy = snapshot?.policy ?? FALLBACK_POLICY
      const tags = snapshot?.tags ?? []
      const assets = snapshot?.assets ?? []
      const groups = snapshot?.groups ?? []

      const reload = useCallback(async () => {
        try {
          const data = await requestJson(`${API.gallery}${toQuery(filters)}`)
          setSnapshot(data)
        } catch (error) {
          notify(error.message, 'error')
        }
      }, [filters, notify])

      useEffect(() => {
        reload()
      }, [reload])

      useEffect(() => {
        try {
          window.localStorage.setItem(FILTER_KEY, JSON.stringify(filters))
        } catch {
          // 隐私模式下写不了 localStorage，不影响本次使用
        }
      }, [filters])

      const tagsById = useMemo(() => new Map(tags.map((tag) => [tag.id, tag])), [tags])
      const editorAsset = editorId === null ? null : assets.find((asset) => asset.id === editorId) ?? null

      const slotOptions = useMemo(
        () => groups.flatMap((group) => group.slots.map((slot) => ({ value: slot, label: `${group.label} / ${slot}` }))),
        [groups],
      )

      const groupOfSlot = useCallback(
        (slot) => groups.find((group) => group.slots.includes(slot)) ?? groups[0],
        [groups],
      )

      const toggleSelection = (id) => {
        setSelected((previous) => {
          const next = new Set(previous)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }

      const uploadFiles = useCallback(
        async (files, targetSlot) => {
          const list = [...files].filter((file) => file.size >= 0)
          if (list.length === 0) return
          setBusyText(`准备导入 ${list.length} 张…`)
          let done = 0
          for (const file of list) {
            setBusyText(`导入中 ${done + 1}/${list.length}：${file.name}`)
            try {
              const payload = await prepareUploadPayload(file, targetSlot, policy)
              await postJson(API.assets, payload)
              done += 1
            } catch (error) {
              notify(`${file.name}：${error.message}`, 'error')
            }
          }
          setBusyText('')
          if (done > 0) notify(`已导入 ${done} 张`)
          await reload()
        },
        [policy, reload, notify],
      )

      const pickSlotForImport = (group) => {
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = 'image/*'
        input.multiple = true
        input.onchange = () => uploadFiles(input.files ?? [], group.slots[0])
        input.click()
      }

      const pickAnyImport = () => {
        // 顶栏按钮不知道你要导进哪个分区：当前只筛了一个槽位就按它进，否则默认「上装」并说一句。
        const onlySlot = filters.slots.length === 1 ? filters.slots[0] : null
        const slot = onlySlot ?? groups[0]?.slots[0] ?? 'product.top'
        if (onlySlot === null) notify(`按「${slot}」导入；导入后可在底栏批量移动槽位，或直接把图拖到目标分区`)
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = 'image/*'
        input.multiple = true
        input.onchange = () => uploadFiles(input.files ?? [], slot)
        input.click()
      }

      const deleteAssets = async (ids) => {
        if (ids.length === 0) return
        const label = ids.length === 1 ? '这张图' : `这 ${ids.length} 张图`
        if (!window.confirm(`删除${label}？被历史生成记录用过的会变成「已归档」（历史仍能打开），其余的连文件一起删。`)) return
        try {
          const result = await postJson(API.batch, { ids, op: 'delete' })
          const parts = []
          if (result.archived.length > 0) parts.push(`${result.archived.length} 张已归档`)
          if (result.purged.length > 0) parts.push(`${result.purged.length} 张已删除`)
          notify(parts.join('，') || '已处理')
          setSelected(new Set())
          setEditorId(null)
          await reload()
        } catch (error) {
          notify(error.message, 'error')
        }
      }

      const moveSelected = async (slot) => {
        if (selected.size === 0 || slot === '') return
        try {
          await postJson(API.batch, { ids: [...selected], op: 'slot', slot })
          notify(`已移动 ${selected.size} 张到 ${slot}`)
          setSelected(new Set())
          await reload()
        } catch (error) {
          notify(error.message, 'error')
        }
      }

      const batchTag = async (tagId, mode) => {
        if (selected.size === 0 || tagId === '') return
        try {
          const body = { ids: [...selected], op: 'tags' }
          if (mode === 'remove') body.removeTagIds = [tagId]
          else body.addTagIds = [tagId]
          await postJson(API.batch, body)
          notify(mode === 'remove' ? '已批量去掉标签' : '已批量打标')
          setSelected(new Set())
          await reload()
        } catch (error) {
          notify(error.message, 'error')
        }
      }

      const toggleFilterTag = (id) => {
        setFilters((previous) => ({
          ...previous,
          tags: previous.tags.includes(id) ? previous.tags.filter((tag) => tag !== id) : [...previous.tags, id],
        }))
      }

      const assetsByGroup = useMemo(() => {
        const map = new Map()
        for (const asset of assets) {
          const group = groupOfSlot(asset.slot)
          const key = group?.id ?? 'other'
          if (!map.has(key)) map.set(key, [])
          map.get(key).push(asset)
        }
        return map
      }, [assets, groupOfSlot])

      const filterTagsByDimension = useMemo(() => {
        const map = new Map()
        for (const tag of tags) {
          if (!map.has(tag.dimension)) map.set(tag.dimension, [])
          map.get(tag.dimension).push(tag)
        }
        return map
      }, [tags])

      return h(
        'div',
        { style: styles.page, 'data-outfit-studio': 'gallery' },
        h(
          'div',
          { style: styles.header },
          h('h1', { style: styles.title }, '穿搭图库'),
          h(
            'span',
            { style: styles.subtitle },
            `${assets.length} 张 · ${tags.length} 个标签${filters.includeArchived ? ' · 含已归档' : ''}`,
          ),
          h('span', { style: { flex: '1 1 auto' } }),
          h('button', { type: 'button', style: styles.buttonPrimary, onClick: pickAnyImport }, '导入图片'),
          h(
            'button',
            { type: 'button', style: styles.button, onClick: () => setManagerOpen(true) },
            '标签管理',
          ),
          h(
            'label',
            { style: { ...styles.small, display: 'flex', alignItems: 'center', gap: '4px' } },
            h('input', {
              type: 'checkbox',
              checked: filters.includeArchived,
              onChange: (event) => setFilters((previous) => ({ ...previous, includeArchived: event.target.checked })),
            }),
            '显示已归档',
          ),
          h('input', {
            style: styles.input,
            placeholder: '搜文件名…',
            value: filters.q,
            onChange: (event) => setFilters((previous) => ({ ...previous, q: event.target.value })),
          }),
        ),
        notice === null
          ? null
          : h(
              'div',
              { style: styles.banner(notice.kind) },
              notice.text,
              h(
                'button',
                { type: 'button', style: { ...styles.chip, marginLeft: '8px' }, onClick: () => setNotice(null) },
                '知道了',
              ),
            ),
        busyText === '' ? null : h('div', { style: styles.banner('info') }, busyText),
        h(
          'div',
          { style: styles.filterBar },
          h(
            'div',
            { style: styles.filterRow },
            h('span', { style: styles.small }, '标签筛选'),
            tags.length === 0 ? h('span', { style: styles.small }, '还没有标签：导入图片后在卡片里打标') : null,
            h(
              'button',
              {
                type: 'button',
                style: styles.chip,
                onClick: () => setFilters({ slots: [], tags: [], q: '', includeArchived: filters.includeArchived }),
                hidden: filters.tags.length === 0 && filters.slots.length === 0 && filters.q === '',
              },
              '清空筛选',
            ),
          ),
          DIMENSION_ORDER.filter((dimension) => filterTagsByDimension.has(dimension)).map((dimension) =>
            h(
              'div',
              { key: dimension, style: styles.filterRow },
              h('span', { style: styles.small }, DIMENSION_LABELS[dimension] ?? dimension),
              filterTagsByDimension.get(dimension).map((tag) =>
                h(Chip, {
                  key: tag.id,
                  label: `${tag.name}${tag.count > 0 ? ` (${tag.count})` : ''}`,
                  active: filters.tags.includes(tag.id),
                  onClick: () => toggleFilterTag(tag.id),
                }),
              ),
            ),
          ),
          h(
            'div',
            { style: styles.filterRow },
            h('span', { style: styles.small }, '槽位'),
            groups.map((group) =>
              h(Chip, {
                key: group.id,
                label: group.label,
                active: filters.slots.some((slot) => group.slots.includes(slot)),
                onClick: () =>
                  setFilters((previous) => {
                    const groupSlots = group.slots
                    const active = previous.slots.some((slot) => groupSlots.includes(slot))
                    return {
                      ...previous,
                      slots: active ? previous.slots.filter((slot) => !groupSlots.includes(slot)) : [...previous.slots, ...groupSlots],
                    }
                  }),
              }),
            ),
          ),
        ),
        h(
          'div',
          { style: styles.body, onDragOver: (event) => event.preventDefault(), onDrop: (event) => {
            event.preventDefault()
            // 落在页面空白处时不确定去哪一区，就提示一句（不猜、不错放）。
            notify('请把图拖到具体分区上（每个分区都能接），或点「导入图片」')
          } },
          snapshot === null
            ? h('div', { style: styles.empty }, '正在读取图库…')
            : groups.map((group) =>
                h(GroupSection, {
                  key: group.id,
                  group,
                  assets: assetsByGroup.get(group.id) ?? [],
                  tags,
                  selectedIds: selected,
                  onSelect: toggleSelection,
                  onOpen: (asset) => setEditorId(asset.id),
                  onDrop: (targetGroup, files) => uploadFiles(files, targetGroup.slots[0]),
                  onPickSlot: pickSlotForImport,
                }),
              ),
        ),
        selected.size === 0
          ? null
          : h(
              'div',
              { style: styles.batchBar },
              h('span', { style: styles.small }, `已选 ${selected.size} 张`),
              h(
                'select',
                {
                  style: styles.input,
                  defaultValue: '',
                  onChange: (event) => {
                    moveSelected(event.target.value)
                    event.target.value = ''
                  },
                },
                h('option', { value: '' }, '移动槽位…'),
                slotOptions.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
              ),
              h(
                'select',
                {
                  style: styles.input,
                  defaultValue: '',
                  onChange: (event) => {
                    batchTag(event.target.value, 'add')
                    event.target.value = ''
                  },
                },
                h('option', { value: '' }, '批量打标…'),
                tags.map((tag) => h('option', { key: tag.id, value: tag.id }, `${DIMENSION_LABELS[tag.dimension] ?? tag.dimension} / ${tag.name}`)),
              ),
              h(
                'select',
                {
                  style: styles.input,
                  defaultValue: '',
                  onChange: (event) => {
                    batchTag(event.target.value, 'remove')
                    event.target.value = ''
                  },
                },
                h('option', { value: '' }, '批量去标签…'),
                tags.map((tag) => h('option', { key: tag.id, value: tag.id }, `${DIMENSION_LABELS[tag.dimension] ?? tag.dimension} / ${tag.name}`)),
              ),
              h('button', { type: 'button', style: styles.buttonDanger, onClick: () => deleteAssets([...selected]) }, '删除'),
              h('button', { type: 'button', style: styles.button, onClick: () => setSelected(new Set()) }, '取消选择'),
            ),
        editorAsset === null
          ? null
          : h(AssetEditor, {
              asset: editorAsset,
              tags,
              policy,
              dimensions: DIMENSION_ORDER,
              slotOptions,
              notify,
              onClose: () => setEditorId(null),
              onSaved: reload,
              onTagsChanged: reload,
              onDelete: deleteAssets,
            }),
        managerOpen
          ? h(TagManager, {
              tags,
              notify,
              onClose: () => setManagerOpen(false),
              onChanged: reload,
            })
          : null,
      )
    }

    // ─── 渠道页签（T3：渠道配置 + 试出图） ────────────────────────────────

    /** 出图任务还在跑吗（决定要不要继续轮询）。 */
    function isJobActive(job) {
      return job !== null && job !== undefined && (job.status === 'queued' || job.status === 'running')
    }

    /**
     * 任务状态 → 一句人话。
     * @param {any} job
     * @returns {string}
     */
    function jobStatusText(job) {
      if (job === null || job === undefined) return ''
      if (job.status === 'succeeded') return `成功：${job.files.length} 张，耗时 ${Math.round((job.durationMs ?? 0) / 1000)} 秒`
      if (job.status === 'failed') return `失败（${job.error?.kind ?? '?'}）：${job.error?.message ?? ''}`
      if (job.status === 'interrupted') return '中断：插件重启时还没跑完（不是成功）'
      if (job.status === 'running') return `出图中…（第 ${(job.attempts ?? []).length + 1} 次尝试）`
      return '排队中…'
    }

    /**
     * 轮询出图任务直到它们都不再活跃（mock 压测与试出图都用它）。
     * @param {string[]} ids
     * @param {number} [timeoutMs]
     * @returns {Promise<any[]>}
     */
    async function waitForJobs(ids, timeoutMs = 90000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const data = await requestJson(`${API.generations}?limit=50`)
        const mine = (data.jobs ?? []).filter((job) => ids.includes(job.id))
        if (mine.length === ids.length && mine.every((job) => !isJobActive(job))) return mine
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
      throw new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒还有任务没结束；去任务列表看一眼，别重复提交`)
    }

    /** 协议族短名（卡片上的小胶囊）。 */
    const FAMILY_SHORT = {
      mock: 'mock',
      'openai-images': 'OpenAI Images',
      seedream: 'Seedream',
      nanobanana: 'nanobanana',
      'openai-compatible': '其他兼容',
    }

    /**
     * 能力声明 → 小块标签（替代一长串句子：扫一眼就知道能不能这么用）。
     * @param {any} capability
     * @returns {string[]}
     */
    function capabilityChips(capability) {
      if (capability === null || capability === undefined) return []
      const styleLabel = { ratio: '比例', wh_px: '像素', tier: '档位' }[capability.sizeStyle] ?? capability.sizeStyle
      const chips = [capability.text2img === true ? '文生图' : '仅图生图']
      chips.push(capability.refMax > 0 ? `参考图 ≤${capability.refMax}` : '不吃参考图')
      if (capability.multiRef === true) chips.push('多图')
      if (capability.mask === true) chips.push('mask')
      chips.push(`一次 ≤${capability.maxCount}`)
      chips.push(`尺寸：${styleLabel}`)
      return chips
    }

    /** 渠道 × 模型 扁平化成下拉项（右上角「模型」用）。 */
    function modelOptions(snapshot) {
      const options = []
      for (const channel of snapshot?.channels ?? []) {
        for (const model of channel.models ?? []) {
          options.push({ key: `${channel.id}::${model.id}`, channel, model })
        }
      }
      return options
    }

    /** 生图协议族：这些模型不能当评审（评审要能看图的 chat 模型）。 */
    const IMAGE_FAMILIES = Object.freeze(['seedream', 'nanobanana', 'openai-images', 'mock'])

    /**
     * 新建记录的「渠道模型」排序：能做换装的真实渠道排最前，mock 永远排最后。
     * 为什么：面板以前默认选中第一项，而 mock 恰好排第一 —— 用户不动它就出假图（真机上踩到过）。
     * @param {Array<{ key: string, channel: any, model: any }>} options
     * @returns {Array<{ key: string, channel: any, model: any, mockLabel?: boolean }>}
     */
    function sortCreateModelOptions(options) {
      const rank = (option) => {
        if (option.channel?.isMock === true) return 3
        const capability = option.model?.capability ?? {}
        const canSwap = capability.multiRef === true && (capability.refMax ?? 0) >= 2
        if (option.channel?.hasKey !== false && canSwap) return 0
        if (option.channel?.hasKey !== false) return 1
        return 2
      }
      return [...options]
        .map((option, index) => ({ option, index }))
        .sort((a, b) => rank(a.option) - rank(b.option) || a.index - b.index)
        .map((item) => item.option)
    }

    /**
     * 评审模型的候选（T5 起改成「只能从已配渠道里选」）：
     * 排除 mock 渠道（假图，不能评审）与**生图协议族**的模型，剩下的就是各渠道里能当 chat 用的模型。
     * 注意不能按 capability 过滤——渠道表单会给每个模型都填一份能力（连 chat 模型也带 sizeStyle），
     * 按能力筛会把 deepseek 这类正确候选项一起筛掉。
     * @param {any[]|null} channels `GET /api/outfit/channels` 的 channels
     * @returns {Array<{ key: string, channel: any, model: any, label: string }>}
     */
    function reviewModelOptions(channels) {
      const options = []
      for (const channel of channels ?? []) {
        if (channel.isMock === true) continue
        for (const model of channel.models ?? []) {
          if (IMAGE_FAMILIES.includes(model.family)) continue
          options.push({
            key: `${String(channel.endpoint ?? '').replace(/\/+$/, '')}::${model.id}`,
            channel,
            model,
            label: `${channel.name} · ${model.id}`,
          })
        }
      }
      return options
    }

    /** 槽位短名：参考图缩略图下面那行小字（哪张是人、哪张是衣服，一眼看得出）。 */
    const SLOT_SHORT = {
      'product.top': '上装',
      'product.bottom': '下装',
      'product.outer': '外套',
      'product.hat': '帽子',
      'product.socks': '袜子',
      'product.shoes': '鞋子',
      'product.bag': '包',
      'product.accessory': '配件',
      'person.face': '正脸',
      'person.pose': '全身照',
      'scene.env': '环境',
      'style.ref': '参考',
      output: '结果',
    }

    /** 参考图按槽位选：点一个槽位 → 从图库挑，或当场从本机导入。顺序固定（人 → 衣服 → 环境）。 */
    const REF_SLOTS = Object.freeze([
      { slot: 'person.pose', label: '全身照' },
      { slot: 'person.face', label: '正脸' },
      { slot: 'product.top', label: '上装' },
      { slot: 'product.bottom', label: '下装' },
      { slot: 'product.outer', label: '外套' },
      { slot: 'scene.env', label: '环境' },
    ])

    // ─── 任务中心（T4：生成记录 = 一次出图） ───────────────────────────────

    /** 生成记录状态 → 中文 + 颜色档（与宿主 summarizeRun 的 statusLabel 一致）。 */
    const RUN_STATUS_TONE = {
      draft: ['待执行', ''],
      queued: ['排队中', ''],
      running: ['执行中', 'warn'],
      succeeded: ['成功', 'ok'],
      failed: ['失败', 'err'],
      canceled: ['已取消', ''],
    }

    /** 段状态 → 中文。 */
    const STAGE_STATUS_TEXT = {
      pending: '等执行',
      running: '执行中',
      succeeded: '完成',
      failed: '失败',
      skipped: '跳过',
    }

    /** 毫秒 → 「41s」/「2m10s」。 */
    function runDurationText(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return '—'
      if (ms < 1000) return '<1s'
      const seconds = Math.round(ms / 1000)
      if (seconds < 60) return `${seconds}s`
      return `${Math.floor(seconds / 60)}m${seconds % 60}s`
    }

    /** 一条记录的一行摘要文字（列表与详情头部共用）。 */
    function runLineSummary(run) {
      const bits = [`${run.calls ?? 0} 次调用`]
      if ((run.cacheHits ?? 0) > 0) bits.push(`命中 ${run.cacheHits} 次`)
      bits.push(runDurationText(run.durationMs))
      if (run.error != null) bits.push(`${run.error.kind}：${run.error.message}`)
      return bits.join(' · ')
    }

    /** 评审结论 → 一句话（没配评审模型时明说，不假装通过）。 */
    function reviewLine(review) {
      if (review === null || review === undefined) return ''
      if (review.available !== true) return review.reason || '未做质检'
      const parts = []
      if (Number.isFinite(review.faceMatch)) parts.push(`脸 ${review.faceMatch.toFixed(2)}`)
      for (const item of review.garmentFidelity ?? []) parts.push(`${item.category} ${Number(item.score).toFixed(2)}`)
      if (Number.isFinite(review.poseMatch)) parts.push(`姿势 ${review.poseMatch.toFixed(2)}`)
      const verdict = review.verdict === 'pass' ? '通过' : review.verdict === 'fail' ? '不过' : '没结论'
      return `${verdict}${parts.length > 0 ? ` · ${parts.join(' / ')}` : ''}${review.note !== '' ? ` · ${review.note}` : ''}`
    }

    /** 段的状态徽章（失败时把错误分类也带上）。 */
    function stageTone(step) {
      if (step.status === 'failed') return 'err'
      if (step.status === 'succeeded') return 'ok'
      return ''
    }

    /** 素材缩略图 URL（详情里显示「这段当时喂了哪几张图」）。 */
    function thumbUrl(assetId) {
      return `${API.assetFile}?id=${encodeURIComponent(assetId)}&which=thumb`
    }

    /** 段产物 / 上一轮产物 → 可看的 URL（只认 `runs/<记录id>/xxx.png`，接口也只服务这里）。 */
    function stageFileUrl(runId, stagePath) {
      const file = String(stagePath ?? '').split('/').pop() ?? ''
      return `${API.runFile}?id=${encodeURIComponent(runId)}&file=${encodeURIComponent(file)}`
    }

    /** 输入里既有素材 id 也有上一段产物路径（`runs/...`），分开渲染。 */
    function isStagePath(value) {
      return typeof value === 'string' && (value.startsWith('runs/') || value.startsWith('modelsheets/'))
    }

    /**
     * 一组「新建记录」里的槽位选择（点一下从图库挑，或当场导入）。
     * 只有正脸 / 姿势是必填，商品至少一件，环境可空。
     */
    const RUN_FORM_SLOTS = Object.freeze([
      { slot: 'person.face', label: '正脸', required: true },
      { slot: 'person.pose', label: '姿势', required: true },
      { slot: 'product.outer', label: '外套' },
      { slot: 'product.top', label: '上装' },
      { slot: 'product.bottom', label: '下装' },
      { slot: 'product.shoes', label: '鞋' },
      { slot: 'product.hat', label: '帽' },
      { slot: 'product.socks', label: '袜' },
      { slot: 'product.bag', label: '包' },
      { slot: 'scene.env', label: '环境（可空）' },
    ])

    /**
     * 任务中心主面板：列表 + 详情 + 新建 + 评审模型配置。
     */
    /**
     * 复盘页签：九项指标 + 流程版本 / 素材批次 / 对照实验（逐对盲评）。
     * 盲评的身份由**服务端**藏着（`/api/outfit/blind-file?token=`），面板想显示也拿不到。
     */
    function ReviewPanel({ onZoom }) {
      const [library, setLibrary] = useState(null)
      const [report, setReport] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState('')
      const [proposal, setProposal] = useState(null)
      const [form, setForm] = useState({ batchId: '', versionA: '', versionB: '', hypothesis: '', reps: 3, imageBudget: 60, reviewBudget: 40 })
      const load = async () => {
        setError('')
        try {
          const [lib, weekly] = await Promise.all([
            requestJson(API.evaluate + '?view=library'),
            requestJson(API.evaluate + '?view=weekly'),
          ])
          setLibrary(lib)
          setReport(weekly.report)
          setForm((prev) => ({
            ...prev,
            batchId: prev.batchId === '' ? (lib.batches?.[0]?.id ?? '') : prev.batchId,
            versionA: prev.versionA === '' ? (lib.flows?.[0]?.id ?? '') : prev.versionA,
            versionB: prev.versionB === '' ? (lib.flows?.[1]?.id ?? '') : prev.versionB,
          }))
        } catch (err) {
          setError(err.message)
        }
      }
      useEffect(() => {
        void load()
      }, [])
      const act = async (body) => {
        setBusy(String(body.action))
        setError('')
        try {
          const result = await postJson(API.evaluate, body)
          if (body.action === 'propose') setProposal(result.proposal ?? null)
          await load()
        } catch (err) {
          setError(err.message)
        } finally {
          setBusy('')
        }
      }
      const pct = (value) => (typeof value === 'number' ? Math.round(value * 100) + '%' : '—')
      const metrics = report?.metrics ?? null
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        error === '' ? null : h('div', { key: 'err', role: 'alert', style: styles.banner('error') }, error),
        h(WeeklyBlock, { key: 'weekly', report, metrics, busy, pct, onRefresh: load, onPropose: () => act({ action: 'propose' }) }),
        proposal === null ? null : h(ProposalBlock, { key: 'proposal', proposal }),
        h(ExperimentBlock, { key: 'experiments', library, form, setForm, busy, act }),
        h(FlowBlock, { key: 'flows', library, form, busy, act }))
    }

    /** 本周块：九项指标 + 高频问题 + 提方案入口。 */
    function WeeklyBlock({ report, metrics, busy, pct, onRefresh, onPropose }) {
      const body = report === null || metrics === null
        ? h('div', { style: styles.small }, '还没有数据')
        : h('div', { style: styles.small },
            h('div', null, `${report.runs} 套 · 已评估 ${metrics.setUsable.rated} 套 · 整套可用 ${pct(metrics.setUsable.rate)} · 候选可用 ${pct(metrics.artifactUsable.rate)}`),
            h('div', null, `人机一致 ${pct(metrics.agreement.rate)} · 定位一致 ${pct(metrics.defectAgreement.rate)} · 返工改善 ${pct(metrics.reworkImprove.rate)} · 返工挽回 ${pct(metrics.reworkRecover.rate)}`),
            h('div', null, `各阶段人工均分：${Object.entries(metrics.stageAvg).map(([key, value]) => key + ' ' + (value.avg === null ? '—' : value.avg.toFixed(1))).join(' · ') || '（还没有人工评分）'}`),
            h('div', null, `高频问题：${(report.problems ?? []).map((item) => `${item.stage}${item.slot === null ? '' : '·' + item.slot} ${item.defectType} ×${item.count}`).join('；') || '（本周没有）'}`),
            h('div', null, report.note))
      return h('div', { style: styles.section },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
          h('h3', { style: { margin: 0 } }, '本周（周一 00:00 起）'),
          h('div', { style: { display: 'flex', gap: '6px' } },
            h('button', { type: 'button', style: styles.buttonSmall, onClick: () => void onRefresh() }, '刷新'),
            h('button', { type: 'button', style: styles.buttonSmall, disabled: busy !== '', onClick: () => void onPropose() }, '让 Agent 提优化方案'))),
        body)
    }

    /** 优化方案草稿（人点了才建实验）。 */
    function ProposalBlock({ proposal }) {
      return h('div', { style: styles.section },
        h('h3', { style: { marginTop: 0 } }, '优化方案草稿（人点了才建实验）'),
        h('div', { style: styles.small },
          h('div', null, '问题：' + proposal.problem),
          h('div', null, '假设：' + proposal.hypothesis),
          h('div', null, `唯一主变化项：${proposal.field} → ${proposal.change}`),
          h('div', null, '目标指标：' + proposal.targetMetric),
          h('div', null, `建议配对 ${proposal.reps} 对 · 预算 生图 ${proposal.budgetRequests?.image ?? '—'} / 评审 ${proposal.budgetRequests?.review ?? '—'}`)))
    }

    /** 实验块：建批 + 逐对盲评 + 揭盲 + 采纳。 */
    function ExperimentBlock({ library, form, setForm, busy, act }) {
      const experiments = library?.experiments ?? []
      const rows = experiments.length === 0
        ? [h('div', { key: 'empty', style: styles.small }, '还没有实验：先选批次与两个流程版本。')]
        : experiments.map((experiment) => h(ExperimentRow, { key: experiment.id, experiment, busy, act }))
      return h('div', { style: styles.section },
        h('h3', { style: { marginTop: 0 } }, '对照实验（同批素材 · 一对一配对 · 逐对盲评）'),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' } },
          h('select', { value: form.batchId, 'aria-label': '批次', onChange: (e) => setForm({ ...form, batchId: e.target.value }) },
            (library?.batches ?? []).map((batch) => h('option', { key: batch.id, value: batch.id }, `${batch.id}（${(batch.assets ?? []).length} 张素材 / ${batch.runs} 条记录）`))),
          h('select', { value: form.versionA, 'aria-label': '旧版', onChange: (e) => setForm({ ...form, versionA: e.target.value }) },
            (library?.flows ?? []).map((flow) => h('option', { key: flow.id, value: flow.id }, `A ${flow.label}${flow.isDefault ? '（默认）' : ''}`))),
          h('select', { value: form.versionB, 'aria-label': '新版', onChange: (e) => setForm({ ...form, versionB: e.target.value }) },
            (library?.flows ?? []).map((flow) => h('option', { key: flow.id, value: flow.id }, `B ${flow.label}`))),
          h('input', { value: form.hypothesis, placeholder: '假设（例如：提示词强调保留已有衣物）', maxLength: 200, onChange: (e) => setForm({ ...form, hypothesis: e.target.value }) }),
          ...[['imageBudget', '生图请求上限'], ['reviewBudget', '评审请求上限']].map(([key, label]) =>
            h('label', { key }, label, h('input', { type: 'number', min: 0, value: form[key], onChange: e => setForm({ ...form, [key]: Number(e.target.value) }) }))),
          h('select', { value: form.reps, 'aria-label': '配对套数', onChange: (e) => setForm({ ...form, reps: Number(e.target.value) }) },
            [3, 5, 8, 10].map((n) => h('option', { key: n, value: n }, `${n} 对`))),
          h('button', {
            type: 'button',
            style: styles.buttonSmall,
            disabled: busy !== '' || form.batchId === '' || form.versionA === '' || form.versionB === '' || form.versionA === form.versionB,
            onClick: () => void act({ action: 'experiment.create', batchId: form.batchId, versionA: form.versionA, versionB: form.versionB, hypothesis: form.hypothesis, reps: form.reps, budgetRequests: { image: form.imageBudget, review: form.reviewBudget } }),
          }, '建实验（两版各跑 N 套）')),
        rows)
    }

    /** 单个实验：逐对投票 → 揭盲 → 采纳 / 拒绝。 */
    function ExperimentRow({ experiment, busy, act }) {
      const [reason, setReason] = useState('')
      const [extra, setExtra] = useState(5)
      const [topUp, setTopUp] = useState({ image: 80, review: 60 })
      const votes = experiment.votes ?? []
      const pairs = (experiment.pairs ?? []).map((pair) => {
        const myVote = votes.find((vote) => vote.index === pair.index)
        const sideView = (label, side) => h('div', { key: label, style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
          side?.url
            ? h('img', { src: side.url, alt: label, loading: 'lazy', style: { display: 'block', width: 64, height: 80, objectFit: 'contain' } })
            : h('span', { style: styles.small }, '（缺图）'),
          h('span', { style: styles.small }, label + (side?.version === null || side?.version === undefined ? '' : ' · ' + side.version)))
        const voteButton = (pick, text) => h('button', {
          type: 'button',
          style: styles.buttonSmall,
          disabled: busy !== '' || experiment.revealed === true || pair.left?.version != null || !pair.left?.url || !pair.right?.url,
          onClick: () => void act({ action: 'experiment.vote', id: experiment.id, index: pair.index, pick }),
        }, myVote !== undefined && myVote.pick === pick ? '✓ ' + text : text)
        return h('div', { key: pair.index, style: { display: 'flex', gap: '8px', alignItems: 'center', marginTop: '6px' } },
          h('span', { style: styles.small }, `第 ${pair.index} 对`),
          sideView('左', pair.left),
          sideView('右', pair.right),
          voteButton('left', '左更好'),
          voteButton('right', '右更好'),
          voteButton('tie', '差不多'))
      })
      const reveal = experiment.reveal ?? null
      const decision = experiment.decision ?? null
      const revealBlock = experiment.revealed !== true
        ? h('button', {
            type: 'button',
            style: styles.buttonSmall,
            disabled: busy !== '' || !experiment.canReveal,
            onClick: () => void act({ action: 'experiment.reveal', id: experiment.id }),
          }, '揭盲')
        : h('div', { style: styles.small },
            h('div', null, `A ${experiment.versionA} · B ${experiment.versionB}`),
            h('div', null, `胜 ${reveal?.votes?.win ?? 0} / 平 ${reveal?.votes?.tie ?? 0} / 负 ${reveal?.votes?.loss ?? 0} · ${reveal?.conclusion ?? ''}`),
            h('div', null, `样本：A ${reveal?.sample?.progress?.setsA ?? 0}/8 套 · B ${reveal?.sample?.progress?.setsB ?? 0}/8 套 · 有效配对 ${reveal?.sample?.progress?.judgedPairs ?? 0}/8`),
            decision === null
              ? h('div', { style: { display: 'flex', gap: '6px', marginTop: '4px', alignItems: 'center' } },
                  h('input', { value: reason, placeholder: '采纳 / 拒绝的理由（必填）', maxLength: 400, onChange: (e) => setReason(e.target.value) }),
                  h('button', { type: 'button', style: styles.buttonSmall, disabled: busy !== '' || reason === '', onClick: () => void act({ action: 'experiment.decide', id: experiment.id, verdict: 'adopted', reason }) }, '采用新版'),
                  h('button', { type: 'button', style: styles.buttonSmall, disabled: busy !== '' || reason === '', onClick: () => void act({ action: 'experiment.decide', id: experiment.id, verdict: 'rejected', reason }) }, '拒绝'))
              : h('div', null, `已决定：${decision.verdict === 'adopted' ? '采用新版' : '拒绝'} · ${decision.reason}`))
      return h('div', { style: { marginTop: '10px', paddingTop: '8px', borderTop: '1px dashed rgba(0,0,0,0.12)' } },
        h('div', { style: styles.small }, `${experiment.id} · ${experiment.status} · 主变化项 ${experiment.primaryChange || '—'} · ${experiment.reps} 对`),
        experiment.hypothesis === '' ? null : h('div', { style: styles.small }, '假设：' + experiment.hypothesis),
        pairs,
        revealBlock,
        h('div', { style: styles.small }, '生图 ' + experiment.requestsUsed.image + '/' + (experiment.budgetRequests?.image ?? '不限') + ' · 评审 ' + experiment.requestsUsed.review + '/' + (experiment.budgetRequests?.review ?? '不限')),
        decision === null && experiment.reps < 20 ? h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', marginTop: '4px' } },
          h('input', { type: 'number', min: 1, max: 20 - experiment.reps, value: extra, 'aria-label': '追加配对数', onChange: e => setExtra(Number(e.target.value)) }),
          h('input', { type: 'number', min: 0, value: topUp.image, 'aria-label': '生图预算补额', onChange: e => setTopUp({ ...topUp, image: Number(e.target.value) }) }),
          h('input', { type: 'number', min: 0, value: topUp.review, 'aria-label': '评审预算补额', onChange: e => setTopUp({ ...topUp, review: Number(e.target.value) }) }),
          h('button', { type: 'button', disabled: busy !== '' || !Number.isInteger(extra) || extra < 1 || extra + experiment.reps > 20,
            onClick: () => void act({ action: 'experiment.append', id: experiment.id, reps: extra, budgetRequests: { image: topUp.image, review: topUp.review } }) }, '追加配对 + 补额')) : null)
    }

    /** 流程版本块：快照 + 恢复默认 + 用此版本重跑。 */
    function FlowBlock({ library, form, busy, act }) {
      const flows = library?.flows ?? []
      const rows = flows.length === 0
        ? [h('div', { key: 'empty', style: styles.small }, '还没有流程版本（跑出一条生成记录后自动生成）。')]
        : flows.map((flow) => h('div', { key: flow.id, style: { marginTop: '6px' } },
            h('div', { style: styles.small }, `${flow.label} · ${flow.id} · ${flow.snapshot?.model?.id ?? '?'} · ${flow.createdAt}`
              + (flow.isDefault ? ' · 当前默认' : '')),
            h('div', { style: { display: 'flex', gap: '6px', marginTop: '4px', alignItems: 'center' } },
              h('button', { type: 'button', style: styles.buttonSmall, disabled: busy !== '' || flow.isDefault === true, onClick: () => void act({ action: 'flow.restore', id: flow.id, reason: '面板恢复' }) }, '恢复为默认'),
              h('button', { type: 'button', style: styles.buttonSmall, disabled: busy !== '' || form.batchId === '', onClick: () => void act({ action: 'flow.rerun', flowVersionId: flow.id, batchId: form.batchId }) }, '用此版本 + 当前批次重跑'),
              h('details', null,
                h('summary', { style: styles.small }, '快照'),
                h('pre', { style: { ...styles.small, whiteSpace: 'pre-wrap', maxHeight: '180px', overflow: 'auto' } }, JSON.stringify({
                  model: flow.snapshot?.model,
                  params: flow.snapshot?.params,
                  garmentOrder: flow.snapshot?.garmentOrder,
                  prompts: Object.fromEntries(Object.entries(flow.snapshot?.prompts ?? {}).map(([stage, item]) => [stage, { version: item.version, hash: item.hash }])),
                  review: flow.snapshot?.review,
                  rework: flow.snapshot?.rework,
                }, null, 1))))))
      return h('div', { style: styles.section },
        h('h3', { style: { marginTop: 0 } }, '流程版本（不可变快照）'),
        rows)
    }
    function TasksPanel() {
      const [runs, setRuns] = useState([])
      const [reviewReady, setReviewReady] = useState(false)
      const [review, setReview] = useState(null)
      const [detail, setDetail] = useState(null)
      const [creating, setCreating] = useState(false)
      /** null = 没开；'form' = 编辑评审模型。 */
      const [reviewOpen, setReviewOpen] = useState(false)
      /** 看大图（灯箱）：存图片 URL，null = 不显示。 */
      const [zoom, setZoom] = useState(null)
      /** 「调试」：开了才显示每段的提示词与请求参数（默认关，不占版面）。 */
      const [debug, setDebug] = useState(() => {
        try {
          return window.localStorage.getItem(DEBUG_KEY) === '1'
        } catch {
          return false
        }
      })
      const toggleDebug = () => {
        const next = !debug
        setDebug(next)
        try {
          window.localStorage.setItem(DEBUG_KEY, next ? '1' : '0')
        } catch {
          // 隐私模式 / 无 localStorage：只用本次会话的内存状态。
        }
      }
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState(false)

      const load = useCallback(async () => {
        try {
          const data = await requestJson(`${API.runs}?limit=50`)
          setRuns(data.runs ?? [])
          setReviewReady(data.reviewReady === true)
          setError('')
        } catch (err) {
          setError(err.message)
        }
      }, [])

      useEffect(() => {
        void load()
      }, [load])

      // 有记录在跑就每 1.5 秒刷一次；都停了就不发请求。
      const anyRunning = runs.some((run) => run.status === 'running' || run.status === 'queued')
      const detailRunning = detail !== null && (detail.run.status === 'running' || detail.run.status === 'queued')
      useEffect(() => {
        if (!anyRunning && !detailRunning) return undefined
        const timer = setTimeout(async () => {
          await load()
          if (detail !== null) {
            try {
              const data = await requestJson(`${API.run}?id=${encodeURIComponent(detail.run.id)}`)
              setDetail(data.detail)
            } catch {
              /* 下一次再试 */
            }
          }
        }, 1500)
        return () => clearTimeout(timer)
      }, [anyRunning, detailRunning, load, detail])

      useEffect(() => {
        if (notice === '') return undefined
        const timer = setTimeout(() => setNotice(''), 6000)
        return () => clearTimeout(timer)
      }, [notice])

      const openDetail = async (id) => {
        try {
          const data = await requestJson(`${API.run}?id=${encodeURIComponent(id)}`)
          setDetail(data.detail)
          setError('')
        } catch (err) {
          setError(err.message)
        }
      }

      /** 发一个操作（取消 / 重跑单段 / 整单重跑 / 归档），成功后刷新列表与详情。 */
      const act = async (id, action, extra = {}) => {
        setBusy(true)
        try {
          const data = await postJson(API.runAction, { id, action, ...extra })
          await openDetail(data?.run?.run?.id ?? id)
          await load()
          setError('')
          setNotice(`${action === 'cancel' ? '已取消' : action === 'archive' ? '已归档到图库' : action === 'rerun-run' ? '已新建一条记录并开始跑' : '已开始重跑'}`)
        } catch (err) {
          setError(err.message)
        } finally {
          setBusy(false)
        }
      }

      const loadReview = async () => {
        try {
          const data = await requestJson(API.reviewModel)
          setReview(data.review)
        } catch (err) {
          setError(err.message)
        }
      }

      useEffect(() => {
        void loadReview()
      }, [])

      /** 渠道名字表：详情里要显示「这条记录用的是哪个渠道 · 模型」（mock 标红）。 */
      const [channels, setChannels] = useState(null)
      useEffect(() => {
        let alive = true
        requestJson(API.channels)
          .then((data) => {
            if (alive) setChannels(data.channels ?? [])
          })
          .catch(() => {
            // 拿不到就退回显示渠道 id，不影响其它功能。
          })
        return () => {
          alive = false
        }
      }, [])
      const channelOf = (id) => (channels ?? []).find((channel) => channel.id === id) ?? null

      return h(
        'div',
        { style: styles.page },
        h(
          'div',
          { style: styles.header },
          h('h2', { style: styles.title }, '任务中心'),
          h(
            'button',
            { type: 'button', style: styles.buttonSmallPrimary, onClick: () => setCreating(true) },
            '＋ 新建生成记录',
          ),
          h(
            'button',
            {
              type: 'button',
              style: styles.buttonSmall,
              onClick: () => {
                setReviewOpen(true)
                void loadReview()
              },
            },
            reviewReady ? `评审模型：${review?.model ?? '已配置'}` : '评审模型：未配置',
          ),
          h(
            'button',
            {
              type: 'button',
              style: debug ? { ...styles.buttonSmall, borderColor: colors.accent ?? colors.border, fontWeight: 650 } : styles.buttonSmall,
              onClick: toggleDebug,
              title: '显示每段的提示词与请求参数（模型 / 尺寸 / 张数 / 参考图）',
            },
            debug ? '调试：开' : '调试：关',
          ),
          h('span', { style: { ...styles.small, marginLeft: 'auto' } }, reviewReady ? 'P4 会真打分' : 'P4 会标「未做质检」，不假装通过'),
        ),
        error === '' ? null : h('div', { style: styles.banner('error') }, error),
        notice === '' ? null : h('div', { style: styles.banner('ok') }, notice),
        h(
          'div',
          { style: styles.body },
          runs.length === 0
            ? h(
                'div',
                { style: styles.empty },
                h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, '还没有生成记录'),
                h('div', null, '点右上角「＋ 新建生成记录」：选正脸 + 姿势 + 至少一件商品，然后开始跑。'),
              )
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, runs.map((run) => h(RunRow, {
                key: run.id,
                run,
                busy,
                onOpen: () => openDetail(run.id),
                onCancel: () => act(run.id, 'cancel'),
                onRerun: () => act(run.id, 'rerun-run'),
                onArchive: () => act(run.id, 'archive'),
              }))),
        ),
        detail === null
          ? null
          : h(RunDetailDrawer, {
              detail,
              busy,
              debug,
              channelOf,
              onZoom: setZoom,
              onClose: () => setDetail(null),
              onCancel: () => act(detail.run.id, 'cancel'),
              onArchive: () => act(detail.run.id, 'archive'),
              onRerunRun: () => act(detail.run.id, 'rerun-run'),
              onRerunStage: (step) => act(detail.run.id, 'rerun-stage', { stage: step.kind, slot: step.slot ?? undefined }),
              onRefresh: () => openDetail(detail.run.id),
              onRated: (stageId, rating) => setDetail(current => {
                if (current?.run.id !== detail.run.id) return current
                return { ...current, history: current.history.map(stage => stage.id === stageId
                  ? { ...stage, ratings: [...(stage.ratings ?? []).filter(item => item.at !== rating.at || item.source !== rating.source), rating] }
                  : stage) }
              }),
            }),
        creating
          ? h(CreateRunDrawer, {
              onClose: () => setCreating(false),
              onCreated: async (runId) => {
                setCreating(false)
                await load()
                await openDetail(runId)
              },
            })
          : null,
        reviewOpen
          ? h(ReviewModelDrawer, {
              review,
              onClose: () => setReviewOpen(false),
              onSaved: async (saved) => {
                setReview(saved)
                setReviewOpen(false)
                await load()
                setNotice(saved?.ready === true ? '评审模型已保存（P4 会真打分）' : '已保存，但还缺东西：P4 仍标「未做质检」')
              },
            })
          : null,
        zoom === null ? null : h(ZoomOverlay, { url: zoom, onClose: () => setZoom(null) }),
      )
    }

    /** 列表里的一行。 */
    function RunRow(props) {
      const { run, busy, onOpen, onCancel, onRerun, onArchive } = props
      const [label, tone] = RUN_STATUS_TONE[run.status] ?? [run.status, '']
      const active = run.status === 'running' || run.status === 'queued'
      return h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            padding: '9px 12px',
            border: `1px solid ${colors.border}`,
            borderRadius: colors.radiusSm,
            background: colors.layer,
            cursor: 'pointer',
          },
          onClick: onOpen,
        },
        h('span', { style: styles.pill(tone) }, label),
        h(
          'div',
          { style: { flex: '1 1 auto', minWidth: 0 } },
          h('div', { style: { fontSize: '13px', fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, run.title),
          h(
            'div',
            { style: styles.small },
            [run.progress === null || run.progress === undefined ? null : run.progress, runLineSummary(run)]
              .filter((item) => item !== null)
              .join(' · '),
          ),
        ),
        active
          ? h('button', {
              type: 'button',
              style: styles.buttonSmall,
              disabled: busy,
              onClick: (event) => {
                event.stopPropagation()
                onCancel()
              },
            }, '取消')
          : null,
        run.status === 'succeeded' || run.status === 'failed'
          ? h('button', {
              type: 'button',
              style: styles.buttonSmall,
              disabled: busy,
              onClick: (event) => {
                event.stopPropagation()
                onRerun()
              },
            }, '整单重跑')
          : null,
        run.status === 'succeeded' && run.archived !== true
          ? h('button', {
              type: 'button',
              style: styles.buttonSmall,
              disabled: busy,
              onClick: (event) => {
                event.stopPropagation()
                onArchive()
              },
            }, '归档')
          : null,
        h('button', {
          type: 'button',
          style: styles.buttonSmall,
          onClick: (event) => {
            event.stopPropagation()
            onOpen()
          },
        }, '详情'),
      )
    }

    /**
     * 全流程诊断卡：按钮有等待态、防重复提交，成功后自动展开结果。
     * 盲评期间只显示「诊断已完成 + 还差哪几段」，要等人工裁决完才给结论。
     */
    function DiagnosisCard({ detail, runId, ready, onRefresh }) {
      const [pending, setPending] = useState(false)
      const [error, setError] = useState('')
      const [opened, setOpened] = useState(false)
      const diagnosis = detail?.diagnosis ?? null
      const pendingStages = detail?.pendingDiagnosisStages ?? []
      const run = async () => {
        if (pending) return
        setPending(true)
        setError('')
        try {
          await postJson(API.runAction, { id: runId, action: 'diagnose' })
          setOpened(true)
          await onRefresh?.()
        } catch (err) {
          setError(err.message)
        } finally {
          setPending(false)
        }
      }
      const conclusion = diagnosis === null
        ? null
        : pendingStages.length > 0
          ? h('div', { style: styles.small }, `诊断已完成；还需裁决 ${pendingStages.join('、')} 后才能揭晓（盲评）`)
          : h('div', { style: styles.small },
              `缺陷：${diagnosis.defectTypeLabel} · 首次出现 ${diagnosis.defectStage}`,
              h('div', null, `证据：${diagnosis.evidence}`),
              h('div', null, `可能原因：${diagnosis.likelyCause}`),
              h('div', null, `返工建议：${diagnosis.reworkSuggestion}`),
              diagnosis.confidence === 'uncertain' ? h('div', null, '（模型标了不确定，以人工判断为准）') : null)
      return h('div', { style: { marginTop: '8px' } },
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
          h('button', {
            type: 'button',
            style: styles.buttonSmall,
            disabled: pending || ready !== true,
            onClick: () => void run(),
          }, pending ? '诊断中…' : '全流程诊断'),
          error === '' ? null : h('span', { role: 'alert', style: { ...styles.small, color: colors.error } }, `诊断失败：${error}`),
          error !== '' ? null : h('span', { style: styles.small }, pending ? '正在看完整时间线…' : (diagnosis === null ? '' : '诊断已完成'))),
        conclusion === null
          ? null
          : h('details', { open: opened || pendingStages.length === 0 },
              h('summary', null, '诊断结果'),
              conclusion))
    }

    /** 单个候选的操作反馈：等待中 / 已保存（带时间）/ 具体错误。 */
    function ArtifactFeedback({ feedback }) {
      if (feedback === null || feedback === undefined) return null
      const time = Number.isFinite(feedback.at) ? new Date(feedback.at).toLocaleTimeString() : ''
      const style = feedback.kind === 'error'
        ? { ...styles.small, color: colors.error }
        : { ...styles.small, color: feedback.kind === 'ok' ? colors.primary : colors.dimmed }
      return h('div', { role: feedback.kind === 'error' ? 'alert' : 'status', style }, `${feedback.message}${time === '' ? '' : ' · ' + time}`)
    }
    /** 阶段评分卡：人工先独立评（盲评）→ 揭晓两方依据与分差 → 裁决 / 定向返工。 */
    const DEFECT_OPTIONS = [
      ['none', '无缺陷'], ['face_mismatch', '脸不像'], ['pose_error', '姿势错'],
      ['garment_gone', '已有衣物被吃掉'], ['garment_wrong', '新件款式/颜色错'],
      ['body_artifact', '人体崩'], ['scene_drift', '背景或光照跑偏'], ['subject_changed', '人物被改'],
    ]
    /**
     * 阶段评价卡：**Agent 评价 / 人工评价 两个并列区域，各自提交、各自显示**。
     * - Agent 侧：评审完成后立刻显示分数、依据、缺陷类型与首次出现阶段、返工建议；再次评审显示最新，旧结果收进「历史」。
     * - 人工侧：始终可以独立填分数 / 评语 / 裁决（可用、需返工），提交后立刻显示。
     * - 两边都有分数时额外给分差；返工仍只由人点。
     */
    function StageRating({ stage, runId, ready, onChanged, onZoom }) {
      const artifacts = Array.isArray(stage.artifacts) && stage.artifacts.length > 0
        ? stage.artifacts
        : [{ artifactId: null, url: stage.outputUrl, ratings: [], decisions: [] }]
      const [draft, setDraft] = useState({})
      // 按候选记录在途操作：`{ 'review-stage|stage#1': true }`——一个候选在跑，别的候选照样能点。
      const [pendingMap, setPendingMap] = useState({})
      // 反馈按「区域 + 候选」分开：Agent 区的提示不会跑到人工区（`agent|stage#1` / `human|stage#1`）。
      const [feedback, setFeedback] = useState({})
      // 服务端响应里带回的最新结果先存本地，刷新回来之前也能立刻显示。
      const [local, setLocal] = useState({})
      const emptyLocal = { agent: [], human: [], decisions: [] }
      const localOf = (key) => local[key] ?? emptyLocal
      const pushLocal = (key, field, value) => setLocal((prev) => {
        if (value === null || value === undefined) return prev
        const current = prev[key] ?? emptyLocal
        const list = [...(current[field] ?? []), value]
        const deduped = list.filter((item, index) => list.findIndex((other) => (other.at ?? '') === (item.at ?? '')) === index)
        return { ...prev, [key]: { ...current, [field]: deduped.slice(-20) } }
      })
      const mergeByAt = (server, extra) => {
        const list = [...(server ?? []), ...(extra ?? [])]
        return list.filter((item, index) => list.findIndex((other) => (other.at ?? '') === (item.at ?? '')) === index)
      }
      const fieldOf = (artifactId, key) => draft[`${artifactId}:${key}`] ?? ''
      const setField = (artifactId, key, value) => setDraft((prev) => ({ ...prev, [`${artifactId}:${key}`]: value }))
      const ping = (key, area, kind, message) => setFeedback((prev) => ({ ...prev, [`${area}|${key}`]: { kind, message, at: Date.now() } }))
      const feedbackOf = (key, area) => feedback[`${area}|${key}`] ?? null
      const pendingOf = (key) => Object.keys(pendingMap).some((token) => token.endsWith(`|${key}`))
      const pendingActionOf = (key, action) => pendingMap[`${action}|${key}`] === true
      const markPending = (token, on) => setPendingMap((prev) => {
        const next = { ...prev }
        if (on) next[token] = true
        else delete next[token]
        return next
      })
      const call = async (body, key, area, okMessage) => {
        const token = `${body.action}|${key}`
        if (pendingMap[token] === true) return
        markPending(token, true)
        ping(key, area, 'pending', body.action === 'review-stage' ? 'Agent 评审中…' : '保存中…')
        try {
          const result = await postJson(API.runAction, body)
          if (body.action === 'review-stage') pushLocal(key, 'agent', result?.rating)
          if (body.action === 'rate-stage') pushLocal(key, 'human', result?.rating)
          if (body.action === 'verdict-stage') pushLocal(key, 'decisions', result?.decision)
          ping(key, area, 'ok', okMessage ?? '已保存')
          await onChanged?.()
        } catch (err) {
          // 失败只报错；上次成功的结果还在数据里（连同本地缓存）继续显示。
          ping(key, area, 'error', err.message)
        } finally {
          markPending(token, false)
        }
      }
      const targets = { P1: ['正脸', '姿势'], P2: ['上一轮穿搭', '本轮商品'], P3: ['换装结果', '环境'] }
      const refs = stage.inputAssetIds.map((id, index) => ({
        label: targets[stage.stage]?.[index] ?? '参考图',
        url: String(id).startsWith('runs/')
          ? API.runFile + '?id=' + encodeURIComponent(runId) + '&file=' + encodeURIComponent(String(id).split('/').pop())
          : API.assetFile + '?id=' + encodeURIComponent(id) + '&which=original',
      }))
      const defectLabel = (type) => (DEFECT_OPTIONS.find(([value]) => value === type) ?? ['', '未知'])[1]
      const paneStyle = { flex: '1 1 240px', minWidth: '220px', padding: '8px', border: '1px solid rgba(0,0,0,0.12)', borderRadius: '6px' }
      return h('details', { style: { marginTop: '10px' } },
        h('summary', null, [
          stage.stage, stage.slot, '第' + stage.attemptNo + '次',
          artifacts.length > 1 ? artifacts.length + ' 张候选' : '1 张',
          (stage.ratings ?? []).length > 0 ? (stage.ratings ?? []).length + ' 条评价' : '',
        ].filter(Boolean).join(' · ')),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '6px' } },
          [...refs, { label: '本段产物', url: stage.outputUrl }].filter((pic) => Boolean(pic.url)).map((pic) =>
            h('button', { key: pic.label, type: 'button', style: styles.buttonSmall, onClick: () => onZoom(pic.url) },
              h('img', { src: pic.url, alt: pic.label, loading: 'lazy', style: { display: 'block', width: 80, height: 96, objectFit: 'contain' } }),
              pic.label))),
        artifacts.map((artifact, index) => {
          const key = artifact.artifactId ?? 'stage'
          const mine = localOf(key)
          const agentRatings = mergeByAt((artifact.ratings ?? []).filter((item) => item.source === 'agent'), mine.agent)
            .sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')))
          const humanRatings = mergeByAt((artifact.ratings ?? []).filter((item) => item.source === 'human'), mine.human)
            .sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')))
          const decisions = mergeByAt(artifact.decisions ?? [], mine.decisions)
          const latestAgent = agentRatings.slice(-1)[0] ?? null
          const olderAgent = agentRatings.slice(0, -1).reverse()
          const firstHuman = humanRatings.find((item) => item.firstHuman === true) ?? null
          const latestHuman = humanRatings.slice(-1)[0] ?? null
          const decision = decisions.slice(-1)[0] ?? null
          const score = fieldOf(key, 'score')
          const note = fieldOf(key, 'note')
          const defectType = fieldOf(key, 'type') || 'none'
          const defectStage = fieldOf(key, 'stage') || stage.stage
          const finding = { defectType, defectStage, evidence: note || '（人工判断）', reworkSuggestion: note || '（人工判断）' }
          const agentFind = latestAgent?.finding ?? null
          const delta = latestAgent !== null && latestHuman !== null ? Math.abs(latestAgent.score - latestHuman.score) : null
          const located = agentFind !== null && decision !== null && decision.finding !== null
            ? (agentFind.defectStage === decision.finding.defectStage ? '一致' : '不一致')
            : null
          return h('div', { key: key, style: { marginTop: '8px', paddingTop: '6px', borderTop: '1px dashed rgba(0,0,0,0.12)' } },
            artifacts.length > 1 ? h('div', { style: styles.small }, '候选 #' + (index + 1)) : null,
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'stretch' } },
              // ── 左：Agent 评价（保存后立刻显示）
              h('div', { style: paneStyle },
                h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, 'Agent 评价'),
                latestAgent === null
                  ? h('div', { style: styles.small }, '还没有 Agent 评价：点下面的「请 Agent 评图」。')
                  : h('div', { style: styles.small },
                      h('div', null, `${latestAgent.score}/5 · ${latestAgent.model ?? ''}`),
                      h('div', null, `依据：${latestAgent.note}`),
                      agentFind === null || agentFind.defectType === 'none'
                        ? h('div', null, '缺陷：无')
                        : h('div', null, `缺陷：${defectLabel(agentFind.defectType)} · 首次出现 ${agentFind.defectStage}${agentFind.confidence === 'uncertain' ? '（模型标注不确定）' : ''}`),
                      agentFind !== null && agentFind.reworkSuggestion !== '' ? h('div', null, `返工建议：${agentFind.reworkSuggestion}`) : null),
                olderAgent.length === 0
                  ? null
                  : h('details', { style: { marginTop: '4px' } },
                      h('summary', { style: styles.small }, `历史 Agent 评价（${olderAgent.length}）`),
                      olderAgent.map((item, i) => h('div', { key: i, style: styles.small }, `${item.score}/5 · ${item.note}`))),
                h('div', { style: { marginTop: '6px' } },
                  h('button', {
                    type: 'button',
                    style: styles.buttonSmall,
                    disabled: pendingOf(key) || ready !== true,
                    onClick: () => call({ id: runId, stageId: stage.id, artifactId: artifact.artifactId, action: 'review-stage' }, key, 'agent', '本次评审已保存（左侧已更新）'),
                  }, pendingActionOf(key, 'review-stage') ? 'Agent 评审中…' : (latestAgent === null ? '请 Agent 评图' : '重新评审')),
                  ready !== true ? h('span', { style: styles.small }, '（先配置评审模型）') : null),
                h(ArtifactFeedback, { feedback: feedbackOf(key, 'agent') })),
              // ── 右：人工评价（始终可填）
              h('div', { style: paneStyle },
                h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, '人工评价'),
                latestHuman === null
                  ? h('div', { style: styles.small }, '还没有人工评价。')
                  : h('div', { style: styles.small },
                      h('div', null, `最新 ${latestHuman.score}/5 · ${latestHuman.note}`),
                      firstHuman !== null && firstHuman !== latestHuman ? h('div', null, `首评 ${firstHuman.score}/5（已锁定，改分只追加）`) : null),
                h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '6px' } },
                  h('select', { value: score, 'aria-label': '人工评分', onChange: (event) => setField(key, 'score', event.target.value) },
                    h('option', { value: '' }, '选择评分'),
                    ['严重偏离', '明显缺陷', '需修改', '可用', '高度符合'].map((label, i) =>
                      h('option', { key: i, value: i + 1 }, (i + 1) + ' · ' + label))),
                  h('input', { value: note, maxLength: 500, placeholder: '评语（选填）', onChange: (event) => setField(key, 'note', event.target.value) })),
                h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '6px', alignItems: 'center' } },
                  h('select', { value: defectType, 'aria-label': '缺陷类型', onChange: (event) => setField(key, 'type', event.target.value) },
                    DEFECT_OPTIONS.map(([value, label]) => h('option', { key: value, value }, label))),
                  h('select', { value: defectStage, 'aria-label': '首次出现阶段', onChange: (event) => setField(key, 'stage', event.target.value) },
                    ['P1', 'P2', 'P3', 'unknown'].map((value) => h('option', { key: value, value }, '首次出现在 ' + value)))),
                h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '6px' } },
                  h('button', { type: 'button', style: styles.buttonSmall, disabled: pendingOf(key) || score === '', onClick: () => call({ id: runId, stageId: stage.id, artifactId: artifact.artifactId, action: 'rate-stage', score: Number(score), note }, key, 'human', '人工评价已保存') }, '保存人工评分'),
                  h('button', { type: 'button', style: styles.buttonSmall, disabled: pendingOf(key) || artifact.artifactId == null, onClick: () => call({ id: runId, stageId: stage.id, artifactId: artifact.artifactId, action: 'verdict-stage', verdict: 'usable', finding, note }, key, 'human', '已记为可用') }, '可用'),
                  h('button', { type: 'button', style: styles.buttonSmall, disabled: pendingOf(key) || artifact.artifactId == null, onClick: () => call({ id: runId, stageId: stage.id, artifactId: artifact.artifactId, action: 'verdict-stage', verdict: 'rework', finding, note }, key, 'human', '已记为需返工') }, '需返工')),
                decision === null
                  ? null
                  : h('div', { style: styles.small }, `裁决：${decision.verdict === 'usable' ? '可用' : '需返工'}${decision.finding?.defectType && decision.finding.defectType !== 'none' ? ' · ' + defectLabel(decision.finding.defectType) + ' · 首次出现在 ' + decision.finding.defectStage : ''}`),
                h(ArtifactFeedback, { feedback: feedbackOf(key, 'human') })),
            ),
            delta === null
              ? null
              : h('div', { style: styles.small }, `分差 Δ=${delta} · 评分${delta <= 1 ? '接近' : '分歧较大'}${located === null ? '' : ' · 定位' + located}`),
            decision?.verdict === 'rework'
              ? h('div', { style: { marginTop: '6px' } },
                  h('button', { type: 'button', style: styles.buttonSmall, disabled: pendingOf(key), onClick: () => call({ id: runId, action: 'rework-from', stage: stage.stage, slot: stage.slot ?? undefined }, key, 'human', '已从这里返工（返工前 / 后对照见下方历史）') }, '从这里返工'))
              : null)
        }))
    }
    function RunDetailDrawer(props) {
      const { detail, busy, onClose, onCancel, onArchive, onRerunRun, onRerunStage, onRefresh, debug, channelOf, onZoom } = props
      const run = detail.run
      const recipe = detail.recipe ?? null
      const channel = recipe === null ? null : (typeof channelOf === 'function' ? channelOf(recipe.providerId) : null)
      const channelLabel = channel?.name ?? recipe?.providerId ?? ''
      const isMockRun = channel?.isMock === true
      const [label, tone] = RUN_STATUS_TONE[run.status] ?? [run.status, '']
      const active = run.status === 'running' || run.status === 'queued'
      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key === 'Escape') onClose()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onClose])
      return h(
        'div',
        { style: styles.drawerLayer, onClick: onClose },
        h(
          'div',
          {
            style: { ...styles.drawer, width: 'min(720px, 94vw)' },
            onClick: (event) => event.stopPropagation(),
          },
          h(
            'div',
            { style: styles.drawerHead },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
              h('span', { style: { fontSize: '14px', fontWeight: 650, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, run.title),
              h('span', { style: styles.pill(tone) }, label),
            ),
            h('div', { style: { display: 'flex', gap: '6px' } },
              h('button', { type: 'button', style: styles.buttonSmall, onClick: onRefresh }, '刷新'),
              h('button', { type: 'button', style: styles.buttonSmall, onClick: onClose }, '关闭'),
            ),
          ),
          h(
            'div',
            { style: styles.drawerBody },
            h('div', { style: styles.small }, runLineSummary(run)),
            recipe === null
              ? null
              : h(
                  'div',
                  { style: { ...styles.small, color: colors.primary, fontWeight: 600 } },
                  `渠道 ${channelLabel} · ${recipe.model}`,
                  h(
                    'span',
                    { style: { color: isMockRun ? colors.error : colors.dimmed, fontWeight: isMockRun ? 700 : 400 } },
                    isMockRun ? '（假图 · 只测流程，不花钱）' : '',
                  ),
                  h('span', { style: { color: colors.dimmed, fontWeight: 400 } }, ` · 比例 ${recipe.aspect} · 候选 ${recipe.count} 张`),
                ),
            run.error === null
              ? null
              : h(
                  'div',
                  { style: styles.banner('error') },
                  h('div', { style: { fontWeight: 600 } }, `失败在 ${run.stage ?? '?'} · ${run.error.kind}`),
                  h('div', { style: { marginTop: '4px', whiteSpace: 'pre-wrap' } }, run.error.message),
                ),
            detail.steps.map((step) => h(StageRow, { key: step.key, step, run, busy, active, onRerunStage, debug, onZoom })),
            detail.needsDecision === true
              ? h('div', { style: styles.banner('warn') }, '评审判 fail 但还没人裁决：看完阶段卡后点「可用」或「这需返工」（返工方式=人工确认，不点不会花钱）。')
              : null,
            run.flowVersionId === null || run.flowVersionId === undefined
              ? h('div', { style: styles.small }, '流程版本：未记录（历史数据，无快照）')
              : h('div', { style: styles.small }, `流程 ${detail.flowVersion?.label ?? run.flowVersionId} · 批次 ${detail.batch?.id ?? run.batchId ?? '—'}`
                  + (detail.flowVersion?.isDefault === true ? '（当前默认）' : '')),
            h(DiagnosisCard, {
              detail,
              runId: run.id,
              ready: detail.defaults?.reviewReady,
              onRefresh,
            }),
            h('h3', null, '阶段评分'),
            (detail.history ?? []).filter(stage => stage.status === 'succeeded' && stage.outputUrl).map(stage =>
              h(StageRating, { key: stage.id, stage, runId: run.id, ready: detail.defaults?.reviewReady, onChanged: onRefresh, onZoom })),

            h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '4px' } },
              active ? h('button', { type: 'button', style: styles.buttonSmall, disabled: busy, onClick: onCancel }, '取消执行') : null,
              run.status === 'succeeded' || run.status === 'failed'
                ? h('button', { type: 'button', style: styles.buttonSmall, disabled: busy, onClick: onRerunRun }, '整单重跑（新建一条）')
                : null,
              run.status === 'succeeded' && run.archived !== true
                ? h('button', { type: 'button', style: styles.buttonSmall, disabled: busy, onClick: onArchive }, '归档结果到图库')
                : null,
              run.archived === true ? h('span', { style: styles.small }, '已归档到图库') : null,
            ),
            h('div', { style: styles.small }, `记录 ${run.id} · 配方 ${run.recipeId}`),
          ),
        ),
      )
    }

    /** 「调试」开关的记忆键（面板关掉再打开还记着）。 */
    const DEBUG_KEY = 'outfit.tasks.debug'

    /**
     * 段的 notes 拆两拨：普通说明（一直显示）与调试信息（`debug:` 前缀，开了调试才显示）。
     * @param {any[]|null|undefined} notes
     * @returns {{ plain: string[], debug: any[] }}
     */
    function splitNotes(notes) {
      /** @type {string[]} */
      const plain = []
      /** @type {any[]} */
      const debug = []
      for (const note of notes ?? []) {
        if (typeof note !== 'string') continue
        if (note.startsWith('debug:')) {
          try {
            debug.push(JSON.parse(note.slice('debug:'.length)))
          } catch {
            plain.push(note)
          }
          continue
        }
        plain.push(note)
      }
      return { plain, debug }
    }

    /**
     * 一段的「调试」块：这一段到底发了什么提示词、什么参数。
     * 默认收起（`<details>`），开了调试才出现在详情里，不占用版面。
     */
    function DebugBlock(props) {
      const { info } = props
      const refs = Array.isArray(info?.refs) ? info.refs : []
      const params = [
        info?.model ? `模型 ${info.model}` : '',
        info?.size ? `尺寸 ${info.size}` : '',
        info?.count !== null && info?.count !== undefined ? (info.kind === 'review' ? `送审 ${info.count} 张` : `要 ${info.count} 张`) : '',
        info?.cacheHit === true ? '命中缓存（没调用）' : '',
        info?.note ? String(info.note) : '',
        `参考图 ${refs.length} 张${refs.length > 0 ? `：${refs.map((ref) => ref.label).join(' / ')}` : ''}`,
      ].filter((item) => item !== '')
      return h(
        'details',
        {
          style: {
            ...styles.small,
            background: colors.layer2,
            border: `1px solid ${colors.border}`,
            borderRadius: '4px',
            padding: '6px 8px',
          },
        },
        h(
          'summary',
          { style: { cursor: 'pointer', fontWeight: 600 } },
          `${info?.kind === 'review' ? '评审提示词' : '提示词'} ▾ ${info?.stage ?? ''}${info?.slot ? ` · ${SLOT_SHORT[info.slot] ?? info.slot}` : ''}`,
        ),
        h('div', { style: { marginTop: '4px' } }, params.join(' · ')),
        h(
          'pre',
          {
            style: {
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              margin: '6px 0 0',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: '11px',
              lineHeight: '1.45',
              userSelect: 'text',
            },
          },
          String(info?.prompt ?? ''),
        ),
      )
    }

    /**
     * 图放大：面板里自带的灯箱（不用 window.open——宿主 webview 里会被拦，点了没反应）。
     * 点背景 / 按 Esc 关闭。
     */
    function ZoomOverlay(props) {
      const { url, onClose } = props
      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key === 'Escape') onClose()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onClose])
      return h(
        'div',
        {
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 60,
            background: 'rgba(0,0,0,0.78)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'zoom-out',
            padding: '24px',
          },
          onClick: onClose,
          title: '点任意处关闭（Esc）',
        },
        h('img', {
          src: url,
          alt: '放大预览',
          style: { maxWidth: '92vw', maxHeight: '92vh', objectFit: 'contain', borderRadius: '6px', boxShadow: '0 8px 32px rgba(0,0,0,0.5)' },
        }),
      )
    }

    /** 详情里的一段（P1 / P2 ×N / P3 / P4）。 */
    function StageRow(props) {
      const { step, run, busy, active, onRerunStage, debug: debugOn, onZoom } = props
      const rerunnable = !active && step.status !== 'pending'
      const notes = splitNotes(step.notes)
      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
            padding: '9px 10px',
            border: `1px solid ${colors.border}`,
            borderRadius: colors.radiusSm,
            background: colors.layer,
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('span', { style: { fontSize: '12.5px', fontWeight: 600 } }, step.label),
          h('span', { style: styles.pill(stageTone(step)) }, STAGE_STATUS_TEXT[step.status] ?? step.status),
          step.cacheHit ? h('span', { style: styles.pill('ok') }, '命中缓存') : null,
          step.calls > 0 ? h('span', { style: styles.small }, `${step.calls} 次调用`) : null,
          Number.isFinite(step.durationMs) ? h('span', { style: styles.small }, runDurationText(step.durationMs)) : null,
          step.attemptNo > 1 ? h('span', { style: styles.small }, `第 ${step.attemptNo} 次`) : null,
          h('span', { style: { flex: '1 1 auto' } }),
          rerunnable
            ? h(
                'button',
                {
                  type: 'button',
                  style: styles.buttonSmall,
                  disabled: busy,
                  onClick: () => onRerunStage(step),
                },
                step.kind === 'P2' ? '只重跑这一件' : '只重跑这一段',
              )
            : null,
        ),
        h(
          'div',
          { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
          (step.inputAssetIds ?? []).length === 0
            ? null
            : h('span', { style: { ...styles.small, color: colors.dimmed } }, '输入'),
          (step.inputAssetIds ?? []).map((item, index) => {
            if (!isStagePath(item)) {
              const src = thumbUrl(item)
              return h('img', {
                key: `in-${index}`,
                src,
                alt: '输入素材',
                title: '点开看大图',
                onClick: () => onZoom?.(src),
                style: { width: '42px', height: '56px', objectFit: 'cover', borderRadius: '4px', border: `1px solid ${colors.border}`, cursor: 'zoom-in' },
              })
            }
            // 上一轮产物 / 送审的那张图：以前这里直接跳过，导致「送审的图」根本看不见。
            const path = String(item)
            if (!path.startsWith('runs/')) {
              return h('span', { key: `in-${index}`, style: styles.small }, `（${path.split('/')[0]} 产物，旧记录没留副本）`)
            }
            const url = stageFileUrl(run.id, path)
            return h('img', {
              key: `in-${index}`,
              src: url,
              alt: '送进这一步的图',
              title: '点开看大图',
              onClick: () => onZoom?.(url),
              style: { width: '42px', height: '56px', objectFit: 'cover', borderRadius: '4px', border: `1px solid ${colors.border}`, cursor: 'zoom-in' },
            })
          }),
          step.outputUrl === null || step.outputUrl === undefined
            ? null
            : h(
                'div',
                { style: { marginLeft: 'auto', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '2px' } },
                h('span', { style: { ...styles.small, color: colors.dimmed } }, '这一步产出'),
                h('img', {
                  src: step.outputUrl,
                  alt: '这一步产出',
                  title: '点开看大图',
                  onClick: () => onZoom?.(step.outputUrl),
                  style: {
                    width: debugOn ? '128px' : '48px',
                    height: debugOn ? '170px' : '64px',
                    objectFit: 'cover',
                    borderRadius: '4px',
                    border: `1px solid ${colors.border}`,
                    cursor: 'zoom-in',
                  },
                }),
              ),
        ),
        notes.plain.length === 0 ? null : h('div', { style: styles.small }, notes.plain.join('；')),
        debugOn ? notes.debug.map((info, index) => h(DebugBlock, { key: `dbg-${index}`, info })) : null,
        step.error === null
          ? null
          : h('div', { style: { ...styles.small, color: colors.error, whiteSpace: 'pre-wrap' } }, `${step.error.kind}：${step.error.message}`),
        step.review === null ? null : h('div', { style: styles.small }, reviewLine(step.review)),
        step.review !== null && step.review.available === true && step.review.verdict === 'fail' && step.review.reworkStage !== null
          ? h('div', { style: { ...styles.small, color: colors.warn } }, `建议重跑：${step.review.reworkStage}${step.review.reworkSlot === null ? '' : `（${SLOT_SHORT[step.review.reworkSlot] ?? step.review.reworkSlot}）`}`)
          : null,
      )
    }

    /**
     * 新建生成记录：选好槽位素材 → 点开始。
     * 缺正脸 / 姿势 / 一件商品时按钮灰掉并写明缺什么（后端也拦）。
     */
    function CreateRunDrawer(props) {
      const { onClose, onCreated } = props
      const [assets, setAssets] = useState([])
      const [snapshot, setSnapshot] = useState(null)
      const [picks, setPicks] = useState({})
      const [pickingSlot, setPickingSlot] = useState(null)
      const [title, setTitle] = useState('')
      const [aspect, setAspect] = useState('3:4')
      const [count, setCount] = useState(1)
      const [latencyMs, setLatencyMs] = useState('')
      const [simulate, setSimulate] = useState('')
      const [modelKey, setModelKey] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')

      useEffect(() => {
        const run = async () => {
          try {
            const [assetData, channelData] = await Promise.all([requestJson(API.assets), requestJson(API.channels)])
            setAssets(assetData.assets ?? [])
            setSnapshot(channelData)
          } catch (err) {
            setError(err.message)
          }
        }
        void run()
      }, [])

      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key === 'Escape') onClose()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onClose])

      const options = useMemo(() => sortCreateModelOptions(modelOptions(snapshot)), [snapshot])
      const current = options.find((option) => option.key === modelKey) ?? options[0] ?? null
      const isMock = current?.channel?.isMock === true
      const missing = []
      if (picks['person.face'] === undefined) missing.push('正脸')
      if (picks['person.pose'] === undefined) missing.push('姿势')
      if (picks['product.top'] === undefined && picks['product.bottom'] === undefined) missing.push('一件商品（上装或下装）')

      const submit = async () => {
        if (current === null) {
          setError('先选一个渠道模型')
          return
        }
        setBusy(true)
        try {
          const body = {
            title,
            slots: picks,
            channelId: current.channel.id,
            modelId: current.model.id,
            aspect,
            count,
            start: true,
          }
          if (isMock && latencyMs !== '' && Number.isFinite(Number(latencyMs)) && Number(latencyMs) > 0) body.latencyMs = Number(latencyMs)
          if (isMock && simulate !== '') body.simulate = simulate
          const created = await postJson(API.runs, body)
          await onCreated(created.run.run.id)
        } catch (err) {
          setError(err.message)
        } finally {
          setBusy(false)
        }
      }

      const assetsOfSlot = (slot) => assets.filter((asset) => asset.slot === slot && asset.archived !== true)

      return h(
        'div',
        { style: styles.drawerLayer, onClick: onClose },
        h(
          'div',
          {
            style: { ...styles.drawer, width: 'min(680px, 94vw)' },
            onClick: (event) => event.stopPropagation(),
          },
          h('div', { style: styles.drawerHead },
            h('div', { style: { fontSize: '14px', fontWeight: 650 } }, '新建生成记录'),
            h('button', { type: 'button', style: styles.buttonSmall, onClick: onClose }, '关闭'),
          ),
          h(
            'div',
            { style: styles.drawerBody },
            error === '' ? null : h('div', { style: styles.banner('error') }, error),
            h('div', { style: styles.field },
              h('span', { style: styles.fieldLabel }, '标题（可空，留空按商品自动起名）'),
              h('input', { style: styles.input, value: title, placeholder: '例如：秋季通勤', onChange: (event) => setTitle(event.target.value) }),
            ),
            h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '8px' } },
              RUN_FORM_SLOTS.map((entry) => {
                const picked = picks[entry.slot]
                const asset = picked === undefined ? null : assets.find((item) => item.id === picked) ?? null
                return h(
                  'div',
                  {
                    key: entry.slot,
                    style: {
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px',
                      padding: '6px',
                      border: `1px solid ${picked === undefined && entry.required ? colors.warn : colors.border}`,
                      borderRadius: colors.radiusSm,
                      background: colors.layer,
                    },
                  },
                  h('div', { style: styles.fieldLabel }, `${entry.label}${entry.required ? ' *' : ''}`),
                  asset === null
                    ? h('div', { style: { ...styles.small, padding: '12px 0' } }, assetsOfSlot(entry.slot).length === 0 ? '图库里还没有这个槽位的图' : '未选')
                    : h('img', { src: thumbUrl(asset.id), alt: entry.label, style: { width: '100%', height: '84px', objectFit: 'cover', borderRadius: '4px' } }),
                  h('div', { style: { display: 'flex', gap: '4px' } },
                    h('button', { type: 'button', style: styles.buttonSmall, onClick: () => setPickingSlot(entry.slot) }, asset === null ? '选图' : '换一张'),
                    asset === null
                      ? null
                      : h('button', {
                          type: 'button',
                          style: styles.buttonSmall,
                          onClick: () => setPicks((previous) => {
                            const next = { ...previous }
                            delete next[entry.slot]
                            return next
                          }),
                        }, '清空'),
                  ),
                )
              }),
            ),
            pickingSlot === null
              ? null
              : h(
                  'div',
                  { style: { padding: '8px', border: `1px solid ${colors.border2}`, borderRadius: colors.radiusSm } },
                  h('div', { style: { ...styles.fieldLabel, marginBottom: '6px' } }, `从图库挑「${RUN_FORM_SLOTS.find((item) => item.slot === pickingSlot)?.label ?? pickingSlot}」`),
                  h('div', { style: styles.grid },
                    assetsOfSlot(pickingSlot).map((asset) =>
                      h('button', {
                        key: asset.id,
                        type: 'button',
                        style: { ...styles.card, width: '96px', padding: 0, cursor: 'pointer' },
                        onClick: () => {
                          setPicks((previous) => ({ ...previous, [pickingSlot]: asset.id }))
                          setPickingSlot(null)
                        },
                      },
                        h('img', { src: thumbUrl(asset.id), alt: asset.fileName ?? asset.id, style: { width: '100%', height: '72px', objectFit: 'cover', display: 'block' } }),
                        h('div', { style: { ...styles.small, padding: '3px 6px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, asset.fileName ?? asset.id),
                      ),
                    ),
                  ),
                  assetsOfSlot(pickingSlot).length === 0 ? h('div', { style: styles.small }, '这个槽位还没有图：先去「图库」导入并归位。') : null,
                  h('button', { type: 'button', style: { ...styles.buttonSmall, marginTop: '6px' }, onClick: () => setPickingSlot(null) }, '取消选择'),
                ),
            h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap' } },
              h('label', { style: styles.field },
                h('span', { style: styles.fieldLabel }, '比例'),
                h('select', { style: styles.input, value: aspect, onChange: (event) => setAspect(event.target.value) },
                  ['3:4', '1:1', '4:3', '9:16', '16:9'].map((item) => h('option', { key: item, value: item }, item)),
                ),
              ),
              h('label', { style: styles.field },
                h('span', { style: styles.fieldLabel }, '候选张数（有环境图时才多出几张）'),
                h('select', { style: styles.input, value: String(count), onChange: (event) => setCount(Number(event.target.value)) },
                  ['1', '2'].map((item) => h('option', { key: item, value: item }, item)),
                ),
              ),
              h('label', { style: { ...styles.field, flex: '1 1 220px' } },
                h('span', { style: styles.fieldLabel }, '渠道模型'),
                h('select', { style: styles.input, value: current?.key ?? '', onChange: (event) => setModelKey(event.target.value) },
                  options.map((option) => h('option', { key: option.key, value: option.key },
                    option.channel.isMock === true
                      ? `${option.channel.name} · ${option.model.id}（假图 · 只测流程）`
                      : `${option.channel.name} · ${option.model.id}`,
                  )),
                ),
              ),
            ),
            isMock
              ? h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap' } },
                  h('label', { style: styles.field },
                    h('span', { style: styles.fieldLabel }, '模拟耗时（毫秒，只在 mock 渠道下有）'),
                    h('input', { style: styles.input, value: latencyMs, placeholder: '例如 800', onChange: (event) => setLatencyMs(event.target.value) }),
                  ),
                  h('label', { style: styles.field },
                    h('span', { style: styles.fieldLabel }, '模拟失败（验收用）'),
                    h('select', { style: styles.input, value: simulate, onChange: (event) => setSimulate(event.target.value) },
                      ['', 'auth', 'quota', 'unsupported', 'policy', 'timeout', 'upstream'].map((item) => h('option', { key: item, value: item }, item === '' ? '不模拟' : item)),
                    ),
                  ),
                )
              : null,
            h('div', { style: styles.small }, missing.length === 0 ? '齐了：选好模型就能开始。' : `还缺：${missing.join('、')}`),
          ),
          h('div', { style: styles.drawerFoot },
            h('button', { type: 'button', style: styles.buttonSmall, onClick: onClose }, '取消'),
            h('button', {
              type: 'button',
              style: styles.buttonSmallPrimary,
              disabled: busy || missing.length > 0 || current === null,
              onClick: submit,
            }, busy ? '正在开始…' : '开始执行'),
          ),
        ),
      )
    }

    /**
     * 评审模型配置（P4 的前提）。
     *
     * T5 起**只能从已配渠道的模型里下拉选**（不再手打端点和模型名）：
     * 选中哪条就自动用那个渠道的端点 + 那个模型名；密钥还是粘一次（渠道密钥是脱敏的，
     * 面板拿不到原文，不替你搬运）。
     */
    function ReviewModelDrawer(props) {
      const { review, onClose, onSaved } = props
      const savedKey = review?.endpoint && review?.model ? `${String(review.endpoint).replace(/\/+$/, '')}::${review.model}` : ''
      const [channels, setChannels] = useState(null)
      const [selection, setSelection] = useState(savedKey)
      const [key, setKey] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [testResult, setTestResult] = useState('')

      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key === 'Escape') onClose()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onClose])

      useEffect(() => {
        let alive = true
        requestJson(API.channels)
          .then((data) => {
            if (alive) setChannels(data.channels ?? [])
          })
          .catch((err) => {
            if (alive) setError(err.message)
          })
        return () => {
          alive = false
        }
      }, [])

      const options = reviewModelOptions(channels)
      // 已保存的模型如果不在下拉里（比如以前手填的、或渠道被删了），也留一条，
      // 别让用户看不出「当前到底在用哪个」。
      if (savedKey !== '' && !options.some((option) => option.key === savedKey)) {
        options.push({
          key: savedKey,
          channel: { endpoint: review.endpoint, name: '当前配置' },
          model: { id: review.model },
          label: `当前配置 · ${review.model}`,
        })
      }
      const chosen = options.find((option) => option.key === selection) ?? null

      const save = async () => {
        if (chosen === null) {
          setError('先在下拉里选一个模型；一个可选的都没有时，先去「渠道」页签配一个能看图的 chat 模型。')
          return
        }
        setBusy(true)
        try {
          const body = { endpoint: String(chosen.channel.endpoint ?? ''), model: chosen.model.id, enabled: true }
          if (key !== '') body.key = key
          const data = await postJson(API.reviewModel, body)
          await onSaved(data.review)
        } catch (err) {
          setError(err.message)
        } finally {
          setBusy(false)
        }
      }

      const test = async () => {
        setBusy(true)
        try {
          const data = await postJson(API.reviewModelTest, {})
          setTestResult(data.ok === true ? `连通 ok${(data.models ?? []).length > 0 ? `：${data.models.slice(0, 5).join(' / ')}` : ''}${data.note ? `（${data.note}）` : ''}` : `连不上：${data.kind ?? ''} ${data.message ?? ''}`)
        } catch (err) {
          setTestResult(`连不上：${err.message}`)
        } finally {
          setBusy(false)
        }
      }

      const clear = async () => {
        setBusy(true)
        try {
          const data = await postJson(API.reviewModel, { clear: true })
          await onSaved(data.review)
        } catch (err) {
          setError(err.message)
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { style: styles.drawerLayer, onClick: onClose },
        h('div', { style: { ...styles.drawer, width: 'min(520px, 92vw)' }, onClick: (event) => event.stopPropagation() },
          h('div', { style: styles.drawerHead },
            h('div', { style: { fontSize: '14px', fontWeight: 650 } }, '评审模型（P4）'),
            h('button', { type: 'button', style: styles.buttonSmall, onClick: onClose }, '关闭'),
          ),
          h('div', { style: styles.drawerBody },
            error === '' ? null : h('div', { style: styles.banner('error') }, error),
            h('div', { style: styles.small }, '必须是「能看图的 chat 模型」：只列已配渠道里的模型（生图模型和 mock 已过滤掉）。没配时 P4 会明说「未做质检」，不会假装通过。'),
            h('label', { style: styles.field },
              h('span', { style: styles.fieldLabel }, '模型（来自「渠道」页签）'),
              h(
                'select',
                {
                  style: styles.input,
                  value: selection,
                  onChange: (event) => setSelection(event.target.value),
                },
                h('option', { value: '' }, channels === null ? '正在读取渠道…' : options.length === 0 ? '没有可选的模型' : '请选择…'),
                ...options.map((option) => h('option', { key: option.key, value: option.key }, option.label)),
              ),
            ),
            chosen === null
              ? h('div', { style: styles.small }, '下拉是空的：去「渠道」页签配一个能看图的 chat 模型（例如 deepseek · deepseek-flash），再回来选。')
              : h('div', { style: styles.small }, `端点：${chosen.channel.endpoint} · 模型：${chosen.model.id}`),
            h('label', { style: styles.field },
              h('span', { style: styles.fieldLabel }, review?.hasKey === true ? `密钥（已存 ${review.keyMasked}，留空则不改变）` : '密钥'),
              h('input', { style: styles.input, value: key, type: 'password', placeholder: 'sk-…', onChange: (event) => setKey(event.target.value) }),
            ),
            testResult === '' ? null : h('div', { style: styles.banner(testResult.startsWith('连不上') ? 'error' : 'ok') }, testResult),
          ),
          h('div', { style: styles.drawerFoot },
            h('button', { type: 'button', style: styles.buttonDanger, disabled: busy, onClick: clear }, '清除'),
            h('button', { type: 'button', style: styles.buttonSmall, disabled: busy, onClick: test }, '测试连通性'),
            h('button', { type: 'button', style: styles.buttonSmallPrimary, disabled: busy, onClick: save }, busy ? '保存中…' : '保存'),
          ),
        ),
      )
    }

    /** 顶部页签（图库 / 生图 / 任务中心 / 复盘）。 */
    function StudioPanel() {
      const [tab, setTab] = useState('gallery')
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0, minWidth: 0 } },
        h(
          'div',
          { style: styles.tabStrip },
          h('button', { type: 'button', style: tab === 'gallery' ? styles.tabOn : styles.tab, onClick: () => setTab('gallery') }, '图库'),
          h('button', { type: 'button', style: tab === 'generate' ? styles.tabOn : styles.tab, onClick: () => setTab('generate') }, '生图'),
          h('button', { type: 'button', style: tab === 'tasks' ? styles.tabOn : styles.tab, onClick: () => setTab('tasks') }, '任务中心'),
          h('button', { type: 'button', style: tab === 'review' ? styles.tabOn : styles.tab, onClick: () => setTab('review') }, '复盘'),
          h(
            'span',
            { style: { ...styles.small, alignSelf: 'center', marginLeft: 'auto' } },
            tab === 'gallery' ? '素材与标签' : tab === 'generate' ? '选模型 → 出图 → 看大图' : tab === 'review' ? '九项指标 · 流程版本 · 对照实验盲评' : '一次出图 = 一条生成记录：看进度 / 重跑单段 / 取消',
          ),
        ),
        tab === 'gallery'
          ? h(GalleryPanel)
          : tab === 'generate'
            ? h(GeneratePanel)
            : tab === 'review'
              ? h(ReviewPanel, { onZoom: (url) => { if (typeof window !== 'undefined') window.open(url, '_blank') } })
              : h(TasksPanel),
      )
    }

    /**
     * 一列「渠道设置」里的渠道行（列表 + 测试 + 编辑 + 删除）。
     * @param {{ channel: any, test: any, onTest: (channel: any) => void, onEdit: (channel: any) => void, onRemove: (channel: any) => void }} props
     */
    function ChannelRow(props) {
      const channel = props.channel
      const test = props.test
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '10px 0', borderBottom: `1px solid ${colors.border}` } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('span', { style: { fontSize: '13px', fontWeight: 600 } }, channel.name),
          channel.isMock
            ? h('span', { style: styles.pill('mute') }, '不联网 · 不花钱')
            : h('span', { style: { ...styles.small, wordBreak: 'break-all' } }, channel.endpoint),
          channel.isMock ? null : h('span', { style: { ...styles.capChip, fontFamily: 'ui-monospace, Consolas, monospace' } }, channel.keyMasked || '未配置密钥'),
          test === undefined ? null : h('span', { style: styles.pill(test.ok ? 'ok' : 'err') }, test.ok ? '已连通' : test.kind ?? '连不通'),
          h(
            'span',
            { style: { marginLeft: 'auto', display: 'flex', gap: '6px' } },
            h('button', { type: 'button', style: styles.buttonSmall, onClick: () => props.onTest(channel) }, '测试连通性'),
            channel.isMock ? null : h('button', { type: 'button', style: styles.buttonSmall, onClick: () => props.onEdit(channel) }, '编辑'),
            channel.isMock ? null : h('button', { type: 'button', style: styles.buttonDanger, onClick: () => props.onRemove(channel) }, '删除'),
          ),
        ),
        channel.isMock ? null : h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: '4px' } },
          channel.models.map((model) => h('span', { key: model.id, style: styles.capChip }, `${model.id} · 参考图 ≤${model.capability.refMax}`)),
        ),
        test === undefined || test.ok ? null : h('div', { style: { ...styles.small, color: colors.error } }, `${test.message}${test.suggestion ? `（${test.suggestion}）` : ''}`),
      )
    }

    /**
     * 生图主窗：左边大图舞台，右边控制栏（模型 / 提示词 / 参考图 / 尺寸张数 / 出图）。
     * 渠道与密钥收进右上角「渠道设置」抽屉——主窗留给结果。
     * @param {{ initialSnapshot?: any, initialJob?: any }} [props] 单测可直接喂渠道快照 / 一个任务，省掉网络
     */
    function GeneratePanel(props) {
      const [snapshot, setSnapshot] = useState(props?.initialSnapshot ?? null)
      const [assets, setAssets] = useState([])
      const [jobs, setJobs] = useState([])
      const [selectedKey, setSelectedKey] = useState('')
      const [prompt, setPrompt] = useState('')
      const [slotPicks, setSlotPicks] = useState({})
      /** 正在给哪个槽位选图（null = 没开选图面板）。 */
      const [pickingSlot, setPickingSlot] = useState(null)
      const [size, setSize] = useState('')
      const [count, setCount] = useState(1)
      const [job, setJob] = useState(props?.initialJob ?? null)
      const [stageIndex, setStageIndex] = useState(0)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState(false)
      const [settingsOpen, setSettingsOpen] = useState(false)
      /** null = 没开表单；{ channel: null } = 新增；{ channel } = 编辑。 */
      const [editing, setEditing] = useState(null)
      const [tests, setTests] = useState({})

      const load = useCallback(async () => {
        try {
          const [channelData, jobData, assetData] = await Promise.all([
            requestJson(API.channels),
            requestJson(`${API.generations}?limit=20`),
            requestJson(API.assets),
          ])
          setSnapshot(channelData)
          setJobs(jobData.jobs ?? [])
          setAssets(assetData.assets ?? [])
          setError('')
        } catch (err) {
          setError(err.message)
        }
      }, [])

      useEffect(() => {
        void load()
      }, [load])

      // 舞台上的任务还在跑就每 1.2 秒刷一次（没在跑就不发请求）。
      useEffect(() => {
        if (!isJobActive(job)) return undefined
        const timer = setTimeout(async () => {
          try {
            const data = await requestJson(`${API.generate}?id=${encodeURIComponent(job.id)}`)
            setJob(data.job)
            if (!isJobActive(data.job)) {
              setJobs((previous) => [data.job, ...previous.filter((item) => item.id !== data.job.id)])
            }
          } catch {
            /* 下一次再试 */
          }
        }, 1200)
        return () => clearTimeout(timer)
      }, [job])

      // 提示条 6 秒后自己消失，不留在页面上当装饰。
      useEffect(() => {
        if (notice === '') return undefined
        const timer = setTimeout(() => setNotice(''), 6000)
        return () => clearTimeout(timer)
      }, [notice])

      // Esc 也能关抽屉（点遮罩同理，但键盘更顺手）。
      useEffect(() => {
        if (!settingsOpen && editing === null) return undefined
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          if (editing !== null) setEditing(null)
          else setSettingsOpen(false)
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [settingsOpen, editing])

      const options = useMemo(() => modelOptions(snapshot), [snapshot])
      const current = options.find((option) => option.key === selectedKey) ?? options[0] ?? null
      const capability = current?.model?.capability ?? {}
      const sizeOptions = (snapshot?.sizeOptions ?? {})[capability.sizeStyle] ?? ['1024x1024']
      const effectiveSize = size !== '' && sizeOptions.includes(size) ? size : sizeOptions[0]
      const refMax = capability.refMax ?? 0
      /** 按槽位顺序取已选的素材 id（顺序稳定，发给上游就是「人 → 衣服 → 环境」）。 */
      const pickedIds = REF_SLOTS.map((entry) => slotPicks[entry.slot]).filter((id) => typeof id === 'string' && id !== '')
      const picked = pickedIds
      const overLimit = refMax === 0 ? picked.length > 0 : picked.length > refMax
      const canGenerate = current !== null && current.channel.usable === true && !busy && !overLimit

      /**
       * 挑一张素材填进槽位（点缩略图）。
       * @param {string} slot
       * @param {string} assetId
       */
      const assignSlot = (slot, assetId) => {
        setSlotPicks((previous) => ({ ...previous, [slot]: assetId }))
        setPickingSlot(null)
      }

      /**
       * 给某个槽位从本机导入一张图：按该槽位入库，再自动填进槽位。
       * @param {string} slot
       * @param {File[]} files
       */
      const importIntoSlot = async (slot, files) => {
        const file = files[0]
        if (file === undefined) return
        setBusy(true)
        try {
          const payload = await prepareUploadPayload(file, slot, FALLBACK_POLICY)
          const saved = await postJson(API.assets, payload)
          const asset = saved?.asset
          if (asset !== undefined) {
            setAssets((previous) => [asset, ...previous.filter((item) => item.id !== asset.id)])
            assignSlot(slot, asset.id)
            setNotice(`已导入「${SLOT_SHORT[slot] ?? slot}」：${file.name}`)
          }
        } catch (error) {
          setError(`${file.name}：${error.message}`)
        } finally {
          setBusy(false)
        }
      }

      const submit = async () => {
        if (current === null) return
        setBusy(true)
        setError('')
        setStageIndex(0)
        try {
          const result = await postJson(API.generate, {
            channelId: current.channel.id,
            modelId: current.model.id,
            prompt,
            refs: picked.map((id) => ({ assetId: id })),
            size: effectiveSize,
            count: Number(count),
          })
          setJob(result.job)
          setJobs((previous) => [result.job, ...previous.filter((item) => item.id !== result.job.id)])
        } catch (err) {
          setError(err.message)
        } finally {
          setBusy(false)
        }
      }

      const testChannel = async (channel) => {
        setTests((previous) => ({ ...previous, [channel.id]: { ok: true, message: '测试中…' } }))
        try {
          const result = await postJson(`${API.channelTest}?id=${encodeURIComponent(channel.id)}`, {})
          setTests((previous) => ({ ...previous, [channel.id]: result }))
        } catch (err) {
          setTests((previous) => ({ ...previous, [channel.id]: { ok: false, message: err.message } }))
        }
      }

      const removeChannel = async (channel) => {
        if (!window.confirm(`删除渠道「${channel.name}」？已有的出图记录不会删。`)) return
        try {
          await deleteJson(`${API.channel}?id=${encodeURIComponent(channel.id)}`)
          setNotice(`已删掉渠道「${channel.name}」`)
          await load()
        } catch (err) {
          setError(err.message)
        }
      }

      const runMockStress = async () => {
        if (snapshot === null) return
        const mock = snapshot.channels.find((channel) => channel.isMock === true)
        if (mock === undefined) {
          setError('没有内置 mock 渠道，无法跑压测')
          return
        }
        setBusy(true)
        setNotice('mock 压测：提交 10 个任务（并发上限 2）…')
        try {
          const submitted = []
          for (let index = 0; index < 10; index += 1) {
            const result = await postJson(API.generate, {
              channelId: mock.id,
              modelId: 'mock-ok',
              prompt: `mock 压测第 ${index + 1} 张：深色外套 + 白衬衫`,
              count: 1,
            })
            submitted.push(result.job.id)
          }
          const settled = await waitForJobs(submitted)
          const succeeded = settled.filter((item) => item.status === 'succeeded')
          const uniqueFiles = new Set(settled.flatMap((item) => (item.files ?? []).map((file) => `${item.id}/${file.file}`)))
          const ok = settled.length === 10 && succeeded.length === 10 && uniqueFiles.size === 10
          setNotice(`mock 压测：${settled.length} 个任务，成功 ${succeeded.length} 个，独立文件 ${uniqueFiles.size} 个 → ${ok ? '0 次覆盖、0 次串号' : '有异常，看下面列表'}`)
          await load()
        } catch (err) {
          setError(err.message)
        } finally {
          setBusy(false)
        }
      }

      /** 舞台内容：有图看大图，没图给占位，失败给人话。 */
      const renderStage = () => {
        if (job === null) {
          return h('div', { style: { ...styles.empty, width: '100%', minHeight: '260px', display: 'flex', alignItems: 'center', justifyContent: 'center' } }, '还没有出图：在右边写好提示词 / 选参考图，点「出图」')
        }
        const files = job.files ?? []
        if (files.length > 0) {
          const file = files[Math.min(stageIndex, files.length - 1)]
          return h(
            'div',
            { style: { width: '100%', height: '100%', display: 'flex', flexDirection: 'column', gap: '10px', minHeight: 0 } },
            h(
              'div',
              { style: { flex: '1 1 auto', minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' } },
              h('img', {
                src: file.url,
                alt: file.file,
                style: { maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', borderRadius: colors.radiusMd, border: `1px solid ${colors.border}`, background: colors.layer2 },
              }),
            ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none', flexWrap: 'wrap' } },
              files.length > 1
                ? files.map((item, index) =>
                    h('button', {
                      key: item.file,
                      type: 'button',
                      style: index === stageIndex ? styles.buttonSmallPrimary : styles.buttonSmall,
                      onClick: () => setStageIndex(index),
                    }, `${index + 1}/${files.length}`),
                  )
                : h('span', { style: styles.small }, `${file.width ?? '?'} × ${file.height ?? '?'} · ${Math.round((job.durationMs ?? 0) / 1000)} 秒`),
              h('a', { href: file.url, target: '_blank', rel: 'noreferrer', style: { ...styles.buttonSmall, textDecoration: 'none', color: colors.primary } }, '打开原图'),
            ),
          )
        }
        // 还在跑（queued / running）就先给「出图中」，别拿「没图」当失败——这是之前的假失败。
        if (isJobActive(job)) {
          const startedAt = job.startedAt ?? job.createdAt
          const elapsed = Number.isFinite(Date.parse(startedAt)) ? Math.max(0, Math.round((Date.now() - Date.parse(startedAt)) / 1000)) : 0
          return h(
            'div',
            { style: { ...styles.empty, width: '100%', display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'center', justifyContent: 'center', minHeight: '220px' } },
            h('span', { style: styles.pill('mute') }, job.status === 'queued' ? '排队中' : '出图中'),
            h('span', { style: { fontSize: '13px' } }, job.status === 'queued' ? '在队列里等空位…' : `已提交 ${elapsed} 秒，通常 10–60 秒`),
            h('span', { style: styles.small }, `第 ${(job.attempts ?? []).length + 1} 次尝试 · 出完会自动换成大图，不用刷新`),
          )
        }
        return h(
          'div',
          { style: { ...styles.empty, width: '100%', display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'center', justifyContent: 'center', minHeight: '220px' } },
          h('span', { style: styles.pill('err') }, job.error?.kind ?? job.status),
          h('span', { style: { fontSize: '13px' } }, job.status === 'interrupted' ? '插件重启时这次还没跑完（不是成功）' : job.error?.message ?? '出图失败'),
          job.error?.suggestion ? h('span', { style: styles.small }, `建议：${job.error.suggestion}`) : null,
          h('span', { style: styles.small }, `尝试 ${(job.attempts ?? []).length} 次`),
        )
      }

      if (snapshot === null) {
        return h('div', { style: styles.body }, h('div', { style: styles.empty }, error === '' ? '正在读取渠道…' : error))
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 } },
        h(
          'div',
          { style: styles.header },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'baseline', gap: '10px', minWidth: 0 } },
            h('h2', { style: styles.title }, '生图'),
            h('span', { style: styles.subtitle }, current === null ? '还没有可用渠道' : `${current.channel.name} / ${current.model.id} · 并发 ${snapshot.concurrency}`),
          ),
          h(
            'div',
            { style: { marginLeft: 'auto', display: 'flex', gap: '8px' } },
            h('button', { type: 'button', style: styles.button, onClick: () => setSettingsOpen(true) }, '渠道设置'),
            h('button', { type: 'button', style: styles.button, onClick: () => void load() }, '刷新'),
          ),
        ),
        notice === '' ? null : h('div', { style: styles.banner('info') }, notice),
        error === '' ? null : h('div', { style: styles.banner('error') }, error),
        h(
          'div',
          { style: { display: 'flex', flex: '1 1 auto', minHeight: 0 } },
          h(
            'div',
            { style: { flex: '1 1 auto', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', gap: '10px', padding: '0 18px 16px' } },
            job === null
              ? null
              : h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', flex: 'none' } },
                  h('span', { style: styles.pill(isJobActive(job) ? 'mute' : job.status === 'succeeded' ? 'ok' : 'err') }, isJobActive(job) ? '进行中' : job.status === 'succeeded' ? '成功' : job.error?.kind ?? '失败'),
                  h('span', { style: styles.small }, jobStatusText(job)),
                  (job.notes ?? []).map((note, index) => h('span', { key: index, style: styles.small }, `· ${note}`)),
                ),
            h('div', { style: { flex: '1 1 auto', minHeight: 0, display: 'flex' } }, renderStage()),
          ),
          h(
            'div',
            {
              style: {
                width: '340px',
                flex: 'none',
                borderLeft: `1px solid ${colors.border}`,
                padding: '0 16px 16px',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
                overflow: 'auto',
              },
            },
            h(
              'div',
              { style: styles.field },
              h('label', { style: styles.fieldLabel }, '模型'),
              h(
                'select',
                {
                  style: styles.input,
                  value: current?.key ?? '',
                  onChange: (event) => setSelectedKey(event.target.value),
                },
                options.map((option) => h('option', { key: option.key, value: option.key }, `${option.channel.name} / ${option.model.id}`)),
              ),
              current === null || current.channel.usable ? null : h('span', { style: { ...styles.small, color: colors.error } }, '这个渠道还没配密钥：去「渠道设置」填 key'),
            ),
            h(
              'div',
              { style: styles.capChips },
              capabilityChips(capability).map((chip) => h('span', { key: chip, style: styles.capChip }, chip)),
            ),
            h(
              'div',
              { style: styles.field },
              h('label', { style: styles.fieldLabel }, '提示词'),
              h('textarea', {
                style: { ...styles.input, minHeight: '84px', resize: 'vertical' },
                value: prompt,
                placeholder: '例如：把这张商品图穿到模特身上，脸和姿势保持不变，秋季街头自然光',
                onChange: (event) => setPrompt(event.target.value),
              }),
            ),
            h(
              'div',
              { style: { display: 'flex', gap: '8px', alignItems: 'flex-end' } },
              h('div', { style: { ...styles.field, flex: '1 1 auto' } },
                h('label', { style: styles.fieldLabel }, '尺寸'),
                h('select', { style: styles.input, value: effectiveSize, onChange: (event) => setSize(event.target.value) }, sizeOptions.map((option) => h('option', { key: option, value: option }, option))),
              ),
              h('div', { style: { ...styles.field, width: '86px', flex: 'none' } },
                h('label', { style: styles.fieldLabel }, '张数'),
                h('input', {
                  style: styles.input,
                  type: 'number',
                  min: 1,
                  max: capability.maxCount ?? 1,
                  value: count,
                  onChange: (event) => setCount(event.target.value),
                }),
              ),
            ),
            h(
              'div',
              { style: styles.field },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
                h('label', { style: styles.fieldLabel }, '参考图'),
                h('span', { style: styles.small }, `已选 ${picked.length} 张`),
                h('span', { style: { ...styles.small, color: picked.length > refMax ? colors.error : colors.dimmed } }, `（上限 ${refMax}）`),
              ),
              // 六个槽位：点一下 → 从图库挑 / 当场从本机导入；再点可换或清除
              h(
                'div',
                { style: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '6px' } },
                REF_SLOTS.map((entry) => {
                  const assetId = slotPicks[entry.slot]
                  const asset = assets.find((item) => item.id === assetId)
                  const active = pickingSlot === entry.slot
                  return h(
                    'div',
                    {
                      key: entry.slot,
                      style: {
                        border: `1px solid ${asset === undefined ? colors.border2 : colors.accent}`,
                        borderRadius: colors.radiusSm,
                        background: active ? colors.layer2 : colors.layer,
                        overflow: 'hidden',
                        cursor: 'pointer',
                        ...(active ? { boxShadow: `0 0 0 1px ${colors.accent}` } : {}),
                      },
                      onClick: () => setPickingSlot(active ? null : entry.slot),
                      title: asset === undefined ? `给「${entry.label}」选一张图` : `${asset.fileName ?? asset.id}（点一下可换）`,
                    },
                    asset === undefined
                      ? h(
                          'div',
                          {
                            style: {
                              ...styles.refPickImage,
                              display: 'flex',
                              flexDirection: 'column',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: '2px',
                              color: colors.secondary,
                            },
                          },
                          h('span', { style: { fontSize: '16px', lineHeight: 1 } }, '＋'),
                          h('span', { style: { fontSize: '12px', fontWeight: 600, lineHeight: 1.2 } }, entry.label),
                        )
                      : h('img', { src: `${API.assetFile}?id=${encodeURIComponent(asset.id)}&which=thumb`, alt: entry.label, style: styles.refPickImage }),
                    asset === undefined
                      ? null
                      : h(
                          'div',
                          {
                            style: {
                              padding: '3px 4px',
                              fontSize: '12px',
                              fontWeight: 600,
                              textAlign: 'center',
                              color: colors.primary,
                              background: colors.layer2,
                              borderTop: `1px solid ${colors.border}`,
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            },
                          },
                          entry.label,
                        ),
                  )
                }),
              ),
              pickingSlot === null
                ? null
                : h(
                    'div',
                    { style: { border: `1px solid ${colors.accent}`, borderRadius: colors.radiusSm, padding: '8px', display: 'flex', flexDirection: 'column', gap: '8px' } },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                      h('span', { style: styles.small }, `给「${(REF_SLOTS.find((entry) => entry.slot === pickingSlot) ?? {}).label ?? pickingSlot}」选一张`),
                      h(
                        'label',
                        { style: { ...styles.buttonSmall, marginLeft: 'auto', cursor: 'pointer' }, title: '从本机选一张，直接存进这个槽位' },
                        '从本机选…',
                        h('input', {
                          type: 'file',
                          accept: 'image/*',
                          style: { display: 'none' },
                          onChange: (event) => {
                            const files = [...(event.target.files ?? [])]
                            event.target.value = ''
                            void importIntoSlot(pickingSlot, files)
                          },
                        }),
                      ),
                      slotPicks[pickingSlot] === undefined
                        ? null
                        : h(
                            'button',
                            {
                              type: 'button',
                              style: styles.buttonSmall,
                              onClick: () => {
                                setSlotPicks((previous) => {
                                  const next = { ...previous }
                                  delete next[pickingSlot]
                                  return next
                                })
                                setPickingSlot(null)
                              },
                            },
                            '清除',
                          ),
                    ),
                    assets.length === 0
                      ? h('div', { style: styles.empty }, '图库里还没有素材：点右上「从本机选…」导一张')
                      : h(
                          'div',
                          { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, 56px)', gap: '6px', maxHeight: '160px', overflow: 'auto' } },
                          assets.slice(0, 60).map((asset) =>
                            h(
                              'div',
                              {
                                key: asset.id,
                                style: { ...(pickingSlot !== null && slotPicks[pickingSlot] === asset.id ? styles.refPickOn : styles.refPick), width: '56px' },
                                onClick: () => assignSlot(pickingSlot, asset.id),
                                title: `${asset.fileName ?? asset.id} · ${SLOT_SHORT[asset.slot] ?? asset.slot}`,
                              },
                              h('img', { src: `${API.assetFile}?id=${encodeURIComponent(asset.id)}&which=thumb`, alt: asset.fileName ?? asset.id, style: styles.refPickImage }),
                            ),
                          ),
                        ),
                  ),
              overLimit ? h('span', { style: { ...styles.small, color: colors.error } }, refMax === 0 ? '这个模型只能文生图，不能给参考图' : `这个模型最多 ${refMax} 张参考图，先去掉几张`) : null,
            ),
            h(
              'button',
              { type: 'button', style: { ...styles.buttonPrimary, width: '100%', padding: '8px 12px' }, disabled: !canGenerate, onClick: () => void submit() },
              busy ? '处理中…' : '出图',
            ),
            h('div', { style: styles.groupHead }, h('span', { style: { fontSize: '12px', fontWeight: 600 } }, '最近的出图'), h('span', { style: styles.groupCount }, `${jobs.length} 条`)),
            jobs.length === 0
              ? h('div', { style: styles.empty }, '还没有出过图')
              : h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                  jobs.slice(0, 12).map((item) =>
                    h(
                      'div',
                      {
                        key: item.id,
                        style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', padding: '2px 0' },
                        onClick: () => {
                          setJob(item)
                          setStageIndex(0)
                        },
                      },
                      item.files && item.files.length > 0
                        ? h('img', { src: item.files[0].url, alt: item.modelId, style: { width: '34px', height: '34px', objectFit: 'cover', borderRadius: colors.radiusSm, border: `1px solid ${colors.border}` } })
                        : h('div', { style: { width: '34px', height: '34px', borderRadius: colors.radiusSm, border: `1px dashed ${colors.border2}` } }),
                      h('div', { style: { minWidth: 0, display: 'flex', flexDirection: 'column' } },
                        h('span', { style: { ...styles.small, color: colors.primary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, `${item.modelId}${item.prompt ? ` · ${item.prompt.slice(0, 18)}` : ''}`),
                        h('span', { style: styles.small }, item.status === 'succeeded' ? '成功' : item.error?.kind ?? item.status),
                      ),
                    ),
                  ),
                ),
          ),
        ),
        h('div', { style: styles.footerBar }, h('span', {}, '参考图来自图库'), h('span', {}, 'auth / quota / unsupported / policy 不重试 · timeout / upstream 重试 1 次')),
        settingsOpen
          ? h(
              'div',
              { style: styles.drawerLayer, onClick: () => setSettingsOpen(false) },
              // 抽屉内部的点击不冒泡到遮罩（否则点哪里都会关）
              h(
                'div',
                { style: { display: 'contents' }, onClick: (event) => event.stopPropagation() },
                h(ChannelSettingsDrawer, {
                  snapshot,
                  tests,
                  busy,
                  onClose: () => setSettingsOpen(false),
                  onTest: testChannel,
                  onRemove: removeChannel,
                  onEdit: (channel) => setEditing({ channel }),
                  onNew: () => setEditing({ channel: null }),
                  onStress: runMockStress,
                }),
              ),
            )
          : null,
        editing === undefined || editing === null
          ? null
          : h(
              'div',
              { style: styles.drawerLayer, onClick: () => setEditing(null) },
              h(
                'div',
                { style: { display: 'contents' }, onClick: (event) => event.stopPropagation() },
                h(ChannelFormDrawer, {
                  channel: editing.channel,
                  snapshot,
                  onClose: () => setEditing(null),
                  onSaved: async (message) => {
                    setNotice(message)
                    setEditing(null)
                    await load()
                  },
                }),
              ),
            ),
      )
    }

    /**
     * 渠道设置抽屉：渠道列表 + 新增 / 编辑 / 删除 / 连通性测试 / mock 压测。
     * @param {any} props
     */
    function ChannelSettingsDrawer(props) {
      return h(
        'div',
        { style: styles.drawer },
        h(
          'div',
          { style: styles.drawerHead },
          h('span', { style: { fontSize: '14px', fontWeight: 650 } }, '渠道设置'),
          h('button', { type: 'button', style: { ...styles.buttonSmall, marginLeft: 'auto' }, onClick: props.onClose }, '关闭'),
        ),
        h(
          'div',
          { style: styles.drawerBody },
          h('div', { style: { ...styles.banner('info'), margin: 0 } }, '密钥只存本机 channels.json（权限 0600），界面只显示脱敏值。'),
          props.snapshot.channels.map((channel) =>
            h(ChannelRow, {
              key: channel.id,
              channel,
              test: props.tests[channel.id],
              onTest: props.onTest,
              onEdit: props.onEdit,
              onRemove: props.onRemove,
            }),
          ),
        ),
        h(
          'div',
          { style: styles.drawerFoot },
          h(
            'span',
            { style: { display: 'flex', gap: '8px' } },
            h('button', { type: 'button', style: styles.buttonSmall, disabled: props.busy, onClick: props.onStress }, props.busy ? '压测中…' : '跑 mock 验收'),
            h('button', { type: 'button', style: styles.buttonSmallPrimary, onClick: props.onNew }, '＋ 新增平台'),
          ),
          h('span', { style: styles.small }, '跑不通先点「测试连通性」——只调 /models'),
        ),
      )
    }

    function ChannelFormDrawer(props) {
      const isNew = props.channel === null
      const defaults = props.snapshot.familyDefaults ?? {}
      const families = props.snapshot.families ?? []
      const [name, setName] = useState(isNew ? '' : props.channel.name)
      const [endpoint, setEndpoint] = useState(isNew ? '' : props.channel.endpoint)
      const [key, setKey] = useState('')
      const [rows, setRows] = useState(() => {
        const source = isNew
          ? [{ id: '', family: 'openai-images', capability: null }]
          : props.channel.models.map((model) => ({ id: model.id, family: model.family, capability: model.capability }))
        return source.map((model) => {
          const base = model.capability ?? defaults[model.family] ?? {}
          return {
            id: model.id,
            family: model.family,
            text2img: base.text2img !== false,
            multiRef: base.multiRef === true,
            refMax: base.refMax ?? 1,
            mask: base.mask === true,
            sizeStyle: base.sizeStyle ?? 'tier',
            maxCount: base.maxCount ?? 1,
          }
        })
      })
      const [error, setError] = useState('')
      const [saving, setSaving] = useState(false)

      const updateRow = (index, patch) => {
        setRows((previous) => previous.map((row, position) => (position === index ? { ...row, ...patch } : row)))
      }

      const save = async () => {
        setSaving(true)
        setError('')
        const models = rows.map((row) => ({
          id: row.id.trim(),
          family: row.family,
          capability: {
            text2img: row.text2img,
            multiRef: row.multiRef,
            refMax: Number(row.refMax),
            mask: row.mask,
            sizeStyle: row.sizeStyle,
            maxCount: Number(row.maxCount),
          },
        }))
        const payload = { name, endpoint, models }
        // 密钥只在真的填了才发：面板显示的是脱敏值，回传空串会把它清空。
        if (key.trim() !== '') payload.key = key.trim()
        try {
          if (isNew) {
            await postJson(API.channels, payload)
            await props.onSaved(`已新增渠道「${name}」`)
          } else {
            await patchJson(`${API.channel}?id=${encodeURIComponent(props.channel.id)}`, payload)
            await props.onSaved(`已保存渠道「${name}」`)
          }
        } catch (err) {
          setError(err.message)
          setSaving(false)
        }
      }

      return h(
        'div',
        { style: styles.drawer },
        h(
          'div',
          { style: styles.drawerHead },
          h('span', { style: { fontSize: '14px', fontWeight: 650 } }, isNew ? '新增平台' : `编辑 · ${props.channel.name}`),
          h('button', { type: 'button', style: { ...styles.buttonSmall, marginLeft: 'auto' }, onClick: props.onClose }, '关闭'),
        ),
        h(
          'div',
          { style: styles.drawerBody },
          h('div', { style: { ...styles.banner('info'), margin: 0 } }, '密钥只写进本机 channels.json（权限 0600）；保存后界面只显示 sk-****9f3c 这样的脱敏值。'),
          error === '' ? null : h('div', { style: { ...styles.banner('error'), margin: 0 } }, error),
          h('div', { style: styles.field },
            h('label', { style: styles.fieldLabel }, '渠道名'),
            h('input', { style: styles.input, value: name, placeholder: '我的 OpenAI 代理', onChange: (event) => setName(event.target.value) }),
            h('label', { style: { ...styles.fieldLabel, marginTop: '8px' } }, 'endpoint（含 /v1，例如 https://api.openai.com/v1）'),
            h('input', { style: { ...styles.input, fontFamily: 'ui-monospace, Consolas, monospace' }, value: endpoint, placeholder: 'https://…', onChange: (event) => setEndpoint(event.target.value) }),
            h('label', { style: { ...styles.fieldLabel, marginTop: '8px' } }, isNew ? 'api key（只存本机，界面只显示脱敏值）' : `api key（留空＝不改；现在是 ${props.channel.keyMasked || '未配置'}）`),
            h('input', {
              style: { ...styles.input, fontFamily: 'ui-monospace, Consolas, monospace' },
              type: 'password',
              value: key,
              placeholder: isNew ? 'sk-…' : '不填就保持原值',
              autoComplete: 'off',
              onChange: (event) => setKey(event.target.value),
            }),
          ),
          h('div', { style: { ...styles.groupHead, marginTop: '4px' } },
            h('span', { style: styles.groupTitle }, '模型目录'),
            h('span', { style: styles.groupCount }, '同一平台可以有多个模型，能力可以逐个改'),
          ),
          rows.map((row, index) =>
            h(
              'div',
              { key: index, style: { ...styles.tagRow, flexWrap: 'wrap', alignItems: 'center', gap: '6px', padding: '8px 0' } },
              h('input', {
                style: { ...styles.input, minWidth: '150px' },
                value: row.id,
                placeholder: '模型名，例如 gpt-image-2.6',
                onChange: (event) => updateRow(index, { id: event.target.value }),
              }),
              h(
                'select',
                {
                  style: { ...styles.input, minWidth: '0' },
                  value: row.family,
                  onChange: (event) => {
                    const family = event.target.value
                    const base = defaults[family] ?? {}
                    updateRow(index, {
                      family,
                      text2img: base.text2img !== false,
                      multiRef: base.multiRef === true,
                      refMax: base.refMax ?? 1,
                      mask: base.mask === true,
                      sizeStyle: base.sizeStyle ?? 'tier',
                      maxCount: base.maxCount ?? 1,
                    })
                  },
                },
                families.map((family) => h('option', { key: family.id, value: family.id }, family.label)),
              ),
              h('label', { style: styles.small }, '参考图≤'),
              h('input', {
                style: { ...styles.input, minWidth: '48px', width: '56px' },
                type: 'number',
                min: 0,
                max: 12,
                value: row.refMax,
                onChange: (event) => updateRow(index, { refMax: Number(event.target.value) }),
              }),
              h('label', { style: styles.small }, '一次≤'),
              h('input', {
                style: { ...styles.input, minWidth: '48px', width: '56px' },
                type: 'number',
                min: 1,
                max: 9,
                value: row.maxCount,
                onChange: (event) => updateRow(index, { maxCount: Number(event.target.value) }),
              }),
              h(
                'label',
                { style: { ...styles.small, display: 'flex', alignItems: 'center', gap: '4px' } },
                h('input', { type: 'checkbox', checked: row.text2img, onChange: (event) => updateRow(index, { text2img: event.target.checked }) }),
                '文生图',
              ),
              h(
                'label',
                { style: { ...styles.small, display: 'flex', alignItems: 'center', gap: '4px' } },
                h('input', { type: 'checkbox', checked: row.multiRef, onChange: (event) => updateRow(index, { multiRef: event.target.checked }) }),
                '多图',
              ),
              h(
                'label',
                { style: { ...styles.small, display: 'flex', alignItems: 'center', gap: '4px' } },
                h('input', { type: 'checkbox', checked: row.mask, onChange: (event) => updateRow(index, { mask: event.target.checked }) }),
                'mask',
              ),
              h(
                'select',
                { style: { ...styles.input, minWidth: '0' }, value: row.sizeStyle, onChange: (event) => updateRow(index, { sizeStyle: event.target.value }) },
                h('option', { value: 'tier' }, '尺寸：档位'),
                h('option', { value: 'wh_px' }, '尺寸：像素'),
                h('option', { value: 'ratio' }, '尺寸：比例'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: styles.buttonDanger,
                  disabled: rows.length <= 1,
                  onClick: () => setRows((previous) => previous.filter((_, position) => position !== index)),
                },
                '删',
              ),
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: '8px' } },
            h(
              'button',
              {
                type: 'button',
                style: styles.buttonSmall,
                onClick: () =>
                  setRows((previous) => [
                    ...previous,
                    { id: '', family: 'openai-images', text2img: true, multiRef: true, refMax: 5, mask: true, sizeStyle: 'tier', maxCount: 4 },
                  ]),
              },
              '＋ 加一个模型',
            ),
          ),
        ),
        h(
          'div',
          { style: styles.drawerFoot },
          h('span', { style: styles.small }, '跑不通先点「测试连通性」——它只调 /models，不花生图额度'),
          h(
            'span',
            { style: { display: 'flex', gap: '8px' } },
            h('button', { type: 'button', style: styles.buttonSmall, onClick: props.onClose }, '取消'),
            h('button', { type: 'button', style: styles.buttonPrimary, disabled: saving, onClick: () => void save() }, saving ? '保存中…' : '保存'),
          ),
        ),
      )
    }
    return {
      inject: ['slots'],
      PANEL_KEY,
      apply(ctx) {
        ctx.effect(
          () => ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_KEY }, StudioPanel)),
          'outfit-studio: gallery panel',
        )
      },
      // Node 侧单测引用同一份实现；浏览器里也用这些函数。
      __internals: {
        fitWithin,
        toQuery,
        dominantColorFromRgba,
        buildUploadPayload,
        DIMENSION_ORDER,
        API,
        FALLBACK_POLICY,
        jobStatusText,
        isJobActive,
        capabilityChips,
        modelOptions,
        reviewModelOptions,
        sortCreateModelOptions,
        IMAGE_FAMILIES,
        StudioPanel,
        GeneratePanel,
        ChannelSettingsDrawer,
        ChannelRow,
        ChannelFormDrawer,
        TasksPanel,
        ReviewPanel,
        DiagnosisCard,
        ArtifactFeedback,
        StageRating,
        RunRow,
        RunDetailDrawer,
        StageRow,
        DebugBlock,
        ZoomOverlay,
        splitNotes,
        CreateRunDrawer,
        ReviewModelDrawer,
        runLineSummary,
        runDurationText,
        reviewLine,
      },
    }
  },
})

