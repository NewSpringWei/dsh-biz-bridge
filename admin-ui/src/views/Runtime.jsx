import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  App as AntdApp,
  Button,
  Card,
  Col,
  DatePicker,
  Descriptions,
  Drawer,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Row,
  Select,
  Space,
  Table,
  Tag,
} from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import { PagedTable } from '../table'
import { api } from '../api'
import { Section } from '../section'
import { formatDetail, formatTime } from '../format'

const { RangePicker } = DatePicker

const STATUS_OPTIONS = [
  { value: 'received', label: 'received（已接收）' },
  { value: 'queued', label: 'queued（排队）' },
  { value: 'processing', label: 'processing（处理中）' },
  { value: 'completed', label: 'completed（完成）' },
  { value: 'failed', label: 'failed（失败）' },
  { value: 'cancelled', label: 'cancelled（已取消）' },
]

const TYPE_OPTIONS = [
  { value: 'stream', label: 'stream' },
  { value: 'callback', label: 'callback' },
]

const STATUS_COLOR = {
  received: 'blue',
  queued: 'gold',
  processing: 'processing',
  completed: 'green',
  failed: 'red',
  cancelled: 'default',
}

const pct = (value) => (typeof value === 'number' ? `${(value * 100).toFixed(0)}%` : '—')

function StatCell({ title, value, suffix }) {
  return (
    <div>
      <div className="biz-muted" style={{ fontSize: 12 }}>
        {title}
      </div>
      <div style={{ fontSize: 22, fontWeight: 600, marginTop: 4 }}>
        {value}
        {suffix ? (
          <span className="biz-muted" style={{ fontSize: 12, marginLeft: 4 }}>
            {suffix}
          </span>
        ) : null}
      </div>
    </div>
  )
}

