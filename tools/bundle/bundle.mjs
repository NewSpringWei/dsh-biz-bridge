#!/usr/bin/env node
/**
 * dsh-biz-bridge 便携部署包构建器
 *
 * 把「固定版本的 DSH + 本插件 + Node 运行时 + pnpm」组装成一个可带走的目录。
 * 产物**不进版本库**：它含 Node 与 DSH 安装树（数百 MB），由使用者在本机生成。
 *
 * 只做组装，不做发布。依赖：Node 内置模块（无第三方依赖）。
 *
 * 用法（在开源仓库根 code/ 下执行）：
 *   node tools/bundle/bundle.mjs                      # 按 bundle.config.json 构建（会联网）
 *   node tools/bundle/bundle.mjs --skip-fetch         # 跳过联网步骤，只验证组装（不下载 Node/不装 DSH）
 *   node tools/bundle/bundle.mjs --platform linux-x64 # 交叉构建（下载对应平台 Node）
 *   node tools/bundle/bundle.mjs --node-source /opt/nodejs   # 用本地 Node 目录（离线/内网）
 *   node tools/bundle/bundle.mjs --out /tmp/dist      # 指定产物输出目录
 *   node tools/bundle/bundle.mjs --check dist/<包名>  # 交付前自检：该目录是否仍是干净交付物
 *
 * 退出码：0 成功；1 失败（缺输入或步骤报错）
 *
 * 配置：tools/bundle/bundle.config.json，每一项都可用同名 CLI 参数覆盖（见 README.md）
 */

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))   // code/tools/bundle
const codeRoot = resolve(here, '../..')                // code/（开源仓库根 = 本插件工程根）

// ── CLI ───────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}
const flag = name => argv.includes(`--${name}`)

// ── 输出助手 ──────────────────────────────────────────────────────────
const log = m => console.log(`  ${m}`)
const step = m => console.log(`\n[${m}]`)
const warn = m => console.log(`  ⚠️  ${m}`)
const fail = m => {
  console.error(`\n构建失败：${m}`)
  // 半成品不该留在 dist/ 里冒充可交付包：本次已创建的产物目录就地删除。
  if (partialOutDir !== null) {
    try {
      rmSync(partialOutDir, { recursive: true, force: true })
      console.error(`  已删除未完成的产物目录：${partialOutDir}`)
    } catch { /* 删不掉就让它留着，--check 也会拒绝它 */ }
  }
  process.exit(1)
}
/** 本次构建创建的产物目录；失败路径据此回滚。null = 尚未创建。 */
let partialOutDir = null

// ── 配置 ──────────────────────────────────────────────────────────────
const hostPlatform = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'darwin' : 'linux'
const hostTag = `${hostPlatform}-${process.arch === 'x64' ? 'x64' : process.arch}`

const configPath = resolve(arg('config', join(here, 'bundle.config.json')))
if (!existsSync(configPath)) fail(`缺配置文件：${configPath}`)
let fc
try {
  fc = JSON.parse(readFileSync(configPath, 'utf8'))
} catch (e) {
  fail(`配置文件不是合法 JSON：${configPath}\n  ${e.message}`)
}

const cfg = {
  dshVersion: arg('dsh-version', fc.dshVersion),
  pnpmVersion: arg('pnpm-version', fc.pnpmVersion),
  nodeVersion: String(arg('node-version', fc.nodeVersion) ?? '').replace(/^v/, ''),
  platform: arg('platform', fc.platform) || hostTag,
  nodeSource: arg('node-source', fc.nodeSource) || '',
  nodeDistMirror: String(arg('node-dist-mirror', fc.nodeDistMirror) || 'https://nodejs.org/dist').replace(/\/+$/, ''),
  nginxVersion: String(arg('nginx-version', fc.nginxVersion) ?? '').replace(/^v/, ''),
  nginxSource: arg('nginx-source', fc.nginxSource) || '',
  nginxDistMirror: String(arg('nginx-dist-mirror', fc.nginxDistMirror) || 'https://nginx.org/download').replace(/\/+$/, ''),
  out: arg('out', fc.out) || 'dist',
  work: arg('work', fc.work) || '.work',
}
const skipFetch = flag('skip-fetch')
const outRoot = isAbsolute(cfg.out) ? cfg.out : resolve(codeRoot, cfg.out)
const workRoot = isAbsolute(cfg.work) ? cfg.work : resolve(codeRoot, cfg.work)

// ── 交付前自检（--check <目录>）───────────────────────────────────────
const checkTarget = arg('check', undefined)
if (checkTarget !== undefined) {
  checkShippable(resolve(checkTarget))
  process.exit(0)
}

