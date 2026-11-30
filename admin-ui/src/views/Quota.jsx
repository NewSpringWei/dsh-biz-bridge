import { useCallback, useEffect, useState } from 'react'
import { Button, Card, DatePicker, Flex, Select, Space, Table, Typography } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import dayjs from 'dayjs'
import { api } from '../api'

const { Text } = Typography

/** 当前加载行的合计。 */
function totalOf(rows) {
  return rows.reduce(
    (acc, row) => ({
      calls: acc.calls + (Number(row.calls) || 0),
      input: acc.input + (Number(row.input_tokens) || 0),
      output: acc.output + (Number(row.output_tokens) || 0),
      cacheRead: acc.cacheRead + (Number(row.cache_read_tokens) || 0),
      cacheWrite: acc.cacheWrite + (Number(row.cache_write_tokens) || 0),
      tokens: acc.tokens + (Number(row.tokens) || 0),
    }),
    { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0 },
  )
}

function count(value) {
  return <span className="biz-mono">{Number(value || 0).toLocaleString('zh-CN')}</span>
}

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
  const totals = totalOf(rows)

  const columns = [
    {
      title: '客户端',
      dataIndex: 'client_id',
      width: 160,
      render: (v) => <span className="biz-mono">{v}</span>,
    },
    {
      title: '能力 ID',
      dataIndex: 'capability_id',
      width: 90,
      render: (v) => <span className="biz-mono">{v}</span>,
    },
    {
      title: '日期（UTC）',
      dataIndex: 'day',
      width: 120,
      render: (v) => <span className="biz-mono">{v}</span>,
    },
    { title: '调用次数', dataIndex: 'calls', width: 100, align: 'right', render: count },
    { title: '输入 tokens', dataIndex: 'input_tokens', width: 120, align: 'right', render: count },
    { title: '输出 tokens', dataIndex: 'output_tokens', width: 120, align: 'right', render: count },
    { title: '缓存读', dataIndex: 'cache_read_tokens', width: 110, align: 'right', render: count },
    { title: '缓存写', dataIndex: 'cache_write_tokens', width: 110, align: 'right', render: count },
    { title: '总 tokens', dataIndex: 'tokens', width: 130, align: 'right', render: count },
  ]

  const summary = () => (
    <Table.Summary.Row>
      <Table.Summary.Cell index={0}>合计</Table.Summary.Cell>
      <Table.Summary.Cell index={1} />
      <Table.Summary.Cell index={2} />
      <Table.Summary.Cell index={3} align="right">{count(totals.calls)}</Table.Summary.Cell>
      <Table.Summary.Cell index={4} align="right">{count(totals.input)}</Table.Summary.Cell>
      <Table.Summary.Cell index={5} align="right">{count(totals.output)}</Table.Summary.Cell>
      <Table.Summary.Cell index={6} align="right">{count(totals.cacheRead)}</Table.Summary.Cell>
      <Table.Summary.Cell index={7} align="right">{count(totals.cacheWrite)}</Table.Summary.Cell>
      <Table.Summary.Cell index={8} align="right">{count(totals.tokens)}</Table.Summary.Cell>
    </Table.Summary.Row>
  )

  return (
    <Card size="small" styles={{ body: { padding: '12px 12px 0' } }}>
      <Flex justify="space-between" align="center" wrap gap={12} style={{ marginBottom: 12 }}>
        <Space size={16} wrap>
          <Text>
            调用 <Text strong>{count(totals.calls)}</Text> 次
          </Text>
          <Text type="secondary">
            输入 {count(totals.input)} · 输出 {count(totals.output)} · 缓存读 {count(totals.cacheRead)} · 缓存写 {count(totals.cacheWrite)}
          </Text>
          <Text>
            总计 <Text strong>{count(totals.tokens)}</Text> tokens
          </Text>
        </Space>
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
        <Text type="secondary" style={{ fontSize: 12 }}>
          用量按 UTC 自然日聚合：调用次数在发起对话时计数，tokens 在对话完成时按模型 usage 累加。
        </Text>
        <Table
          size="small"
          rowKey={(row) => `${row.client_id}:${row.capability_id}:${row.day}`}
          loading={loading}
          dataSource={rows}
          pagination={{ pageSize: 50, showSizeChanger: false }}
          columns={columns}
          summary={summary}
          scroll={{ x: 1000 }}
        />
      </Space>
    </Card>
  )
}