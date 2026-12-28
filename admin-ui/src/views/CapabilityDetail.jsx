import { useEffect, useRef, useState } from 'react'
import {
  Alert, Button, Descriptions, Empty, Form, Input, Modal, Popconfirm, Select, Space, Spin, Switch, Tabs, Tag, Typography, Upload, message,
} from 'antd'
import { InboxOutlined } from '@ant-design/icons'
import { api, downloadArtifact, uploadArtifact } from '../api'
import { formatLocalTime } from '../format'
import { Section } from '../section'
import { LocalTable } from '../table'

const { Text } = Typography

const VERSION_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/
const VERSION_RULE = { pattern: VERSION_RE, message: '版本号必须是三段式（0–999），如 1.0.0' }

const PROMPT_SKILL_ROWS = 18
const PROMPT_USER_ROWS = 6
const SKILL_MD_PLACEHOLDER = '---\nname: my-skill\ndescription: 这个 Skill 做什么\n---\n\n# 标题\n\n在这里编写指令正文（frontmatter 之后的正文会作为系统指令；正文中的 {{变量}} 保持字面量）。'

/** 上下文来源的默认表单值，与后端新建默认值保持一致。 */
const CONTEXT_SOURCE_DEFAULTS = {
  serverUrl: '',
  toolName: 'get_context',
  enabled: false,
  onFailure: 'block',
}

const CONTEXT_TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/

const CONTEXT_FAILURE_OPTIONS = [
  { value: 'block', label: '拦截（block）— 获取失败时阻断本次请求' },
  { value: 'skip', label: '跳过（skip）— 记录失败并继续执行' },
]

function formatBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 1024) return value + ' B'
  return (value / 1024).toFixed(1) + ' KB'
}

function MonoText({ value }) {
  if (value === null || value === undefined || value === '') return <Text type="secondary">—</Text>
  return <span className="biz-mono">{String(value)}</span>
}

function PromptContent({ prompt }) {
  if (!prompt) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有提示词模板" />
  }
  const skillMd = String(prompt.skill_md ?? '').trim()
  const userTemplate = String(prompt.user_template ?? '').trim()
  if (skillMd === '' && userTemplate === '') {
    return <Text type="secondary">（空模板，点击「编辑模板」补全内容）</Text>
  }
  const preStyle = {
    margin: '6px 0 0',
    padding: '10px 12px',
    background: 'rgba(0,0,0,0.03)',
    borderRadius: 6,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    fontFamily: 'inherit',
    fontSize: 13,
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {skillMd !== '' && (
        <div>
          <Text strong>SKILL.md（frontmatter + 正文）</Text>
          <pre style={preStyle}>{skillMd}</pre>
        </div>
      )}
      {userTemplate !== '' && (
        <div>
          <Text strong>{'用户模板（运行期 {{变量}} 渲染）'}</Text>
          <pre style={preStyle}>{userTemplate}</pre>
        </div>
      )}
    </div>
  )
}

