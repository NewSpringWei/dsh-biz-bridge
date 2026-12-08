/**
 * dsh-biz-bridge 发布打包脚本（release/ 产物生成）。
 *
 * 用法：
 *   1. 先构建：pnpm build          （tsdown 产出 code/lib/*.mjs，命令见 package.json）
 *   2. 打包：node scripts/release.mjs [version]
 *      默认版本取 package.json 的 version；产物写 code/release/dsh-biz-bridge-<version>.tgz
 *
 * 形态（P1 起）：一个包三种入口。
 *   - `main` / `.`        → lib/panel.mjs   宿主 GUI 里的插件面板（轻，不建目录、不起进程）
 *   - `./runtime`         → lib/index.mjs   业务桥接服务本体（在 bizbridge profile 里跑）
 *   - `./client`          → client.js       浏览器半边（手写，不过构建）
 * 随包 cordis.patch.yml 只声明 panel 行；runtime 行由目标 profile 的用户层补丁写入。
 *
 * 说明：tarball 为 npm 风格（顶层 package/ 前缀）；peer 元数据使用公开 registry
 * 版本区间（与宿主机 DSH 仓库对齐），避免 workspace 协议。tar 使用系统 tar
 * （Windows/macOS 自带 bsdtar，Linux 用 GNU tar）。
 */

import { existsSync, cpSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, copyFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const codeRoot = resolve(here, '..')
const manifest = JSON.parse(readFileSync(join(codeRoot, 'package.json'), 'utf8'))
const version = process.argv[2] ?? manifest.version
const staging = join(codeRoot, '.release-staging')
const pkgDir = join(staging, 'package')
const outFile = join(codeRoot, 'release', `dsh-biz-bridge-${version}.tgz`)

/** Fail loudly rather than shipping a package whose entry points do not exist. */
function requireFile(rel, hint) {
  if (!existsSync(join(codeRoot, rel))) {
    console.error(`${rel} 不存在 —— ${hint}`)
    process.exit(1)
  }
}

requireFile(join('lib', 'index.mjs'), '请先执行构建（pnpm build），runtime 入口缺失')
requireFile(join('lib', 'panel.mjs'), '请先执行构建（pnpm build），panel 入口缺失')
requireFile(
  join('public', 'static', 'admin', 'index.html'),
  '管理台前端产物缺失，请先执行 node scripts/build-admin-ui.mjs（或 pnpm build）',
)
requireFile('client.js', '浏览器半边（手写文件）缺失')
requireFile(join('locale', 'zh.json'), '中文文案缺失')
requireFile(join('locale', 'en.json'), '英文文案缺失')

// A2：locale 的 meta.detail 与 package.json 的 icon 必须指向包内真实文件。
// 详情页选择顺序是 meta.detail → README；写错时插件页会显示 invalid 而不是回落 README，
// 所以在打包阶段就拦下来，而不是等安装后才暴露。
function validateDetail(localeFile) {
  const locale = JSON.parse(readFileSync(join(codeRoot, localeFile), 'utf8'))
  const detail = locale?.meta?.detail
  if (detail === undefined) return
  const segments = typeof detail === 'string' ? detail.split('/') : []
  const malformed =
    typeof detail !== 'string' ||
    detail.includes('\\') ||
    detail.startsWith('/') ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..') ||
    !/\.(md|markdown)$/i.test(detail)
  if (malformed) {
    console.error(`${localeFile} 的 meta.detail 不合法（需包根相对、/ 分隔、.md 结尾）：${String(detail)}`)
    process.exit(1)
  }
  if (!existsSync(join(codeRoot, detail))) {
    console.error(`${localeFile} 的 meta.detail 指向不存在的文件：${detail}`)
    process.exit(1)
  }
}
validateDetail(join('locale', 'zh.json'))
validateDetail(join('locale', 'en.json'))
if (manifest.icon !== undefined) {
  const iconRel = String(manifest.icon).replace(/^\.\//, '')
  if (!existsSync(join(codeRoot, iconRel))) {
    console.error(`package.json 的 icon 指向不存在的文件：${manifest.icon}`)
    process.exit(1)
  }
}

rmSync(staging, { recursive: true, force: true })
mkdirSync(pkgDir, { recursive: true })

// 构建产物整体复制：index.mjs / panel.mjs / 共享 chunk 都在 lib/ 下。
mkdirSync(join(pkgDir, 'lib'), { recursive: true })
for (const name of readdirSync(join(codeRoot, 'lib'))) {
  cpSync(join(codeRoot, 'lib', name), join(pkgDir, 'lib', name))
}
cpSync(join(codeRoot, 'client.js'), join(pkgDir, 'client.js'))
cpSync(join(codeRoot, 'locale'), join(pkgDir, 'locale'), { recursive: true })
mkdirSync(join(pkgDir, 'public', 'static'), { recursive: true })
cpSync(join(codeRoot, 'public', 'static'), join(pkgDir, 'public', 'static'), { recursive: true })
cpSync(join(codeRoot, 'cordis.patch.yml'), join(pkgDir, 'cordis.patch.yml'))
cpSync(join(codeRoot, 'README.md'), join(pkgDir, 'README.md'))
// 插件详情长文档与图标（meta.detail / icon 指向 docs/ 下文件）。
cpSync(join(codeRoot, 'docs'), join(pkgDir, 'docs'), { recursive: true })

writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
  name: manifest.name,
  version,
  description: manifest.description,
  type: 'module',
  main: 'lib/panel.mjs',
  exports: {
    '.': './lib/panel.mjs',
    './runtime': './lib/index.mjs',
    './client': './client.js',
    './locale/*.json': './locale/*.json',
    './cordis.patch.yml': './cordis.patch.yml',
    './package.json': './package.json',
  },
  files: ['lib/', 'client.js', 'locale/*.json', 'cordis.patch.yml', 'public/static/**', 'docs/', 'README.md'],
  license: 'MIT',
  // 安装信息与插件页素材随源码 manifest 透传，避免双源漂移。
  ...(manifest.repository === undefined ? {} : { repository: manifest.repository }),
  ...(manifest.homepage === undefined ? {} : { homepage: manifest.homepage }),
  ...(manifest.bugs === undefined ? {} : { bugs: manifest.bugs }),
  ...(manifest.author === undefined ? {} : { author: manifest.author }),
  ...(manifest.icon === undefined ? {} : { icon: manifest.icon }),
  ...(manifest.keywords === undefined ? {} : { keywords: manifest.keywords }),
  ...(manifest.publishConfig === undefined ? {} : { publishConfig: manifest.publishConfig }),
  ...(manifest.engines === undefined ? {} : { engines: manifest.engines }),
  // patch 与浏览器半边声明都取自源码 manifest，避免双源漂移。
  ...(manifest.dsh === undefined ? {} : { dsh: manifest.dsh }),
  // 依赖/peer 直接从源码 manifest 取，避免双源漂移（发布基线 = 源码 package.json）
  ...(manifest.dependencies === undefined ? {} : { dependencies: manifest.dependencies }),
  ...(manifest.peerDependencies === undefined ? {} : { peerDependencies: manifest.peerDependencies }),
}, null, 2) + '\n')

