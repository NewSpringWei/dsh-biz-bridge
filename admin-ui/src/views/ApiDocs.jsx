/**
 * 接入说明（主导航页面）：平台固定 API + 能力接入 API。
 * 数据源为 GET /bizbridge/api/v1/admin/docs（服务端 describeApiSurface），前端不维护硬编码路由表。
 */
import { useEffect, useState } from 'react'
import { Alert, Button, Card, Space, Table, Tag, Typography } from 'antd'
import { api } from '../api.js'
import { Section } from '../section'

const { Text } = Typography

export default function ApiDocs() {
  const [groups, setGroups] = useState([])

  useEffect(() => {
    let alive = true
    api('/docs', {}, { silent: true })
      .then((result) => alive && setGroups(result.groups ?? []))
      .catch(() => alive && setGroups([]))
    return () => {
      alive = false
    }
  }, [])

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card
        size="small"
        title="实现参考（静态页面）"
        extra={
          <Text type="secondary" style={{ fontSize: 12 }}>
            纯前端单文件，可直接看签名与请求的 JS 实现
          </Text>
        }
      >
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            下面是早先的第一方参考实现：无构建、无框架，一个 HTML + 一个 JS，适合直接读代码对照签名与流式/回调的完整链路。
            日常联调仍建议用「接入测试」（进程内代调用，浏览器不留私钥）。
          </Text>
          <Space size={8} wrap>
            <Button
              href="/bizbridge/static/client.html"
              target="_blank"
              rel="noreferrer"
            >
              接入实现参考（client.html）
            </Button>
            <Button
              href="/bizbridge/static/utils.html"
              target="_blank"
              rel="noreferrer"
            >
              工具实现参考（utils.html）
            </Button>
            <Button href="/bizbridge/static/" target="_blank" rel="noreferrer" type="link">
              静态页目录
            </Button>
          </Space>
        </Space>
      </Card>
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        {groups.length === 0 && <Text type="secondary">正在加载接口说明…</Text>}
        {groups.map((group) => (
          <Card
            key={group.key}
            size="small"
            title={group.title}
            extra={
              <Text type="secondary" style={{ fontSize: 12 }}>
                {group.summary}
              </Text>
            }
          >
            <Table
              size="small"
              rowKey={(record) => `${record.method} ${record.path}`}
              pagination={false}
              dataSource={group.routes}
              columns={[
                {
                  title: '方法',
                  dataIndex: 'method',
                  width: 72,
                  render: (value) => <Tag color={value === 'GET' ? 'blue' : 'default'}>{value}</Tag>,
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
                style={{ marginTop: 16 }}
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
              <Space direction="vertical" size={16} style={{ width: '100%', marginTop: 16 }}>
                {group.samples.map((sample) => (
                  <Section key={sample.title} title={sample.title}>
                    <pre className="biz-stream" style={{ maxHeight: 220 }}>
                      {sample.body}
                    </pre>
                  </Section>
                ))}
              </Space>
            )}
          </Card>
        ))}
      </Space>
    </Space>
  )
}
