import { formatTime } from '../format'
import { useRef, useState } from 'react'
import {
  Button,
  Drawer,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import { ProTable } from '@ant-design/pro-components'
import { api } from '../api'
import CapabilityDetail from './CapabilityDetail'

const { Text } = Typography

const AUTH_MODES = [
  { label: '浏览器确认（authorize）', value: 'authorize' },
  { label: '服务端签名（rsa）', value: 'rsa' },
]

function authTag(mode) {
  return mode === 'authorize' ? <Tag color="blue">浏览器确认</Tag> : <Tag color="purple">服务端签名</Tag>
}

export default function Capabilities() {
  const [messageApi, holder] = message.useMessage()
  const tableRef = useRef(null)
  const [form] = Form.useForm()
  const [createOpen, setCreateOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [detail, setDetail] = useState(null)
  const [clients, setClients] = useState([])

  const reload = () => tableRef.current?.reload()

  const loadClients = async () => {
    if (clients.length > 0) return clients
    const payload = await api('/clients', { action: 'list' })
    const items = Array.isArray(payload?.items) ? payload.items : []
    setClients(items)
    return items
  }

  const openCreate = async () => {
    await loadClients().catch(() => [])
    form.resetFields()
    form.setFieldsValue({ authMode: 'authorize' })
    setCreateOpen(true)
  }

  const submitCreate = async () => {
    const values = await form.validateFields()
    const body = {
      action: 'create',
      clientId: values.clientId,
      slug: values.slug.trim(),
      authMode: values.authMode,
    }
    if ((values.route ?? '') !== '') body.route = values.route
    setSaving(true)
    try {
      await api('/capabilities', body)
      messageApi.success(`能力 ${body.clientId}/${body.slug} 已创建`)
      setCreateOpen(false)
      reload()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }

  const publish = async (record) => {
    try {
      await api('/capabilities/publish', {
        action: 'publish',
        id: record.id,
        version: record.current_version ?? '',
      })
      messageApi.success('已发布')
      reload()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const disable = async (record) => {
    try {
      await api('/capabilities', { action: 'disable', id: record.id })
      messageApi.success(`${record.client_id}/${record.slug} 已停用`)
      reload()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const columns = [
    { title: '客户端', dataIndex: 'client_id', width: 150, render: (v) => <span className="biz-mono">{v}</span> },
    { title: '能力', dataIndex: 'slug', width: 160, render: (v) => <span className="biz-mono">{v}</span> },
    {
      title: '路由',
      dataIndex: 'route',
      ellipsis: true,
      render: (v) => <span className="biz-mono">{v}</span>,
    },
    { title: '认证', dataIndex: 'auth_mode', width: 120, render: authTag },
    {
      title: '状态',
      dataIndex: 'enabled',
      width: 90,
      render: (enabled) => (enabled ? <Tag color="green">启用</Tag> : <Tag>停用</Tag>),
    },
    {
      title: '当前版本',
      dataIndex: 'current_version',
      width: 110,
      render: (v) => (v ? <span className="biz-mono">{v}</span> : <Text type="secondary">未发布</Text>),
    },
    {
      title: '更新时间',
      dataIndex: 'updated_at',
      width: 180,
      render: (v) => <span className="biz-mono">{formatTime(v)}</span>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 240,
      fixed: 'right',
      render: (_, record) => (
        <Space size={2}>
          <Button type="link" size="small" onClick={() => setDetail(record)}>
            制品 / 模板
          </Button>
          <Tooltip title="按当前版本发布（需已有该版本制品）">
            <Button type="link" size="small" onClick={() => publish(record)}>
              发布
            </Button>
          </Tooltip>
          <Popconfirm title="停用后 SDK 与 BFF 均不可用" okText="确认" cancelText="取消" onConfirm={() => disable(record)}>
            <Button type="link" size="small" danger>
              停用
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ]

  return (
    <>
      {holder}
      <ProTable
        actionRef={tableRef}
        rowKey="id"
        size="small"
        search={false}
        options={false}
        columns={columns}
        request={async () => {
          const payload = await api('/capabilities', { action: 'list', page: 1, pageSize: 100 })
          const items = Array.isArray(payload?.items) ? payload.items : []
          return { data: items, total: payload?.total ?? items.length, success: true }
        }}
        pagination={{ pageSize: 20, showSizeChanger: false }}
        toolBarRender={() => [
          <Button key="reload" icon={<ReloadOutlined />} onClick={reload}>
            刷新
          </Button>,
          <Button key="new" type="primary" icon={<PlusOutlined />} onClick={openCreate}>
            新建能力
          </Button>,
        ]}
      />

      <Modal
        title="新建能力"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={submitCreate}
        okText="创建"
        cancelText="取消"
        confirmLoading={saving}
        destroyOnClose
      >
        <Form form={form} layout="vertical" requiredMark={false} style={{ marginTop: 12 }}>
          <Form.Item label="客户端" name="clientId" rules={[{ required: true, message: '请选择客户端' }]}>
            <Select
              placeholder="选择客户端"
              options={clients.map((c) => ({ label: c.client_id, value: c.client_id }))}
              showSearch
            />
          </Form.Item>
          <Form.Item
            label="能力标识（slug）"
            name="slug"
            rules={[
              { required: true, message: '请输入 slug' },
              { pattern: /^[a-z0-9-]{1,64}$/, message: '只允许小写字母、数字、连字符（1–64）' },
            ]}
          >
            <Input placeholder="contract-review" />
          </Form.Item>
          <Form.Item label="认证方式" name="authMode" rules={[{ required: true }]}>
            <Select options={AUTH_MODES} />
          </Form.Item>
          <Form.Item
            label="路由（可选）"
            name="route"
            extra="留空自动生成 /bizbridge/cap/<client>/<slug>/"
          >
            <Input placeholder="/bizbridge/cap/acme/contract-review/" />
          </Form.Item>
        </Form>
      </Modal>

      <Drawer
        title={detail === null ? '能力详情' : `${detail.client_id} / ${detail.slug}`}
        width={860}
        open={detail !== null}
        onClose={() => setDetail(null)}
        destroyOnClose
      >
        {detail !== null && (
          <CapabilityDetail
            capability={detail}
            onChanged={() => {
              reload()
            }}
          />
        )}
      </Drawer>
    </>
  )
}
