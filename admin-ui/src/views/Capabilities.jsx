import { formatLocalTime } from '../format'
import { useRef, useState } from 'react'
import { Button, Drawer, Form, Input, Modal, Popconfirm, Select, Space, Tag, Typography, message } from 'antd'
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import { PagedTable } from '../table'
import { api } from '../api'
import CapabilityDetail from './CapabilityDetail'

const { Text } = Typography

const AUTH_MODES = [
  { label: '业务系统确认（authorize）', value: 'authorize' },
  { label: '服务端签名（rsa）', value: 'rsa' },
]

function authTag(mode) {
  return mode === 'authorize' ? <Tag color="blue">业务系统确认</Tag> : <Tag color="purple">服务端签名</Tag>
}

export default function Capabilities() {
  const [messageApi, holder] = message.useMessage()
  const [form] = Form.useForm()
  const [createOpen, setCreateOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [detail, setDetail] = useState(null)
  const tableRef = useRef(null)
  const reload = () => tableRef.current?.reload()

  const openCreate = () => {
    form.resetFields()
    form.setFieldsValue({ authMode: 'authorize' })
    setCreateOpen(true)
  }

  const submitCreate = async () => {
    const values = await form.validateFields()
    const body = {
      action: 'create',
      slug: values.slug.trim(),
      authMode: values.authMode,
    }
    if ((values.name ?? '').trim() !== '') body.name = values.name.trim()
    if ((values.description ?? '').trim() !== '') body.description = values.description.trim()
    if ((values.route ?? '').trim() !== '') body.route = values.route.trim()
    setSaving(true)
    try {
      await api('/capabilities', body)
      messageApi.success(`能力 ${body.name ?? body.slug} 已创建`)
      setCreateOpen(false)
      reload()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }

  const disable = async (record) => {
    try {
      await api('/capabilities', { action: 'disable', id: record.id })
      messageApi.success(`${record.name || record.slug} 已停用`)
      reload()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const columns = [
    {
      title: '能力',
      dataIndex: 'slug',
      width: 210,
      render: (_, record) => (
        <Space direction="vertical" size={0}>
          <Text strong>{record.name || record.slug}</Text>
          <span className="biz-mono" style={{ fontSize: 12 }}>{record.slug}</span>
        </Space>
      ),
    },
    {
      title: '路由',
      dataIndex: 'route',
      width: 240,
      ellipsis: true,
      render: (v) => <span className="biz-mono">{v}</span>,
    },
    {
      title: '说明',
      dataIndex: 'description',
      ellipsis: true,
      render: (v) => (v ? <span title={v}>{v}</span> : <Text type="secondary">—</Text>),
    },
    { title: '认证', dataIndex: 'auth_mode', width: 110, render: authTag },
    {
      title: '状态',
      dataIndex: 'enabled',
      width: 80,
      render: (enabled) => (enabled ? <Tag color="green">启用</Tag> : <Tag>停用</Tag>),
    },
    {
      title: '当前版本',
      dataIndex: 'current_version',
      width: 100,
      render: (v) => (v ? <span className="biz-mono">{v}</span> : <Text type="secondary">未发布</Text>),
    },
    {
      title: '版本更新时间',
      dataIndex: 'version_updated_at',
      width: 170,
      render: (v) => <span className="biz-mono">{formatLocalTime(v)}</span>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 140,
      fixed: 'right',
      render: (_, record) => (
        <Space size={2}>
          <Button type="link" size="small" onClick={() => setDetail(record)}>
            详情
          </Button>
          <Popconfirm
            title="停用后 SDK 与 BFF 均不可用"
            okText="确认"
            cancelText="取消"
            onConfirm={() => disable(record)}
          >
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
      <PagedTable
        ref={tableRef}
        rowKey="id"
        columns={columns}
        fetchPage={async ({ page, pageSize }) => {
          const payload = await api('/capabilities', {
            action: 'list',
            page,
            pageSize,
          })
          const items = Array.isArray(payload?.items) ? payload.items : []
          return { rows: items, total: payload?.total ?? items.length }
        }}
        actions={(tableReload) => (
          <Space>
            <Button icon={<ReloadOutlined />} onClick={tableReload}>
              刷新
            </Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              注册能力
            </Button>
          </Space>
        )}
      />

      <Modal
        title="注册能力"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={submitCreate}
        okText="创建"
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
      >
        <Form form={form} layout="vertical" requiredMark={false} style={{ marginTop: 12 }}>
          <Form.Item
            label="能力标识（slug）"
            name="slug"
            rules={[
              { required: true, message: '请输入 slug' },
              { pattern: /^[a-z0-9-]{1,64}$/, message: '只允许小写字母、数字、连字符（1–64）' },
            ]}
          >
            <Input placeholder="form-mate" />
          </Form.Item>
          <Form.Item label="名称" name="name">
            <Input placeholder="填表助手" />
          </Form.Item>
          <Form.Item label="说明" name="description">
            <Input.TextArea rows={2} placeholder="一句话说明这个能力做什么" />
          </Form.Item>
          <Form.Item label="认证方式" name="authMode" rules={[{ required: true }]}>
            <Select options={AUTH_MODES} />
          </Form.Item>
          <Form.Item label="路由（可选）" name="route" extra="留空自动生成 /bizbridge/cap/<slug>/">
            <Input placeholder="/bizbridge/cap/form-mate/" />
          </Form.Item>
        </Form>
      </Modal>

      <Drawer
        title={detail === null ? '能力详情' : `${detail.name || detail.slug} · ${detail.slug}`}
        size="80%"
        open={detail !== null}
        onClose={() => setDetail(null)}
        destroyOnHidden
      >
        {detail !== null && (
          <CapabilityDetail
            capability={detail}
            onChanged={() => {
              reload()
            }}
            onDeleted={() => {
              setDetail(null)
              reload()
            }}
          />
        )}
      </Drawer>
    </>
  )
}
