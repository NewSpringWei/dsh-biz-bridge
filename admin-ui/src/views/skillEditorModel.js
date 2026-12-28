/**
 * 提示词模板编辑器的纯函数模型（无 React / DOM 依赖，供管理台与 node 测试共用）。
 *
 * - SKILL.md 的 frontmatter 是 name / description 的真源；元数据表单通过
 *   updateFrontmatterField 做最小改写（其余 YAML 与正文保持原样）。
 * - 引导编辑把正文按 `## ` 一级分节（frontmatter 之后）拆成 intro + sections，
 *   改回时重建 Markdown；frontmatter 与正文围栏代码块里的 `## ` 不会被误判。
 * - 校验只做与后端 Skill 协议一致的前端预检（最终以后端 parseSkillDocument 为准）。
 */

export const VERSION_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/
export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const SKILL_NAME_MAX_LENGTH = 64
export const SKILL_DESCRIPTION_MAX_CODE_POINTS = 1024
export const SKILL_MD_MAX_BYTES = 512 * 1024

export function utf8Bytes(text) {
  return new TextEncoder().encode(String(text ?? '')).length
}

export function codePoints(text) {
  return [...String(text ?? '')].length
}

export function normalizeNewlines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n')
}

export function validateVersion(value) {
  return VERSION_RE.test(String(value ?? '').trim())
}

/** 按版本号数值升序排序三段式版本。 */
export function sortVersions(versions = []) {
  return [...new Set(versions.filter((item) => VERSION_RE.test(String(item))))].sort((left, right) => {
    const a = String(left).split('.').map(Number)
    const b = String(right).split('.').map(Number)
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
  })
}

/** 给新建 / 另存为新版本一个未占用的建议版本号：当前最大版本 patch + 1（不自动保存或发布）。 */
export function suggestNextVersion(versions = []) {
  const sorted = sortVersions(versions)
  const used = new Set(versions.map((item) => String(item)))
  if (sorted.length === 0) return '1.0.0'
  const parts = String(sorted[sorted.length - 1]).split('.').map(Number)
  for (let guard = 0; guard < 1000; guard += 1) {
    if (parts[2] < 999) parts[2] += 1
    else if (parts[1] < 999) { parts[1] += 1; parts[2] = 0 }
    else if (parts[0] < 999) { parts[0] += 1; parts[1] = 0; parts[2] = 0 }
    else return ''
    const candidate = parts.join('.')
    if (!used.has(candidate)) return candidate
  }
  return ''
}