function checkShippable(dir) {
  console.log(`\n[交付前自检] ${dir}\n`)
  if (!existsSync(dir)) fail(`目录不存在：${dir}`)

  const oks = []
  const problems = []
  const ok = (msg) => { oks.push(msg) }
  const bad = (msg) => { problems.push(msg) }

  // -- 平台与版本 --
  const versionFile = join(dir, 'VERSION')
  const versionFileText = existsSync(versionFile) ? readFileSync(versionFile, 'utf8') : ''
  let platform = ''
  if (!versionFileText) {
    bad('缺 VERSION')
  } else {
    const m = versionFileText.match(/^平台\s+(\S+)/m)
    if (m) platform = m[1]
    else bad('VERSION 缺「平台」行')
  }
  const winTarget = platform.startsWith('win')

  // -- 顶层只允许四块内容 + 交付文件 --
  for (const f of ['runtime', 'nginx', 'capabilities', 'scripts', 'readme.md', 'VERSION', 'MANIFEST.sha256']) {
    if (existsSync(join(dir, f))) ok(`顶层 ${f}`)
    else bad(`缺顶层 ${f}`)
  }
  for (const stale of ['attachments', 'test-pages', 'dsh-biz-bridge.cmd', 'dsh-web.cmd', 'dsh-biz-bridge.sh', 'dsh-web.sh']) {
    if (existsSync(join(dir, stale))) bad(`不应存在 ${stale}（部署包只含 runtime/nginx/capabilities/scripts）`)
  }

  // -- runtime/program --
  const prog = join(dir, 'runtime/program')
  const nodeExe = winTarget ? join(prog, 'node/node.exe') : join(prog, 'node/bin/node')
  if (existsSync(nodeExe)) ok('runtime/program/node 运行时')
  else bad(`缺 Node 运行时：${nodeExe}`)
  const dshCli = join(prog, 'dsh/node_modules/@deepseek-ai/dsh/lib/bin.js')
  if (existsSync(dshCli)) ok('runtime/program/dsh CLI')
  else bad(`缺 DSH CLI：${dshCli}`)
  const pnpmBin = winTarget ? join(prog, 'dsh/node_modules/.bin/pnpm.cmd') : join(prog, 'dsh/node_modules/.bin/pnpm')
  if (existsSync(pnpmBin)) ok('runtime/program/dsh pnpm')
  else bad(`缺 pnpm：${pnpmBin}`)
  const tpl = join(prog, 'templates/cordis.patch.yml')
  if (!existsSync(tpl)) {
    bad(`缺 profile 模板：${tpl}`)
  } else {
    const tplText = readFileSync(tpl, 'utf8')
    for (const key of ['dsh-biz-bridge', 'dsh-tool-office', 'adminPasswordHash']) {
      if (tplText.includes(key)) ok(`profile 模板含 ${key}`)
      else bad(`profile 模板缺 ${key} 段`)
    }
    // 坏 YAML 从来不是小事：随包 patch 一旦解析失败，profile 直接起不来（历史事故 P0-1）。
    // !!js 是随包 patch 的自定义标签，解析前先去掉标签前缀，只验结构。
    const yamlProbe = `const fs=require('fs');const {parse}=require('yaml');const t=fs.readFileSync(process.argv[1],'utf8').replace(/!!js (?=")/g,'');try{parse(t);console.log('ok')}catch(e){console.error(e.message);process.exit(1)}`
    const yamlRes = spawnSync(nodeExe, ['-e', yamlProbe, tpl], { cwd: join(prog, 'dsh'), encoding: 'utf8' })
    if (yamlRes.status !== 0) bad(`profile 模板 YAML 不可解析：${(yamlRes.stderr || '').trim().split('\n')[0]}`)
    else ok('profile 模板 YAML 可解析（!!js 标签预处理后）')
  }

  // -- 随包脚本静态体检：PowerShell 5.1 + GBK 控制台不认非 ASCII 脚本 --
  for (const rel of ['runtime/fix-sandbox-acl.ps1', 'runtime/fix-sandbox-acl.cmd']) {
    const f = join(dir, rel)
    if (!existsSync(f)) continue
    let nonAscii = 0
    for (const b of readFileSync(f)) if (b > 0x7f) nonAscii++
    if (nonAscii) bad(`${rel} 含 ${nonAscii} 个非 ASCII 字节（PowerShell 5.1 会乱码）`)
    else ok(`${rel} 纯 ASCII`)
  }
  const pkgs = existsSync(join(prog, 'packages'))
    ? readdirSync(join(prog, 'packages')).filter(f => f.endsWith('.tgz')) : []
  if (pkgs.length === 0) {
    bad('runtime/program/packages 下没有插件包')
  } else {
    ok(`runtime/program/packages/${pkgs[0]}`)
    const vm = versionFileText.match(/^插件\s+dsh-biz-bridge\s+(\S+)/m)
    if (!vm) bad('VERSION 缺「插件 dsh-biz-bridge <版本>」行')
    else if (!pkgs.includes(`dsh-biz-bridge-${vm[1]}.tgz`)) bad(`插件包版本与 VERSION 不一致：VERSION=${vm[1]}，包=${pkgs.join(', ')}`)
    else ok('插件包版本与 VERSION 一致')
  }

  // -- dsh-home 干净 --
  const dshHomeDir = join(dir, 'runtime/dsh-home')
  const dshHomeEntries = existsSync(dshHomeDir) ? readdirSync(dshHomeDir) : []
  if (!dshHomeEntries.includes('README.txt')) bad('缺 runtime/dsh-home/README.txt')
  else ok('runtime/dsh-home/README.txt')
  const polluted = dshHomeEntries.filter(f => f !== 'README.txt')
  if (polluted.length) bad(`runtime/dsh-home 已被运行污染：${polluted.join(', ')}`)
  else ok('runtime/dsh-home 干净（只有 README.txt）')

  // -- nginx --
  const nginxExe = join(dir, 'nginx', winTarget ? 'nginx.exe' : 'sbin/nginx')
  if (existsSync(nginxExe)) ok('nginx 可执行文件')
  else bad(`缺 nginx：${nginxExe}`)
  for (const f of ['nginx/conf/nginx.conf', 'nginx/conf/server/deploy.conf']) {
    if (existsSync(join(dir, f))) ok(f)
    else bad(`缺 ${f}`)
  }
  if (existsSync(join(dir, 'nginx/conf/server/deploy.conf'))) {
    const site = readFileSync(join(dir, 'nginx/conf/server/deploy.conf'), 'utf8')
    if (site.includes('listen') && site.includes('12062') && site.includes('/bizbridge/')) ok('站点配置：12062 入口 + /bizbridge/ 反代')
    else bad('站点配置缺 12062 监听或 /bizbridge/ 反代')
  }

  // -- capabilities --
  const capDir = join(dir, 'capabilities')
  const capEntries = existsSync(capDir) ? readdirSync(capDir) : []
  const caps = capEntries.filter(f => existsSync(join(capDir, f, 'capability.json')))
  if (caps.length) ok(`能力包：${caps.join(', ')}`)
  else bad('capabilities/ 下没有能力包（含 capability.json 的目录）')
  for (const f of ['publish-capability.mjs', 'README.md']) {
    if (existsSync(join(capDir, f))) ok(`capabilities/${f}`)
    else bad(`缺 capabilities/${f}`)
  }

  // -- scripts（五个脚本，init 必须能配置管理员密码，first-run 串起首次部署） --
  const ext = winTarget ? '.cmd' : '.sh'
  for (const s of ['first-run', 'init', 'start-dsh', 'start-nginx', 'stop-nginx']) {
    if (existsSync(join(dir, 'scripts', s + ext))) ok(`scripts/${s}${ext}`)
    else bad(`缺 scripts/${s}${ext}`)
  }
  const initFile = join(dir, 'scripts', 'init' + ext)
  if (existsSync(initFile)) {
    const initText = readFileSync(initFile, 'utf8')
    if (/adminPasswordHash/.test(initText) && /bridge-admin/.test(initText)) ok('scripts/init 自动配置管理员密码（默认 bridge-admin）')
    else bad('scripts/init 未包含管理员密码配置逻辑（biz.adminPasswordHash / bridge-admin）')
  }
  const firstRunFile = join(dir, 'scripts', 'first-run' + ext)
  if (existsSync(firstRunFile)) {
    const firstRunText = readFileSync(firstRunFile, 'utf8')
    const refs = ['init' + ext, 'start-dsh' + ext, 'start-nginx' + ext]
    const missingRefs = refs.filter(ref => !firstRunText.includes(ref))
    if (missingRefs.length === 0) ok('scripts/first-run 串起初始化 → GUI → nginx')
    else bad(`scripts/first-run 没有提到：${missingRefs.join(', ')}`)
  }
  const readmeFile = join(dir, 'readme.md')
  if (existsSync(readmeFile)) {
    if (readFileSync(readmeFile, 'utf8').includes('first-run')) ok('readme.md 引导到 scripts/first-run' + ext)
    else bad('readme.md 未提到 scripts/first-run（首次部署引导缺失）')
  } else bad('缺 readme.md')

  // -- 结果 --
  for (const m of oks) console.log(`  ✓ ${m}`)
  if (problems.length) {
    for (const m of problems) console.error(`  ✗ ${m}`)
    fail(`交付前自检失败：${problems.length} 项`)
  }
  console.log(`\n✓ 自检通过：${dir} 可打包交付。`)
}

// ── 清理（--clean）────────────────────────────────────────────────────
// 本次构建的产物目录在下面会被 rmSync 重建，所以它自己不会脏。会脏的是**外面**：
//   dist/  可能留着别的版本、别的平台、以及之前打好的 zip
//   .work/ 会累积多个 Node 版本、npm 缓存、和各种 --out 试跑残留
// 交付前想确保"只有这一次构建的东西"时，用 --clean 先清空两者再构建。
if (flag('clean')) {
  for (const target of [outRoot, workRoot]) {
    if (!existsSync(target)) { log(`跳过（不存在）：${target}`); continue }
    const count = walk(target).length
    rmSync(target, { recursive: true, force: true })
    log(`已清空 ${target}（${count} 个文件）`)
  }
}

// ── 小工具 ────────────────────────────────────────────────────────────
function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(p))
    else if (entry.isFile()) out.push(p)
  }
  return out
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function writeText(file, text, { crlf = false } = {}) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, crlf ? text.replace(/\r?\n/g, '\r\n') : text, 'utf8')
}

async function download(url, dest) {
  let res
  try {
    res = await fetch(url)
  } catch (e) {
    fail(`下载失败：${url}\n  ${e.message}\n  （若在受限网络内，可用 --node-source 指定本地 Node 目录，或改 nodeDistMirror）`)
  }
  if (!res.ok) fail(`下载失败 HTTP ${res.status} ${res.statusText}\n  ${url}`)
  mkdirSync(dirname(dest), { recursive: true })
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest))
}

async function fetchText(url) {
  let res
  try {
    res = await fetch(url)
  } catch (e) {
    fail(`下载失败：${url}\n  ${e.message}`)
  }
  if (!res.ok) fail(`下载失败 HTTP ${res.status} ${res.statusText}\n  ${url}`)
  return res.text()
}

