/**
 * 接入说明（主导航页面）：平台固定 API + 能力接入 API + 管理面。
 * 数据源为 GET /bizbridge/api/v1/admin/docs（服务端 describeApiSurface），前端不维护硬编码路由表。
 * 三类接口按分组拆成顶部 tab，一次只展开一类；每组自带说明、注意事项与请求样例。
 */
import { useEffect, useMemo, useState } from 'react'
import { Alert, Button, Card, Space, Tabs, Tag, Typography } from 'antd'
import { api } from '../api.js'
import { LocalTable } from '../table'
import { Section } from '../section'

const { Text } = Typography

function GroupPanel({ group }) {
  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Text type="secondary" style={{ fontSize: 12 }}>
        {group.summary}
      </Text>
      <LocalTable
        showIndex={false}
        rowKey={(record) => `${record.method} ${record.path}`}
        dataSource={group.routes}
        columns={[
          {
            title: '方法',
            dataIndex: 'method',
            width: 72,
            render: (value) => <Tag color={value === 'GET' ? 'blue' : 'green'}>{value}</Tag>,
          },
          {
            title: '路径',
            dataIndex: 'path',
            render: (value) => (
              <span className="biz-mono" style={{ fontSize: 12 }}>
                {value}
              </span>
            ),
          },
          {
            title: '认证',
            dataIndex: 'auth',
            width: 150,
            render: (value) => <Tag>{value}</Tag>,
          },
          { title: '说明', dataIndex: 'note' },
        ]}
      />
      {(group.notes ?? []).length > 0 && (
        <Alert
          type="info"
          showIcon
          title={
            <ul style={{ margin: 0, paddingInlineStart: 18 }}>
              {group.notes.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          }
        />
      )}
      {(group.samples ?? []).length > 0 && (
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          {group.samples.map((sample) => (
            <Section key={sample.title} title={sample.title}>
              <pre className="biz-stream" style={{ maxHeight: 320 }}>
                {sample.body}
              </pre>
            </Section>
          ))}
        </Space>
      )}
    </Space>
  )
}

export default function ApiDocs() {
  const [groups, setGroups] = useState([])
  const [activeKey, setActiveKey] = useState('')
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    api('/docs', {}, { silent: true })
      .then((result) => {
        if (!alive) return
        const list = result.groups ?? []
        setGroups(list)
        setActiveKey((prev) => (prev === '' ? (list[0]?.key ?? '') : prev))
      })
      .catch(() => {
        if (!alive) return
        setGroups([])
        setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [])

  const activeGroup = useMemo(
    () => groups.find((group) => group.key === activeKey) ?? groups[0],
    [groups, activeKey],
  )

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card
        size="small"
        title="实现参考（静态页面）"
        extra={
          <Text type="secondary" style={{ fontSize: 12 }}>
            纯前端单文件，可直接看签名与流式/回调的 JS 实现
          </Text>
        }
      >
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            下面是第一方参考实现：无构建、无框架，一个 HTML + 一个 JS，适合直接读代码对照签名与流式/回调的完整链路。
            页面不带站点导航，也不作为日常联调入口——联调请用「接入测试」（进程内代调用，浏览器不留私钥）。
          </Text>
          <Space size={8} wrap>
            <Button href="/bizbridge/static/client.html" target="_blank" rel="noreferrer">
              接入实现参考（client.html）
            </Button>
          </Space>
        </Space>
      </Card>

      <Card size="small">
        {failed ? (
          <Text type="secondary">接口说明加载失败：需要有管理员会话（或服务端未提供 /admin/docs）。</Text>
        ) : groups.length === 0 ? (
          <Text type="secondary">正在加载接口说明…</Text>
        ) : (
          <Tabs
            activeKey={activeGroup?.key}
            onChange={setActiveKey}
            items={groups.map((group) => ({
              key: group.key,
              label: (
                <Space size={6}>
                  {group.title}
                  <Tag style={{ marginInlineEnd: 0 }}>{group.routes.length}</Tag>
                </Space>
              ),
              children: <GroupPanel group={group} />,
            }))}
          />
        )}
      </Card>
    </Space>
  )
}