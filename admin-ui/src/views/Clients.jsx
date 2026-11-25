import { formatTime } from '../format'
import { useRef, useState } from 'react'
import {
  Button,
  Checkbox,
  Col,
  Drawer,
  Form,
  Input,
  Popconfirm,
  Row,
  Space,
  Tag,
  Typography,
  message,
} from 'antd'
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import { ProTable } from '@ant-design/pro-components'
import { api } from '../api'

const { Text } = Typography

const SCOPE_OPTIONS = [
  { label: 'stream（流式问答）', value: 'stream' },
  { label: 'callback（回调）', value: 'callback' },
  { label: 'admin（管理）', value: 'admin' },
]

function statusTag(status) {
  if (status === 'active') return <Tag color="green">启用</Tag>
  return <Tag color="default">停用</Tag>
}

export default function Clients() {
  const [messageApi, holder] = message.useMessage()
  const tableRef = useRef(null)
  const [form] = Form.useForm()
  const [drawer, setDrawer] = useState({ open: false, mode: 'create' })
  const [saving, setSaving] = useState(false)

  const reload = () => tableRef.current?.reload()

  const openForm = (record) => {
    if (record === null) {
      form.resetFields()
      form.setFieldsValue({ scope: [], clientId: '' })
      setDrawer({ open: true, mode: 'create' })
      return
    }
    form.setFieldsValue({
      clientId: record.client_id,
      displayName: record.display_name ?? '',
      publicKey: record.public_key ?? '',
      scope: Array.isArray(record.scope) ? record.scope : [],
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
    }
    if ((values.displayName ?? '') !== '') body.displayName = values.displayName
    if ((values.authorizeUrl ?? '') !== '') body.authorizeUrl = values.authorizeUrl
    if ((values.note ?? '') !== '') body.note = values.note
    setSaving(true)
    try {
      await api('/clients', body)
      messageApi.success(`${body.clientId} 已保存`)
      setDrawer({ open: false, mode: drawer.mode })
      reload()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }

  const toggle = async (record) => {
    const next = record.status === 'active' ? 'disabled' : 'active'
    try {
      await api('/clients', { action: 'setStatus', clientId: record.client_id, status: next })
      messageApi.success(`${record.client_id} 已${next === 'active' ? '启用' : '停用'}`)
      reload()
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
    { title: '名称', dataIndex: 'display_name', width: 160, render: (value) => value ?? '—' },
    {
      title: 'scopes',
      dataIndex: 'scope',
      width: 220,
      render: (value) =>
        Array.isArray(value) && value.length > 0
          ? value.map((scope) => <Tag key={scope}>{scope}</Tag>)
          : <Text type="secondary">—</Text>,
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
      <ProTable
        actionRef={tableRef}
        rowKey="client_id"
        size="small"
        search={false}
        options={false}
        columns={columns}
        request={async () => {
          const payload = await api('/clients', { action: 'list' })
          const items = Array.isArray(payload?.items) ? payload.items : []
          return { data: items, total: items.length, success: true }
        }}
        pagination={{ pageSize: 20, showSizeChanger: false }}
        toolBarRender={() => [
          <Button key="reload" icon={<ReloadOutlined />} onClick={reload}>
            刷新
          </Button>,
          <Button key="new" type="primary" icon={<PlusOutlined />} onClick={() => openForm(null)}>
            新建客户端
          </Button>,
        ]}
      />

      <Drawer
        title={drawer.mode === 'create' ? '新建客户端' : '编辑客户端'}
        width={560}
        open={drawer.open}
        onClose={() => setDrawer({ open: false, mode: drawer.mode })}
        destroyOnClose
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
              { pattern: /^[A-Za-z0-9_-]{1,64}$/, message: '只允许字母、数字、下划线、连字符（1–64）' },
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
          <Form.Item label="scopes" name="scope">
            <Checkbox.Group options={SCOPE_OPTIONS} />
          </Form.Item>
          <Form.Item label="浏览器确认地址（authorize_url）" name="authorizeUrl" extra="authMode=authorize 的能力会在每轮调用前回调该地址">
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