function extractArchive(archive, destDir) {
  mkdirSync(destDir, { recursive: true })
  const run = (cmd, args) => spawnSync(cmd, args, { stdio: 'inherit' })
  let r
  if (archive.endsWith('.zip')) {
    // Windows 10+ 自带 bsdtar，可直接解 zip；失败退回 PowerShell
    r = run('tar', ['-xf', archive, '-C', destDir])
    if (r.status !== 0 && process.platform === 'win32') {
      log('tar 解 zip 失败，改用 PowerShell Expand-Archive')
      const q = s => `'${s.replace(/'/g, "''")}'`
      r = run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `Expand-Archive -LiteralPath ${q(archive)} -DestinationPath ${q(destDir)} -Force`])
    }
  } else {
    r = run('tar', [archive.endsWith('.tar.xz') ? '-xJf' : '-xzf', archive, '-C', destDir])
  }
  if (r.status !== 0) {
    fail(`解压失败（退出码 ${r.status}）：${archive}\n`
      + `  需要系统具备 tar${archive.endsWith('.tar.xz') ? ' 与 xz' : ''} 命令`)
  }
}

/** 目标平台对应的官方 Node 包名（Node 的平台命名与本构建器的 platform 取值一致） */
function nodeArchiveName() {
  if (!cfg.nodeVersion) fail('未配置 nodeVersion（下载 Node 必须钉确切版本；或用 nodeSource 指定本地目录）')
  const ext = cfg.platform.startsWith('win') ? 'zip' : cfg.platform.startsWith('darwin') ? 'tar.gz' : 'tar.xz'
  return `node-v${cfg.nodeVersion}-${cfg.platform}.${ext}`
}

// ── 输入解析 ──────────────────────────────────────────────────────────
step('解析配置')
const manifest = JSON.parse(readFileSync(join(codeRoot, 'package.json'), 'utf8'))
const pluginVersion = manifest.version
const pluginTgz = join(codeRoot, 'release', `dsh-biz-bridge-${pluginVersion}.tgz`)
const templateDir = join(here, 'templates')

log(`配置来源   ${configPath}`)
log(`插件版本   ${pluginVersion}`)
log(`平台       ${cfg.platform}${cfg.platform === hostTag ? '（宿主）' : '（交叉）'}`)
log(`DSH 版本   ${cfg.dshVersion}`)
log(`pnpm 版本  ${cfg.pnpmVersion}`)
log(`Node 版本  ${cfg.nodeVersion || '(由 nodeSource 决定)'}`)
log(`Node 来源  ${cfg.nodeSource || `${cfg.nodeDistMirror}/v${cfg.nodeVersion}`}`)
log(`产物目录   ${outRoot}`)
log(`中间物目录 ${workRoot}`)
if (skipFetch) log('模式       --skip-fetch（跳过联网步骤）')

failIf(!existsSync(pluginTgz),
  `插件包不存在：${pluginTgz}\n  先执行：pnpm install && pnpm build && npm run release`)
failIf(!existsSync(join(templateDir, 'cordis.patch.yml')), `缺模板：${templateDir}`)

// 插件包是发布时预生成的（release/*.tgz），本构建器只做复制。若忘了重建 tgz，
// 部署包里会静默带入上一次发布的旧 lib —— 这里用入口散列把这次教训钉死。
function tgzEntrySha256(tgz, entry) {
  const r = spawnSync('tar', ['-xOf', tgz, entry], { maxBuffer: 64 * 1024 * 1024 })
  return r.status === 0 && r.stdout && r.stdout.length ? createHash('sha256').update(r.stdout).digest('hex') : null
}
for (const rel of ['lib/index.mjs', 'lib/panel.mjs']) {
  const builtFile = join(codeRoot, rel)
  if (!existsSync(builtFile)) continue
  const packedSha = tgzEntrySha256(pluginTgz, `package/${rel}`)
  failIf(!packedSha, `插件包内缺 ${rel}：${pluginTgz}`)
  failIf(packedSha !== createHash('sha256').update(readFileSync(builtFile)).digest('hex'),
    `插件包已过期：${pluginTgz} 里的 ${rel} 与 code/${rel} 不一致\n  先执行：node scripts/release.mjs（重建 release/*.tgz）再打包`)
}

function failIf(cond, m) { if (cond) fail(m) }

const pkgName = `dsh-biz-bridge-${pluginVersion}-${cfg.platform}`
const outDir = join(outRoot, pkgName)
partialOutDir = outDir

// ── 清理并建骨架 ──────────────────────────────────────────────────────
step('建立目录骨架')
if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true })
for (const d of [
  'runtime/program/node', 'runtime/program/dsh', 'runtime/program/packages',
  'runtime/program/templates', 'runtime/dsh-home',
  'nginx', 'capabilities', 'scripts',
]) {
  mkdirSync(join(outDir, d), { recursive: true })
}
const isWinTarget = cfg.platform.startsWith('win')
log('runtime/{program,dsh-home} + nginx/ + capabilities/ + scripts/')

// ── Node 运行时 ───────────────────────────────────────────────────────
step('Node 运行时')
let nodeVersion = '(未提供)'
const nodeDest = join(outDir, 'runtime/program/node')

if (skipFetch) {
  log('跳过（--skip-fetch）')
} else if (cfg.nodeSource) {
  failIf(!existsSync(cfg.nodeSource), `nodeSource 不存在：${cfg.nodeSource}`)
  const exeRel = ['node.exe', join('bin', 'node'), 'node'].find(p => existsSync(join(cfg.nodeSource, p)))
  failIf(!exeRel, `nodeSource 里找不到 node 可执行文件（试过 node.exe / bin/node / node）：${cfg.nodeSource}`)
  const probe = spawnSync(join(cfg.nodeSource, exeRel), ['-v'], { encoding: 'utf8' })
  nodeVersion = probe.status === 0 ? String(probe.stdout).trim() : `v${cfg.nodeVersion || '?'}`
  cpSync(cfg.nodeSource, nodeDest, { recursive: true })
  log(`从 ${cfg.nodeSource} 复制 → ${nodeVersion}`)
} else {
  const file = nodeArchiveName()
  const base = `${cfg.nodeDistMirror}/v${cfg.nodeVersion}`
  const cacheDir = join(workRoot, 'cache')
  const archive = join(cacheDir, file)

  if (existsSync(archive)) {
    log(`复用已下载的包：${archive}`)
  } else {
    log(`下载 ${base}/${file}`)
    await download(`${base}/${file}`, archive)
  }

  // 校验和（SHASUMS256.txt 与包同源，属完整性校验，非独立签名校验）
  const sums = await fetchText(`${base}/SHASUMS256.txt`)
  const line = sums.split(/\r?\n/).find(l => l.trim().split(/\s+/).slice(-1)[0] === file)
  failIf(!line, `SHASUMS256.txt 中找不到 ${file}`)
  const expected = line.trim().split(/\s+/)[0]
  const actual = sha256File(archive)
  if (expected !== actual) {
    rmSync(archive, { force: true })
    fail(`校验和不匹配，已删除下载文件\n  期望 ${expected}\n  实际 ${actual}\n  重跑会重新下载`)
  }
  log(`校验和 OK  ${actual.slice(0, 16)}…`)

  // 解压（幂等：以 .ok 标记解压完成）
  const extractDir = join(cacheDir, `x-${file}`)
  if (!existsSync(join(extractDir, '.ok'))) {
    rmSync(extractDir, { recursive: true, force: true })
    extractArchive(archive, extractDir)
    writeFileSync(join(extractDir, '.ok'), 'ok\n')
  }
  const roots = readdirSync(extractDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && d.name.startsWith('node-v')).map(d => d.name)
  failIf(roots.length !== 1, `解压结果异常，期望唯一 node-v* 目录，实际：${roots.join(', ') || '(空)'}`)
  cpSync(join(extractDir, roots[0]), nodeDest, { recursive: true })
  nodeVersion = `v${cfg.nodeVersion}`
  log(`解压并复制 → ${nodeVersion}`)
}

