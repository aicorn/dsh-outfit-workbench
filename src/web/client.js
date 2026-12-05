/**
 * 穿搭图工作室 · 客户端半（浏览器侧）。
 *
 * T1 只做一块占位面板：证明插件能装进 DSH、能挂到面板槽位、能显示文案。
 * 图库 / 标签 / 任务中心在 T2、T4 换成真面板；T7 会把面板 key 升级成
 * `workbench.scene-home.<preset>` 并按场景工作区解析数据目录。
 */
window.__ModuleLoader__.load({
  id: 'dsh-outfit-studio',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 面板 key（T7 升级成 workbench.scene-home.<preset id>）。 */
    const PANEL_KEY = 'outfit.studio'

    /** 占位文案：用户一眼能看出「插件装上了、下一张卡做什么」。 */
    const LINES = [
      '素材、标签、配方与生成记录的领域模型已就绪（T1）。',
      '图库与标签管理在 T2 接上；渠道与生图适配在 T3；任务中心在 T4。',
      '数据落在本机 data/index.json 与 data/assets/<id>/。',
    ]

    const styles = {
      page: {
        flex: '1 1 auto',
        minWidth: 0,
        minHeight: 0,
        overflow: 'auto',
        padding: '24px 28px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-base)',
      },
      title: { margin: '0 0 6px', fontSize: '18px', fontWeight: 600 },
      subtitle: { margin: '0 0 18px', fontSize: '13px', color: 'var(--dsw-alias-label-secondary)' },
      list: { margin: 0, paddingLeft: '20px', fontSize: '13px', lineHeight: 1.9 },
      note: {
        marginTop: '18px',
        padding: '12px 14px',
        borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        fontSize: '12px',
        color: 'var(--dsw-alias-label-secondary)',
      },
    }

    /** 占位面板。 */
    function OutfitStudioPanel() {
      return h(
        'div',
        { 'data-outfit-studio': 'placeholder', style: styles.page },
        h('h1', { style: styles.title }, '穿搭图工作室 · 占位面板'),
        h('p', { style: styles.subtitle }, '插件骨架已装上；面板内容按任务链逐张补齐。'),
        h('ul', { style: styles.list }, LINES.map((line) => h('li', { key: line }, line))),
        h(
          'div',
          { style: styles.note },
          'T1 范围：插件骨架 + 领域模型 + 本地存储 + 种子数据。页面、缩略图、真实 API 调用都不在这一轮。',
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(
          () => ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_KEY }, OutfitStudioPanel)),
          'outfit-studio: placeholder panel',
        )
      },
    }
  },
})
