/**
 * 提示词模板编辑器（参考 skill 仓库的编辑页：两栏布局 + 主档元数据 + 引导/原文编辑 + 状态/来源侧栏）。
 *
 * - 抽屉内编辑的是 SKILL.md 完整原文（唯一内容真源）与 bridge 私有的 user_template。
 * - 元数据表单最小改写 frontmatter 的 name/description；其余 YAML、正文原样保留。
 * - 草稿可编辑；已发布内容冻结，只能另存为新版本；发布与设为生效是两步显式操作。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert, Button, Card, Col, Descriptions, Drawer, Empty, Input, Modal, Popconfirm, Radio, Row, Space, Tag, Tooltip, Typography, message,
} from 'antd'
import {
  CloudUploadOutlined, DeleteOutlined, PlusOutlined, SaveOutlined,
} from '@ant-design/icons'
import { api } from '../api'
import { formatLocalTime } from '../format'
import {
  SKILL_DESCRIPTION_MAX_CODE_POINTS, SKILL_MD_MAX_BYTES, addSkillSection, codePoints,
  defaultSkillDocument, parseSkillFrontmatter, parseSkillSections, removeSkillSection,
  setSkillIntro, suggestNextVersion, updateFrontmatterField, updateSkillSection, utf8Bytes,
  validateSkillDraft, validateVersion,
} from './skillEditorModel'

const { Text } = Typography

const SECTION_PRESETS = ['适用场景', '输入与前提', '执行步骤', '约束', '输出要求', '示例']
const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace'

/** 提示词三态：生效中（active_prompt_version 指针）→ 已发布 → 草稿。 */
export function promptStatusOf(prompt, activeVersion) {
  if (!prompt) return 'draft'
  if (String(prompt.version) === String(activeVersion ?? '')) return 'active'
  return prompt.published ? 'published' : 'draft'
}

export function PromptStatusTag({ prompt, activeVersion }) {
  const status = promptStatusOf(prompt, activeVersion)
  if (status === 'active') return <Tag color="green">生效中</Tag>
  if (status === 'published') return <Tag color="blue">已发布</Tag>
  return <Tag>草稿</Tag>
}

/** 列表/抽屉中的来源徽标（来源字段为空 = 本地创建）。 */
export function PromptSourceTag({ prompt }) {
  if (!prompt || prompt.source_kind !== 'skill-repository') {
    return <Text type="secondary">本地</Text>
  }
  return (
    <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>
      {'技能仓库 v' + String(prompt.source_version ?? '')}
      {prompt.source_modified ? ' · 已本地修改' : ''}
    </Tag>
  )
}

function SectionTitleInput({ title, disabled, onCommit }) {
  const [value, setValue] = useState(title)
  useEffect(() => { setValue(title) }, [title])
  const commit = () => {
    const next = value.trim()
    if (next === '') { setValue(title); return }
    if (next === title) { setValue(title); return }
    onCommit(next)
  }
  return (
    <Input
      aria-label="章节标题"
      value={value}
      disabled={disabled}
      maxLength={80}
      style={{ fontFamily: MONO_FONT, fontWeight: 600 }}
      onChange={(event) => setValue(event.target.value)}
      onBlur={commit}
      onPressEnter={commit}
    />
  )
}

