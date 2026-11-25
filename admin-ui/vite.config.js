import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 管理台前端：独立子工程，产物随插件发布（public/static/admin/）。
// 页面由本插件自己的 HTTP 服务托管在 /bizbridge/admin/ 下。
export default defineConfig({
  base: '/bizbridge/admin/',
  plugins: [react()],
  build: {
    outDir: '../public/static/admin',
    emptyOutDir: true,
    assetsDir: 'assets',
    chunkSizeWarningLimit: 2048,
  },
  server: {
    port: 5180,
    proxy: {
      // 本地开发时把接口转发到一个已启动的桥接插件实例
      '/bizbridge': 'http://127.0.0.1:49458',
    },
  },
})
