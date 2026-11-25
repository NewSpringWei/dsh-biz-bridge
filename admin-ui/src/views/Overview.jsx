import { formatTime } from '../format'
import { useEffect, useState } from 'react'
import { Card, Col, Row, Statistic, Table, Tag, Typography } from 'antd'
import { api } from '../api'

const { Text } = Typography

function resultTag(result) {
  if (result === 'ok') return <Tag color="green">ok</Tag>
  if (result === 'deny') return <Tag color="orange">deny</Tag>
  return <Tag color="red">{result}</Tag>
}

export default function Overview() {
  const [state, setState] = useState({ loading: true, clients: 0, capabilities: 0, audit: [], usage: 0 })

  useEffect(() => {
    let alive = true
    const run = async () => {
      const [clients, capabilities, audit, quota] = await Promise.all([
        api('/clients', { action: 'list' }),
        api('/capabilities', { action: 'list', page: 1, pageSize: 1 }),
        api('/audit', { action: 'tail', limit: 8 }),
        api('/quota', { action: 'list', limit: 500 }),
      ])
      if (!alive) return
      const usageRows = Array.isArray(quota?.items) ? quota.items : []
      setState({
        loading: false,
        clients: Array.isArray(clients?.items) ? clients.items.length : 0,
        capabilities: typeof capabilities?.total === 'number' ? capabilities.total : 0,
        audit: Array.isArray(audit?.items) ? audit.items : [],
        usage: usageRows.reduce((sum, row) => sum + (Number(row.calls) || 0), 0),
      })
    }
    run().catch(() => {
      if (alive) setState((prev) => ({ ...prev, loading: false }))
    })
    return () => {
      alive = false
    }
  }, [])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <Row gutter={16}>
        <Col span={6}>
          <Card size="small">
            <Statistic title="客户端" value={state.clients} />
          </Card>
        </Col>
        <Col span={6}>
          <Card size="small">
            <Statistic title="能力" value={state.capabilities} />
          </Card>
        </Col>
        <Col span={6}>
          <Card size="small">
            <Statistic title="累计调用（用量表）" value={state.usage} />
          </Card>
        </Col>
        <Col span={6}>
          <Card size="small">
            <Statistic title="审计记录（最近）" value={state.audit.length} suffix="条" />
          </Card>
        </Col>
      </Row>

      <Card
        size="small"
        title="最近审计"
        extra={<Text type="secondary" style={{ fontSize: 12 }}>倒序，最多 8 条</Text>}
      >
        <Table
          size="small"
          rowKey="id"
          pagination={false}
          loading={state.loading}
          dataSource={state.audit}
          columns={[
            { title: '时间', dataIndex: 'at', width: 180, render: (v) => <span className="biz-mono">{formatTime(v)}</span> },
            { title: '动作', dataIndex: 'action', width: 180 },
            { title: '对象', dataIndex: 'target', width: 200, render: (v) => v ?? '—' },
            { title: '发起者', dataIndex: 'actor', width: 120 },
            { title: '结果', dataIndex: 'result', width: 90, render: resultTag },
          ]}
        />
      </Card>

      <Card size="small" title="SDK 与接口">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
          <Text>
            SDK：<span className="biz-mono">/bizbridge/cap/&lt;client&gt;/&lt;capability&gt;/sdk.js?fp=&lt;sha256:…&gt;</span>
          </Text>
          <Text>
            BFF：<span className="biz-mono">POST /bizbridge/cap/&lt;client&gt;/&lt;capability&gt;/chat</span>（body 外层 bff/req/1）
          </Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            同域反向代理接入；不开放跨域。浏览器请求需携带 SDK 指纹，服务端先比对发布制品、再调用业务系统的阻断式确认地址。
          </Text>
        </div>
      </Card>
    </div>
  )
}