function parsePlainScalar(raw) {
  const value = String(raw ?? '').trim()
  if (value.startsWith('"')) {
    try {
      const parsed = JSON.parse(value)
      if (typeof parsed === 'string') return { value: parsed, format: 'plain' }
    } catch {
      // 非法双引号字符串：按块状（不通过表单改写）处理
    }
    if (value.endsWith('"') && value.length >= 2) return { value: value.slice(1, -1), format: 'plain' }
    return { value, format: 'block' }
  }
  if (value.startsWith("'")) {
    if (value.endsWith("'") && value.length >= 2) return { value: value.slice(1, -1).replace(/''/g, "'"), format: 'plain' }
    return { value, format: 'block' }
  }
  return { value: value.replace(/\s+#.*$/, '').trim(), format: 'plain' }
}

function readFrontmatterField(lines, start, end, key) {
  for (let index = start; index < end; index += 1) {
    const line = lines[index]
    if (!line.startsWith(key + ':')) continue
    const rest = line.slice(key.length + 1).trim()
    if (rest === '' || /^[|>][+-]?$/.test(rest)) {
      // 收集缩进续行（块状标量或空值）；空值且无续行按普通空串处理
      const collected = []
      let cursor = index + 1
      while (cursor < end && (lines[cursor].trim() === '' || /^\s/.test(lines[cursor]))) {
        collected.push(lines[cursor])
        cursor += 1
      }
      if (collected.length === 0) return { value: '', format: 'plain' }
      const indents = collected.filter((item) => item.trim() !== '').map((item) => (/^\s*/.exec(item)?.[0] ?? '').length)
      const minIndent = indents.length > 0 ? Math.min(...indents) : 0
      const contentLines = collected.map((item) => item.slice(Math.min(minIndent, item.length)))
      if (rest.startsWith('>')) {
        return { value: contentLines.map((item) => item.trim()).join(' ').replace(/\s+/g, ' ').trim(), format: 'block' }
      }
      return { value: contentLines.join('\n').trim(), format: 'block' }
    }
    return { ...parsePlainScalar(rest), format: 'plain' }
  }
  return { value: '', format: 'missing' }
}

/** 解析 frontmatter 的 name / description 与正文位置（pos 为拆出的闭合行号）。 */
export function parseSkillFrontmatter(skillMd) {
  const raw = normalizeNewlines(skillMd)
  const lines = raw.split('\n')
  let close = -1
  if (lines[0] === '---') {
    for (let index = 1; index < lines.length; index += 1) {
      if (lines[index] === '---') { close = index; break }
    }
  }
  const present = close >= 0
  const nameField = present ? readFrontmatterField(lines, 1, close, 'name') : { value: '', format: 'missing' }
  const descriptionField = present ? readFrontmatterField(lines, 1, close, 'description') : { value: '', format: 'missing' }
  const body = present ? lines.slice(close + 1).join('\n').replace(/^\n+/, '') : raw
  return {
    present,
    name: nameField.value,
    description: descriptionField.value,
    nameFormat: nameField.format,
    descriptionFormat: descriptionField.format,
    closeLine: close,
    body,
    raw,
  }
}

/**
 * 最小改写 frontmatter 的单个字段：替换已有 key 行（及缩进续行）或在闭合 `---` 前插入。
 * 值统一写成 YAML 双引号字符串（JSON 转义兼容 YAML）。缺少 frontmatter 时原样返回。
 */
export function updateFrontmatterField(skillMd, key, value) {
  const lines = normalizeNewlines(skillMd).split('\n')
  if (lines[0] !== '---') return normalizeNewlines(skillMd)
  let close = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === '---') { close = index; break }
  }
  if (close < 0) return normalizeNewlines(skillMd)
  const formatted = key + ': ' + JSON.stringify(String(value ?? ''))
  let replaced = false
  for (let index = 1; index < close; index += 1) {
    if (!lines[index].startsWith(key + ':')) continue
    let end = index + 1
    while (end < close && (lines[end].trim() === '' || /^\s/.test(lines[end]))) end += 1
    lines.splice(index, end - index, formatted)
    replaced = true
    break
  }
  if (!replaced) lines.splice(close, 0, formatted)
  return lines.join('\n')
}

function splitHeader(md) {
  const lines = md.split('\n')
  if (lines[0] !== '---') return { header: '', rest: md }
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] !== '---') continue
    const header = lines.slice(0, index + 1).join('\n') + (index + 1 < lines.length ? '\n' : '')
    const rest = lines.slice(index + 1).join('\n')
    return { header, rest }
  }
  return { header: '', rest: md }
}

