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

const PROMPT_PREVIEW_FIELDS = [
  { key: 'description', label: '能力说明' },
  { key: 'when_to_use', label: '适用场景' },
  { key: 'output_contract', label: '输出契约' },
  { key: 'examples', label: '示例' },
  { key: 'system_policy', label: '硬约束' },
  { key: 'user_template', label: '用户模板' },
]

const PROMPT_FORM_FIELDS = [
  { name: 'description', label: '能力说明', rows: 2 },
  { name: 'whenToUse', label: '适用场景', rows: 2 },
  { name: 'outputContract', label: '输出契约', rows: 2 },
  { name: 'examples', label: '示例', rows: 3 },
  { name: 'systemPolicy', label: '硬约束', rows: 3 },
  { name: 'userTemplate', label: '用户模板（支持 {{变量}} 占位符）', rows: 6 },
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
  const [tab, setTab] = useState('versions')
  const [publishOpen, setPublishOpen] = useState(false)
  const [viewVersion, setViewVersion] = useState(null)
  const [promptOpen, setPromptOpen] = useState(false)
  const [promptTargetVersion, setPromptTargetVersion] = useState(null)
  const [newVersionOpen, setNewVersionOpen] = useState(false)
  const [pendingPromptValues, setPendingPromptValues] = useState(null)

  const [artifactForm] = Form.useForm()
  const [grantForm] = Form.useForm()
  const [publishForm] = Form.useForm()
  const [promptForm] = Form.useForm()
  const [newVersionForm] = Form.useForm()
  const publishPromptVersion = Form.useWatch('promptVersion', publishForm)

  const row = detail?.capability ?? capability
  const versions = Array.isArray(detail?.versions) ? detail.versions : []
  const artifacts = Array.isArray(detail?.artifacts) ? detail.artifacts : []
  const prompts = Array.isArray(detail?.prompts) ? detail.prompts : []
  const grants = Array.isArray(detail?.grants) ? detail.grants : []
  const activePrompt = detail?.activePrompt ?? prompts.find((item) => item.version === row?.active_prompt_version) ?? null
  const activeArtifact = detail?.activeArtifact ?? artifacts.find((item) => item.version === row?.active_artifact_version) ?? null
  const editingPrompt = promptTargetVersion === null
    ? null
    : (prompts.find((item) => item.version === promptTargetVersion) ?? null)
  const publishPrompt = prompts.find((item) => item.version === publishPromptVersion) ?? activePrompt ?? prompts[0] ?? null
  const viewPrompt = viewVersion === null ? null : prompts.find((item) => item.version === viewVersion.prompt_version) ?? null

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

  const activateVersion = async (record) => {
    setBusy(true)
    try {
      await api('/capabilities', { action: 'activate', id: row.id, version: record.version })
      messageApi.success('能力版本 ' + record.version + ' 已设为生效')
      await reload()
      onChanged?.()
    } catch (cause) {
      showError(cause)
    } finally {
      setBusy(false)
    }
  }

  const openPublish = () => {
    publishForm.resetFields()
    publishForm.setFieldsValue({
      promptVersion: activePrompt?.version,
      artifactVersion: activeArtifact?.version,
    })
    setPublishOpen(true)
  }

  const doPublish = async () => {
    const values = await publishForm.validateFields().catch(() => null)
    if (values === null) return
    setBusy(true)
    try {
      await api('/capabilities', {
        action: 'publish',
        id: row.id,
        version: values.version.trim(),
        promptVersion: values.promptVersion || undefined,
        artifactVersion: values.artifactVersion || undefined,
        note: values.note ?? '',
      })
      messageApi.success('已发布能力版本 ' + values.version.trim())
      setPublishOpen(false)
      await reload()
      onChanged?.()
    } catch (cause) {
      showError(cause)
    } finally {
      setBusy(false)
    }
  }

  const openPromptEditor = (version) => {
    const target = version ? prompts.find((item) => item.version === version) : null
    if (!target) {
      messageApi.warning('该版本没有关联的提示词模板')
      return
    }
    promptForm.setFieldsValue({
      description: target.description ?? '',
      whenToUse: target.when_to_use ?? '',
      outputContract: target.output_contract ?? '',
      examples: target.examples ?? '',
      systemPolicy: target.system_policy ?? '',
      userTemplate: target.user_template ?? '',
    })
    setPromptTargetVersion(target.version)
    setPromptOpen(true)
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
    if (values === null || editingPrompt === null) return
    setBusy(true)
    try {
      await api('/capabilities/prompt', {
        action: 'update',
        capabilityId: row.id,
        version: editingPrompt.version,
        ...values,
      })
      messageApi.success('已保存模板 v' + editingPrompt.version)
      setPromptOpen(false)
      setPromptTargetVersion(null)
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
      messageApi.success('已存为模板 v' + String(payload?.prompt?.version ?? values.version.trim()) + '，发布新版本时选择它即可生效')
      setNewVersionOpen(false)
      setPromptOpen(false)
      setPromptTargetVersion(null)
      setPendingPromptValues(null)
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

  const versionColumns = [
    {
      title: '版本号',
      dataIndex: 'version',
      width: 130,
      render: (value) => (
        <Space size={6}>
          <span className="biz-mono">{value}</span>
          {value === row.current_version && <Tag color="blue">当前</Tag>}
        </Space>
      ),
    },
    {
      title: '提示词模板',
      dataIndex: 'prompt_version',
      width: 150,
      render: (value) => {
        const prompt = prompts.find((item) => item.version === value)
        return (
          <Space size={4}>
            <MonoText value={value} />
            {prompt !== undefined && !prompt.published && <Tag>草稿</Tag>}
          </Space>
        )
      },
    },
    { title: 'SDK 制品', dataIndex: 'artifact_version', width: 110, render: (value) => <MonoText value={value} /> },
    { title: '说明', dataIndex: 'note', render: (value) => value || <Text type="secondary">—</Text> },
    { title: '操作者', dataIndex: 'created_by', width: 100, render: (value) => value || <Text type="secondary">—</Text> },
    {
      title: '创建时间',
      dataIndex: 'created_at',
      width: 170,
      render: (value) => <span className="biz-mono">{formatLocalTime(value)}</span>,
    },
    {
      title: '更新时间',
      dataIndex: 'updated_at',
      width: 170,
      render: (value) => <span className="biz-mono">{formatLocalTime(value)}</span>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 210,
      render: (_, record) => {
        const hasPrompt = Boolean(record.prompt_version) && prompts.some((item) => item.version === record.prompt_version)
        return (
          <Space size={0}>
            <Button
              type="link"
              size="small"
              disabled={record.version === row.current_version}
              title="把该版本设为当前生效版本（同时生效它引用的模板与制品）"
              onClick={() => void activateVersion(record)}
            >
              设为生效
            </Button>
            <Button
              type="link"
              size="small"
              disabled={!hasPrompt}
              title={hasPrompt ? '查看该版本引用的提示词模板（已发布内容只读，修改请另存新版本）' : '该版本没有关联的提示词模板'}
              onClick={() => openPromptEditor(record.prompt_version)}
            >
              编辑
            </Button>
            <Button type="link" size="small" onClick={() => setViewVersion(record)}>查看</Button>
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

  const versionsPane = (
    <Section
      title="版本信息"
      hint="每行是一个能力版本：设为生效会同时切换它引用的提示词模板与 SDK 制品。提示词模板发布后内容冻结，修改请保存为新版本，再随能力版本发布生效。"
      extra={(
        <Space>
          <Button onClick={() => openPromptEditor(activePrompt?.version)} disabled={!activePrompt}>查看/另存生效模板</Button>
          <Button type="primary" onClick={openPublish} disabled={prompts.length === 0}>发布新版本</Button>
        </Space>
      )}
    >
      <LocalTable
        rowKey="id"
        dataSource={versions}
        columns={versionColumns}
        scroll={{ x: 1080 }}
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有发布过能力版本" /> }}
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
            { key: 'route', label: '路由', children: <span className="biz-mono">{row.route}</span> },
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
              key: 'current',
              label: '当前版本',
              children: row.current_version ? <span className="biz-mono">{row.current_version}</span> : <Text type="secondary">未发布</Text>,
            },
            {
              key: 'activeArtifact',
              label: '生效 SDK 制品',
              children: activeArtifact ? <span className="biz-mono">{activeArtifact.version}</span> : <Text type="secondary">未选择</Text>,
            },
            {
              key: 'activePrompt',
              label: '生效提示词模板',
              children: activePrompt ? <span className="biz-mono">{activePrompt.version}</span> : <Text type="secondary">未选择</Text>,
            },
            { key: 'description', label: '说明', span: 2, children: row.description || <Text type="secondary">—</Text> },
          ]}
        />
      </Section>

      <Tabs
        activeKey={tab}
        onChange={setTab}
        items={[
          { key: 'versions', label: '版本信息', children: versionsPane },
          { key: 'artifacts', label: 'SDK 制品', children: artifactsPane },
          { key: 'grants', label: '分配客户端', children: grantsPane },
        ]}
      />

      <Modal
        title="发布新版本"
        open={publishOpen}
        onCancel={() => setPublishOpen(false)}
        width={720}
        destroyOnHidden
        footer={[
          <Button key="cancel" onClick={() => setPublishOpen(false)}>取消</Button>,
          <Button key="save" type="primary" loading={busy} onClick={() => void doPublish()}>保存</Button>,
        ]}
      >
        <Form form={publishForm} layout="vertical" requiredMark={false} style={{ marginTop: 8 }}>
          <Form.Item
            name="version"
            label="能力版本号"
            rules={[VERSION_RULE, { required: true, message: '请填写版本号' }]}
            style={{ marginBottom: 12 }}
          >
            <Input placeholder="如 2.2.0" />
          </Form.Item>
          <Form.Item
            name="promptVersion"
            label="随版本生效的提示词模板"
            extra="发布后该模板会被设为生效版本"
            style={{ marginBottom: 12 }}
          >
            <Select
              allowClear
              placeholder="选择提示词模板版本"
              options={prompts.map((item) => ({
                value: item.version,
                label: 'v' + item.version + (item.version === activePrompt?.version ? '（当前生效）' : ''),
              }))}
            />
          </Form.Item>
          <Form.Item
            name="artifactVersion"
            label="SDK 制品版本（可选）"
            extra="留空表示沿用当前生效制品"
            style={{ marginBottom: 12 }}
          >
            <Select
              allowClear
              placeholder="选择 SDK 制品版本"
              options={artifacts.map((item) => ({
                value: item.version,
                label: 'v' + item.version + (item.version === activeArtifact?.version ? '（当前生效）' : ''),
              }))}
            />
          </Form.Item>
          <Form.Item name="note" label="说明（可选）" style={{ marginBottom: 12 }}>
            <Input.TextArea rows={2} placeholder="这个版本改了什么" />
          </Form.Item>
        </Form>
        <div>
          <Text strong>所选提示词模板内容</Text>
          <div style={{ marginTop: 8 }}><PromptContent prompt={publishPrompt} /></div>
        </div>
      </Modal>

      <Modal
        title={viewVersion === null ? '版本详情' : '能力版本 ' + viewVersion.version}
        open={viewVersion !== null}
        onCancel={() => setViewVersion(null)}
        width={720}
        destroyOnHidden
        footer={[<Button key="close" onClick={() => setViewVersion(null)}>关闭</Button>]}
      >
        {viewVersion !== null && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <Descriptions
              column={2}
              size="small"
              bordered
              items={[
                { key: 'version', label: '能力版本', children: <span className="biz-mono">{viewVersion.version}</span> },
                { key: 'created', label: '发布时间', children: <span className="biz-mono">{formatLocalTime(viewVersion.created_at)}</span> },
                { key: 'artifact', label: 'SDK 制品', children: <MonoText value={viewVersion.artifact_version} /> },
                { key: 'prompt', label: '提示词模板', children: <MonoText value={viewVersion.prompt_version} /> },
                { key: 'by', label: '操作者', children: viewVersion.created_by || <Text type="secondary">—</Text> },
                { key: 'note', label: '说明', children: viewVersion.note || <Text type="secondary">—</Text> },
              ]}
            />
            <div>
              <Text strong>该版本使用的提示词模板</Text>
              {viewPrompt ? (
                <Descriptions
                  style={{ marginTop: 8 }}
                  column={2}
                  size="small"
                  bordered
                  items={[
                    { key: 'pv', label: '模板版本', children: <span className="biz-mono">{viewPrompt.version}</span> },
                    {
                      key: 'ps',
                      label: '状态',
                      children: viewPrompt.published
                        ? (viewPrompt.version === activePrompt?.version
                          ? <Tag color="green">生效中</Tag>
                          : <Tag color="blue">已发布</Tag>)
                        : <Tag>草稿</Tag>,
                    },
                    { key: 'pc', label: '创建时间', children: <span className="biz-mono">{formatLocalTime(viewPrompt.created_at)}</span> },
                    { key: 'pu', label: '更新时间', children: <span className="biz-mono">{formatLocalTime(viewPrompt.updated_at)}</span> },
                  ]}
                />
              ) : null}
              <div style={{ marginTop: 8 }}><PromptContent prompt={viewPrompt} /></div>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        title={editingPrompt === null
          ? '提示词模板'
          : '提示词模板 v' + editingPrompt.version + (editingPrompt.published
            ? (editingPrompt.version === activePrompt?.version ? '（生效中，只读）' : '（已发布，只读）')
            : '（草稿）')}
        open={promptOpen}
        onCancel={() => { setPromptOpen(false); setPromptTargetVersion(null) }}
        width={960}
        destroyOnHidden
        footer={[
          <Button key="cancel" onClick={() => { setPromptOpen(false); setPromptTargetVersion(null) }}>取消</Button>,
          <Button key="save" loading={busy} disabled={editingPrompt?.published === true} onClick={() => void savePrompt()}>保存</Button>,
          <Button key="saveAsNew" type="primary" loading={busy} onClick={() => void openSaveAsNew()}>保存为新版本</Button>,
        ]}
      >
        {editingPrompt !== null && (
          <Alert
            type={editingPrompt.published ? 'warning' : 'info'}
            showIcon
            style={{ marginBottom: 12 }}
            title={editingPrompt.published
              ? '该模板已发布，内容已冻结；要修改请点「保存为新版本」，再随能力版本发布生效。'
              : '草稿模板可继续编辑；保存不会自动生效。'}
          />
        )}
        <Form form={promptForm} layout="vertical" requiredMark={false} style={{ marginTop: 8 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
            {PROMPT_FORM_FIELDS.map((field) => (
              <Form.Item key={field.name} name={field.name} label={field.label} style={{ marginBottom: 0 }}>
                <Input.TextArea rows={field.rows} />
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
            extra="保存后不会自动生效，发布新版本时选择它即可生效"
          >
            <Input placeholder="如 1.1.0" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  )
}
