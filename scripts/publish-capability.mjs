#!/usr/bin/env node
/**
 * 能力发布脚本：把一个能力包（capabilities/<slug>/）发布到桥接系统。
 *
 * 能力包 = capability.json（元数据与版本）+ prompt/（提示词源）+ sdk/（浏览器端源码）。
 * 发布后运行时才认识这个能力：能力记录 + 制品（sdk.js）+ 提示词 + 能力版本指针。
 *
 * 用法：
 *   node scripts/publish-capability.mjs --slug form-mate [--version 2.12.0]
 *     [--bridge http://127.0.0.1:42731] [--password bridge-admin]
 *     [--capability-version 2.9.0] [--artifact-version 2.12.0] [--prompt-version 2.5.0]
 *     [--skip-build] [--skip-artifact] [--skip-prompt] [--dry-run] [--no-activate] [--note <说明>]
 *
 * 版本口径：--version 同时覆盖能力 / 制品 / 提示词三个版本；也可以分别指定。
 * 缺省版本取 capability.json 的 versions 字段（记录「当前已发布」的那一组）。
 *
 * 步骤：① 读能力包 → ② 构建 SDK → ③ 登录管理 API → ④ 确保能力存在并对齐元数据
 *       → ⑤ 上传制品 → ⑥ 保存并发布提示词 → ⑦ 发布能力版本（记录两个版本指针）→ ⑧ 激活新版本。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const codeRoot = resolve(here, '..')
const capabilitiesRoot = join(codeRoot, 'capabilities')

/** 极简 --key value 解析；不带值的开关记为 true。 */
function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith("--")) continue
    const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    const next = argv[i + 1]
    if (next === undefined || next.startsWith("--")) {
      out[key] = true
    } else {
      out[key] = next
      i += 1
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const slug = args.slug
if (typeof slug !== "string" || slug.trim() === "") {
  console.error("用法：node scripts/publish-capability.mjs --slug <能力目录名> [--version <版本>] [--bridge <url>] [--password <密码>]")
  process.exit(2)
}
const capDir = join(capabilitiesRoot, slug)
const metaPath = join(capDir, 'capability.json')
if (!existsSync(metaPath)) {
  console.error("找不到能力包元数据：" + metaPath)
  process.exit(2)
}
const meta = JSON.parse(readFileSync(metaPath, "utf8"))

const bridge = args.bridge ?? "http://127.0.0.1:42731"
const password = args.password ?? "bridge-admin"
const versions = meta.versions ?? {}
const artifactVersion = args.artifactVersion ?? args.version ?? versions.artifact
const promptVersion = args.promptVersion ?? args.version ?? versions.prompt
const capabilityVersion = args.capabilityVersion ?? args.version ?? versions.capability
if (!artifactVersion || !promptVersion || !capabilityVersion) {
  console.error("缺少版本：请在 capability.json 的 versions 里配默认值，或用 --version / --artifact-version 等指定")
  process.exit(2)
}
const dryRun = args.dryRun === true

/** 相对能力包目录读文本（缺文件返回空串）。 */
function readCapFile(relative) {
  if (!relative) return ""
  const full = join(capDir, relative)
  return existsSync(full) ? readFileSync(full, "utf8") : ""
}

/** 提示词六列：examples 允许字符串或数组（数组按段落拼接）。 */
function examplesText(value) {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? item : JSON.stringify(item, null, 2))).join("\n\n")
  }
  return JSON.stringify(value, null, 2)
}

const promptFiles = meta.prompt ?? {}
const systemPolicy = readCapFile(promptFiles.system).trim()
const userTemplate = readCapFile(promptFiles.user).trim()
let skill = {}
const skillRaw = readCapFile(promptFiles.skill).trim()
if (skillRaw !== "") {
  try {
    skill = JSON.parse(skillRaw)
  } catch (error) {
    console.error("prompt/skill.json 不是合法 JSON：" + error.message)
    process.exit(2)
  }
}

console.log("能力包：" + capDir)
console.log("  能力 " + meta.slug + "（" + meta.name + "）")
console.log("  版本 capability=" + capabilityVersion + " artifact=" + artifactVersion + " prompt=" + promptVersion)

// ① 构建 SDK
const artifact = meta.artifact ?? {}
if (args.skipBuild === true) {
  console.log("跳过构建（--skip-build）")
} else if (!artifact.build) {
  console.log("能力包未声明 artifact.build，跳过构建")
} else {
  const buildScript = join(capDir, artifact.build)
  if (!existsSync(buildScript)) {
    console.error("找不到构建脚本：" + buildScript)
    process.exit(2)
  }
  if (dryRun) {
    console.log("将执行构建：node " + buildScript)
  } else {
    execFileSync(process.execPath, [buildScript], { cwd: codeRoot, stdio: "inherit" })
  }
}

// ② 读取制品
const artifactOut = artifact.out ? join(capDir, artifact.out) : null
let bytes = null
if (args.skipArtifact === true) {
  console.log("跳过制品上传（--skip-artifact）")
} else if (!artifactOut || !existsSync(artifactOut)) {
  console.error("找不到制品产物：" + (artifactOut ?? "(未声明 artifact.out)"))
  process.exit(2)
} else {
  bytes = readFileSync(artifactOut)
  console.log("制品：" + artifactOut + "（" + bytes.length + " bytes）")
}