function GuidedEditor({ skillMd, model, readonly, addTitle, setAddTitle, onAddTitle, onChange }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div>
        <Text strong>导语（frontmatter 之后的正文开头，如一级标题）</Text>
        <Input.TextArea
          style={{ marginTop: 6, fontFamily: MONO_FONT, fontSize: 13 }}
          autoSize={{ minRows: 3, maxRows: 10 }}
          value={model.intro}
          disabled={readonly}
          spellCheck={false}
          onChange={(event) => onChange(setSkillIntro(skillMd, event.target.value))}
          placeholder={'# 标题\n\n简介或使用说明…'}
        />
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 6, alignItems: 'center' }}>
        <Text strong>正文章节（{model.sections.length}）</Text>
        <Text type="secondary" style={{ fontSize: 12 }}>
          完整 SKILL.md 原文是唯一内容真源；引导编辑只改写对应章节，代码块里的 ## 不当作章节。
        </Text>
      </div>
      {model.sections.length === 0 && (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有 ## 章节，可在下方添加，或切换到原文编辑" />
      )}
      {model.sections.map((section, index) => (
        <div
          key={index}
          style={{
            border: '1px solid rgba(0,0,0,0.08)', borderRadius: 8, padding: 12, background: '#fafafa',
          }}
        >
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
            <span style={{ color: 'rgba(0,0,0,0.45)', fontFamily: MONO_FONT }}>##</span>
            <SectionTitleInput
              title={section.title}
              disabled={readonly}
              onCommit={(next) => onChange(updateSkillSection(skillMd, index, { title: next }))}
            />
            {!readonly && (
              <Popconfirm
                title={'删除章节「' + section.title + '」？'}
                okText="删除"
                okButtonProps={{ danger: true }}
                cancelText="取消"
                onConfirm={() => onChange(removeSkillSection(skillMd, index))}
              >
                <Button danger type="text" size="small" icon={<DeleteOutlined />} aria-label="删除章节" />
              </Popconfirm>
            )}
          </div>
          <Input.TextArea
            aria-label={'章节正文：' + section.title}
            style={{ fontFamily: MONO_FONT, fontSize: 13 }}
            autoSize={{ minRows: 4, maxRows: 18 }}
            value={section.content}
            disabled={readonly}
            spellCheck={false}
            onChange={(event) => onChange(updateSkillSection(skillMd, index, { content: event.target.value }))}
            placeholder="本章节正文（Markdown）"
          />
        </div>
      ))}
      {!readonly && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <Space.Compact style={{ width: '100%', maxWidth: 460 }}>
            <Input
              value={addTitle}
              onChange={(event) => setAddTitle(event.target.value)}
              placeholder="新章节标题，如：执行步骤"
              onPressEnter={onAddTitle}
              maxLength={60}
            />
            <Button icon={<PlusOutlined />} onClick={onAddTitle} disabled={String(addTitle).trim() === ''}>
              添加章节
            </Button>
          </Space.Compact>
          <Space wrap size={[6, 6]}>
            <Text type="secondary" style={{ fontSize: 12 }}>常用章节：</Text>
            {SECTION_PRESETS.map((title) => {
              const exists = model.sections.some((item) => item.title === title)
              return (
                <Button
                  key={title}
                  size="small"
                  disabled={exists}
                  onClick={() => onChange(addSkillSection(skillMd, title))}
                >
                  {title}
                </Button>
              )
            })}
          </Space>
        </div>
      )}
    </div>
  )
}

