/**
 * 管理台提示词编辑器的纯函数模型测试（与 React 解耦）。
 * 覆盖：frontmatter 最小改写、章节解析/重建（含围栏代码块）、版本建议、默认文档与前端预检。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SKILL_MD_MAX_BYTES,
  addSkillSection,
  buildSkillFromSections,
  defaultSkillDocument,
  parseSkillFrontmatter,
  parseSkillSections,
  removeSkillSection,
  setSkillIntro,
  suggestNextVersion,
  updateFrontmatterField,
  updateSkillSection,
  validateSkillDraft,
} from '../admin-ui/src/views/skillEditorModel.js'

const DOC = [
  '---',
  'name: form-mate',
  'description: 读取业务页面表单快照并补全字段',
  'license: MIT',
  '---',
  '',
  '# form-mate',
  '',
  '简介。',
  '',
  '## 适用场景',
  '',
  '填表。',
  '',
  '## 执行步骤',
  '',
  '```md',
  '## 代码块里的标题不是章节',
  '```',
  '',
  '- 第一步',
  '',
].join('\n')

test('parseSkillFrontmatter / updateFrontmatterField：最小改写，保留其余 YAML 与正文', () => {
  const fm = parseSkillFrontmatter(DOC)
  assert.equal(fm.present, true)
  assert.equal(fm.name, 'form-mate')
  assert.equal(fm.description, '读取业务页面表单快照并补全字段')
  assert.match(fm.body, /^# form-mate/)

  const renamed = updateFrontmatterField(DOC, 'name', 'new-name')
  const after = parseSkillFrontmatter(renamed)
  assert.equal(after.name, 'new-name')
  assert.equal(after.description, '读取业务页面表单快照并补全字段')
  assert.ok(renamed.includes('\nlicense: MIT\n'))
  assert.ok(renamed.includes('# form-mate'))

  const desc = updateFrontmatterField(DOC, 'description', '第一行\n第二行 "带引号"')
  assert.equal(parseSkillFrontmatter(desc).description, '第一行\n第二行 "带引号"')

  // 缺失字段插到闭合 --- 前；缺 frontmatter 原样返回
  const added = updateFrontmatterField('---\nname: a\n---\n\nbody\n', 'description', '说明')
  assert.equal(parseSkillFrontmatter(added).description, '说明')
  assert.equal(updateFrontmatterField('# 没有 frontmatter', 'name', 'a'), '# 没有 frontmatter')
})

test('解析块状 description：可读出显示值但标记为 block（表单不代写）', () => {
  const blockDoc = '---\nname: a\ndescription: |\n  第一行\n  第二行\nlicense: MIT\n---\n\n正文\n'
  const fm = parseSkillFrontmatter(blockDoc)
  assert.equal(fm.description, '第一行\n第二行')
  assert.equal(fm.descriptionFormat, 'block')
  assert.equal(fm.nameFormat, 'plain')
})

test('parseSkillSections / updateSkillSection / add / remove / intro：正文按 ## 拆合并，围栏内标题忽略', () => {
  const model = parseSkillSections(DOC)
  assert.deepEqual(model.sections.map((item) => item.title), ['适用场景', '执行步骤'])
  assert.ok(model.intro.includes('# form-mate'))
  assert.ok(model.sections[1].content.includes('## 代码块里的标题不是章节'))
  assert.equal(buildSkillFromSections(model), DOC.replace(/\n$/, '') + '\n')

  const edited = updateSkillSection(DOC, 0, { title: '适用场景（新）', content: '\n填表，补充说明。\n' })
  const editedModel = parseSkillSections(edited)
  assert.equal(editedModel.sections[0].title, '适用场景（新）')
  assert.ok(editedModel.sections[0].content.includes('补充说明'))
  assert.equal(editedModel.sections.length, 2)
  assert.ok(edited.includes('## 代码块里的标题不是章节'))

  const added = addSkillSection(edited, '输出要求')
  assert.deepEqual(parseSkillSections(added).sections.map((item) => item.title), ['适用场景（新）', '执行步骤', '输出要求'])

  const removed = removeSkillSection(added, 1)
  assert.deepEqual(parseSkillSections(removed).sections.map((item) => item.title), ['适用场景（新）', '输出要求'])
  assert.ok(!removed.includes('## 执行步骤'))

  const introChanged = setSkillIntro(DOC, '\n# 新标题\n\n新简介。\n')
  assert.ok(introChanged.startsWith('---\n'))
  assert.ok(introChanged.includes('# 新标题'))
  assert.equal(parseSkillSections(introChanged).sections.length, 2)
})

test('suggestNextVersion：按最大版本递增 patch / 进位，跳过已占用；空为 1.0.0', () => {
  assert.equal(suggestNextVersion([]), '1.0.0')
  assert.equal(suggestNextVersion(['1.0.0', '2.8.0', '1.2.3']), '2.8.1')
  assert.equal(suggestNextVersion(['1.0.9', '1.0.10']), '1.0.11')
  assert.equal(suggestNextVersion(['1.2.999']), '1.3.0')
  assert.equal(suggestNextVersion(['9.999.999']), '10.0.0')
  assert.equal(suggestNextVersion(['999.999.999']), '')
  assert.equal(suggestNextVersion(['1.0.0', '1.0.1']), '1.0.2')
})

test('defaultSkillDocument：最小合法文档；validateSkillDraft 前端预检与协议一致', () => {
  const md = defaultSkillDocument({ slug: '-Chat--Tool-', name: '聊天', description: '测试说明' })
  assert.equal(parseSkillFrontmatter(md).name, 'chat-tool')
  assert.equal(parseSkillFrontmatter(md).description, '测试说明')
  assert.deepEqual(validateSkillDraft(md).issues, [])

  assert.ok(validateSkillDraft('').issues.length > 0)
  assert.ok(validateSkillDraft('# 没有 frontmatter').issues.some((item) => item.includes('frontmatter')))
  assert.ok(validateSkillDraft('---\nname: Bad Name\ndescription: x\n---\n').issues.some((item) => item.includes('name')))
  assert.ok(validateSkillDraft('---\nname: ok\ndescription: ""\n---\n').issues.some((item) => item.includes('description')))
  assert.ok(validateSkillDraft('---\nname: ok\ndescription: ' + '字'.repeat(1025) + '\n---\n').issues.some((item) => item.includes('1024')))
  const huge = '---\nname: ok\ndescription: x\n---\n\n' + 'a'.repeat(SKILL_MD_MAX_BYTES)
  assert.ok(validateSkillDraft(huge).issues.some((item) => item.includes('512 KiB')))
  assert.deepEqual(validateSkillDraft(DOC).issues, [])
})
