/**
 * 构建 form-mate 的 SDK 产物：dist/sdk.js（IIFE，可被 <script> 直接引入）。
 *
 * 入口是 src/index.js（装配点），由它把 protocol / capability / render 打成一个文件。
 * 用法：node capabilities/form-mate/sdk/build.mjs（或由 capabilities 发布脚本调用）
 * 依赖：esbuild（复用 admin-ui 已装的那份，不额外引入依赖）。
 */

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, readFileSync, statSync } from 'node:fs'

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

const capability = JSON.parse(readFileSync(join(here, '../capability.json'), 'utf8'))
const sdkVersion = capability?.versions?.artifact ?? capability?.versions?.capability ?? '0.0.0'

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
  define: { __BFF_SDK_VERSION__: JSON.stringify(sdkVersion) },
  metafile: true,
  logLevel: 'warning',
})

const bytes = statSync(outfile).size
const inputs = Object.keys(result.metafile.inputs)
const script = readFileSync(outfile, 'utf8')
const markerCount = script.split('__BFF_SDK_FINGERPRINT__').length - 1
console.log(`✓ ${outfile}`)
console.log(`  ${bytes} bytes（未压缩口径 ${inputs.length} 个输入文件）`)
console.log(`  SDK 版本：${sdkVersion}`)
console.log(`  指纹占位符：${markerCount} 处（bridge 下发 sdk.js 时替换为当前制品指纹）`)
if (markerCount === 0) {
  console.error('✗ 产物缺少 __BFF_SDK_FINGERPRINT__ 占位符：bridge 无法注入指纹')
  process.exit(1)
}
