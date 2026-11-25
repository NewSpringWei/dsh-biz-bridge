import { theme } from 'antd'

/**
 * 管理台主题：把 DSH 客户端的深色配色映射成 antd token。
 *
 * 取值来自 @deepseek-ai/dsh-client-ui-theme 的 design-platform.css（body[data-ds-dark-theme]），
 * 这里内联成常量，避免独立页面依赖 DSH 的 CSS 变量注入。
 * 观感口径：底色 neutral-bluish-950，卡片 875，弹层 850，主色 deepseek-450。
 */
export const antdTheme = {
  algorithm: theme.darkAlgorithm,
  token: {
    colorPrimary: 'rgb(86, 134, 254)',
    colorInfo: 'rgb(86, 134, 254)',
    colorLink: 'rgb(86, 134, 254)',
    colorBgBase: 'rgb(21, 21, 23)',
    colorBgLayout: 'rgb(27, 27, 28)',
    colorBgContainer: 'rgb(35, 35, 36)',
    colorBgElevated: 'rgb(44, 44, 46)',
    colorBorder: 'rgba(255, 255, 255, 0.16)',
    colorBorderSecondary: 'rgba(255, 255, 255, 0.12)',
    colorText: 'rgb(249, 250, 251)',
    colorTextSecondary: 'rgb(173, 178, 184)',
    colorTextTertiary: 'rgb(140, 145, 150)',
    borderRadius: 8,
    borderRadiusLG: 10,
    fontSize: 13,
    fontFamily:
      '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif',
    controlHeight: 32,
  },
  components: {
    Layout: {
      headerBg: 'rgb(21, 21, 23)',
      bodyBg: 'rgb(27, 27, 28)',
      siderBg: 'rgb(27, 27, 28)',
    },
    Table: {
      headerBg: 'rgb(44, 44, 46)',
      rowHoverBg: 'rgba(255, 255, 255, 0.04)',
    },
    Tabs: {
      itemSelectedColor: 'rgb(249, 250, 251)',
      itemColor: 'rgb(173, 178, 184)',
    },
    Menu: {
      itemBg: 'rgb(27, 27, 28)',
      itemSelectedBg: 'rgba(86, 134, 254, 0.18)',
      itemSelectedColor: 'rgb(249, 250, 251)',
    },
  },
}

/** 全局基础样式（滚动条/选中色/等宽字体），在 main.jsx 里注入一次。 */
export const globalCss = `
  html, body, #root { height: 100%; }
  body { margin: 0; background: rgb(27, 27, 28); }
  * { box-sizing: border-box; }
  ::-webkit-scrollbar { width: 10px; height: 10px; }
  ::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.14); border-radius: 6px; }
  ::-webkit-scrollbar-thumb:hover { background: rgba(255, 255, 255, 0.22); }
  ::-webkit-scrollbar-track { background: transparent; }
  .biz-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; }
  .biz-muted { color: rgb(140, 145, 150); }
`
