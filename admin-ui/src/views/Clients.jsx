import { formatTime } from '../format'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Checkbox, Col, Drawer, Form, Input, Popconfirm, Row, Select, Space, Tag, Typography, message } from 'antd'
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import { PagedTable } from '../table'
import { api } from '../api'

const { Text } = Typography

const SCOPE_OPTIONS = [
  { label: 'stream（流式问答）', value: 'stream' },
  { label: 'callback（回调）', value: 'callback' },
]

const DEFAULT_EFFORTS = ['minimal', 'low', 'medium', 'high']

function statusTag(status) {
  if (status === 'active') return <Tag color="green">启用</Tag>
  return <Tag color="default">停用</Tag>
}

export default function Clients() {
  const [messageApi, holder] = message.useMessage()
  const [form] = Form.useForm()
  const tableRef = useRef(null)
  const [drawer, setDrawer] = useState({ open: false, mode: 'create' })
  const [saving, setSaving] = useState(false)
  const [catalog, setCatalog] = useState({ providers: [] })
  const modelProvider = Form.useWatch('modelProvider', form)
  const modelName = Form.useWatch('modelName', form)

  useEffect(() => {
    let alive = true
    api('/integration/models')
      .then((result) => {
        if (alive) setCatalog(result ?? { providers: [] })
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  const providers = catalog.providers ?? []
  const models = useMemo(
    () => providers.find((item) => item.id === modelProvider)?.models ?? [],
    [providers, modelProvider],
  )
  const selectedModel = useMemo(() => models.find((item) => item.id === modelName), [models, modelName])
  const effortOptions = useMemo(() => {
    const efforts = selectedModel?.reasoningEfforts
    if (Array.isArray(efforts) && efforts.length > 0) {
      return efforts.map((item) => ({ value: item.id, label: item.name ?? item.id }))
    }
    return DEFAULT_EFFORTS.map((value) => ({ value, label: value }))
  }, [selectedModel])

  const openForm = (record) => {
    if (record === null) {
      form.resetFields()
      form.setFieldsValue({
        scope: [],
        clientId: '',
        modelProvider: undefined,
        modelName: undefined,
        reasoningEffort: undefined,
      })
      setDrawer({ open: true, mode: 'create' })
      return
    }
    form.setFieldsValue({
      clientId: record.client_id,
      displayName: record.display_name ?? '',
      publicKey: record.public_key ?? '',
      scope: Array.isArray(record.scope) ? record.scope.filter((value) => value !== 'admin') : [],
      modelProvider: record.model_provider || undefined,
      modelName: record.model_name || undefined,
      reasoningEffort: record.reasoning_effort || undefined,
      authorizeUrl: record.authorize_url ?? '',
      note: record.note ?? '',
    })
    setDrawer({ open: true, mode: 'update' })
  }

  const submit = async () => {
    const values = await form.validateFields()
    const body = {
      action: drawer.mode === 'create' ? 'create' : 'update',
      clientId: values.clientId.trim(),
      publicKey: values.publicKey,
      scope: values.scope ?? [],
      modelProvider: values.modelProvider,
      modelName: values.modelName,
      reasoningEffort: values.reasoningEffort,
    }
    if ((values.displayName ?? '') !== '') body.displayName = values.displayName
    if ((values.authorizeUrl ?? '') !== '') body.authorizeUrl = values.authorizeUrl
    if ((values.note ?? '') !== '') body.note = values.note
    setSaving(true)
    try {
      await api('/clients', body)
      messageApi.success(`${body.clientId} 已保存`)
      setDrawer({ open: false, mode: drawer.mode })
      tableRef.current?.reload()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }

  const toggle = async (record) => {
    const next = record.status === 'active' ? 'disabled' : 'active'
    try {
      await api('/clients', {
        action: 'setStatus',
        clientId: record.client_id,
        status: next,
      })
      messageApi.success(`${record.client_id} 已${next === 'active' ? '启用' : '停用'}`)
      tableRef.current?.reload()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const columns = [
    {
      title: '客户端',
      dataIndex: 'client_id',
      width: 180,
      render: (value) => <span className="biz-mono">{value}</span>,
    },
    {
      title: '名称',
      dataIndex: 'display_name',
      width: 160,
      render: (value) => value ?? '—',
    },
    {
      title: 'scopes',
      dataIndex: 'scope',
      width: 220,
      render: (value) =>
        Array.isArray(value) && value.length > 0 ? (
          value.map((scope) => <Tag key={scope}>{scope}</Tag>)
        ) : (
          <Text type="secondary">—</Text>
        ),
    },
    {
      title: '模型',
      dataIndex: 'model_name',
      width: 220,
      render: (_, record) =>
        record.model_provider ? (
          <span className="biz-mono">
            {record.model_provider}/{record.model_name}
            {record.reasoning_effort ? ` · ${record.reasoning_effort}` : ''}
          </span>
        ) : (
          <Text type="secondary">未锁定</Text>
        ),
    },
    { title: '状态', dataIndex: 'status', width: 90, render: statusTag },
    {
      title: '确认地址',
      dataIndex: 'authorize_url',
      ellipsis: true,
      render: (value) => (value ? <span className="biz-mono">{value}</span> : <Text type="secondary">—</Text>),
    },
    {
      title: '更新时间',
      dataIndex: 'updated_at',
      width: 180,
      render: (value) => <span className="biz-mono">{formatTime(value)}</span>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 160,
      fixed: 'right',
      render: (_, record) => (
        <Space size={4}>
          <Button type="link" size="small" onClick={() => openForm(record)}>
            编辑
          </Button>
          <Popconfirm
            title={record.status === 'active' ? '停用后该客户端立即无法调用' : '重新启用该客户端'}
            okText="确认"
            cancelText="取消"
            onConfirm={() => toggle(record)}
          >
            <Button type="link" size="small" danger={record.status === 'active'}>
              {record.status === 'active' ? '停用' : '启用'}
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ]

  return (
    <>
      {holder}
      <PagedTable
        ref={tableRef}
        rowKey="client_id"
        columns={columns}
        fetchPage={async ({ page, pageSize }) => {
          const payload = await api('/clients', { action: 'list' })
          const items = Array.isArray(payload?.items) ? payload.items : []
          const start = (page - 1) * pageSize
          return { rows: items.slice(start, start + pageSize), total: items.length }
        }}
        actions={(reload) => (
          <Space>
            <Button icon={<ReloadOutlined />} onClick={reload}>
              刷新
            </Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={() => openForm(null)}>
              新建客户端
            </Button>
          </Space>
        )}
      />

      <Drawer
        title={drawer.mode === 'create' ? '新建客户端' : '编辑客户端'}
        size={560}
        open={drawer.open}
        onClose={() => setDrawer({ open: false, mode: drawer.mode })}
        destroyOnHidden
        extra={
          <Space>
            <Button onClick={() => setDrawer({ open: false, mode: drawer.mode })}>取消</Button>
            <Button type="primary" loading={saving} onClick={submit}>
              保存
            </Button>
          </Space>
        }
      >
        <Form form={form} layout="vertical" requiredMark={false}>
          <Form.Item
            label="clientId"
            name="clientId"
            rules={[
              { required: true, message: '请输入 clientId' },
              {
                pattern: /^[A-Za-z0-9_-]{1,64}$/,
                message: '只允许字母、数字、下划线、连字符（1–64）',
              },
            ]}
            extra={drawer.mode === 'update' ? 'clientId 不可修改' : '调用方标识，创建后不可修改'}
          >
            <Input placeholder="acme" disabled={drawer.mode === 'update'} />
          </Form.Item>
          <Form.Item label="展示名" name="displayName">
            <Input placeholder="可选" />
          </Form.Item>
          <Form.Item
            label="公钥（RSA PEM）"
            name="publicKey"
            rules={[{ required: true, message: '请粘贴 RSA 公钥 PEM' }]}
            extra="调用方用对应私钥签名；只接受 RSA 公钥"
          >
            <Input.TextArea rows={6} placeholder={'-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----'} />
          </Form.Item>
          <Row gutter={16}>
            <Col span={8}>
              <Form.Item
                label="模型 provider"
                name="modelProvider"
                rules={[{ required: true, message: '请选择 provider' }]}
              >
                <Select
                  placeholder="选择 provider"
                  options={providers.map((item) => ({ value: item.id, label: item.name ?? item.id }))}
                  onChange={() => {
                    form.setFieldValue('modelName', undefined)
                    form.setFieldValue('reasoningEffort', undefined)
                  }}
                />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item label="模型" name="modelName" rules={[{ required: true, message: '请选择模型' }]}>
                <Select
                  placeholder="选择模型"
                  disabled={!modelProvider}
                  options={models.map((item) => ({ value: item.id, label: item.name ?? item.id }))}
                  onChange={() => form.setFieldValue('reasoningEffort', undefined)}
                />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item
                label="推理等级"
                name="reasoningEffort"
                rules={[{ required: true, message: '请选择推理等级' }]}
              >
                <Select placeholder="选择推理等级" options={effortOptions} />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item label="scopes" name="scope" extra="admin 管理权限由管理台会话实现，不再下发给 client">
            <Checkbox.Group options={SCOPE_OPTIONS} />
          </Form.Item>
          <Form.Item
            label="业务系统确认地址（authorize_url）"
            name="authorizeUrl"
            extra="authMode=authorize 的能力会在每轮调用前回调该地址"
          >
            <Input placeholder="https://biz.example.com/bridge/authorize" />
          </Form.Item>
          <Form.Item label="备注" name="note">
            <Input.TextArea rows={2} placeholder="可选" />
          </Form.Item>
        </Form>
      </Drawer>
    </>
  )
}