// 自带运行时必须随附许可证（对外分发合规）
if (existsSync(nodeDest) && readdirSync(nodeDest).length > 0) {
  const hasLicense = ['LICENSE', 'LICENSE.md', 'LICENSE.txt'].some(f => existsSync(join(nodeDest, f)))
  if (!hasLicense) {
    warn('program/node 内未见 LICENSE —— 对外分发前请补上 Node 的许可证与第三方声明')
    warn('（官方 Node 包自带 LICENSE；用 nodeSource 复制宿主安装目录时可能缺失）')
  } else {
    log('LICENSE 已随运行时带入')
  }
}

// ── DSH 安装树 + pnpm ─────────────────────────────────────────────────
step('DSH 安装树 + pnpm')
if (skipFetch) {
  log(`跳过（--skip-fetch）。目标：npm install @deepseek-ai/dsh@${cfg.dshVersion} pnpm@${cfg.pnpmVersion}`)
} else {
  // 缓存放 .work/npm-cache：不依赖构建机的全局 npm 缓存，也让受限环境下可运行。
  // --ignore-scripts：DSH 依赖闭包是纯 JS（原生件走预编译平台包），无需安装脚本；
  // 跳过它同时让构建更可复现，不引入安装期的任意代码执行。
  const npmCache = join(workRoot, 'npm-cache')
  mkdirSync(npmCache, { recursive: true })

  // 先写入安装根的 package.json：npm 会向上找最近的 package.json 当作项目根，
  // 若找到的是本仓库自己的（且那里的 node_modules 是 pnpm 布局），arborist 在依赖
  // 去重阶段会抛 TypeError。钉住本目录即可让安装与仓库环境无关。
  const dshDir = join(outDir, 'runtime/program/dsh')
  writeText(join(dshDir, 'package.json'),
    JSON.stringify({ name: 'dsh-bundle-runtime', version: '0.0.0', private: true }, null, 2) + '\n')

  const installArgs = ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--cache', npmCache,
    `@deepseek-ai/dsh@${cfg.dshVersion}`, `pnpm@${cfg.pnpmVersion}`]
  // 首选 Node 自带的 npm CLI（与当前 node 同目录）：不经 shell，因此既避开 Windows 上
  // npm.cmd 的 %dp0% 解析问题，也不会触发 Node 的 DEP0190 弃用告警混进交付日志。
  // 找不到时退回 PATH 上的 npm；Windows 上它是 npm.cmd，必须经 shell 才能启动。
  const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const r = existsSync(npmCli)
    ? spawnSync(process.execPath, [npmCli, ...installArgs], { cwd: dshDir, stdio: 'inherit' })
    : spawnSync('npm', installArgs, {
      cwd: dshDir, stdio: 'inherit', shell: process.platform === 'win32',
    })
  failIf(r.status !== 0, 'npm install 失败（检查网络 / registry 可达性）')
  const cli = join(outDir, 'runtime/program/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js')
  failIf(!existsSync(cli), `安装后缺 CLI 入口：${cli}`)
  log(`已装：@deepseek-ai/dsh@${cfg.dshVersion} + pnpm@${cfg.pnpmVersion}`)
}

// ── 插件包与模板 ─────────────────────────────────────────────────────
step('插件包与模板')
cpSync(pluginTgz, join(outDir, 'runtime/program/packages', `dsh-biz-bridge-${pluginVersion}.tgz`))
log(`插件包 → runtime/program/packages/dsh-biz-bridge-${pluginVersion}.tgz`)
cpSync(join(templateDir, 'cordis.patch.yml'), join(outDir, 'runtime/program/templates/cordis.patch.yml'))
log('profile 模板 → runtime/program/templates/cordis.patch.yml')

// 运维脚本放 runtime/ 内（scripts/ 只保留五个部署脚本）
for (const f of isWinTarget ? ['fix-sandbox-acl.cmd', 'fix-sandbox-acl.ps1'] : []) {
  cpSync(join(templateDir, f), join(outDir, 'runtime', f))
  log(`运维脚本 → runtime/${f}`)
}

writeText(join(outDir, 'runtime/dsh-home/README.txt'), `本目录是本包的 DSH_HOME（插件私有 home）；scripts 下的脚本把它设成 DSH_HOME。
首次启动前只有本文件；其余目录由 scripts/init.cmd 与首次运行生成。

  profiles/               DSH profile（bizbridge 服务与 web 各一个）
    bizbridge/            桥接服务的 profile（cordis.patch.yml 在这里）
    web/                  配模型用的 GUI profile
  sessions/ storages/     会话与存储（DSH 侧）
  settings.yaml           模型等设置（DSH 侧）—— 请用 GUI 配置，勿手工编辑
  .credentials.yaml       模型凭据（DSH 侧）—— 请用 GUI 配置，勿手工编辑
  tmp/                    进程临时目录（TEMP / TMP / TMPDIR 指向这里）
  logs/                   DSH 日志
  dsh-biz-bridge-home/    桥接插件自己的数据（首次启动生成）
    runtime/              数据根，插件 runtime.path 指向这里
      clients/            业务方 client 公钥表 —— 运维唯一要动的目录
        clients.json        元数据：[{ clientId, scope, enabled }]
        <clientId>.pem      该 client 的公钥（SPKI PEM，整段原文粘贴）
                            改动即时生效，**不需要重启**；enabled:false 即停用该 client
      data/               插件 SQLite（任务 / 任务日志 / 结果 / 能力 / 制品元数据 / 提示词 / 审计 / 用量）
      capabilities/       SDK 制品，按 <client>/<capability>/<version>/sdk.js 存放
      logs/               插件运行日志（按天轮转）
      workspace/<clientId>/  各业务 client 的 agent 会话工作目录

管理台：http://127.0.0.1:42731/bizbridge/admin （经 nginx：http://<部署机IP>:12062/bizbridge/admin）
  管理员账号 admin；密码由 scripts/init.cmd 写入 biz.adminPasswordHash，
  首次初始化默认 bridge-admin（可用环境变量 DSH_BRIDGE_ADMIN_PASSWORD 覆盖；重跑 init 重设）。

迁移 / 备份：整目录拷贝本目录即可（升级时保留本目录，数据与配置都在这里）。

注意：本目录一旦被运行过（出现 profiles/ settings.yaml 等），本包即不再是
干净交付物。要产出可交付的包，请在副本上做验收。
`)

