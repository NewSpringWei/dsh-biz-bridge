import { formatDetail, formatTime } from '../format'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Card, Flex, Input, Segmented, Select, Space, Table, Tag, Typography } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import { api } from '../api'

const { Text } = Typography

const LIMITS = [50, 200, 500]

export default function Audit() {
  const [limit, setLimit] = useState(200)
  const [loading, setLoading] = useState(false)
  const [rows, setRows] = useState([])
  const [action, setAction] = useState('')
  const [result, setResult] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const payload = await api('/audit', { action: 'tail', limit })
      setRows(Array.isArray(payload?.items) ? payload.items : [])
    } finally {
      setLoading(false)
    }
  }, [limit])

  useEffect(() => {
    void load().catch(() => setRows([]))
  }, [load])

  const filtered = useMemo(() => {
    return rows.filter((row) => {
      if (action !== '' && !String(row.action ?? '').includes(action)) return false
      if (result !== '' && row.result !== result) return false
      return true
    })
  }, [rows, action, result])

  const resultTag = (value) => {
    if (value === 'ok') return <Tag color="green">ok</Tag>
    if (value === 'deny') return <Tag color="orange">deny</Tag>
    return <Tag color="red">{value}</Tag>
  }

  return (
    <Card size="small" styles={{ body: { padding: '12px 12px 0' } }}>
      <Flex justify="flex-end" gap={8} style={{ marginBottom: 12 }}>
        <Space>
          <Input
            placeholder="按动作过滤，如 client."
            allowClear
            style={{ width: 200 }}
            value={action}
            onChange={(event) => setAction(event.target.value)}
          />
          <Select
            allowClear
            placeholder="结果"
            style={{ width: 120 }}
            value={result === '' ? undefined : result}
            onChange={(value) => setResult(value ?? '')}
            options={[
              { label: 'ok', value: 'ok' },
              { label: 'deny', value: 'deny' },
              { label: 'error', value: 'error' },
            ]}
          />
          <Segmented options={LIMITS} value={limit} onChange={(value) => setLimit(Number(value))} />
          <Button icon={<ReloadOutlined />} onClick={() => void load()}>
            刷新
          </Button>
        </Space>
      </Flex>
      <Table
        size="small"
        rowKey="id"
        loading={loading}
        dataSource={filtered}
        pagination={{ pageSize: 50, showSizeChanger: false }}
        footer={() => (
          <Text type="secondary" style={{ fontSize: 12 }}>
            共 {filtered.length} 条
          </Text>
        )}
        columns={[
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
        ]}
      />
    </Card>
  )
}
