import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Button,
  Card,
  Checkbox,
  Col,
  DatePicker,
  Descriptions,
  Drawer,
  Empty,
  Flex,
  Row,
  Select,
  Space,
  Statistic,
  Table,
  Tag,
  Typography,
} from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import dayjs from 'dayjs'
import { api } from '../api'
import { formatTime } from '../format'
import { LocalTable, usePagedTable, withRowIndex } from '../table'

const { Text } = Typography
const { RangePicker } = DatePicker

/** 默认统计窗口（天，含今天）。 */
const DEFAULT_DAYS = 10

/** 浏览器时区偏移（分钟，东八区 +480）：后端按它把 UTC 分桶重算成本地日。 */
function tzOffsetMinutes() {
  return -new Date().getTimezoneOffset()
}

function count(value) {
  return <span className="biz-mono">{Number(value || 0).toLocaleString('zh-CN')}</span>
}

function emptyTotals() {
  return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0 }
}

function addRow(acc, row) {
  return {
    calls: acc.calls + (Number(row.calls) || 0),
    input: acc.input + (Number(row.input_tokens) || 0),
    output: acc.output + (Number(row.output_tokens) || 0),
    cacheRead: acc.cacheRead + (Number(row.cache_read_tokens) || 0),
    cacheWrite: acc.cacheWrite + (Number(row.cache_write_tokens) || 0),
    tokens: acc.tokens + (Number(row.tokens) || 0),
  }
}

function totalsOf(rows) {
  return rows.reduce(addRow, emptyTotals())
}

/** 模型 usage 兼容 camelCase 与 snake_case。 */
function usageValue(usage, camel, snake) {
  if (usage === null || usage === undefined) return 0
  const raw = usage[camel] !== undefined ? usage[camel] : usage[snake]
  return Number(raw) || 0
}

function usageCount(usage, camel, snake) {
  return <span className="biz-mono">{usageValue(usage, camel, snake).toLocaleString('zh-CN')}</span>
}

const requestColumns = [
  {
    title: '时间',
    dataIndex: 'created_at',
    width: 180,
    render: (v) => <span className="biz-mono">{formatTime(v)}</span>,
  },
  {
    title: '类型',
    dataIndex: 'type',
    width: 100,
    render: (v) => (v === 'callback' ? <Tag color="purple">回调</Tag> : <Tag color="blue">流式</Tag>),
  },
  {
    title: '状态',
    dataIndex: 'status',
    width: 130,
    render: (v) => {
      const color = v === 'completed' ? 'green' : v === 'failed' || v === 'callback_failed' ? 'red' : 'default'
      return <Tag color={color}>{v}</Tag>
    },
  },
  {
    title: '输入 tokens',
    width: 130,
    align: 'right',
    render: (_, row) => usageCount(row.usage, 'inputTokens', 'input_tokens'),
  },
  {
    title: '输出 tokens',
    width: 130,
    align: 'right',
    render: (_, row) => usageCount(row.usage, 'outputTokens', 'output_tokens'),
  },
  {
    title: '总 tokens',
    width: 130,
    align: 'right',
    render: (_, row) => usageCount(row.usage, 'totalTokens', 'total_tokens'),
  },
]

/** 抽屉里的当日请求明细：服务端分页，每页 20 条。 */
function RequestPane({ clientId, day }) {
  const { total, offset, tableProps } = usePagedTable(
    async ({ page, pageSize }) => {
      const payload = await api('/quota', {
        action: 'requests',
        clientId,
        day,
        page,
        pageSize,
        tzOffsetMinutes: tzOffsetMinutes(),
      })
      return { rows: Array.isArray(payload?.items) ? payload.items : [], total: payload?.total ?? 0 }
    },
    { deps: [clientId, day] },
  )
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Text type="secondary" style={{ fontSize: 12 }}>
        共 {total} 条请求；时间按本地时区展示。
      </Text>
      <Table rowKey="id" columns={withRowIndex(requestColumns, offset)} scroll={{ x: 800 }} {...tableProps} />
    </Space>
  )
}

function dayColumns(onOpen) {
  return [
    {
      title: '日期',
      dataIndex: 'day',
      width: 130,
      render: (v) => <span className="biz-mono">{v}</span>,
    },
    { title: '调用次数', dataIndex: 'calls', width: 110, align: 'right', render: count },
    { title: '输入 tokens', dataIndex: 'input_tokens', width: 130, align: 'right', render: count },
    { title: '输出 tokens', dataIndex: 'output_tokens', width: 130, align: 'right', render: count },
    { title: '缓存读', dataIndex: 'cache_read_tokens', width: 120, align: 'right', render: count },
    { title: '缓存写', dataIndex: 'cache_write_tokens', width: 120, align: 'right', render: count },
    { title: '总 tokens', dataIndex: 'tokens', width: 140, align: 'right', render: count },
    {
      title: '操作',
      key: 'actions',
      width: 90,
      render: (_, row) => (
        <Button type="link" size="small" onClick={() => onOpen(row)}>
          明细
        </Button>
      ),
    },
  ]
}