// ── nginx（反向代理）──────────────────────────────────────────────
step('nginx（反向代理）')
const nginxDir = join(outDir, 'nginx')
if (skipFetch) {
  log('跳过（--skip-fetch）')
} else if (!isWinTarget) {
  warn(`目标平台 ${cfg.platform} 暂不随包提供 nginx；请把该平台 nginx 放到 nginx/ 目录`)
} else {
  let nginxSrc = cfg.nginxSource
  if (nginxSrc) {
    failIf(!existsSync(nginxSrc), `nginxSource 不存在：${nginxSrc}`)
    log(`从 ${nginxSrc} 复制 nginx`)
  } else {
    const file = `nginx-${cfg.nginxVersion}.zip`
    const cacheDir = join(workRoot, 'cache')
    const archive = join(cacheDir, file)
    if (existsSync(archive)) {
      log(`复用已下载的包：${archive}`)
    } else {
      const url = `${cfg.nginxDistMirror}/nginx-${cfg.nginxVersion}.zip`
      log(`下载 ${url}`)
      await download(url, archive)
    }
    const extractDir = join(cacheDir, `x-${file}`)
    if (!existsSync(join(extractDir, '.ok'))) {
      rmSync(extractDir, { recursive: true, force: true })
      extractArchive(archive, extractDir)
      writeFileSync(join(extractDir, '.ok'), 'ok\n')
    }
    const roots = readdirSync(extractDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && d.name.startsWith('nginx-')).map(d => d.name)
    failIf(roots.length !== 1, `nginx 解压结果异常，期望唯一 nginx-* 目录，实际：${roots.join(', ') || '(空)'}`)
    nginxSrc = join(extractDir, roots[0])
    log(`解压 → nginx ${cfg.nginxVersion}`)
  }
  failIf(!existsSync(join(nginxSrc, 'nginx.exe')), `nginx 源目录里没有 nginx.exe：${nginxSrc}`)
  cpSync(nginxSrc, nginxDir, { recursive: true })
  // 用随包模板覆盖站点配置：统一 12062 入口 + SSE 关缓冲
  mkdirSync(join(nginxDir, 'conf/server'), { recursive: true })
  cpSync(join(templateDir, 'nginx/nginx.conf'), join(nginxDir, 'conf/nginx.conf'))
  cpSync(join(templateDir, 'nginx/server/deploy.conf'), join(nginxDir, 'conf/server/deploy.conf'))
  log('conf/nginx.conf + conf/server/deploy.conf（12062 入口）')
}

// ── 能力资源包 ───────────────────────────────────────────────────────
step('能力资源包')
const capSrcRoot = join(codeRoot, 'capabilities')
const capDest = join(outDir, 'capabilities')
mkdirSync(capDest, { recursive: true })
let capCount = 0
for (const name of readdirSync(capSrcRoot)) {
  const full = join(capSrcRoot, name)
  if (!statSync(full).isDirectory()) continue
  if (!existsSync(join(full, 'capability.json'))) continue
  cpSync(full, join(capDest, name), { recursive: true })
  capCount += 1
  log(`能力包 → capabilities/${name}/`)
}
failIf(capCount === 0, 'capabilities/ 下没有能力包（含 capability.json 的目录）')
cpSync(join(codeRoot, 'scripts/publish-capability.mjs'), join(capDest, 'publish-capability.mjs'))
cpSync(join(templateDir, 'capabilities-README.md'), join(capDest, 'README.md'))
log('发布脚本 → capabilities/publish-capability.mjs')
log('说明 → capabilities/README.md')