/** 运行区：运行统计 + 任务检索/详情/日志/会话消息 + 管理动作。 */
export default function Runtime() {
  const { message } = AntdApp.useApp()
  const tableRef = useRef(null)
  const [stats, setStats] = useState(null)
  const [clients, setClients] = useState([])
  const [filters, setFilters] = useState({
    client_id: undefined,
    status: undefined,
    type: undefined,
    biz_id: undefined,
    range: null,
  })
  const [detail, setDetail] = useState(null)
  const [detailOpen, setDetailOpen] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [priorityDraft, setPriorityDraft] = useState(0)
  const [sessions, setSessions] = useState(null)
  const [sessionOpen, setSessionOpen] = useState(false)
  const [sessionLoading, setSessionLoading] = useState(false)

  const loadStats = useCallback(async () => {
    try {
      setStats(await api('/stats'))
    } catch (err) {
      message.error(`统计加载失败：${err.message}`)
    }
  }, [message])

  useEffect(() => {
    void loadStats()
    api('/clients', { action: 'list' })
      .then((result) =>
        setClients(
          (result.items ?? []).map((row) => ({
            value: row.client_id,
            label: `${row.client_id}${row.display_name ? `（${row.display_name}）` : ''}`,
          })),
        ),
      )
      .catch(() => setClients([]))
  }, [loadStats])

  const searchParams = useMemo(() => {
    const params = { action: 'list' }
    if (filters.client_id) params.client_id = filters.client_id
    if (filters.status) params.status = filters.status
    if (filters.type) params.type = filters.type
    if (filters.biz_id) params.biz_id = filters.biz_id
    if (filters.range && filters.range[0] && filters.range[1]) {
      params.start_time = filters.range[0].toISOString()
      params.end_time = filters.range[1].toISOString()
    }
    return params
  }, [filters])

  const runAction = async (action, row, extra = {}) => {
    try {
      const result = await api('/tasks', {
        action,
        task_id: row.task_id,
        ...extra,
      })
      message.success(`${action} 已提交`)
      tableRef.current?.reload()
      void loadStats()
      if (action === 'cancel' || action === 'replay' || action === 'redeliver') {
        setDetail((prev) => (prev && prev.task_id === row.task_id ? { ...prev, ...result } : prev))
      }
      return result
    } catch (err) {
      message.error(`${action} 失败：${err.message}`)
      return null
    }
  }

  const openDetail = async (row) => {
    setDetailOpen(true)
    setDetailLoading(true)
    setDetail(null)
    try {
      setDetail(await api('/tasks', { action: 'detail', task_id: row.task_id }))
    } catch (err) {
      message.error(`详情加载失败：${err.message}`)
    } finally {
      setDetailLoading(false)
    }
  }

  const openSessions = async (row) => {
    setSessionOpen(true)
    setSessionLoading(true)
    setSessions({
      session_id: row.session_id ?? row.task_id,
      total: 0,
      messages: [],
      page: 1,
      page_size: 50,
    })
    try {
      setSessions(
        await api('/session-msgs', {
          task_id: row.task_id,
          page: 1,
          page_size: 50,
        }),
      )
    } catch (err) {
      message.error(`会话消息加载失败：${err.message}`)
    } finally {
      setSessionLoading(false)
    }
  }

  const submitPriority = async () => {
    if (!detail) return
    await runAction('priority', detail, { priority: priorityDraft })
  }

  const columns = [
    {
      title: '任务',
      dataIndex: 'task_id',
      ellipsis: true,
      width: 190,
      render: (_, row) => (
        <span className="biz-mono" style={{ fontSize: 12 }}>
          {row.task_id}
        </span>
      ),
    },
    { title: '客户端', dataIndex: 'client_id', width: 110 },
    { title: 'biz_id', dataIndex: 'biz_id', width: 120, ellipsis: true },
    {
      title: '类型',
      dataIndex: 'type',
      width: 90,
      render: (_, row) => <Tag>{row.type}</Tag>,
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 110,
      render: (_, row) => <Tag color={STATUS_COLOR[row.status] ?? 'default'}>{row.status}</Tag>,
    },
    { title: '优先级', dataIndex: 'priority', width: 80 },
    {
      title: '创建时间',
      dataIndex: 'created_at',
      width: 150,
      render: (_, row) => formatTime(row.created_at),
    },
    {
      title: '更新时间',
      dataIndex: 'updated_at',
      width: 150,
      render: (_, row) => formatTime(row.updated_at),
    },
    {
      title: '操作',
      width: 210,
      render: (_, row) => {
        const busy = row.status === 'received' || row.status === 'queued' || row.status === 'processing'
        const isCallback = row.type === 'callback'
        return (
          <Space size={4}>
            {[
              <a key="detail" onClick={() => void openDetail(row)}>
                详情
              </a>,
              busy ? (
                <Popconfirm
                  key="cancel"
                  title={`取消任务 ${row.task_id}？`}
                  description="处理中任务会中止 live agent。"
                  onConfirm={() => runAction('cancel', row)}
                >
                  <a>取消</a>
                </Popconfirm>
              ) : null,
              isCallback && !busy ? (
                <a key="replay" onClick={() => void runAction('replay', row)}>
                  重放
                </a>
              ) : null,
              isCallback && !busy ? (
                <a key="redeliver" onClick={() => void runAction('redeliver', row)}>
                  重投
                </a>
              ) : null,
              <a key="session" onClick={() => void openSessions(row)}>
                会话
              </a>,
            ].filter(Boolean)}
          </Space>
        )
      },
    },
  ]

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small" styles={{ body: { padding: '16px 0' } }}>
        <Row>
          {[
            {
              title: 'stream 任务',
              value: stats?.tasks?.stream?.total ?? '—',
              suffix: stats ? `成功率 ${pct(stats.tasks.stream.success_rate)}` : '',
            },
            {
              title: 'callback 任务',
              value: stats?.tasks?.callback?.total ?? '—',
              suffix: stats ? `成功率 ${pct(stats.tasks.callback.success_rate)}` : '',
            },
            {
              title: '排队 / 处理中',
              value: stats ? `${stats.queue.queued} / ${stats.queue.processing}` : '—',
              suffix: stats ? `回调失败 ${stats.callback.callback_failed}` : '',
            },
            {
              title: '回调失败',
              value: stats?.callback?.callback_failed ?? '—',
              suffix: stats ? `平均重试 ${stats.callback.avg_retry_count}` : '',
            },
          ].map((item, index) => (
            <Col
              span={6}
              key={item.title}
              style={{
                padding: '0 24px',
                borderRight: index < 3 ? '1px solid rgba(0, 0, 0, 0.06)' : undefined,
              }}
            >
              <StatCell {...item} />
            </Col>
          ))}
        </Row>
      </Card>

      <PagedTable
        ref={tableRef}
        rowKey="task_id"
        columns={columns}
        deps={[searchParams]}
        toolbar={
          <Space wrap>
            <Select
              allowClear
              placeholder="客户端"
              style={{ width: 150 }}
              options={clients}
              value={filters.client_id}
              onChange={(client_id) => setFilters((prev) => ({ ...prev, client_id }))}
            />
            <Select
              allowClear
              placeholder="状态"
              style={{ width: 170 }}
              options={STATUS_OPTIONS}
              value={filters.status}
              onChange={(status) => setFilters((prev) => ({ ...prev, status }))}
            />
            <Select
              allowClear
              placeholder="类型"
              style={{ width: 110 }}
              options={TYPE_OPTIONS}
              value={filters.type}
              onChange={(type) => setFilters((prev) => ({ ...prev, type }))}
            />
            <Input
              allowClear
              placeholder="biz_id"
              style={{ width: 140 }}
              value={filters.biz_id}
              onChange={(event) => setFilters((prev) => ({ ...prev, biz_id: event.target.value }))}
            />
            <RangePicker
              showTime
              value={filters.range}
              onChange={(range) => setFilters((prev) => ({ ...prev, range }))}
            />
            <Button
              icon={<ReloadOutlined />}
              onClick={() => {
                void tableRef.current?.reload()
                void loadStats()
              }}
            >
              刷新
            </Button>
          </Space>
        }
        sizeChanger
        fetchPage={async ({ page, pageSize }) => {
          try {
            const result = await api('/tasks', {
              ...searchParams,
              page,
              page_size: pageSize,
            })
            return { rows: result.tasks ?? [], total: result.total ?? 0 }
          } catch (err) {
            message.error(`任务列表加载失败：${err.message}`)
            return { rows: [], total: 0 }
          }
        }}
      />

      <Drawer
        title={detail ? `任务详情 · ${detail.task_id}` : '任务详情'}
        size={860}
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        loading={detailLoading}
        destroyOnHidden
      >
        {detail ? (
          <Space direction="vertical" size={24} style={{ width: '100%' }}>
            <Descriptions
              size="small"
              column={2}
              bordered
              items={[
                { key: 'client', label: '客户端', children: detail.client_id },
                { key: 'biz', label: 'biz_id', children: detail.biz_id ?? '—' },
                { key: 'type', label: '类型', children: detail.type },
                {
                  key: 'status',
                  label: '状态',
                  children: <Tag color={STATUS_COLOR[detail.status] ?? 'default'}>{detail.status}</Tag>,
                },
                {
                  key: 'session',
                  label: '业务会话 ID',
                  children: (
                    <span className="biz-mono" style={{ fontSize: 12 }}>
                      {detail.session_id}
                    </span>
                  ),
                },
                {
                  key: 'replay',
                  label: '重放序号',
                  children: detail.replay_seq ?? '—',
                },
                { key: 'priority', label: '优先级', children: detail.priority },
                {
                  key: 'retry',
                  label: '重试次数',
                  children: detail.retry_count ?? '—',
                },
                {
                  key: 'created',
                  label: '创建',
                  children: formatTime(detail.created_at),
                },
                {
                  key: 'updated',
                  label: '更新',
                  children: formatTime(detail.updated_at),
                },
                {
                  key: 'completed',
                  label: '完成',
                  children: formatTime(detail.completed_at),
                },
                {
                  key: 'callback',
                  label: '回调地址',
                  span: 2,
                  children: (
                    <span className="biz-mono" style={{ fontSize: 12 }}>
                      {detail.callback_url ?? '—'}
                    </span>
                  ),
                },
                {
                  key: 'usage',
                  label: '用量',
                  span: 2,
                  children: (
                    <span className="biz-mono" style={{ fontSize: 12 }}>
                      {formatDetail(detail.usage)}
                    </span>
                  ),
                },
                {
                  key: 'error',
                  label: '错误',
                  span: 2,
                  children: detail.error_message ?? '—',
                },
              ]}
            />

            <Section title="入参 / 结果">
              <div className="biz-muted" style={{ fontSize: 12, marginBottom: 4 }}>
                params
              </div>
              <pre className="biz-stream" style={{ minHeight: 0, maxHeight: 200 }}>
                {formatDetail(detail.params)}
              </pre>
              <div className="biz-muted" style={{ fontSize: 12, margin: '12px 0 4px' }}>
                result
              </div>
              <pre className="biz-stream" style={{ minHeight: 0, maxHeight: 200 }}>
                {formatDetail(detail.result)}
              </pre>
            </Section>

            <Section title="提示词">
              <pre className="biz-stream" style={{ minHeight: 0, maxHeight: 200 }}>
                {detail.prompt || '—'}
              </pre>
            </Section>

            <Section
              title="任务日志"
              extra={
                detail.status === 'queued' ? (
                  <Space>
                    <InputNumber
                      min={0}
                      max={100}
                      value={priorityDraft}
                      onChange={(value) => setPriorityDraft(value ?? 0)}
                      size="small"
                    />
                    <Button size="small" onClick={() => void submitPriority()}>
                      设置优先级
                    </Button>
                  </Space>
                ) : null
              }
            >
              <LogTable taskId={detail.task_id} />
            </Section>
          </Space>
        ) : null}
      </Drawer>

      <Modal
        title={sessions ? `会话消息 · ${sessions.session_id}` : '会话消息'}
        open={sessionOpen}
        onCancel={() => setSessionOpen(false)}
        footer={null}
        size={860}
        loading={sessionLoading}
        destroyOnHidden
      >
        {sessions ? (
          <Table
            size="small"
            rowKey={(row, index) => String(row.seq ?? index)}
            dataSource={sessions.messages}
            pagination={{ defaultPageSize: 20, showSizeChanger: true }}
            columns={[
              { title: 'seq', dataIndex: 'seq', width: 70 },
              { title: '角色', dataIndex: 'role', width: 90 },
              {
                title: '内容',
                dataIndex: 'text',
                render: (value) => <div style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{value}</div>,
              },
            ]}
          />
        ) : null}
      </Modal>
    </Space>
  )
}

