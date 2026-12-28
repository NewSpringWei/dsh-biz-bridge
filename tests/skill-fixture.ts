/**
 * 测试夹具：按通用 Skill 协议生成 `SKILL.md`（YAML frontmatter + Markdown 正文）。
 * 默认正文沿用旧测试期望的系统提示文本，便于回归渲染顺序与注入位置。
 */
export function skillMd(name = 'chat', description = '测试 Skill', body = '## 硬约束\npolicy'): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`
}
