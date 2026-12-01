/**
 * 构建 form-mate 的 SDK 产物：dist/sdk.js（IIFE，可被 <script> 直接引入）。
 *
 * 入口是 src/index.js（装配点），由它把 protocol / capability / render 打成一个文件。
 * 用法：node capabilities/form-mate/sdk/build.mjs（或由 capabilities 发布脚本调用）
 * 依赖：esbuild（复用 admin-ui 已装的那份，不额外引入依赖）。
 */

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, statSync } from 'node:fs'

const here = dirname(fileURLToPath(import.meta.url))
const codeRoot = resolve(here, '../../..')

/** 找 esbuild：先按常规解析，再回退到 admin-ui 的 node_modules。 */
async function loadEsbuild() {
  try {
    return await import('esbuild')
  } catch {
    const fallback = pathToFileURL(join(codeRoot, 'admin-ui/node_modules/esbuild/lib/main.js')).href
    return await import(fallback)
  }
}

const esbuild = await loadEsbuild()
const outfile = join(here, 'dist', 'sdk.js')
mkdirSync(dirname(outfile), { recursive: true })

const result = await esbuild.build({
  entryPoints: [join(here, 'src/index.js')],
  outfile,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2018'],
  minify: true,
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
})

const bytes = statSync(outfile).size
const inputs = Object.keys(result.metafile.inputs)
console.log(`✓ ${outfile}`)
console.log(`  ${bytes} bytes（未压缩口径 ${inputs.length} 个输入文件）`)