/** 日志表：独立分页，避免详情抽屉里再放一个受控表格。 */
function LogTable({ taskId }) {
  const [rows, setRows] = useState([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  const { message } = AntdApp.useApp()

  const load = useCallback(
    async (nextPage = 1) => {
      setLoading(true)
      try {
        const result = await api('/tasks', {
          action: 'logs',
          task_id: taskId,
          page: nextPage,
          page_size: 20,
        })
        setRows(result.logs ?? [])
        setTotal(result.total ?? 0)
        setPage(nextPage)
      } catch (err) {
        message.error(`日志加载失败：${err.message}`)
      } finally {
        setLoading(false)
      }
    },
    [message, taskId],
  )

  useEffect(() => {
    void load(1)
  }, [load])

  return (
    <Table
      size="small"
      rowKey="id"
      loading={loading}
      dataSource={rows}
      onChange={(pagination) => void load(pagination.current ?? 1)}
      pagination={{
        current: page,
        pageSize: 20,
        total,
        showSizeChanger: false,
      }}
      columns={[
        {
          title: '时间',
          dataIndex: 'created_at',
          width: 150,
          render: (value) => formatTime(value),
        },
        { title: '阶段', dataIndex: 'stage', width: 120 },
        {
          title: '消息',
          dataIndex: 'message',
          render: (value) => <div style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{value}</div>,
        },
        {
          title: '元数据',
          dataIndex: 'metadata',
          width: 200,
          render: (value) => (
            <span className="biz-mono" style={{ fontSize: 11 }}>
              {formatDetail(value)}
            </span>
          ),
        },
      ]}
    />
  )
}