export default function PromptStudio({ open, prompt, capability, prompts = [], activeVersion = '', onClose, onChanged }) {
  const [messageApi, holder] = message.useMessage()
  const [savedPrompt, setSavedPrompt] = useState(prompt ?? null)
  const [newDraft, setNewDraft] = useState(prompt === null)
  const [version, setVersion] = useState('')
  const [skillMd, setSkillMd] = useState('')
  const [userTemplate, setUserTemplate] = useState('')
  const [baseline, setBaseline] = useState({ skillMd: '', userTemplate: '', version: '' })
  const [editingMode, setEditingMode] = useState('guided')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [addTitle, setAddTitle] = useState('')
  const [saveAsNewOpen, setSaveAsNewOpen] = useState(false)
  const [newVersion, setNewVersion] = useState('')
  const [newVersionError, setNewVersionError] = useState('')
  const sessionKeyRef = useRef('')

  const sessionKey = open ? (prompt === null ? 'new' : 'v-' + String(prompt.id) + '-' + String(prompt.version)) : ''
  const active = activeVersion === undefined || activeVersion === null ? '' : String(activeVersion)
  const status = promptStatusOf(savedPrompt, active)
  const readonly = savedPrompt !== null && savedPrompt.published === true
  const dirty = skillMd !== baseline.skillMd
    || userTemplate !== baseline.userTemplate
    || (newDraft && version !== baseline.version)

  useEffect(() => {
    if (!open) { sessionKeyRef.current = ''; return }
    if (sessionKeyRef.current === sessionKey) return
    sessionKeyRef.current = sessionKey
    setError('')
    setAddTitle('')
    setEditingMode('guided')
    setNewVersionError('')
    setSaveAsNewOpen(false)
    if (prompt === null) {
      const nextVersion = suggestNextVersion(prompts.map((item) => item.version)) || '1.0.0'
      const inherited = (prompts.find((item) => item.version === active) ?? prompts[0])?.user_template ?? ''
      const initialMd = defaultSkillDocument(capability)
      setSavedPrompt(null)
      setNewDraft(true)
      setVersion(nextVersion)
      setSkillMd(initialMd)
      setUserTemplate(inherited)
      setBaseline({ skillMd: initialMd, userTemplate: inherited, version: nextVersion })
    } else {
      const md = String(prompt.skill_md ?? '')
      const template = String(prompt.user_template ?? '')
      setSavedPrompt(prompt)
      setNewDraft(false)
      setVersion(String(prompt.version ?? ''))
      setSkillMd(md)
      setUserTemplate(template)
      setBaseline({ skillMd: md, userTemplate: template, version: String(prompt.version ?? '') })
    }
  }, [open, sessionKey])

  const frontmatter = useMemo(() => parseSkillFrontmatter(skillMd), [skillMd])
  const validation = useMemo(() => validateSkillDraft(skillMd), [skillMd])
  const sectionModel = useMemo(() => parseSkillSections(skillMd), [skillMd])
  const bytes = validation.bytes
  const metaEditable = !readonly && frontmatter.present
  const nameEditable = metaEditable && frontmatter.nameFormat !== 'block'
  const descriptionEditable = metaEditable && frontmatter.descriptionFormat !== 'block'

  const refreshParent = async () => {
    try { await onChanged?.() } catch { /* 父级刷新失败不阻断已完成的写操作 */ }
  }

  const requestClose = () => {
    if (dirty && !window.confirm('有未保存的修改，确定关闭提示词模板编辑器？')) return
    onClose?.()
  }

  const addSection = (rawTitle) => {
    const title = String(rawTitle ?? '').trim()
    if (title === '') return
    if (sectionModel.sections.some((item) => item.title === title)) {
      messageApi.warning('章节「' + title + '」已存在')
      return
    }
    setSkillMd((current) => addSkillSection(current, title))
    setAddTitle('')
  }

  const handleSave = async () => {
    setError('')
    const trimmed = skillMd.trim()
    if (trimmed === '') { setError('SKILL.md 不能为空'); return }
    if (bytes > SKILL_MD_MAX_BYTES) { setError('SKILL.md 超过 512 KiB，服务端会拒绝保存'); return }
    if (newDraft) {
      const nextVersion = String(version).trim()
      if (!validateVersion(nextVersion)) {
        setError('版本号必须是三段式（0–999），如 1.0.0')
        return
      }
      if (prompts.some((item) => item.version === nextVersion)) {
        setError('本地版本号 ' + nextVersion + ' 已存在，请换一个版本号')
        return
      }
      setBusy('save')
      try {
        const payload = await api('/capabilities/prompt', {
          action: 'save', capabilityId: capability.id, version: nextVersion, skillMd, userTemplate,
        })
        const row = payload?.prompt
        if (row) {
          setSavedPrompt(row)
          setNewDraft(false)
          setVersion(row.version)
          setSkillMd(String(row.skill_md ?? skillMd))
          setUserTemplate(String(row.user_template ?? userTemplate))
          setBaseline({
            skillMd: String(row.skill_md ?? skillMd),
            userTemplate: String(row.user_template ?? userTemplate),
            version: String(row.version),
          })
        }
        messageApi.success('已创建草稿 v' + nextVersion + '，发布并设为生效后才参与运行时')
        await refreshParent()
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        setBusy('')
      }
      return
    }
    if (savedPrompt === null || savedPrompt.published) return
    if (!dirty) return
    setBusy('save')
    try {
      const payload = await api('/capabilities/prompt', {
        action: 'update', capabilityId: capability.id, version: savedPrompt.version, skillMd, userTemplate,
      })
      const row = payload?.prompt
      if (row) {
        setSavedPrompt(row)
        setSkillMd(String(row.skill_md ?? skillMd))
        setUserTemplate(String(row.user_template ?? userTemplate))
        setBaseline({
          skillMd: String(row.skill_md ?? skillMd),
          userTemplate: String(row.user_template ?? userTemplate),
          version: String(row.version),
        })
      }
      messageApi.success('已保存草稿 v' + savedPrompt.version)
      await refreshParent()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy('')
    }
  }

  const handlePublish = async () => {
    if (savedPrompt === null || savedPrompt.published || dirty) return
    setError('')
    setBusy('publish')
    try {
      const payload = await api('/capabilities/prompt', {
        action: 'publish', capabilityId: capability.id, version: savedPrompt.version,
      })
      if (payload?.prompt) setSavedPrompt(payload.prompt)
      messageApi.success('提示词模板 v' + savedPrompt.version + ' 已发布，可在侧栏选择「设为生效」')
      await refreshParent()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy('')
    }
  }

  const handleActivate = async () => {
    if (savedPrompt === null || !savedPrompt.published || status === 'active') return
    setError('')
    setBusy('activate')
    try {
      const payload = await api('/capabilities/prompt', {
        action: 'activate', capabilityId: capability.id, version: savedPrompt.version,
      })
      if (payload?.prompt) setSavedPrompt(payload.prompt)
      messageApi.success('提示词模板 v' + savedPrompt.version + ' 已设为生效')
      await refreshParent()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy('')
    }
  }

  const openSaveAsNew = () => {
    setNewVersionError('')
    setNewVersion(suggestNextVersion(prompts.map((item) => item.version)) || '1.0.0')
    setSaveAsNewOpen(true)
  }

  const confirmSaveAsNew = async () => {
    const nextVersion = String(newVersion).trim()
    if (!validateVersion(nextVersion)) {
      setNewVersionError('版本号必须是三段式（0–999），如 2.9.0')
      return
    }
    if (prompts.some((item) => item.version === nextVersion)) {
      setNewVersionError('本地版本号 ' + nextVersion + ' 已存在，请换一个版本号')
      return
    }
    setNewVersionError('')
    setBusy('saveAsNew')
    try {
      const payload = await api('/capabilities/prompt', {
        action: 'save', capabilityId: capability.id, version: nextVersion, skillMd, userTemplate,
      })
      const row = payload?.prompt
      if (row) {
        setSavedPrompt(row)
        setNewDraft(false)
        setVersion(row.version)
        setBaseline({
          skillMd: String(row.skill_md ?? skillMd),
          userTemplate: String(row.user_template ?? userTemplate),
          version: String(row.version),
        })
      }
      setSaveAsNewOpen(false)
      messageApi.success('已另存为草稿 v' + nextVersion + '，发布后可设为生效')
      await refreshParent()
    } catch (cause) {
      setNewVersionError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy('')
    }
  }

  const drawerTitle = (
    <Space wrap size={[8, 4]}>
      <span>{savedPrompt ? '提示词模板 v' + savedPrompt.version : '新建提示词模板'}</span>
      <PromptStatusTag prompt={savedPrompt} activeVersion={active} />
      {savedPrompt !== null && <PromptSourceTag prompt={savedPrompt} />}
      {dirty && <Tag color="orange">有未保存的修改</Tag>}
    </Space>
  )

  const statusAlert = newDraft
    ? { type: 'info', title: '保存后为草稿，不会自动发布或生效；发布并设为生效后才参与运行时。' }
    : (status === 'active'
      ? { type: 'success', title: '该模板已发布并正在生效，内容已冻结；需要调整请「另存为新版本」，再发布并设为生效。' }
      : (status === 'published'
        ? { type: 'warning', title: '该模板已发布，内容已冻结；可设为生效，或「另存为新版本」后再修改。' }
        : { type: 'info', title: '草稿模板可继续编辑；保存只更新草稿，不会自动发布或生效。' }))

  const sourceFields = savedPrompt
    ? [
        { key: 'source', label: '来源', children: savedPrompt.source_kind === 'skill-repository' ? <Tag color="geekblue">技能仓库</Tag> : '本地创建' },
        ...(savedPrompt.source_kind === 'skill-repository'
          ? [
              { key: 'name', label: '远程 Skill', children: <span className="biz-mono">{savedPrompt.source_name}</span> },
              { key: 'version', label: '远程发布版本', children: 'v' + String(savedPrompt.source_version ?? '') },
              {
                key: 'sha',
                label: 'sha512',
                children: (
                  <Tooltip title={savedPrompt.source_sha512}>
                    <Text code>{String(savedPrompt.source_sha512 ?? '').slice(0, 16) + '…'}</Text>
                  </Tooltip>
                ),
              },
              { key: 'remoteUpdated', label: '远程更新时间', children: savedPrompt.source_updated_at ? formatLocalTime(savedPrompt.source_updated_at) : '—' },
              { key: 'synced', label: '导入时间', children: savedPrompt.source_synced_at ? formatLocalTime(savedPrompt.source_synced_at) : '—' },
              {
                key: 'modified',
                label: '内容状态',
                children: savedPrompt.source_modified
                  ? <Tag color="orange">导入后已本地修改</Tag>
                  : <Tag color="green">与导入时一致</Tag>,
              },
            ]
          : []),
      ]
    : []

  return (
    <>
      {holder}
      <Drawer
        title={drawerTitle}
        open={open}
        onClose={requestClose}
        width="min(1240px, 96vw)"
        destroyOnHidden
        maskClosable={false}
        styles={{ body: { padding: 0, background: '#f5f6f8' }, header: { padding: '12px 20px' } }}
      >
        <div style={{ padding: 20 }}>
          <Alert
            type={statusAlert.type}
            showIcon
            style={{ marginBottom: 16 }}
            title={statusAlert.title}
          />
          <Row gutter={[16, 16]}>
            <Col xs={24} lg={16}>
              <Card size="small" title="版本与主档元数据" style={{ marginBottom: 16 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 14 }}>
                  <Text strong>版本号</Text>
                  {newDraft ? (
                    <Input
                      aria-label="版本号"
                      value={version}
                      onChange={(event) => { setVersion(event.target.value); setError('') }}
                      placeholder="如 1.0.0"
                      maxLength={11}
                      style={{ width: 160 }}
                      status={version !== '' && !validateVersion(version) ? 'error' : undefined}
                    />
                  ) : (
                    <Text code>{savedPrompt?.version ?? version}</Text>
                  )}
                  {newDraft && (
                    <Text type="secondary" style={{ fontSize: 12 }}>三段式（0–999），同能力内唯一；系统不比较大小、不自动递增。</Text>
                  )}
                </div>
                {!frontmatter.present && (
                  <Alert
                    type="warning"
                    showIcon
                    style={{ marginBottom: 12 }}
                    title="缺少 YAML frontmatter"
                    description="请在原文编辑中补全合法 frontmatter（至少 name 与 description）；元数据表单需在存在 frontmatter 时才可改写。"
                  />
                )}
                {frontmatter.present && (!nameEditable || !descriptionEditable) && !readonly && (
                  <Alert
                    type="info"
                    showIcon
                    style={{ marginBottom: 12 }}
                    title="部分元数据使用块状/复杂 YAML"
                    description="块状字段不在表单里代写，请在原文编辑中修改；其余字段仍可用表单编辑。"
                  />
                )}
                <div style={{ marginBottom: 12 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <Text strong>name</Text>
                    <Text type="secondary" style={{ fontSize: 12 }}>frontmatter.name</Text>
                  </div>
                  <Input
                    style={{ marginTop: 6, maxWidth: 360 }}
                    value={frontmatter.name}
                    disabled={!nameEditable}
                    placeholder="如 form-mate"
                    maxLength={64}
                    onChange={(event) => setSkillMd((current) => updateFrontmatterField(current, 'name', event.target.value))}
                  />
                  <Text type="secondary" style={{ display: 'block', marginTop: 4, fontSize: 12 }}>
                    1–64 位小写字母、数字和连字符；修改会自动写回 SKILL.md 的 frontmatter.name。
                  </Text>
                </div>
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <Text strong>description</Text>
                    <Text
                      type={codePoints(frontmatter.description) > SKILL_DESCRIPTION_MAX_CODE_POINTS ? 'danger' : 'secondary'}
                      style={{ fontSize: 12 }}
                    >
                      {codePoints(frontmatter.description)} / {SKILL_DESCRIPTION_MAX_CODE_POINTS} 字符
                    </Text>
                  </div>
                  <Input.TextArea
                    style={{ marginTop: 6 }}
                    autoSize={{ minRows: 2, maxRows: 6 }}
                    value={frontmatter.description}
                    disabled={!descriptionEditable}
                    placeholder="简述这个 Skill 做什么、适用于什么场景"
                    onChange={(event) => setSkillMd((current) => updateFrontmatterField(current, 'description', event.target.value))}
                  />
                </div>
              </Card>

              <Card
                size="small"
                title="SKILL.md 内容"
                style={{ marginBottom: 16 }}
                extra={(
                  <Radio.Group
                    aria-label="编辑模式"
                    value={editingMode}
                    optionType="button"
                    buttonStyle="solid"
                    onChange={(event) => setEditingMode(event.target.value)}
                  >
                    <Radio.Button value="guided">引导编辑</Radio.Button>
                    <Radio.Button value="raw">原文编辑</Radio.Button>
                  </Radio.Group>
                )}
              >
                <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8, alignItems: 'center', marginBottom: 10 }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    完整 SKILL.md 原文是唯一内容真源；frontmatter 之后的正文作为系统指令，正文中的 {'{{变量}}'} 保持字面量、不参与渲染。
                  </Text>
                  <Text
                    type={bytes > SKILL_MD_MAX_BYTES ? 'danger' : 'secondary'}
                    className="biz-mono"
                    style={{ fontSize: 12 }}
                  >
                    {bytes.toLocaleString('en-US')} / {SKILL_MD_MAX_BYTES.toLocaleString('en-US')} 字节（UTF-8）
                  </Text>
                </div>
                {validation.issues.length > 0 && (
                  <Alert
                    type="warning"
                    showIcon
                    style={{ marginBottom: 12 }}
                    title="前端静态检查提示（最终以服务端校验为准）"
                    description={(
                      <ul style={{ margin: 0, paddingInlineStart: 18 }}>
                        {validation.issues.map((issue) => <li key={issue}>{issue}</li>)}
                      </ul>
                    )}
                  />
                )}
                {editingMode === 'guided' ? (
                  <GuidedEditor
                    skillMd={skillMd}
                    model={sectionModel}
                    readonly={readonly}
                    addTitle={addTitle}
                    setAddTitle={setAddTitle}
                    onAddTitle={() => addSection(addTitle)}
                    onChange={setSkillMd}
                  />
                ) : (
                  <Input.TextArea
                    aria-label="SKILL.md 原文"
                    value={skillMd}
                    disabled={readonly}
                    spellCheck={false}
                    autoSize={{ minRows: 22, maxRows: 46 }}
                    style={{ fontFamily: MONO_FONT, fontSize: 13, lineHeight: 1.55 }}
                    onChange={(event) => setSkillMd(event.target.value)}
                    placeholder={'---\nname: my-skill\ndescription: 这个 Skill 做什么\n---\n\n# 标题\n\n在这里编写指令正文'}
                  />
                )}
              </Card>

              <Card size="small" title="用户模板（bridge 私有运行期模板）" style={{ marginBottom: 16 }}>
                <Text type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
                  运行时只渲染这里的 {'{{变量}}'}（如 {'{{bizId}}'} / {'{{payload}}'}），单次替换、缺失为空串；不参与 SKILL.md 正文。留空表示不注入渲染后的用户模板。
                </Text>
                <Input.TextArea
                  aria-label="用户模板"
                  rows={6}
                  value={userTemplate}
                  disabled={readonly}
                  spellCheck={false}
                  style={{ fontFamily: MONO_FONT, fontSize: 13 }}
                  onChange={(event) => setUserTemplate(event.target.value)}
                  placeholder={'如：业务标识：{{bizId}}\n当前字段快照（JSON）：{{payload}}'}
                />
              </Card>
            </Col>

            <Col xs={24} lg={8}>
              <Card size="small" title="状态与操作" style={{ marginBottom: 16 }}>
                {error !== '' && (
                  <Alert
                    type="error"
                    showIcon
                    style={{ marginBottom: 12 }}
                    title="操作失败"
                    description={error}
                  />
                )}
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                  {!readonly && (
                    <Button
                      block
                      type={newDraft ? 'primary' : 'default'}
                      icon={<SaveOutlined />}
                      loading={busy === 'save'}
                      disabled={busy !== '' || (!newDraft && !dirty)}
                      onClick={() => void handleSave()}
                    >
                      {newDraft ? '保存为草稿' : '保存草稿'}
                    </Button>
                  )}
                  {savedPrompt !== null && !savedPrompt.published && (
                    <Button
                      block
                      type="primary"
                      icon={<CloudUploadOutlined />}
                      loading={busy === 'publish'}
                      disabled={busy !== '' || dirty}
                      onClick={() => void handlePublish()}
                    >
                      发布
                    </Button>
                  )}
                  {savedPrompt !== null && savedPrompt.published && status !== 'active' && (
                    <Button
                      block
                      type="primary"
                      loading={busy === 'activate'}
                      disabled={busy !== ''}
                      onClick={() => void handleActivate()}
                    >
                      设为生效
                    </Button>
                  )}
                  {readonly && (
                    <Button
                      block
                      type={status === 'active' ? 'default' : 'primary'}
                      loading={busy === 'saveAsNew'}
                      disabled={busy !== ''}
                      onClick={openSaveAsNew}
                    >
                      另存为新版本
                    </Button>
                  )}
                </Space>
                <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {newDraft && <Text type="secondary" style={{ fontSize: 12 }}>保存只创建内部草稿；发布后再手动设为生效。</Text>}
                  {savedPrompt !== null && !savedPrompt.published && dirty && (
                    <Text type="warning" style={{ fontSize: 12 }}>有未保存的修改：请先保存草稿，再发布。</Text>
                  )}
                  {savedPrompt !== null && !savedPrompt.published && !dirty && (
                    <Text type="secondary" style={{ fontSize: 12 }}>草稿保存后不会自动发布或生效。</Text>
                  )}
                  {savedPrompt !== null && savedPrompt.published && (
                    <Text type="secondary" style={{ fontSize: 12 }}>已发布内容冻结；需要修改请先「另存为新版本」。</Text>
                  )}
                </div>
              </Card>

              <Card size="small" title="来源" style={{ marginBottom: 16 }}>
                {savedPrompt === null ? (
                  <Text type="secondary">尚未保存（保存后若来自技能仓库会记录来源）。</Text>
                ) : (
                  <Descriptions size="small" column={1} items={sourceFields} />
                )}
                {savedPrompt !== null && savedPrompt.source_kind === 'skill-repository' && (
                  <Text type="secondary" style={{ display: 'block', marginTop: 8, fontSize: 12 }}>
                    来源字段记录导入时的远程发布快照；本地修改不会改变远程来源信息。
                  </Text>
                )}
              </Card>

              <Card size="small" title="模板信息">
                <Descriptions
                  size="small"
                  column={1}
                  items={[
                    {
                      key: 'version',
                      label: '版本号',
                      children: <span className="biz-mono">{savedPrompt?.version ?? (newDraft ? '未保存' : version)}</span>,
                    },
                    { key: 'creator', label: '创建人', children: savedPrompt?.created_by || '—' },
                    { key: 'created', label: '创建时间', children: savedPrompt?.created_at ? formatLocalTime(savedPrompt.created_at) : '—' },
                    { key: 'updated', label: '更新时间', children: savedPrompt?.updated_at ? formatLocalTime(savedPrompt.updated_at) : '—' },
                    { key: 'chars', label: 'SKILL.md 字符数', children: codePoints(skillMd).toLocaleString('en-US') },
                    {
                      key: 'bytes',
                      label: 'UTF-8 字节',
                      children: bytes.toLocaleString('en-US') + ' / ' + SKILL_MD_MAX_BYTES.toLocaleString('en-US'),
                    },
                  ]}
                />
              </Card>
            </Col>
          </Row>
        </div>
      </Drawer>

      <Modal
        title="另存为新版本"
        open={saveAsNewOpen}
        onCancel={() => setSaveAsNewOpen(false)}
        onOk={() => void confirmSaveAsNew()}
        okText="保存为新草稿"
        cancelText="取消"
        confirmLoading={busy === 'saveAsNew'}
        destroyOnHidden
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          title="另存后生成新的内部草稿，不会自动发布或生效；新草稿按本地版本记录，不复制远程来源。"
        />
        <Text strong>新版本号</Text>
        <Input
          aria-label="新版本号"
          value={newVersion}
          onChange={(event) => { setNewVersion(event.target.value); setNewVersionError('') }}
          placeholder="如 2.9.0"
          status={newVersionError !== '' ? 'error' : undefined}
          style={{ marginTop: 6 }}
        />
        {newVersionError !== '' && (
          <Text type="danger" style={{ display: 'block', marginTop: 6 }}>{newVersionError}</Text>
        )}
      </Modal>
    </>
  )
}
