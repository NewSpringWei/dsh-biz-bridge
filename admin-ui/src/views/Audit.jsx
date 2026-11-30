import { useState } from 'react'
import { Button, Input, Select, Space, Tag, Typography } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import { PagedTable } from '../table'
import { api } from '../api'
import { formatDetail, formatTime } from '../format'

const { Text } = Typography

const RESULT_OPTIONS = [
  { label: 'ok', value: 'ok' },
  { label: 'deny', value: 'deny' },
  { label: 'error', value: 'error' },
]

function resultTag(value) {
  if (value === 'ok') return <Tag color="green">ok</Tag>
  if (value === 'deny') return <Tag color="orange">deny</Tag>
  return <Tag color="red">{value}</Tag>
}

const columns = [
  {
    title: '时间',
    dataIndex: 'at',
    width: 190,
    render: (v) => <span className="biz-mono">{formatTime(v)}</span>,
  },
  { title: '动作', dataIndex: 'action', width: 200 },
  {
    title: '对象',
    dataIndex: 'target',
    width: 220,
    render: (v) => v ?? '—',
  },
  { title: '发起者', dataIndex: 'actor', width: 120 },
  { title: '结果', dataIndex: 'result', width: 90, render: resultTag },
  {
    title: '明细',
    dataIndex: 'detail',
    ellipsis: true,
    render: (v) => (
      <span className="biz-mono" style={{ fontSize: 12 }}>
        {formatDetail(v)}
      </span>
    ),
  },
]

export default function Audit() {
  const [actionFilter, setActionFilter] = useState('')
  const [resultFilter, setResultFilter] = useState('')

  return (
    <PagedTable
      rowKey="id"
      columns={columns}
      deps={[actionFilter, resultFilter]}
      toolbar={
        <Space wrap>
          <Input
            placeholder="按动作过滤，如 client."
            allowClear
            style={{ width: 200 }}
            value={actionFilter}
            onChange={(event) => setActionFilter(event.target.value)}
          />
          <Select
            allowClear
            placeholder="结果"
            style={{ width: 120 }}
            value={resultFilter === '' ? undefined : resultFilter}
            onChange={(value) => setResultFilter(value ?? '')}
            options={RESULT_OPTIONS}
          />
          <Text type="secondary" style={{ fontSize: 12 }}>
            服务端分页，每页 20 条
          </Text>
        </Space>
      }
      actions={(reload) => (
        <Button icon={<ReloadOutlined />} onClick={reload}>
          刷新
        </Button>
      )}
      fetchPage={async ({ page, pageSize }) => {
        const body = { action: 'page', page, pageSize }
        if (actionFilter.trim() !== '') body.actionLike = actionFilter.trim()
        if (resultFilter !== '') body.result = resultFilter
        const payload = await api('/audit', body)
        return {
          rows: Array.isArray(payload?.items) ? payload.items : [],
          total: payload?.total ?? 0,
        }
      }}
    />
  )
}
