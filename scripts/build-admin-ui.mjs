#!/usr/bin/env node
/**
 * 构建管理台前端（admin-ui）并把产物落到 public/static/admin/。
 *
 * 为什么要包一层：
 * 1) vite 需要在 admin-ui 目录作为 root 构建；
 * 2) Windows 上 esbuild 删除系统临时目录里的中转文件会被拒绝（Access denied），
 *    把 TEMP/TMP 指到包内 .tmp-esbuild 即可稳定构建。
 */

import { existsSync, mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const codeDir = join(here, '..')
const tmpDir = join(codeDir, '.tmp-esbuild')
const viteBin = join(codeDir, 'admin-ui', 'node_modules', 'vite', 'bin', 'vite.js')

// admin-ui 是独立前端工程（不在 pnpm workspace 内）：vite 缺失时先补装依赖，
// 让干净 clone 上的 `pnpm build` 也能一次跑通。
if (!existsSync(viteBin)) {
  console.log('[build-admin-ui] admin-ui 依赖缺失，先执行 npm install --prefix admin-ui')
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const install = spawnSync(npm, ['install', '--prefix', join(codeDir, 'admin-ui')], {
    cwd: codeDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  if (install.status !== 0) {
    console.error('[build-admin-ui] admin-ui 依赖安装失败，请先手动执行 npm install --prefix admin-ui')
    process.exit(install.status ?? 1)
  }
}

mkdirSync(tmpDir, { recursive: true })

const result = spawnSync(process.execPath, [viteBin, 'build', 'admin-ui'], {
  cwd: codeDir,
  stdio: 'inherit',
  env: { ...process.env, TEMP: tmpDir, TMP: tmpDir },
})

process.exit(result.status ?? 1)