// ── scripts（初始化 / 启动 GUI / 启停 nginx）────────────────────────
step('scripts（运维脚本）')
if (!isWinTarget) {
  warn(`当前版本只为 Windows 目标生成 scripts/*.cmd；目标平台 ${cfg.platform} 需自行提供脚本`)
}
if (isWinTarget) {
  writeText(join(outDir, 'scripts/init.cmd'), "@echo off\r\nsetlocal enabledelayedexpansion\r\nrem Initialize the bridge service profile: install the plugin, seed the profile\r\nrem config and set the admin console password. Safe to re-run. It does NOT start\r\nrem any service: run scripts\\start-dsh.cmd afterwards and start the bridge from\r\nrem the Plugins panel in the DSH GUI.\r\n\r\nset \"SCRIPTS=%~dp0\"\npushd \"%SCRIPTS%..\"\nset \"ROOT=%CD%\"\npopd\nset \"RUNTIME=%ROOT%\\runtime\"\nset \"DSH_HOME=%RUNTIME%\\dsh-home\"\nset \"TEMP=%LOCALAPPDATA%\\dsh-biz-bridge\\tmp\"\nif not defined LOCALAPPDATA set \"TEMP=%USERPROFILE%\\AppData\\Local\\dsh-biz-bridge\\tmp\"\nset \"TMP=%TEMP%\"\nif not exist \"%TEMP%\" mkdir \"%TEMP%\"\nset \"PATH=%RUNTIME%\\program\\node;%RUNTIME%\\program\\dsh\\node_modules\\.bin;%PATH%\"\ncd /d \"%ROOT%\"\nset \"NODE=%RUNTIME%\\program\\node\\node.exe\"\nset \"CLI=%RUNTIME%\\program\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js\"\r\nset \"PROFILE=bizbridge\"\r\nset \"PROFDIR=%DSH_HOME%\\profiles\\%PROFILE%\"\r\n\r\nrem ---- with arguments: pass straight through to dsh (escape hatch) ----\r\nif not \"%~1\"==\"\" (\r\n  \"%NODE%\" \"%CLI%\" %*\r\n  exit /b %ERRORLEVEL%\r\n)\r\n\r\nrem ---- optional: a runtime that ships Python, for the Office skills --------\r\nif not defined DSH_PRIMARY_RUNTIME if exist \"%USERPROFILE%\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\runtime.json\" set \"DSH_PRIMARY_RUNTIME=%USERPROFILE%\\.dsh\\dsh-runtimes\\dsh-primary-runtime\"\r\nif defined DSH_PRIMARY_RUNTIME echo [bizbridge] office skills runtime: %DSH_PRIMARY_RUNTIME%\r\n\r\nrem ---- locate the bundled plugin package ----\r\nset \"TGZ=\"\r\nset \"TGZNAME=\"\r\nfor %%f in (\"%RUNTIME%\\program\\packages\\*.tgz\") do (\r\n  set \"TGZ=%%~ff\"\r\n  set \"TGZNAME=%%~nxf\"\r\n)\r\nif not defined TGZ (\r\n  echo [bizbridge] ERROR: no plugin package found under runtime\\program\\packages\\\r\n  exit /b 1\r\n)\r\nset \"VER=!TGZNAME:dsh-biz-bridge-=!\"\r\nset \"VER=!VER:.tgz=!\"\r\n\r\nrem ---- install on first run, or upgrade when the profile pins another version ----\r\nset \"FRESH=\"\r\nif not exist \"%PROFDIR%\\package.json\" set \"FRESH=1\"\r\nset \"NEED_ADD=\"\r\nif defined FRESH (\r\n  set \"NEED_ADD=1\"\r\n) else (\r\n  findstr /c:\"!TGZNAME!\" \"%PROFDIR%\\package.json\" >nul 2>&1\r\n  if errorlevel 1 set \"NEED_ADD=1\"\r\n)\r\nif defined NEED_ADD (\r\n  if not defined FRESH (\r\n    echo [bizbridge] removing stale plugin entry ...\r\n    \"%NODE%\" \"%CLI%\" plugin --profile %PROFILE% remove dsh-biz-bridge --store-dir \"%RUNTIME%\\.pnpm-store\" >nul 2>&1\r\n  )\r\n  echo [bizbridge] installing plugin into the bizbridge profile ...\r\n  \"%NODE%\" \"%CLI%\" plugin --profile %PROFILE% add \"!TGZ!\" --store-dir \"%RUNTIME%\\.pnpm-store\"\r\n  \"%NODE%\" -e \"process.exit(require(require('path').join(process.argv[1],'node_modules','dsh-biz-bridge','package.json')).version===process.argv[2]?0:1)\" \"%PROFDIR%\" \"!VER!\" 2>nul\r\n  if errorlevel 1 (\r\n    echo [bizbridge] ERROR: plugin !VER! is not installed in the bizbridge profile.\r\n    exit /b 1\r\n  )\r\n)\r\n\r\nrem ---- seed the profile config (fresh profile; never overwrite an existing file) ----\r\nif defined FRESH (\r\n  copy /y \"%RUNTIME%\\program\\templates\\cordis.patch.yml\" \"%PROFDIR%\\cordis.patch.yml\" >nul\r\n  echo [bizbridge] profile config written: %PROFDIR%\\cordis.patch.yml\r\n)\r\nif not exist \"%PROFDIR%\\cordis.patch.yml\" (\r\n  copy /y \"%RUNTIME%\\program\\templates\\cordis.patch.yml\" \"%PROFDIR%\\cordis.patch.yml\" >nul\r\n  echo [bizbridge] profile config written: %PROFDIR%\\cordis.patch.yml\r\n)\r\n\r\nrem ---- admin console password: default bridge-admin ---------------------\r\nrem Without it the admin console answers E_ADMIN_NOT_CONFIGURED and the only\r\nrem way in was hand-edited YAML. Set DSH_BRIDGE_ADMIN_PASSWORD to choose\r\nrem another password; re-running this script resets it. An existing hash is\r\nrem kept unless the variable is set.\r\nset \"ADMIN_PASSWORD=%DSH_BRIDGE_ADMIN_PASSWORD%\"\r\nif not defined ADMIN_PASSWORD set \"ADMIN_PASSWORD=bridge-admin\"\r\nset \"ADMIN_FORCE=\"\r\nif defined DSH_BRIDGE_ADMIN_PASSWORD set \"ADMIN_FORCE=1\"\r\n\"%NODE%\" -e \"const fs=require('fs');const p=process.argv[1];const pw=process.argv[2];const force=process.argv[3]==='1';const c=require('crypto');let t=fs.readFileSync(p,'utf8');const clean=t.replace(/^\\s*#.*$/gm,'');const has=/^\\s{2,}adminPasswordHash:\\s*\\S/m.test(clean);if(has===true&&force===false){console.log('[bizbridge] admin password already configured; kept (set DSH_BRIDGE_ADMIN_PASSWORD to reset)');process.exit(0)}const s=c.randomBytes(16);const h=c.scryptSync(pw,s,32);const line='scrypt$'+s.toString('hex')+'$'+h.toString('hex');const mark='\\n- id: dsh-biz-bridge\\n  config:';const j=t.indexOf(mark);if(has===true&&force===true){t=t.replace(/^(\\s+)adminPasswordHash:\\s*\\S.*$/m,function(m0,ind){return ind+'adminPasswordHash: \\''+line+'\\''});fs.writeFileSync(p,t);console.log('[bizbridge] admin password reset');process.exit(0)}if(j===-1){console.log('[bizbridge] WARN: cannot locate dsh-biz-bridge config block; append top-level biz section');t=t.replace(/\\s*$/,'')+'\\n\\nbiz:\\n  adminPasswordHash: \\''+line+'\\'\\n'}else{const at=j+mark.length;t=t.slice(0,at)+'\\n    biz:\\n      adminPasswordHash: \\''+line+'\\''+t.slice(at)}fs.writeFileSync(p,t);console.log('[bizbridge] admin password configured (login: admin)')\" \"%PROFDIR%\\cordis.patch.yml\" \"%ADMIN_PASSWORD%\" \"%ADMIN_FORCE%\"\r\n\r\necho [bizbridge] init done: profile=%PROFILE% plugin=!VER!\r\necho [bizbridge] next: scripts\\start-dsh.cmd  (configure the model, then start the bridge from the Plugins panel)\r\necho [bizbridge] admin console: http://127.0.0.1:42731/bizbridge/admin (login: admin)\r\nexit /b 0\r\n")
  log('scripts/init.cmd（初始化 profile + 管理员密码）')
  writeText(join(outDir, 'scripts/start-dsh.cmd'), "@echo off\r\nsetlocal enabledelayedexpansion\r\nrem Start the bundled DSH GUI (web profile). Use it to configure the model and\r\nrem credentials (shared with the bridge through runtime\\dsh-home), then start\r\nrem the bridge from the Plugins panel.\r\n\r\nset \"SCRIPTS=%~dp0\"\npushd \"%SCRIPTS%..\"\nset \"ROOT=%CD%\"\npopd\nset \"RUNTIME=%ROOT%\\runtime\"\nset \"DSH_HOME=%RUNTIME%\\dsh-home\"\nset \"TEMP=%LOCALAPPDATA%\\dsh-biz-bridge\\tmp\"\nif not defined LOCALAPPDATA set \"TEMP=%USERPROFILE%\\AppData\\Local\\dsh-biz-bridge\\tmp\"\nset \"TMP=%TEMP%\"\nif not exist \"%TEMP%\" mkdir \"%TEMP%\"\nset \"PATH=%RUNTIME%\\program\\node;%RUNTIME%\\program\\dsh\\node_modules\\.bin;%PATH%\"\ncd /d \"%ROOT%\"\nset \"NODE=%RUNTIME%\\program\\node\\node.exe\"\nset \"CLI=%RUNTIME%\\program\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js\"\r\nset \"PROFILE=web\"\r\nset \"PROFDIR=%DSH_HOME%\\profiles\\%PROFILE%\"\r\nrem avoid DSH's default port 3080: bridge listens on 42731, web is pinned to 42730.\r\nrem --port comes before %* so explicit arguments still override it (Commander: last wins).\r\nset \"PORT=42730\"\r\n\r\nrem ---- with arguments: pass straight through to dsh --------------------\r\nif not \"%~1\"==\"\" (\r\n  \"%NODE%\" \"%CLI%\" --profile %PROFILE% --port %PORT% %*\r\n  exit /b %ERRORLEVEL%\r\n)\r\n\r\nrem ---- locate the bundled plugin package -------------------------------\r\nset \"TGZ=\"\r\nset \"TGZNAME=\"\r\nfor %%f in (\"%RUNTIME%\\program\\packages\\*.tgz\") do (\r\n  set \"TGZ=%%~ff\"\r\n  set \"TGZNAME=%%~nxf\"\r\n)\r\nif not defined TGZ (\r\n  echo [bizbridge] ERROR: no plugin package found under runtime\\program\\packages\\\r\n  exit /b 1\r\n)\r\nset \"VER=!TGZNAME:dsh-biz-bridge-=!\"\r\nset \"VER=!VER:.tgz=!\"\r\n\r\nrem ---- first run, or the web profile is pinned to another version ------\r\nset \"FRESH=\"\r\nif not exist \"%PROFDIR%\\package.json\" set \"FRESH=1\"\r\nset \"NEED_ADD=\"\r\nif defined FRESH (\r\n  set \"NEED_ADD=1\"\r\n) else (\r\n  findstr /c:\"!TGZNAME!\" \"%PROFDIR%\\package.json\" >nul 2>&1\r\n  if errorlevel 1 set \"NEED_ADD=1\"\r\n)\r\nif defined NEED_ADD (\r\n  if not defined FRESH (\r\n    echo [bizbridge] removing stale plugin entry ...\r\n    \"%NODE%\" \"%CLI%\" plugin --profile %PROFILE% remove dsh-biz-bridge --store-dir \"%RUNTIME%\\.pnpm-store\" >nul 2>&1\r\n  )\r\n  echo [bizbridge] installing plugin into the web profile ...\r\n  \"%NODE%\" \"%CLI%\" plugin --profile %PROFILE% add \"!TGZ!\" --store-dir \"%RUNTIME%\\.pnpm-store\"\r\n  \"%NODE%\" -e \"process.exit(require(require('path').join(process.argv[1],'node_modules','dsh-biz-bridge','package.json')).version===process.argv[2]?0:1)\" \"%PROFDIR%\" \"!VER!\" 2>nul\r\n  if errorlevel 1 (\r\n    echo [bizbridge] ERROR: plugin !VER! is not installed in the web profile.\r\n    exit /b 1\r\n  )\r\n)\r\n\r\necho [bizbridge] starting the DSH GUI ...\r\necho [bizbridge]   open http://127.0.0.1:%PORT% and configure models / credentials there.\r\necho [bizbridge]   then start the bridge from the Plugins panel (\"business bridge\").\r\necho [bizbridge]   admin console after the bridge is up: http://127.0.0.1:42731/bizbridge/admin\r\necho [bizbridge]   NOTE: the GUI also exposes an agent console - localhost only.\r\n\"%NODE%\" \"%CLI%\" --profile %PROFILE% --port %PORT%\r\nexit /b %ERRORLEVEL%\r\n")
  log('scripts/start-dsh.cmd（启动 GUI）')
  writeText(join(outDir, 'scripts/start-nginx.cmd'), "@echo off\r\nsetlocal\r\nrem Start the bundled nginx (external entry on port 12062, see nginx\\conf\\server\\deploy.conf).\r\nset \"SCRIPTS=%~dp0\"\r\npushd \"%SCRIPTS%..\"\r\nset \"ROOT=%CD%\"\r\npopd\r\nif not exist \"%ROOT%\\nginx\\nginx.exe\" (\r\n  echo [nginx] ERROR: nginx\\nginx.exe not found\r\n  exit /b 1\r\n)\r\nif not exist \"%ROOT%\\nginx\\logs\" mkdir \"%ROOT%\\nginx\\logs\"\r\necho [nginx] starting on port 12062 (entry: http://localhost:12062/bizbridge/admin)\r\nstart \"nginx\" \"%ROOT%\\nginx\\nginx.exe\" -p \"%ROOT%\\nginx\" -c conf/nginx.conf\r\nexit /b 0\r\n")
  writeText(join(outDir, 'scripts/stop-nginx.cmd'), "@echo off\r\nsetlocal\r\nrem Stop the bundled nginx.\r\nset \"SCRIPTS=%~dp0\"\r\npushd \"%SCRIPTS%..\"\r\nset \"ROOT=%CD%\"\r\npopd\r\nif not exist \"%ROOT%\\nginx\\nginx.exe\" (\r\n  echo [nginx] ERROR: nginx\\nginx.exe not found\r\n  exit /b 1\r\n)\r\n\"%ROOT%\\nginx\\nginx.exe\" -p \"%ROOT%\\nginx\" -c conf/nginx.conf -s stop\r\nif errorlevel 1 (\r\n  echo [nginx] stop failed: nginx may not be running\r\n  exit /b 1\r\n)\r\necho [nginx] stopped\r\nexit /b 0\r\n")
  writeText(join(outDir, 'scripts/first-run.cmd'), "@echo off\r\nsetlocal\r\nrem One-shot first deployment: verify the bundle, initialize the bizbridge\r\nrem profile, then print the remaining steps (GUI, bridge, nginx).\r\nrem Safe to re-run: init.cmd keeps an existing profile and admin password.\r\n\r\nset \"SCRIPTS=%~dp0\"\r\npushd \"%SCRIPTS%..\"\r\nset \"ROOT=%CD%\"\r\npopd\r\nset \"RUNTIME=%ROOT%\\runtime\"\r\nset \"NODE=%RUNTIME%\\program\\node\\node.exe\"\r\nset \"CLI=%RUNTIME%\\program\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js\"\r\nset \"TGZ=\"\r\nfor %%f in (\"%RUNTIME%\\program\\packages\\*.tgz\") do set \"TGZ=%%~ff\"\r\n\r\necho [first-run] 1/4 checking this bundle ...\r\nif not exist \"%NODE%\" goto :bad_bundle\r\nif not exist \"%CLI%\" goto :bad_bundle\r\nif not defined TGZ goto :bad_bundle\r\necho [first-run]   runtime ok: %ROOT%\r\n\r\necho [first-run] 2/4 initializing the bizbridge profile ...\r\nif exist \"%RUNTIME%\\dsh-home\\profiles\\bizbridge\\package.json\" goto :profile_kept\r\ncall \"%SCRIPTS%init.cmd\"\r\nif errorlevel 1 goto :init_failed\r\ngoto :next_steps\r\n\r\n:profile_kept\r\necho [first-run]   profile already exists; kept. Run scripts\\init.cmd to upgrade the plugin.\r\ngoto :next_steps\r\n\r\n:init_failed\r\necho [first-run] ERROR: init.cmd failed; fix the error above and re-run this script.\r\nexit /b 1\r\n\r\n:next_steps\r\necho [first-run] 3/4 start the GUI and configure the model:\r\necho [first-run]   %SCRIPTS%start-dsh.cmd\r\necho [first-run]   open http://127.0.0.1:42730 and set provider / model / API key\r\necho [first-run] 4/4 start the bridge and the reverse proxy:\r\necho [first-run]   GUI - Plugins - business bridge - Start   (bridge: http://127.0.0.1:42731)\r\necho [first-run]   admin console: http://127.0.0.1:42731/bizbridge/admin  (login: admin)\r\necho [first-run]   external entry: %SCRIPTS%start-nginx.cmd then http://localhost:12062/bizbridge/admin\r\necho [first-run]   change the admin password: set DSH_BRIDGE_ADMIN_PASSWORD=... then re-run scripts\\init.cmd\r\necho [first-run] done.\r\nexit /b 0\r\n\r\n:bad_bundle\r\necho [first-run] ERROR: this bundle is incomplete.\r\nif not exist \"%NODE%\" echo [first-run]   missing runtime\\program\\node\\node.exe\r\nif not exist \"%CLI%\" echo [first-run]   missing runtime\\program\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js\r\nif not defined TGZ echo [first-run]   missing runtime\\program\\packages\\dsh-biz-bridge-*.tgz\r\necho [first-run] re-extract the full deployment package.\r\nexit /b 1\r\n")
  log('scripts/first-run.cmd（首次部署引导）')
  log('scripts/start-nginx.cmd / stop-nginx.cmd')
}