if (dryRun) {
  console.log("dry-run：将登录 " + bridge + "，然后确保能力、上传制品、保存提示词、发布能力版本")
  process.exit(0)
}

// ③ 登录管理 API
async function login() {
  const response = await fetch(bridge + "/bizbridge/api/v1/admin/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  })
  if (!response.ok) throw new Error("登录失败：HTTP " + response.status)
  const raw = response.headers.getSetCookie?.()?.[0] ?? response.headers.get("set-cookie") ?? ""
  return raw.split(";")[0]
}

function makeCaller(cookie) {
  return async function call(path, body) {
    const response = await fetch(bridge + "/bizbridge/api/v1/admin" + path, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify(body),
    })
    const text = await response.text()
    let parsed = {}
    try {
      parsed = text === "" ? {} : JSON.parse(text)
    } catch {
      parsed = { raw: text }
    }
    if (!response.ok) {
      const message = parsed?.error?.message ?? parsed?.message ?? text.slice(0, 200)
      const error = new Error(path + " → HTTP " + response.status + " " + message)
      error.status = response.status
      error.code = parsed?.error?.code
      throw error
    }
    return parsed
  }
}

const cookie = await login()
const call = makeCaller(cookie)
console.log("已登录 " + bridge)

// ④ 确保能力存在（按 slug 查；已存在则对齐展示名 / 说明 / 认证模式）
const got = await call("/capabilities", { action: "get", slug: meta.slug })
let capability = got.capability
if (!capability) {
  const created = await call("/capabilities", {
    action: "create",
    slug: meta.slug,
    name: meta.name,
    description: meta.description,
    authMode: meta.authMode,
  })
  capability = created.capability
  console.log("· 能力已创建 id=" + capability.id)
} else {
  const updated = await call("/capabilities", {
    action: "update",
    id: capability.id,
    name: meta.name,
    description: meta.description,
    authMode: meta.authMode,
  })
  capability = updated.capability
  console.log("· 能力已存在 id=" + capability.id + "（元数据已对齐）")
}

// ⑤ 上传制品（同版本已存在时跳过；制品内容按内容寻址，不发版也能校验指纹）
if (bytes !== null) {
  const query = new URLSearchParams({ slug: meta.slug, version: artifactVersion })
  const response = await fetch(bridge + "/bizbridge/api/v1/admin/capabilities/artifact?" + query.toString(), {
    method: "POST",
    headers: { cookie, "content-type": "text/javascript", "x-file-name": artifact.fileName ?? "sdk.js" },
    body: bytes,
  })
  const text = await response.text()
  if (!response.ok) {
    if (/already exists/i.test(text)) {
      console.log("· 制品 " + artifactVersion + " 已存在，跳过上传")
    } else {
      throw new Error("上传制品失败：HTTP " + response.status + " " + text.slice(0, 300))
    }
  } else {
    const uploaded = JSON.parse(text)
    const sha = String(uploaded?.artifact?.sha256 ?? "")
    console.log("· 制品 " + artifactVersion + " 已上传" + (sha ? "（sha256 " + sha.slice(0, 16) + "…）" : ""))
  }
}

// ⑥ 保存并发布提示词
if (args.skipPrompt !== true && (systemPolicy !== "" || userTemplate !== "")) {
  try {
    await call("/capabilities/prompt", {
      action: "save",
      capabilityId: capability.id,
      version: promptVersion,
      systemPolicy,
      userTemplate,
      description: skill.description ?? meta.description ?? "",
      whenToUse: skill.whenToUse ?? "",
      examples: examplesText(skill.examples),
      outputContract: skill.outputContract ?? "",
    })
    console.log("· 提示词 " + promptVersion + " 已保存")
  } catch (error) {
    if (/exists/i.test(error.message)) console.log("· 提示词 " + promptVersion + " 已存在，跳过保存")
    else throw error
  }
  try {
    await call("/capabilities/prompt", { action: "publish", capabilityId: capability.id, version: promptVersion })
    console.log("· 提示词 " + promptVersion + " 已发布")
  } catch (error) {
    if (/exists|published/i.test(error.message)) console.log("· 提示词 " + promptVersion + " 已是发布态，跳过")
    else throw error
  }
} else {
  console.log("跳过提示词（--skip-prompt 或能力包没有 prompt 文件）")
}

// ⑦ 发布能力版本：记录这一版指向的制品 / 提示词版本，运行时按指针取
try {
  await call("/capabilities", {
    action: "publish",
    id: capability.id,
    version: capabilityVersion,
    artifactVersion,
    promptVersion,
    note: args.note ?? "publish-capability.mjs",
  })
  console.log("· 能力 " + meta.slug + " 已发布版本 " + capabilityVersion)
} catch (error) {
  if (/exists|duplicate/i.test(error.message)) {
    console.log("· 能力版本 " + capabilityVersion + " 已存在，跳过发布")
  } else {
    throw error
  }
}

// ⑧ 激活新版本：发布只登记版本，激活才切换运行时指针
if (args.noActivate === true) {
  console.log("跳过激活（--no-activate）")
} else {
  await call("/capabilities", { action: "activate", id: capability.id, version: capabilityVersion })
  console.log("· 能力 " + meta.slug + " 已激活版本 " + capabilityVersion)
}

console.log("")
console.log("完成：" + meta.slug + " capability=" + capabilityVersion + " artifact=" + artifactVersion + " prompt=" + promptVersion)