/** 把正文按 `## ` 标题拆成 intro 与章节（忽略围栏代码块中的标题行）。 */
export function parseSkillSections(skillMd) {
  const md = normalizeNewlines(skillMd)
  const { header, rest } = splitHeader(md)
  const restLines = rest.split('\n')
  const marks = []
  let fence = null
  let position = 0
  for (let index = 0; index < restLines.length; index += 1) {
    const line = restLines[index]
    const lineLength = line.length + (index < restLines.length - 1 ? 1 : 0)
    if (fence === null) {
      const fenceMatch = /^ {0,3}(```+|~~~+)/.exec(line)
      if (fenceMatch !== null) {
        fence = fenceMatch[1].slice(0, 3)
      } else {
        const heading = /^##[ \t]+(.+?)[ \t]*$/.exec(line)
        if (heading !== null) marks.push({ title: heading[1], start: position, end: position + lineLength })
      }
    } else if (line.trim().startsWith(fence)) {
      fence = null
    }
    position += lineLength
  }
  const intro = marks.length === 0 ? rest : rest.slice(0, marks[0].start)
  const sections = marks.map((mark, index) => ({
    title: mark.title,
    content: rest.slice(mark.end, index + 1 < marks.length ? marks[index + 1].start : rest.length),
  }))
  return { header, intro, sections }
}

/** 把 header + intro + 章节重建回 Markdown（保持原文，只重整标题与章节边界）。 */
export function buildSkillFromSections({ header = '', intro = '', sections = [] }) {
  let out = header + intro
  sections.forEach((section, index) => {
    const title = String(section.title ?? '').trim() || '未命名章节'
    const content = String(section.content ?? '')
    if (out !== '' && !out.endsWith('\n')) out += '\n'
    out += '## ' + title + '\n' + content
    if (index < sections.length - 1 && !out.endsWith('\n')) out += '\n'
  })
  return out
}

export function updateSkillSection(skillMd, index, patch) {
  const model = parseSkillSections(skillMd)
  if (index < 0 || index >= model.sections.length) return normalizeNewlines(skillMd)
  model.sections[index] = { ...model.sections[index], ...patch }
  return buildSkillFromSections(model)
}

export function addSkillSection(skillMd, title) {
  const cleanTitle = String(title ?? '').trim()
  if (cleanTitle === '') return normalizeNewlines(skillMd)
  const model = parseSkillSections(skillMd)
  model.sections.push({ title: cleanTitle, content: '' })
  return buildSkillFromSections(model)
}

export function removeSkillSection(skillMd, index) {
  const model = parseSkillSections(skillMd)
  if (index < 0 || index >= model.sections.length) return normalizeNewlines(skillMd)
  model.sections.splice(index, 1)
  return buildSkillFromSections(model)
}

export function setSkillIntro(skillMd, intro) {
  const model = parseSkillSections(skillMd)
  model.intro = String(intro ?? '')
  return buildSkillFromSections(model)
}

/** 新能力的默认 SKILL.md（与后端 buildDefaultSkillDocument 同为最小合法文档）。 */
export function defaultSkillDocument(capability = {}) {
  const rawName = String(capability?.slug ?? '').trim().toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '')
  const name = rawName !== '' && rawName.length <= SKILL_NAME_MAX_LENGTH && SKILL_NAME_RE.test(rawName) ? rawName : 'capability'
  let description = String(capability?.description ?? '').trim() || String(capability?.name ?? '').trim() || String(capability?.slug ?? '').trim() || 'capability'
  if (codePoints(description) > SKILL_DESCRIPTION_MAX_CODE_POINTS) {
    description = [...description].slice(0, SKILL_DESCRIPTION_MAX_CODE_POINTS).join('')
  }
  const heading = String(capability?.name ?? capability?.slug ?? '').trim() || '能力'
  return '---\nname: ' + JSON.stringify(name) + '\ndescription: ' + JSON.stringify(description) + '\n---\n\n# ' + heading + '\n'
}

/** 前端静态预检：最终以后端 parseSkillDocument 为准。 */
export function validateSkillDraft(skillMd) {
  const raw = normalizeNewlines(skillMd)
  const issues = []
  if (raw.trim() === '') issues.push('SKILL.md 不能为空')
  const frontmatter = parseSkillFrontmatter(raw)
  if (raw.trim() !== '') {
    if (!frontmatter.present) {
      issues.push('缺少 YAML frontmatter（文件需以 --- 开始和闭合）')
    } else {
      if (frontmatter.name === '') issues.push('frontmatter 缺少 name')
      else if (frontmatter.name.length > SKILL_NAME_MAX_LENGTH || !SKILL_NAME_RE.test(frontmatter.name)) {
        issues.push('name 需为 1–64 位小写字母、数字和连字符')
      }
      if (frontmatter.description.trim() === '') issues.push('frontmatter 缺少 description')
      else if (codePoints(frontmatter.description) > SKILL_DESCRIPTION_MAX_CODE_POINTS) {
        issues.push('description 超过 1024 个字符')
      }
    }
    if (utf8Bytes(raw) > SKILL_MD_MAX_BYTES) issues.push('SKILL.md 超过 512 KiB')
  }
  return { issues, bytes: utf8Bytes(raw), frontmatter }
}