// ── 手册 ──────────────────────────────────────────────────────────────
step('部署手册')
const manualLines = ["# dsh-biz-bridge 部署包（__V__ · __P__）","","## 前置","","目标机器**无需**预装 Node / DSH / pnpm / nginx —— 本包自带。","","## 目录结构","","    runtime/       主程序：DSH、桥接插件、Node 运行时；数据根在 runtime/dsh-home/","    nginx/         反向代理（对外 12062）","    capabilities/  能力资源包（能力定义、提示词、SDK 源码与发布脚本）","    scripts/       五个运维脚本（first-run / init / start-dsh / start-nginx / stop-nginx）","    readme.md      本手册","","## 首次部署（按顺序）","","如果只想把 ①②③ 一次走完：运行 scripts\first-run.cmd（检查包完整性 → 初始化 profile → 打印后续步骤）。它内部调用 ① 的 init.cmd，已初始化的 profile 不会被覆盖。","","### ① 初始化服务 profile","","    scripts\\init.cmd","","做三件事（可重复执行，不会覆盖你改过的配置）：","","1. 把插件装进 bizbridge 服务 profile；","2. 播种 profile 配置 runtime/dsh-home/profiles/bizbridge/cordis.patch.yml；","3. 写入管理台管理员密码（默认 `bridge-admin`；设环境变量 DSH_BRIDGE_ADMIN_PASSWORD 可改，重跑本脚本可重设）。","","本脚本**不启动**任何服务。","","### ② 启动 GUI 并配置模型","","    scripts\\start-dsh.cmd","","打开 http://127.0.0.1:42730 （端口固定 42730，已避开 DSH 默认的 3080），在设置里配置 provider / model / API Key。","","GUI 与桥服务共用 runtime/dsh-home，所以这里配好的模型与凭据桥服务直接读得到，**改动即时生效、无需重启**。","","> ⚠️ GUI 同时暴露一个 agent 操作台（bash / 文件系统 / 沙箱），只监听 127.0.0.1，**用完请关闭**，不要对外暴露。","","### ③ 通过面板启动桥服务","","GUI「插件」页 →「业务桥接服务」→ 启动。","","服务监听 127.0.0.1:42731，日志出现 `activated` 即成功；首次启动会在 runtime/dsh-home/dsh-biz-bridge-home/ 下生成数据根与数据库。","","**什么都没配也能启动**：公钥表为空时全部 API 请求返回 401（fail-closed），只有静态页可达。","","### ④ 配置并启动 nginx","","编辑 nginx/conf/server/deploy.conf：确认 `listen 12062`（对外端口），按需改 server_name / TLS。","","    scripts\\start-nginx.cmd      :: 启动","    scripts\\stop-nginx.cmd       :: 停止","","对外入口：","","    http://<部署机IP>:12062/bizbridge/admin    管理台","    http://<部署机IP>:12062/bizbridge/cap/...  能力接口（SDK / chat / upload）","","> SSE 已在站点配置里关闭缓冲（`proxy_buffering off`）：业务方断连会传导到桥服务并取消任务，","> 否则会出现「业务方已放弃、agent 仍在烧 token」。","","## 管理台与管理员密码","","管理台：`http://127.0.0.1:42731/bizbridge/admin`（本机）或 `http://<部署机IP>:12062/bizbridge/admin`（经 nginx）。","","账号 `admin`，密码是 scripts/init.cmd 写入的那一个（首次初始化默认 **bridge-admin**）。","","改密码 / 忘记密码：","","    set DSH_BRIDGE_ADMIN_PASSWORD=新密码","    scripts\\init.cmd","    :: 然后重启桥服务（GUI 面板里停止 / 启动）","","密码以 scrypt 哈希存入 runtime/dsh-home/profiles/bizbridge/cordis.patch.yml 的 `biz.adminPasswordHash`，不会明文落盘。","","管理台里可以：建能力（slug 绑定 client）、编辑/发布/生效提示词模板（草稿 → 已发布 → 生效三态）、","上传并发布 SDK 制品、分配客户端、查审计与 token 用量。","","## 发布能力资源包","","能力包在 capabilities/<slug>/（含 capability.json）。桥服务启动后，在部署包根目录执行：","","    runtime\\program\\node\\node.exe capabilities\\publish-capability.mjs --slug <slug> --bridge http://127.0.0.1:42731 --password <管理台密码>","","版本口径与常用开关见 capabilities/README.md。","","## 配置业务方 client 公钥","","公钥表在 runtime/dsh-home/dsh-biz-bridge-home/runtime/clients/，**改动即时生效、不需要重启**：","","    clients/clients.json     [{ \"clientId\": \"...\", \"scope\": [...], \"enabled\": true }]","    clients/<clientId>.pem   该 client 的公钥（整段原文粘贴）","","公钥从哪来：起服务后打开 http://127.0.0.1:42731/bizbridge/admin（需管理员密码）","在「工具」页生成密钥对，把**公钥**存成 <clientId>.pem，并在 clients.json 里登记一行。","","> `enabled: false` 即停用该 client，不必删文件。","","## 读 Office 文档（可选）","","桥接会话要读 .docx / .xlsx / .pptx，需要 DSH 自带 Office 技能 —— 本包 profile 模板已挂上，","但它依赖一个**含 Python（python-docx）的运行时**，而本包不自带 Python。","","脚本会自动探测 %USERPROFILE%\\.dsh\\dsh-runtimes\\dsh-primary-runtime，找到就自动启用；","找不到则该能力保持关闭，**不影响正常启动**。要指定别的运行时，启动前设环境变量即可：","","    set DSH_PRIMARY_RUNTIME=D:\\path\\to\\primary-runtime","    scripts\\init.cmd","","## 如果 agent 无法执行命令（Windows 权限）","","**现象**：agent 说它起不了 pwsh / bash，报 `SetNamedSecurityInfoW failed (Win32 5)`。","","**原因**：DSH 沙箱要为每个会话工作区同时设置所有者与权限，而在**盘根下新建的目录**默认只把","「完全控制」给管理员组 —— 以普通身份运行的 DSH 拿不到「改所有者」这一项。","","**处理**：跑一次随包脚本（**不需要管理员权限**，会打印回滚命令）：","","    runtime\\fix-sandbox-acl.cmd          :: 只检测","    runtime\\fix-sandbox-acl.cmd --fix    :: 应用授权；然后重启桥服务","","> 更省事：把本包放在**用户目录**下（如 C:\\Users\\<你>\\dsh-biz-bridge\\），那里默认就带这项权限。","","## 需要手工执行 dsh 时（技术人员）","","五个脚本里，init.cmd 与 start-dsh.cmd 在带参数时都会原样透传给 dsh：","","    scripts\\init.cmd --help","    scripts\\start-dsh.cmd plugin --profile web list","","> cordis.patch.yml 里 `webServer` 那段**不要删**：插件的 HTTP 路由挂在它上面，","> 缺了它宿主会报 `pending (waiting for service: webServer)` 并退出。","","## 回调不通常见排查","","插件会主动 POST 到业务方 callback_url（出站方向）。网络不归插件管，但插件让失败可见：","任务记为 `callback_failed`，按 maxRetry / retryInterval 重试，详情与 tasks/{id}/logs 有记录。","","## 升级","","替换 runtime/program/（**保留** runtime/dsh-home/：profile、配置与数据都在这里），然后：","","    scripts\\init.cmd        :: 重装新版插件、保留已改配置与已设密码","    scripts\\start-dsh.cmd   :: 重新打开 GUI，并从面板重启桥服务","","脚本会比对 profile 里记录的插件包名与随包 tgz 的名称：不一致就自动重装，不会碰你改过的配置。","","> **0.1.x → 0.2.x 升级**：数据库 schema 在首次启动时自动增量迁移，无需手工处理；","> 旧 cordis.patch.yml 没有 biz 段时，scripts/init.cmd 会补写 adminPasswordHash（其余配置不动），","> 否则管理台会报 E_ADMIN_NOT_CONFIGURED、只能手工改物理配置文件。","","## 交付前自检（重要）","","确认 runtime/dsh-home/ 下**只有 README.txt**。一旦在本目录**原地**运行过脚本，runtime/dsh-home/ 就会长出","profiles/ .credentials.yaml settings.yaml tmp/ —— 此时本目录**不再是干净交付物**，而**没有任何标记能看出来**。","","所以：验收请在**副本**上做；打包带走前先确认 runtime/dsh-home/ 是干净的。"].map(line => line.replace(/__V__/g, pluginVersion).replace(/__P__/g, cfg.platform))
writeText(join(outDir, 'readme.md'), manualLines.join('\n') + '\n')