mkdirSync(dirname(outFile), { recursive: true })
// Git Bash 的 GNU tar 会把 "E:\..." 当成远程主机名（Cannot connect to E:），
// 优先用系统自带的 bsdtar；非 Windows / 无 SystemRoot 时退回 PATH 里的 tar。
const sysTar = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'tar.exe') : null
const tarBin = sysTar !== null && existsSync(sysTar) ? sysTar : 'tar'
// 受限环境（沙箱低完整性进程）下 tar.exe 可能无法直接在 release/ 建文件：
// 先写到包内临时路径，再由 Node 复制到位（写文件走 Node 的权限上下文）。
const tmpOut = join(codeRoot, `.release-tmp-${version}.tgz`)
const tar = spawnSync(tarBin, ['-a', '-cf', tmpOut, '-C', staging, 'package'], { stdio: 'inherit' })
rmSync(staging, { recursive: true, force: true })
if (tar.status !== 0) {
  rmSync(tmpOut, { force: true })
  console.error('tar 打包失败')
  process.exit(tar.status ?? 1)
}
try {
  writeFileSync(outFile, readFileSync(tmpOut))
} catch (err) {
  console.error(`无法写入 ${outFile}（${err.code ?? err.message}）；临时包保留在 ${tmpOut}，请手动复制到 release/`)
  process.exit(1)
}
rmSync(tmpOut, { force: true })
console.log(`release: ${outFile}`)