function ClientBlock({ client, rows, onOpenDetail }) {
  const totals = useMemo(() => totalsOf(rows), [rows])
  return (
    <Card
      size="small"
      title={
        <Space size={8}>
          <span className="biz-mono">{client}</span>
          <Tag color="blue">{rows.length} 天</Tag>
        </Space>
      }
      extra={
        <Space size={16} wrap>
          <Text type="secondary" style={{ fontSize: 12 }}>
            调用 <Text strong>{count(totals.calls)}</Text> 次
          </Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            总 tokens <Text strong>{count(totals.tokens)}</Text>
          </Text>
        </Space>
      }
    >
      <LocalTable
        rowKey="day"
        dataSource={rows}
        columns={dayColumns(onOpenDetail)}
        scroll={{ x: 900 }}
      />
    </Card>
  )
}

export default function Quota() {
  const [loading, setLoading] = useState(false)
  const [rows, setRows] = useState([])
  const [clients, setClients] = useState([])
  const [clientId, setClientId] = useState('')
  const [fullMode, setFullMode] = useState(false)
  const [range, setRange] = useState([dayjs().subtract(DEFAULT_DAYS - 1, 'day'), dayjs()])
  const [detail, setDetail] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const body = { action: 'summary', tzOffsetMinutes: tzOffsetMinutes() }
      if (clientId !== '') body.clientId = clientId
      if (!fullMode && range !== null && range[0] !== null && range[1] !== null) {
        body.from = range[0].format('YYYY-MM-DD')
        body.to = range[1].format('YYYY-MM-DD')
      }
      const payload = await api('/quota', body)
      setRows(Array.isArray(payload?.items) ? payload.items : [])
    } finally {
      setLoading(false)
    }
  }, [clientId, fullMode, range])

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

  const grouped = useMemo(() => {
    const byClient = new Map()
    for (const row of rows) {
      const list = byClient.get(row.client_id) ?? []
      list.push(row)
      byClient.set(row.client_id, list)
    }
    return Array.from(byClient.entries())
      .map(([client, list]) => ({
        client,
        rows: list.slice().sort((a, b) => String(b.day).localeCompare(String(a.day))),
      }))
      .sort((a, b) => a.client.localeCompare(b.client))
  }, [rows])

  const totals = useMemo(() => totalsOf(rows), [rows])
  const rangeLabel = fullMode
    ? '全量'
    : range !== null && range[0] !== null && range[1] !== null
      ? range[0].format('YYYY-MM-DD') + ' ~ ' + range[1].format('YYYY-MM-DD')
      : '全部时间'

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <Card size="small">
        <Flex justify="space-between" align="center" wrap gap={12} style={{ marginBottom: 12 }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {rangeLabel} · 按客户端统计（不含能力维度；点击每日行「明细」在抽屉里查看当日请求）
          </Text>
          <Space wrap>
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
            <RangePicker
              allowClear={false}
              disabled={fullMode}
              value={fullMode ? null : range}
              onChange={(value) => {
                if (value !== null && value[0] !== null && value[1] !== null) setRange(value)
              }}
            />
            <Checkbox checked={fullMode} onChange={(event) => setFullMode(event.target.checked)}>
              全量查询
            </Checkbox>
            <Button icon={<ReloadOutlined />} onClick={() => void load()}>
              刷新
            </Button>
          </Space>
        </Flex>
        <Row gutter={12}>
          {[
            { title: '调用次数', value: totals.calls },
            { title: '输入 tokens', value: totals.input },
            { title: '输出 tokens', value: totals.output },
            { title: '缓存读', value: totals.cacheRead },
            { title: '缓存写', value: totals.cacheWrite },
            { title: '总 tokens', value: totals.tokens },
          ].map((item) => (
            <Col flex={1} key={item.title}>
              <Statistic title={item.title} value={item.value} loading={loading} />
            </Col>
          ))}
        </Row>
        <Text type="secondary" style={{ fontSize: 12 }}>
          用量按本地自然日聚合：调用次数在发起时计数（含平台流式/回调与能力对话，失败任务也计），tokens
          在任务完成时按模型 usage 累加；默认展示近 {DEFAULT_DAYS} 天，选中「全量查询」统计全部历史。
        </Text>
      </Card>
      {grouped.length === 0 ? (
        <Card size="small">
          <Empty description={loading ? '加载中…' : '所选范围内没有用量记录'} />
        </Card>
      ) : (
        grouped.map((group) => (
          <ClientBlock key={group.client} client={group.client} rows={group.rows} onOpenDetail={setDetail} />
        ))
      )}

      <Drawer
        title={detail === null ? '每日明细' : detail.client_id + ' · ' + detail.day + ' 明细'}
        width={880}
        open={detail !== null}
        onClose={() => setDetail(null)}
        destroyOnHidden
      >
        {detail !== null ? (
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Descriptions
              size="small"
              bordered
              column={3}
              items={[
                { key: 'calls', label: '调用次数', children: count(detail.calls) },
                { key: 'input', label: '输入 tokens', children: count(detail.input_tokens) },
                { key: 'output', label: '输出 tokens', children: count(detail.output_tokens) },
                { key: 'cacheRead', label: '缓存读', children: count(detail.cache_read_tokens) },
                { key: 'cacheWrite', label: '缓存写', children: count(detail.cache_write_tokens) },
                { key: 'tokens', label: '总 tokens', children: count(detail.tokens) },
              ]}
            />
            <RequestPane clientId={detail.client_id} day={detail.day} />
          </Space>
        ) : null}
      </Drawer>
    </div>
  )
}