// ── VERSION / MANIFEST ────────────────────────────────────────────────
step('VERSION 与 MANIFEST')
writeText(join(outDir, 'VERSION'), `插件     dsh-biz-bridge ${pluginVersion}
DSH      ${cfg.dshVersion}
pnpm     ${cfg.pnpmVersion}
Node     ${nodeVersion}
nginx    ${isWinTarget ? cfg.nginxVersion : '(不随包)'}
平台     ${cfg.platform}
构建时间 ${new Date().toISOString()}
主机     ${process.platform}-${process.arch}
`)

const files = walk(outDir).filter(f => !f.endsWith('MANIFEST.sha256')).sort()
writeText(join(outDir, 'MANIFEST.sha256'),
  files.map(f => `${sha256File(f)}  ${f.slice(outDir.length + 1).replace(/\\/g, '/')}`).join('\n') + '\n')
log(`${files.length} 个文件已入 MANIFEST`)

// ── 报告 ──────────────────────────────────────────────────────────────
step('完成')
log(`产物：${outDir}`)
if (skipFetch) {
  console.log('\n⚠️  本次为 --skip-fetch，以下目录为空，需重跑以补齐：')
  console.log('     runtime/program/node   （Node 运行时）')
  console.log('     runtime/program/dsh    （DSH 安装树 + pnpm）')
  console.log('     nginx/                 （nginx 程序与站点配置）')
  console.log('   脚本结构与组装逻辑已验证；补齐后即为可交付压缩包。')
}
console.log('\n交付前自检：')
console.log(`  node tools/bundle/bundle.mjs --check "${outDir}"`)
console.log('\n压缩整个目录即可带走（落在 dist/ 内，该目录已被 gitignore）：')
console.log(`  tar -a -cf "${join(outRoot, `${pkgName}.zip`)}" -C "${outRoot}" "${pkgName}"`)
