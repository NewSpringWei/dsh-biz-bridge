/**
 * 通用 Skill 协议（SKILL.md）解析与校验测试。
 * 对齐 SkillRepository `parseSkillMd` 的必填/长度/格式约束，确保仓库里的 Skill 可直接导入。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  SKILL_DESCRIPTION_MAX_CODE_POINTS,
  SKILL_MD_MAX_BYTES,
  buildDefaultSkillDocument,
  parseSkillDocument,
  summarizeSkillDocument,
} from '../src/shared/skill-doc.ts'
import { InvalidRequestError } from '../src/shared/errors.ts'

function doc(overrides: {
  name?: string
  description?: string
  extra?: string
  body?: string
} = {}): string {
  const lines = [
    '---',
    'name: ' + (overrides.name ?? 'sample-skill'),
    'description: ' + (overrides.description ?? '一份可复用的测试 Skill'),
    ...(overrides.extra === undefined ? [] : [overrides.extra]),
    '---',
    '',
    overrides.body ?? '# 标题\n\n正文。',
    '',
  ]
  return lines.join('\n')
}

test('parseSkillDocument：解析 frontmatter 与正文，保留未知字段；正文逐字节', () => {
  const raw = doc({
    extra: 'license: MIT\ncompatibility: dsh>=0.4\nallowed-tools: read write\nmetadata:\n  owner: team-a',
    body: '# 标题\n\n示例：{{bizId}}\n\n## 约束\n- 不要猜测。',
  })
  const parsed = parseSkillDocument(raw)
  assert.equal(parsed.name, 'sample-skill')
  assert.equal(parsed.description, '一份可复用的测试 Skill')
  assert.equal(parsed.body, '\n# 标题\n\n示例：{{bizId}}\n\n## 约束\n- 不要猜测。\n')
  assert.equal(parsed.metadata.license, 'MIT')
  assert.equal(parsed.metadata.compatibility, 'dsh>=0.4')
  assert.deepEqual(parsed.metadata.metadata, { owner: 'team-a' })
})

test('parseSkillDocument：CRLF 与无结尾换行的正文可解析', () => {
  const raw = '---\r\nname: sample-skill\r\ndescription: 说明\r\n---\r\n\r\n正文最后一行'
  const parsed = parseSkillDocument(raw)
  assert.equal(parsed.name, 'sample-skill')
  assert.equal(parsed.description, '说明')
  assert.equal(parsed.body, '\r\n正文最后一行')
})

test('parseSkillDocument：非法输入一律 InvalidRequestError（不截断、不静默）', () => {
  const invalidCases: Array<[string, unknown]> = [
    ['非字符串', 123],
    ['缺少 frontmatter', '# 只有正文\n'],
    ['frontmatter 未闭合', '---\nname: sample-skill\ndescription: 说明\n\n# 正文\n'],
    ['YAML 非法', '---\nname: [broken\ndescription: 说明\n---\n正文\n'],
    ['frontmatter 非映射', '---\n- a\n- b\n---\n正文\n'],
    ['缺 name', '---\ndescription: 说明\n---\n正文\n'],
    ['name 为空', '---\nname: ""\ndescription: 说明\n---\n正文\n'],
    ['name 非法（大写）', doc({ name: 'Sample-Skill' })],
    ['name 非法（下划线）', doc({ name: 'sample_skill' })],
    ['name 非法（首尾连字符）', doc({ name: '-sample-' })],
    ['name 超长', doc({ name: 'a'.repeat(65) })],
    ['缺 description', '---\nname: sample-skill\n---\n正文\n'],
    ['description 为空', doc({ description: '   ' })],
    ['description 超长', doc({ description: 'a'.repeat(SKILL_DESCRIPTION_MAX_CODE_POINTS + 1) })],
    ['可选字段类型错误', doc({ extra: 'license: [MIT]' })],
    ['compatibility 超长', doc({ extra: 'compatibility: ' + 'x'.repeat(501) })],
    ['metadata 非字符串映射', doc({ extra: 'metadata:\n  owner: 123' })],
    ['SKILL.md 超出字节上限', '---\nname: sample-skill\ndescription: 说明\n---\n\n' + 'a'.repeat(SKILL_MD_MAX_BYTES)],
  ]
  for (const [label, raw] of invalidCases) {
    assert.throws(() => parseSkillDocument(raw), InvalidRequestError, label)
  }
})

test('parseSkillDocument：边界（name 64 字符、description 1024 码点、正文可为空）可接受', () => {
  const name = 'a'.repeat(64)
  const description = '字'.repeat(SKILL_DESCRIPTION_MAX_CODE_POINTS)
  const parsed = parseSkillDocument(doc({ name, description, body: '' }))
  assert.equal(parsed.name, name)
  assert.equal(parsed.description, description)
  assert.ok(parsed.body.trim() === '')
})

test('summarizeSkillDocument：有效内容返回摘要，无效返回空串（不抛出）', () => {
  assert.deepEqual(summarizeSkillDocument(doc({ name: 'sample-skill', description: '说明' })), {
    name: 'sample-skill',
    description: '说明',
  })
  assert.deepEqual(summarizeSkillDocument('not-a-skill'), { name: '', description: '' })
  assert.deepEqual(summarizeSkillDocument(''), { name: '', description: '' })
})

test('buildDefaultSkillDocument：生成可解析的默认 SKILL.md；不规范 slug 会归一成合法 name', () => {
  const parsed = parseSkillDocument(buildDefaultSkillDocument({
    slug: 'chat',
    name: '聊天助手',
    description: '默认提示词草稿',
  }))
  assert.equal(parsed.name, 'chat')
  assert.equal(parsed.description, '默认提示词草稿')
  assert.equal(parsed.body.trim(), '# 聊天助手')

  const normalized = parseSkillDocument(buildDefaultSkillDocument({ slug: '-Chat--Tool-', name: '', description: '' }))
  assert.equal(normalized.name, 'chat-tool')
  assert.equal(normalized.description, '-Chat--Tool-')
  assert.ok(normalized.description.length > 0)

  const emptySlug = parseSkillDocument(buildDefaultSkillDocument({ slug: '---', name: '', description: '' }))
  assert.equal(emptySlug.name, 'capability')
})

test('仓库内 form-mate 的 SKILL.md 可直接解析（与 SkillRepository 的通用 Skill 协议一致）', () => {
  const raw = readFileSync(new URL('../capabilities/form-mate/SKILL.md', import.meta.url), 'utf8')
  const parsed = parseSkillDocument(raw)
  assert.equal(parsed.name, 'form-mate')
  assert.ok(parsed.description.length > 0)
  assert.ok(parsed.body.includes('## 适用场景'))
  assert.ok(parsed.body.includes('## 输出要求'))
  // 正文里的占位符是示例输入的一部分：必须原样保留，不能被当作运行期模板渲染。
  assert.ok(parsed.body.includes('{{bizId}}'))
  assert.ok(parsed.body.includes('{{payload}}'))
})