export default function CapabilityDetail({ capability, onChanged, onDeleted }) {
  const [messageApi, holder] = message.useMessage()
  const [detail, setDetail] = useState(null)
  const [clients, setClients] = useState([])
  const [file, setFile] = useState(null)
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState('prompts')
  const [promptOpen, setPromptOpen] = useState(false)
  /** create：新建草稿；edit：编辑草稿；view：只读查看已发布模板。 */
  const [promptMode, setPromptMode] = useState('create')
  const [promptTarget, setPromptTarget] = useState(null)
  const [newVersionOpen, setNewVersionOpen] = useState(false)
  const [pendingPromptValues, setPendingPromptValues] = useState(null)
  const [contextOpen, setContextOpen] = useState(false)
  const [contextGrant, setContextGrant] = useState(null)
  const [contextSource, setContextSource] = useState(null)
  const [contextLoading, setContextLoading] = useState(false)
  const [contextLoadError, setContextLoadError] = useState(null)
  /** null | 'save' | 'clear'：上下文来源弹窗内正在进行的写操作。 */
  const [contextAction, setContextAction] = useState(null)
  const contextLoadSeq = useRef(0)

  const [artifactForm] = Form.useForm()
  const [grantForm] = Form.useForm()
  const [promptForm] = Form.useForm()
  const [newVersionForm] = Form.useForm()
  const [contextForm] = Form.useForm()

  const row = detail?.capability ?? capability
  const artifacts = Array.isArray(detail?.artifacts) ? detail.artifacts : []
  const prompts = Array.isArray(detail?.prompts) ? detail.prompts : []
  const grants = Array.isArray(detail?.grants) ? detail.grants : []
  const activePrompt = detail?.activePrompt ?? prompts.find((item) => item.version === row?.active_prompt_version) ?? null
  const activeArtifact = detail?.activeArtifact ?? artifacts.find((item) => item.version === row?.active_artifact_version) ?? null
  const readonlyPrompt = promptMode === 'view'
  const editingDraft = promptMode === 'edit' ? promptTarget : null

  useEffect(() => {
    let cancelled = false
    const run = async () => {
      try {
        const payload = await api('/capabilities', { action: 'get', id: capability.id })
        if (!cancelled && payload?.capability) setDetail(payload)
      } catch (cause) {
        if (!cancelled) messageApi.error(cause instanceof Error ? cause.message : String(cause))
      }
    }
    void run()
    return () => { cancelled = true }
  }, [capability.id])

  useEffect(() => {
    let cancelled = false
    const run = async () => {
      try {
        const payload = await api('/clients', { action: 'list' })
        if (!cancelled) setClients(Array.isArray(payload?.items) ? payload.items : [])
      } catch {
        if (!cancelled) setClients([])
      }
    }
    void run()
    return () => { cancelled = true }
  }, [])

  const reload = async () => {
    const payload = await api('/capabilities', { action: 'get', id: capability.id })
    if (payload?.capability) setDetail(payload)
  }

  const showError = (cause) => {
    messageApi.error(cause instanceof Error ? cause.message : String(cause))
  }

  /** 提示词三态：生效中（active_prompt_version 指针）→ 已发布 → 草稿。 */
  const promptStatus = (item) => {
    if (!item) return 'draft'
    if (item.version === activePrompt?.version) return 'active'
    return item.published ? 'published' : 'draft'
  }

  const promptStatusTag = (item) => {
    const status = promptStatus(item)
    if (status === 'active') return <Tag color="green">生效中</Tag>
    if (status === 'published') return <Tag color="blue">已发布</Tag>
    return <Tag>草稿</Tag>
  }

  const doUpload = async () => {
    const values = await artifactForm.validateFields().catch(() => null)
    if (values === null) return
    if (file === null) {
      messageApi.warning('先选择要上传的 .js 文件')
      return
    }
    setBusy(true)
    try {
      const payload = await uploadArtifact({
        slug: row.slug,
        version: values.version.trim(),
        file,
        description: values.description ?? '',
      })
      messageApi.success('已上传制品 ' + String(payload?.artifact?.version ?? '') + '，请在列表里选择生效')
      setFile(null)
      artifactForm.resetFields()
      await reload()
      onChanged?.()
    } catch (cause) {
      showError(cause)
    } finally {
      setBusy(false)
    }
  }

  const activateArtifact = async (record) => {
    setBusy(true)
    try {
      await api('/capabilities/artifact/publish', {
        action: 'activate',
        capabilityId: row.id,
        version: record.version,
      })
      messageApi.success('SDK 制品 ' + record.version + ' 已生效')
      await reload()
      onChanged?.()
    } catch (cause) {
      showError(cause)
    } finally {
      setBusy(false)
    }
  }

  const handleDownload = (record) => {
    void downloadArtifact(record.id, row.slug + '-' + record.version + '.js').catch(showError)
  }

  const openCreatePrompt = () => {
    promptForm.resetFields()
    setPromptTarget(null)
    setPromptMode('create')
    setPromptOpen(true)
  }

  const fillPromptForm = (target) => {
    promptForm.setFieldsValue({
      skillMd: target.skill_md ?? '',
      userTemplate: target.user_template ?? '',
    })
  }

  const openEditPrompt = (target) => {
    fillPromptForm(target)
    setPromptTarget(target)
    setPromptMode('edit')
    setPromptOpen(true)
  }

  const openViewPrompt = (target) => {
    fillPromptForm(target)
    setPromptTarget(target)
    setPromptMode('view')
    setPromptOpen(true)
  }

  const closePrompt = () => {
    setPromptOpen(false)
    setPromptTarget(null)
    setPromptMode('create')
  }

  const readPromptForm = async () => {
    const values = await promptForm.validateFields().catch(() => null)
    if (values === null) return null
    if (String(values.skillMd ?? '').trim() === '') {
      messageApi.warning('请填写 SKILL.md 内容（至少包含 frontmatter）')
      return null
    }
    return {
      skillMd: values.skillMd ?? '',
      userTemplate: values.userTemplate ?? '',
    }
  }

  const savePrompt = async () => {
    const values = await readPromptForm()
    if (values === null) return
    setBusy(true)
    try {
      if (promptMode === 'create') {
        const version = String(promptForm.getFieldValue('version') ?? '').trim()
        await api('/capabilities/prompt', {
          action: 'save',
          capabilityId: row.id,
          version,
          ...values,
        })
        messageApi.success('已创建草稿 v' + version + '，发布后可设为生效')
      } else if (editingDraft !== null) {
        await api('/capabilities/prompt', {
          action: 'update',
          capabilityId: row.id,
          version: editingDraft.version,
          ...values,
        })
        messageApi.success('已保存草稿 v' + editingDraft.version)
      }
      closePrompt()
      await reload()
      onChanged?.()
    } catch (cause) {
      showError(cause)
    } finally {
      setBusy(false)
    }
  }

  const openSaveAsNew = async () => {
    const values = await readPromptForm()
    if (values === null) return
    setPendingPromptValues(values)
    newVersionForm.resetFields()
    setNewVersionOpen(true)
  }

  const savePromptAsNew = async () => {
    const values = await newVersionForm.validateFields().catch(() => null)
    if (values === null || pendingPromptValues === null) return
    setBusy(true)
    try {
      const payload = await api('/capabilities/prompt', {
        action: 'save',
        capabilityId: row.id,
        version: values.version.trim(),
        ...pendingPromptValues,
      })
      messageApi.success('已存为草稿 v' + String(payload?.prompt?.version ?? values.version.trim()) + '，发布后可设为生效')
      setNewVersionOpen(false)
      closePrompt()
      setPendingPromptValues(null)
      await reload()
      onChanged?.()
    } catch (cause) {
      showError(cause)
    } finally {
      setBusy(false)
    }
  }

  const publishPrompt = async (record) => {
    setBusy(true)
    try {
      await api('/capabilities/prompt', { action: 'publish', capabilityId: row.id, version: record.version })
      messageApi.success('提示词模板 v' + record.version + ' 已发布，可在列表中选择「设为生效」')
      await reload()
      onChanged?.()
    } catch (cause) {
      showError(cause)
    } finally {
      setBusy(false)
    }
  }

  const activatePrompt = async (record) => {
    setBusy(true)
    try {
      await api('/capabilities/prompt', { action: 'activate', capabilityId: row.id, version: record.version })
      messageApi.success('提示词模板 v' + record.version + ' 已设为生效')
      await reload()
      onChanged?.()
    } catch (cause) {
      showError(cause)
    } finally {
      setBusy(false)
    }
  }

  const doGrant = async () => {
    const values = await grantForm.validateFields().catch(() => null)
    if (values === null) return
    setBusy(true)
    try {
      await api('/capabilities/grants', {
        action: 'grant',
        capabilityId: row.id,
        clientId: values.clientId,
        confirmUrl: values.confirmUrl ?? '',
        note: values.note ?? '',
      })
      messageApi.success('已分配给 ' + values.clientId)
      grantForm.resetFields()
      await reload()
      onChanged?.()
    } catch (cause) {
      showError(cause)
    } finally {
      setBusy(false)
    }
  }

  const doRevoke = async (record) => {
    setBusy(true)
    try {
      await api('/capabilities/grants', { action: 'revoke', capabilityId: row.id, clientId: record.client_id })
      messageApi.success('已撤销对 ' + record.client_id + ' 的分配')
      await reload()
      onChanged?.()
    } catch (cause) {
      showError(cause)
    } finally {
      setBusy(false)
    }
  }

  const applyContextForm = (source) => {
    contextForm.setFieldsValue(source === null
      ? CONTEXT_SOURCE_DEFAULTS
      : {
          serverUrl: source.server_url ?? '',
          toolName: source.tool_name ?? CONTEXT_SOURCE_DEFAULTS.toolName,
          enabled: source.enabled === true,
          onFailure: source.on_failure === 'skip' ? 'skip' : 'block',
        })
  }

  const openContextSource = async (record) => {
    const seq = contextLoadSeq.current + 1
    contextLoadSeq.current = seq
    setContextGrant(record)
    setContextSource(null)
    setContextLoadError(null)
    setContextAction(null)
    applyContextForm(null)
    setContextLoading(true)
    setContextOpen(true)
    try {
      const payload = await api('/capabilities/context-source', {
        action: 'get',
        capabilityId: row.id,
        clientId: record.client_id,
      })
      if (seq !== contextLoadSeq.current) return
      const source = payload?.source ?? null
      setContextSource(source)
      applyContextForm(source)
    } catch (cause) {
      if (seq !== contextLoadSeq.current) return
      setContextLoadError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (seq === contextLoadSeq.current) setContextLoading(false)
    }
  }

  const closeContextSource = () => {
    if (contextAction !== null) return
    contextLoadSeq.current += 1
    setContextOpen(false)
    setContextGrant(null)
    setContextSource(null)
    setContextLoading(false)
    setContextLoadError(null)
    setContextAction(null)
  }

  const saveContextSource = async () => {
    if (contextGrant === null || contextGrant.status !== 'active') return
    const values = await contextForm.validateFields().catch(() => null)
    if (values === null) return
    setContextAction('save')
    try {
      const payload = await api('/capabilities/context-source', {
        action: 'set',
        capabilityId: row.id,
        clientId: contextGrant.client_id,
        serverUrl: values.serverUrl,
        toolName: values.toolName,
        enabled: values.enabled === true,
        onFailure: values.onFailure,
      })
      const source = payload?.source ?? null
      setContextSource(source)
      applyContextForm(source)
      messageApi.success('上下文来源已保存')
    } catch (cause) {
      showError(cause)
    } finally {
      setContextAction(null)
    }
  }

  const clearContextSource = async () => {
    if (contextGrant === null) return
    setContextAction('clear')
    try {
      const payload = await api('/capabilities/context-source', {
        action: 'clear',
        capabilityId: row.id,
        clientId: contextGrant.client_id,
      })
      setContextSource(null)
      applyContextForm(null)
      messageApi.success(payload?.cleared === true ? '上下文来源已清除' : '该客户端尚未配置上下文来源')
    } catch (cause) {
      showError(cause)
    } finally {
      setContextAction(null)
    }
  }

  const removeCapability = async () => {
    setBusy(true)
    try {
      await api('/capabilities', { action: 'delete', id: row.id })
      messageApi.success('能力已删除')
      onDeleted?.()
    } catch (cause) {
      showError(cause)
    } finally {
      setBusy(false)
    }
  }

  if (row === null || row === undefined) return null

  const promptColumns = [
    {
      title: '版本号',
      dataIndex: 'version',
      width: 180,
      render: (value, record) => (
        <Space size={6}>
          <span className="biz-mono">{value}</span>
          {promptStatusTag(record)}
        </Space>
      ),
    },
    {
      title: 'Skill',
      dataIndex: 'skill_name',
      render: (value, record) => {
        const name = String(value ?? '').trim()
        const description = String(record.skill_description ?? '').trim()
        if (name === '' && description === '') return <Text type="secondary">—</Text>
        return (
          <Space size={6}>
            {name !== '' && <span className="biz-mono">{name}</span>}
            {description !== '' && (
              <Text type="secondary" ellipsis style={{ maxWidth: 360 }} title={description}>{description}</Text>
            )}
          </Space>
        )
      },
    },
    { title: '操作者', dataIndex: 'created_by', width: 110, render: (value) => value || <Text type="secondary">—</Text> },
    {
      title: '更新时间',
      dataIndex: 'updated_at',
      width: 170,
      render: (value) => <span className="biz-mono">{formatLocalTime(value)}</span>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 200,
      render: (_, record) => {
        const status = promptStatus(record)
        if (status === 'draft') {
          return (
            <Space size={2}>
              <Button type="link" size="small" onClick={() => openEditPrompt(record)}>编辑</Button>
              <Button type="link" size="small" onClick={() => void publishPrompt(record)}>发布</Button>
            </Space>
          )
        }
        return (
          <Space size={2}>
            <Button type="link" size="small" onClick={() => openViewPrompt(record)}>查看</Button>
            {status === 'published' && (
              <Button type="link" size="small" onClick={() => void activatePrompt(record)}>设为生效</Button>
            )}
          </Space>
        )
      },
    },
  ]

  const artifactColumns = [
    {
      title: '版本号',
      dataIndex: 'version',
      width: 130,
      render: (value) => (
        <Space size={6}>
          <span className="biz-mono">{value}</span>
          {activeArtifact?.version === value && <Tag color="green">生效</Tag>}
        </Space>
      ),
    },
    { title: '描述', dataIndex: 'description', render: (value) => value || <Text type="secondary">—</Text> },
    { title: '大小', dataIndex: 'size', width: 90, render: (value) => <MonoText value={formatBytes(value)} /> },
    {
      title: 'SHA-256',
      dataIndex: 'sha256',
      width: 140,
      render: (value) => <Text code>{String(value ?? '').slice(0, 12) + '…'}</Text>,
    },
    {
      title: '上传时间',
      dataIndex: 'uploaded_at',
      width: 170,
      render: (value) => <span className="biz-mono">{formatLocalTime(value)}</span>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 150,
      render: (_, record) => (
        <Space size={2}>
          <Button
            type="link"
            size="small"
            disabled={activeArtifact?.version === record.version}
            onClick={() => void activateArtifact(record)}
          >
            设为生效
          </Button>
          <Button type="link" size="small" onClick={() => handleDownload(record)}>下载</Button>
        </Space>
      ),
    },
  ]

  const grantColumns = [
    { title: '客户端', dataIndex: 'client_id', render: (value) => <span className="biz-mono">{value}</span> },
    {
      title: '确认地址',
      dataIndex: 'confirm_url',
      render: (value) => (value ? <span className="biz-mono">{value}</span> : <Text type="secondary">—</Text>),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 90,
      render: (value) => (value === 'active' ? <Tag color="green">生效</Tag> : <Tag>已撤销</Tag>),
    },
    {
      title: '分配时间',
      dataIndex: 'granted_at',
      width: 170,
      render: (value) => <span className="biz-mono">{formatLocalTime(value)}</span>,
    },
    { title: '备注', dataIndex: 'note', render: (value) => value || <Text type="secondary">—</Text> },
    {
      title: '操作',
      key: 'actions',
      width: 190,
      render: (_, record) => (
        <Space size={2}>
          <Button type="link" size="small" onClick={() => void openContextSource(record)}>上下文来源</Button>
          {record.status === 'active' ? (
            <Popconfirm
              title={'撤销对 ' + record.client_id + ' 的分配？'}
              okText="撤销"
              okButtonProps={{ danger: true }}
              cancelText="取消"
              onConfirm={() => void doRevoke(record)}
            >
              <Button type="link" size="small" danger>撤销</Button>
            </Popconfirm>
          ) : null}
        </Space>
      ),
    },
  ]

  const promptsPane = (
    <Section
      title="提示词模板"
      hint="提示词模板采用通用 Skill 协议（SKILL.md：YAML frontmatter + Markdown 正文），独立按版本管理。正文作为系统指令、不参与 {{变量}} 渲染；用户模板单独保存并在运行时渲染。三态：草稿可编辑、发布后冻结、设为生效后运行时使用；已发布版本不可修改，需要调整请另存新版本后重新发布。"
      extra={(
        <Button type="primary" onClick={openCreatePrompt}>新建模板</Button>
      )}
    >
      <LocalTable
        rowKey="id"
        dataSource={prompts}
        columns={promptColumns}
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有提示词模板，点击「新建模板」创建" /> }}
      />
    </Section>
  )

  const artifactsPane = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <Section title="上传 SDK 制品" hint="上传后不会自动生效，请在下方列表里手动选择要生效的版本。">
        <Form form={artifactForm} layout="vertical" requiredMark={false} style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-end' }}>
          <Form.Item name="version" label="版本号" rules={[VERSION_RULE, { required: true, message: '请填写版本号' }]} style={{ marginBottom: 0, width: 160 }}>
            <Input placeholder="如 2.2.0" />
          </Form.Item>
          <Form.Item name="description" label="描述" style={{ marginBottom: 0, flex: '1 1 280px' }}>
            <Input placeholder="这个版本改了什么（可选）" />
          </Form.Item>
          <Form.Item label="文件" style={{ marginBottom: 0 }}>
            <Upload
              accept=".js"
              maxCount={1}
              beforeUpload={(picked) => { setFile(picked); return false }}
              onRemove={() => { setFile(null); return true }}
              fileList={file === null ? [] : [{ uid: 'picked', name: file.name, status: 'done' }]}
            >
              <Button icon={<InboxOutlined />}>选择 .js 文件</Button>
            </Upload>
          </Form.Item>
          <Button type="primary" loading={busy} onClick={() => void doUpload()}>上传</Button>
        </Form>
      </Section>
      <Section title="制品列表" extra={<Text type="secondary">生效版本：{activeArtifact ? <span className="biz-mono">{activeArtifact.version}</span> : '未选择'}</Text>}>
        <LocalTable
          rowKey="id"
          dataSource={artifacts}
          columns={artifactColumns}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有上传过 SDK 制品" /> }}
        />
      </Section>
    </div>
  )

  const grantsPane = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <Section title="分配客户端" hint="只有被分配的客户端才能调用该能力；撤销后立即失效。">
        <Form form={grantForm} layout="vertical" requiredMark={false} style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-end' }}>
          <Form.Item name="clientId" label="客户端" rules={[{ required: true, message: '请选择客户端' }]} style={{ marginBottom: 0, width: 220 }}>
            <Select
              placeholder="选择客户端"
              options={clients
                .filter((item) => item.status === 'active')
                .map((item) => ({
                  value: item.client_id,
                  label: item.display_name ? item.display_name + ' (' + item.client_id + ')' : item.client_id,
                }))}
            />
          </Form.Item>
          <Form.Item name="confirmUrl" label="确认地址（可选）" style={{ marginBottom: 0, flex: '1 1 320px' }}>
            <Input placeholder="http://127.0.0.1:18081/api/authorize" />
          </Form.Item>
          <Form.Item name="note" label="备注（可选）" style={{ marginBottom: 0, width: 200 }}>
            <Input />
          </Form.Item>
          <Button type="primary" loading={busy} onClick={() => void doGrant()}>分配</Button>
        </Form>
      </Section>
      <Section title="分配列表" extra={<Text type="secondary">{grants.filter((item) => item.status === 'active').length} 个生效</Text>}>
        <LocalTable
          rowKey="id"
          dataSource={grants}
          columns={grantColumns}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有分配给任何客户端" /> }}
        />
      </Section>
    </div>
  )

  const promptModalTitle = promptMode === 'create'
    ? '新建提示词模板'
    : (promptTarget === null
      ? '提示词模板'
      : '提示词模板 v' + promptTarget.version + (
        promptMode === 'view'
          ? (promptStatus(promptTarget) === 'active' ? '（生效中，只读）' : '（已发布，只读）')
          : '（草稿）'
      ))

  const promptAlert = promptMode === 'create'
    ? { type: 'info', title: '保存后为草稿，不会自动生效；发布并设为生效后才参与运行时。' }
    : (promptMode === 'view'
      ? {
          type: 'warning',
          title: promptStatus(promptTarget) === 'active'
            ? '该模板已发布并正在生效，内容已冻结；需要调整请点「另存为新版本」，再发布并设为生效。'
            : '该模板已发布，内容已冻结；需要调整请点「另存为新版本」，再发布并设为生效。',
        }
      : { type: 'info', title: '草稿模板可继续编辑；保存只更新草稿，不会自动生效。' })

  const contextGrantActive = contextGrant?.status === 'active'
  const contextBusy = contextAction !== null
  const contextFooter = (contextLoading || contextLoadError !== null)
    ? [<Button key="close" onClick={closeContextSource}>关闭</Button>]
    : [
        contextSource !== null ? (
          <Popconfirm
            key="clear"
            title={'清除 ' + contextGrant.client_id + ' 的上下文来源？'}
            description="清除后调用该能力时不再向此客户端注入上下文，操作会记入审计。"
            okText="清除"
            okButtonProps={{ danger: true }}
            cancelText="取消"
            disabled={contextBusy}
            onConfirm={() => void clearContextSource()}
          >
            <Button danger loading={contextAction === 'clear'} disabled={contextBusy}>
              清除来源
            </Button>
          </Popconfirm>
        ) : null,
        <Button key="cancel" onClick={closeContextSource} disabled={contextBusy}>
          {contextGrantActive ? '取消' : '关闭'}
        </Button>,
        contextGrantActive ? (
          <Button
            key="save"
            type="primary"
            loading={contextAction === 'save'}
            disabled={contextBusy}
            onClick={() => void saveContextSource()}
          >
            保存
          </Button>
        ) : null,
      ]

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      {holder}
      <Section
        title="能力信息"
        extra={(
          <Popconfirm
            title="删除后能力、制品、模板与分配记录都不可恢复"
            okText="删除"
            okButtonProps={{ danger: true }}
            cancelText="取消"
            onConfirm={() => void removeCapability()}
          >
            <Button danger loading={busy}>删除能力</Button>
          </Popconfirm>
        )}
      >
        <Descriptions
          column={2}
          size="small"
          bordered
          items={[
            { key: 'name', label: '名称', children: row.name || row.slug },
            { key: 'slug', label: '标识', children: <span className="biz-mono">{row.slug}</span> },
            { key: 'route', label: '路由', span: 2, children: <span className="biz-mono">{row.route}</span> },
            {
              key: 'auth',
              label: '认证模式',
              children: row.auth_mode === 'rsa'
                ? <Tag color="purple">RSA 签名</Tag>
                : <Tag color="blue">业务系统确认</Tag>,
            },
            {
              key: 'status',
              label: '状态',
              children: row.enabled ? <Tag color="green">启用</Tag> : <Tag>停用</Tag>,
            },
            {
              key: 'activePrompt',
              label: '生效提示词模板',
              children: activePrompt ? <span className="biz-mono">{activePrompt.version}</span> : <Text type="secondary">未选择</Text>,
            },
            {
              key: 'activeArtifact',
              label: '生效 SDK 制品',
              children: activeArtifact ? <span className="biz-mono">{activeArtifact.version}</span> : <Text type="secondary">未选择</Text>,
            },
            { key: 'description', label: '说明', span: 2, children: row.description || <Text type="secondary">—</Text> },
          ]}
        />
      </Section>

      <Tabs
        activeKey={tab}
        onChange={setTab}
        items={[
          { key: 'prompts', label: '提示词模板', children: promptsPane },
          { key: 'artifacts', label: 'SDK 制品', children: artifactsPane },
          { key: 'grants', label: '分配客户端', children: grantsPane },
        ]}
      />

      <Modal
        title={promptModalTitle}
        open={promptOpen}
        onCancel={closePrompt}
        width={1200}
        destroyOnHidden
        style={{ top: 24 }}
        styles={{ body: { maxHeight: 'calc(100vh - 200px)', overflowY: 'auto' } }}
        footer={[
          <Button key="cancel" onClick={closePrompt}>取消</Button>,
          promptMode === 'create'
            ? null
            : <Button key="saveAsNew" loading={busy} onClick={() => void openSaveAsNew()}>另存为新版本</Button>,
          <Button
            key="save"
            type="primary"
            loading={busy}
            disabled={readonlyPrompt}
            onClick={() => void savePrompt()}
          >
            {promptMode === 'create' ? '保存草稿' : '保存'}
          </Button>,
        ]}
      >
        <Alert
          type={promptAlert.type}
          showIcon
          style={{ marginBottom: 16 }}
          title={promptAlert.title}
        />
        <Form form={promptForm} layout="vertical" requiredMark={false} style={{ marginTop: 8 }}>
          {promptMode === 'create' && (
            <Form.Item
              name="version"
              label="版本号"
              rules={[VERSION_RULE, { required: true, message: '请填写版本号' }]}
              style={{ marginBottom: 16, maxWidth: 240 }}
            >
              <Input placeholder="如 1.0.0" />
            </Form.Item>
          )}
          <Form.Item
            name="skillMd"
            label="SKILL.md（YAML frontmatter + Markdown 正文）"
            rules={[{ required: true, message: '请填写 SKILL.md 内容' }]}
            style={{ marginBottom: 16 }}
          >
            <Input.TextArea rows={PROMPT_SKILL_ROWS} disabled={readonlyPrompt} placeholder={SKILL_MD_PLACEHOLDER} />
          </Form.Item>
          <Form.Item
            name="userTemplate"
            label={'用户模板（运行期 {{变量}} 渲染；可选）'}
            style={{ marginBottom: 0 }}
          >
            <Input.TextArea
              rows={PROMPT_USER_ROWS}
              disabled={readonlyPrompt}
              placeholder={'如：业务标识：{{bizId}}…'}
            />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title="保存为新版本"
        open={newVersionOpen}
        onCancel={() => setNewVersionOpen(false)}
        onOk={() => void savePromptAsNew()}
        okText="保存"
        cancelText="取消"
        confirmLoading={busy}
        destroyOnHidden
      >
        <Form form={newVersionForm} layout="vertical" requiredMark={false} style={{ marginTop: 8 }}>
          <Form.Item
            name="version"
            label="新版本号"
            rules={[VERSION_RULE, { required: true, message: '请填写版本号' }]}
            extra="保存后为新草稿，不会自动生效；需要在「提示词模板」列表里发布并设为生效。"
          >
            <Input placeholder="如 1.1.0" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={contextGrant ? '上下文来源 · ' + contextGrant.client_id : '上下文来源'}
        open={contextOpen}
        onCancel={closeContextSource}
        width={680}
        forceRender
        closable={!contextBusy}
        maskClosable={!contextBusy}
        keyboard={!contextBusy}
        footer={contextFooter}
        styles={{ body: { maxHeight: 'calc(100vh - 200px)', overflowY: 'auto' } }}
      >
        {contextLoading ? (
          <div style={{ padding: '32px 0', textAlign: 'center' }}>
            <Space size={8}>
              <Spin size="small" />
              <Text type="secondary">正在加载上下文来源…</Text>
            </Space>
          </div>
        ) : contextLoadError !== null ? (
          <Alert type="error" showIcon title="加载上下文来源失败" description={contextLoadError} />
        ) : (
          <>
            {!contextGrantActive && (
              <Alert
                type="warning"
                showIcon
                style={{ marginBottom: 14 }}
                title="该客户端分配已撤销，当前配置为只读"
                description="仍可查看或清除已有来源；如需保存配置，请关闭弹窗后先在分配列表重新分配该客户端。"
              />
            )}
            {contextGrantActive && contextSource === null && (
              <Alert
                type="info"
                showIcon
                style={{ marginBottom: 14 }}
                title="尚未配置上下文来源"
                description="填写并保存后生效；启用开关与失败策略会随配置一并保存，保存不会改变分配的生效状态。"
              />
            )}
            {contextSource !== null && (
              <Alert
                type="info"
                showIcon
                style={{ marginBottom: 14 }}
                title="当前已保存配置"
                description={(
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
                      <span>
                        来源开关：
                        {contextSource.enabled ? <Tag color="green">启用</Tag> : <Tag>停用</Tag>}
                      </span>
                      <span>工具名：<span className="biz-mono">{contextSource.tool_name}</span></span>
                      <span>失败策略：{contextSource.on_failure === 'skip' ? '跳过（skip）' : '拦截（block）'}</span>
                    </div>
                    <div>
                      创建：{formatLocalTime(contextSource.created_at)}（{contextSource.created_by || '—'}）
                      {'　'}最近更新：{formatLocalTime(contextSource.updated_at)}（{contextSource.updated_by || '—'}）
                    </div>
                  </div>
                )}
              />
            )}
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 16 }}
              title="地址与运行配置说明"
              description={(
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div>
                    MCP Server 地址须与该客户端的业务系统确认地址（authorize_url）同源，或在服务端配置的
                    {' '}<span className="biz-mono">biz.context.trustedOrigins</span> 受信列表内；仅支持 http/https，
                    请勿在 URL 中写入账号密码或 fragment。
                  </div>
                  <div>
                    本机回环或内网测试地址还需在服务端配置
                    {' '}<span className="biz-mono">biz.context.allowPrivateAddresses</span> 放行，实际请求时才会允许访问。
                  </div>
                </div>
              )}
            />
            <Form
              form={contextForm}
              layout="vertical"
              requiredMark={false}
              disabled={!contextGrantActive}
              initialValues={CONTEXT_SOURCE_DEFAULTS}
            >
              <Form.Item
                name="serverUrl"
                label="MCP Server 地址"
                rules={[
                  { required: true, whitespace: true, message: '请填写 MCP Server 地址' },
                  { max: 2048, message: '地址不能超过 2048 个字符' },
                ]}
                extra="仅支持 http/https；地址中的 query 参数会用于运行时调用，但不会写入管理台审计摘要。"
              >
                <Input placeholder="https://mcp.example.com/mcp" autoComplete="off" />
              </Form.Item>
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 16 }}>
                <Form.Item
                  name="toolName"
                  label="工具名"
                  rules={[
                    { required: true, message: '请填写工具名' },
                    { pattern: CONTEXT_TOOL_NAME_RE, message: '工具名需为 1–64 位字母、数字、下划线、点或连字符' },
                  ]}
                  extra="MCP Server 上用于获取上下文的工具名，默认 get_context。"
                >
                  <Input placeholder="get_context" maxLength={64} autoComplete="off" />
                </Form.Item>
                <Form.Item
                  name="enabled"
                  label="启用上下文注入"
                  valuePropName="checked"
                  extra="停用时保留配置，但调用不会注入上下文。"
                >
                  <Switch checkedChildren="启用" unCheckedChildren="停用" />
                </Form.Item>
              </div>
              <Form.Item
                name="onFailure"
                label="获取失败时的策略"
                rules={[{ required: true, message: '请选择失败策略' }]}
                extra="拦截：本次请求直接失败；跳过：记录失败并继续执行，不注入上下文。"
                style={{ marginBottom: 0 }}
              >
                <Select options={CONTEXT_FAILURE_OPTIONS} />
              </Form.Item>
            </Form>
          </>
        )}
      </Modal>
    </div>
  )
}
