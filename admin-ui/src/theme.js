import { theme } from 'antd'

/**
 * 管理台主题：把 DSH 客户端的浅色配色映射成 antd token。
 *
 * 取值来自 @deepseek-ai/dsh-client-ui-theme 的 design-platform.css（body 浅色块），
 * 这里内联成常量，避免独立页面依赖 DSH 的 CSS 变量注入。
 * 观感口径：底色 bluish-55（页面）/ 白（卡片），边框 rgba(0,0,0,.16/.10)，
 * 文字 bluish-1000，主色用浅色块里的新主色 rgb(65,118,230)。
 */
export const antdTheme = {
  algorithm: theme.defaultAlgorithm,
  token: {
    colorPrimary: 'rgb(65, 118, 230)',
    colorInfo: 'rgb(65, 118, 230)',
    colorLink: 'rgb(65, 118, 230)',
    colorBgBase: '#ffffff',
    colorBgLayout: 'rgb(245, 247, 250)',
    colorBgContainer: '#ffffff',
    colorBgElevated: '#ffffff',
    colorFillAlter: 'rgb(245, 246, 247)',
    colorBorder: 'rgba(0, 0, 0, 0.16)',
    colorBorderSecondary: 'rgba(0, 0, 0, 0.1)',
    colorText: 'rgb(15, 17, 21)',
    colorTextSecondary: 'rgb(97, 102, 107)',
    colorTextTertiary: 'rgb(129, 133, 140)',
    borderRadius: 8,
    borderRadiusLG: 10,
    fontSize: 13,
    fontFamily:
      '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif',
    controlHeight: 32,
  },
  components: {
    Layout: {
      headerBg: '#ffffff',
      bodyBg: 'rgb(245, 247, 250)',
      siderBg: '#ffffff',
    },
    Table: {
      headerBg: 'rgb(249, 250, 251)',
      rowHoverBg: 'rgba(0, 0, 0, 0.02)',
    },
    Tabs: {
      itemSelectedColor: 'rgb(15, 17, 21)',
      itemColor: 'rgb(97, 102, 107)',
    },
    Menu: {
      itemBg: '#ffffff',
      itemSelectedBg: 'rgba(65, 118, 230, 0.1)',
      itemSelectedColor: 'rgb(15, 17, 21)',
    },
  },
}

/** 全局基础样式（滚动条/选中色/等宽字体），在 main.jsx 里注入一次。 */
export const globalCss = `
  html, body, #root { height: 100%; }
  body { margin: 0; background: rgb(245, 247, 250); color: rgb(15, 17, 21); }
  * { box-sizing: border-box; }
  ::-webkit-scrollbar { width: 10px; height: 10px; }
  ::-webkit-scrollbar-thumb { background: rgba(0, 0, 0, 0.16); border-radius: 6px; }
  ::-webkit-scrollbar-thumb:hover { background: rgba(0, 0, 0, 0.26); }
  ::-webkit-scrollbar-track { background: transparent; }
  .biz-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; }
  .biz-muted { color: rgb(129, 133, 140); }

.biz-stream {
  margin: 0;
  padding: 12px;
  min-height: 120px;
  max-height: 320px;
  overflow: auto;
  border-radius: 8px;
  background: rgb(245, 246, 247);
  border: 1px solid rgba(0, 0, 0, 0.1);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}
`
