import { formatTime } from '../format'
import { useEffect, useState } from 'react'
import { Card, Col, Descriptions, Row, Statistic, Tag, Typography } from 'antd'
import { api } from '../api'
import { LocalTable } from '../table'

const { Text } = Typography

function resultTag(result) {
  if (result === 'ok') return <Tag color="green">ok</Tag>
  if (result === 'deny') return <Tag color="orange">deny</Tag>
  return <Tag color="red">{result}</Tag>
}

export default function Overview() {
  const [state, setState] = useState({
    loading: true,
    clients: 0,
    capabilities: 0,
    audit: [],
    usageCalls: 0,
    usageTokens: 0,
  })

  useEffect(() => {
    let alive = true
    const run = async () => {
      const [clients, capabilities, audit, quota] = await Promise.all([
        api('/clients', { action: 'list' }),
        api('/capabilities', { action: 'list', page: 1, pageSize: 1 }),
        api('/audit', { action: 'tail', limit: 8 }),
        api('/quota', { action: 'summary', tzOffsetMinutes: -new Date().getTimezoneOffset() }),
      ])
      if (!alive) return
      const usageRows = Array.isArray(quota?.items) ? quota.items : []
      setState({
        loading: false,
        clients: Array.isArray(clients?.items) ? clients.items.length : 0,
        capabilities: typeof capabilities?.total === 'number' ? capabilities.total : 0,
        audit: Array.isArray(audit?.items) ? audit.items : [],
        usageCalls: usageRows.reduce((sum, row) => sum + (Number(row.calls) || 0), 0),
        usageTokens: usageRows.reduce((sum, row) => sum + (Number(row.tokens) || 0), 0),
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
      <Card size="small" styles={{ body: { padding: '16px 0' } }}>
        <Row>
          {[
            { title: '客户端', value: state.clients },
            { title: '能力', value: state.capabilities },
            { title: '累计调用', value: state.usageCalls },
            { title: '累计 tokens', value: state.usageTokens },
            { title: '最近审计', value: state.audit.length, suffix: '条' },
          ].map((item, index, items) => (
            <Col
              flex={1}
              key={item.title}
              style={{
                padding: '0 24px',
                borderRight: index < items.length - 1 ? '1px solid rgba(0, 0, 0, 0.06)' : undefined,
              }}
            >
              <Statistic title={item.title} value={item.value} suffix={item.suffix} loading={state.loading} />
            </Col>
          ))}
        </Row>
      </Card>

      <Card
        size="small"
        title="最近审计"
        extra={
          <Text type="secondary" style={{ fontSize: 12 }}>
            倒序，最多 8 条
          </Text>
        }
      >
        <LocalTable
          rowKey="id"
          loading={state.loading}
          dataSource={state.audit}
          columns={[
            {
              title: '时间',
              dataIndex: 'at',
              width: 180,
              render: (v) => <span className="biz-mono">{formatTime(v)}</span>,
            },
            { title: '动作', dataIndex: 'action', width: 160 },
            {
              title: '对象',
              dataIndex: 'target',
              width: 320,
              render: (v) => v ?? '—',
            },
            { title: '发起者', dataIndex: 'actor', width: 120 },
            { title: '结果', dataIndex: 'result', render: resultTag },
          ]}
        />
      </Card>

      <Card size="small" title="接入地址">
        <Descriptions
          size="small"
          column={1}
          items={[
            {
              key: 'sdk',
              label: 'SDK',
              children: (
                <span className="biz-mono">
                  /bizbridge/cap/&lt;client&gt;/&lt;capability&gt;/sdk.js?fp=&lt;sha256:…&gt;
                </span>
              ),
            },
            {
              key: 'bff',
              label: 'BFF',
              children: (
                <>
                  <span className="biz-mono">POST /bizbridge/cap/&lt;client&gt;/&lt;capability&gt;/chat</span>
                  <Text type="secondary" style={{ marginLeft: 8 }}>
                    外层 bff/req/1
                  </Text>
                </>
              ),
            },
          ]}
        />
        <Text type="secondary" style={{ fontSize: 12 }}>
          同域反向代理接入，不开放跨域。浏览器请求需携带 SDK
          指纹，服务端先比对已发布制品，再调用业务系统的阻断式确认地址。
        </Text>
      </Card>
    </div>
  )
}
