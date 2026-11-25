import { useCallback, useEffect, useState } from 'react'
import { Button, Card, DatePicker, Flex, Input, Select, Space, Table, Typography } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import dayjs from 'dayjs'
import { api } from '../api'

const { Text } = Typography

export default function Quota() {
  const [loading, setLoading] = useState(false)
  const [rows, setRows] = useState([])
  const [clients, setClients] = useState([])
  const [clientId, setClientId] = useState('')
  const [day, setDay] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const body = { action: 'list', limit: 500 }
      if (clientId !== '') body.clientId = clientId
      if (day !== '') body.day = day
      const payload = await api('/quota', body)
      setRows(Array.isArray(payload?.items) ? payload.items : [])
    } finally {
      setLoading(false)
    }
  }, [clientId, day])

  useEffect(() => {
    void (async () => {
      try {
        const payload = await api('/clients', { action: 'list' })
        setClients(Array.isArray(payload?.items) ? payload.items : [])
      } catch {
        setClients([])
      }
    })()
  }, [])

  useEffect(() => {
    void load().catch(() => setRows([]))
  }, [load])

  const dayValue = day === '' ? null : dayjs(day)

  return (
    <Card size="small" styles={{ body: { padding: '12px 12px 0' } }}>
      <Flex justify="flex-end" gap={8} style={{ marginBottom: 12 }}>
        <Space>
          <Select
            allowClear
            showSearch
            placeholder="按客户端过滤"
            style={{ width: 200 }}
            value={clientId === '' ? undefined : clientId}
            onChange={(value) => setClientId(value ?? '')}
            options={clients.map((client) => ({
              label: client.client_id,
              value: client.client_id,
            }))}
          />
          <DatePicker
            placeholder="按天过滤（UTC）"
            value={dayValue}
            onChange={(value) => setDay(value === null ? '' : value.format('YYYY-MM-DD'))}
          />
          <Button icon={<ReloadOutlined />} onClick={() => void load()}>
            刷新
          </Button>
        </Space>
      </Flex>
      <Space direction="vertical" style={{ width: '100%' }} size={8}>
        <Table
          size="small"
          rowKey={(row) => `${row.client_id}:${row.capability_id}:${row.day}`}
          loading={loading}
          dataSource={rows}
          pagination={{ pageSize: 50, showSizeChanger: false }}
          columns={[
            {
              title: '客户端',
              dataIndex: 'client_id',
              width: 180,
              render: (v) => <span className="biz-mono">{v}</span>,
            },
            {
              title: '能力 ID',
              dataIndex: 'capability_id',
              width: 130,
              render: (v) => <span className="biz-mono">{v}</span>,
            },
            {
              title: '日期（UTC）',
              dataIndex: 'day',
              width: 140,
              render: (v) => <span className="biz-mono">{v}</span>,
            },
            { title: '调用次数', dataIndex: 'calls', width: 120 },
            { title: 'tokens', dataIndex: 'tokens', width: 120 },
          ]}
        />
      </Space>
    </Card>
  )
}
