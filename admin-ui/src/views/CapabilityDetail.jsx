import { useEffect, useState } from 'react'
import {
  Alert, Button, Descriptions, Empty, Form, Input, Modal, Popconfirm, Select, Space, Tabs, Tag, Typography, Upload, message,
} from 'antd'
import { InboxOutlined } from '@ant-design/icons'
import { api, downloadArtifact, uploadArtifact } from '../api'
import { formatLocalTime } from '../format'
import { Section } from '../section'
import { LocalTable } from '../table'

const { Text } = Typography

const VERSION_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/
const VERSION_RULE = { pattern: VERSION_RE, message: '版本号必须是三段式（0–999），如 1.0.0' }

/** 提示词模板编辑弹窗里所有文本域统一行数。 */
const PROMPT_TEXTAREA_ROWS = 8

const PROMPT_PREVIEW_FIELDS = [
  { key: 'description', label: '能力说明' },
  { key: 'when_to_use', label: '适用场景' },
  { key: 'output_contract', label: '输出契约' },
  { key: 'examples', label: '示例' },
  { key: 'system_policy', label: '硬约束' },
  { key: 'user_template', label: '用户模板' },
]

const PROMPT_FORM_FIELDS = [
  { name: 'description', label: '能力说明' },
  { name: 'whenToUse', label: '适用场景' },
  { name: 'outputContract', label: '输出契约' },
  { name: 'examples', label: '示例' },
  { name: 'systemPolicy', label: '硬约束' },
  { name: 'userTemplate', label: '用户模板（支持 {{变量}} 占位符）' },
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
  const blocks = PROMPT_PREVIEW_FIELDS
    .map((field) => ({ label: field.label, value: String(prompt[field.key] ?? '').trim() }))
    .filter((block) => block.value !== '')
  if (blocks.length === 0) {
    return <Text type="secondary">（空模板，点击「编辑模板」补全内容）</Text>
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {blocks.map((block) => (
        <div key={block.label}>
          <Text strong>{block.label}</Text>
          <pre style={{
            margin: '6px 0 0',
            padding: '10px 12px',
            background: 'rgba(0,0,0,0.03)',
            borderRadius: 6,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            fontFamily: 'inherit',
            fontSize: 13,
          }}>{block.value}</pre>
        </div>
      ))}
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

  const [artifactForm] = Form.useForm()
  const [grantForm] = Form.useForm()
  const [promptForm] = Form.useForm()
  const [newVersionForm] = Form.useForm()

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
      description: target.description ?? '',
      whenToUse: target.when_to_use ?? '',
      outputContract: target.output_contract ?? '',
      examples: target.examples ?? '',
      systemPolicy: target.system_policy ?? '',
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
    const filled = ['systemPolicy', 'userTemplate', 'description', 'whenToUse', 'outputContract', 'examples']
      .some((key) => String(values[key] ?? '').trim() !== '')
    if (!filled) {
      messageApi.warning('提示词内容至少填一项')
      return null
    }
    return {
      systemPolicy: values.systemPolicy ?? '',
      userTemplate: values.userTemplate ?? '',
      description: values.description ?? '',
      whenToUse: values.whenToUse ?? '',
      outputContract: values.outputContract ?? '',
      examples: values.examples ?? '',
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
      title: '能力说明',
      dataIndex: 'description',
      ellipsis: true,
      render: (value) => (value ? <span title={value}>{value}</span> : <Text type="secondary">—</Text>),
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
      width: 90,
      render: (_, record) => (
        record.status === 'active' ? (
          <Popconfirm
            title={'撤销对 ' + record.client_id + ' 的分配？'}
            okText="撤销"
            okButtonProps={{ danger: true }}
            cancelText="取消"
            onConfirm={() => void doRevoke(record)}
          >
            <Button type="link" size="small" danger>撤销</Button>
          </Popconfirm>
        ) : null
      ),
    },
  ]

  const promptsPane = (
    <Section
      title="提示词模板"
      hint="提示词模板独立按版本管理，共三态：草稿可编辑；发布后内容冻结；设为生效后运行时使用该版本。已发布版本不可修改，需要调整请另存新版本后重新发布。"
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
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
            {PROMPT_FORM_FIELDS.map((field) => (
              <Form.Item key={field.name} name={field.name} label={field.label} style={{ marginBottom: 0 }}>
                <Input.TextArea rows={PROMPT_TEXTAREA_ROWS} disabled={readonlyPrompt} />
              </Form.Item>
            ))}
          </div>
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
    </div>
  )
}
