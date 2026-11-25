import { useCallback, useEffect, useState } from 'react'
import { App as AntdApp, Button, Layout, Space, Spin, Tabs, Tag, Typography } from 'antd'
import {
  ApiOutlined,
  BarChartOutlined,
  DashboardOutlined,
  FileSearchOutlined,
  LogoutOutlined,
  TeamOutlined,
  ThunderboltOutlined,
  LinkOutlined,
  ToolOutlined,
} from '@ant-design/icons'
import { logout, probeSession, setSessionExpiredHandler } from './api'
import LoginView from './views/LoginView'
import Overview from './views/Overview'
import Clients from './views/Clients'
import Capabilities from './views/Capabilities'
import Audit from './views/Audit'
import Runtime from './views/Runtime'
import Integration from './views/Integration'
import Tools from './views/Tools'
import Quota from './views/Quota'

const { Header, Content } = Layout
const { Title, Text } = Typography

const TAB_HINTS = {
  overview: '概览：规模指标、最近审计与接入地址',
  runtime: '运行：检索任务、查看详情与日志，执行取消/重放/重投',
  audit: '审计：只追加不修改，detail 里的密码/令牌/公钥与内部会话 ID 写入时已脱敏',
  quota: '用量：只记录不拦截，BFF 每轮记 1 次 calls，token 由宿主回传后累加，按 UTC 天分桶',
  clients: '客户端：登记 RSA 公钥与 scope，scope 决定可调用的接口组',
  capabilities: '能力：制品版本、提示词模板与发布状态',
  integration: '接入测试：以选定客户端身份在进程内代调用，浏览器不留私钥',
  tools: '工具：密钥对、模型同步、时间换算与接入说明',
}

export default function App() {
  const { message } = AntdApp.useApp()
  const [checking, setChecking] = useState(true)
  const [tabKey, setTabKey] = useState('overview')
  const [authed, setAuthed] = useState(false)
  const [confirming, setConfirming] = useState(false)

  const recheck = useCallback(async () => {
    setChecking(true)
    try {
      const ok = await probeSession()
      setAuthed(ok)
    } catch {
      setAuthed(false)
    } finally {
      setChecking(false)
    }
  }, [])

  useEffect(() => {
    setSessionExpiredHandler(() => {
      setAuthed(false)
      message.warning('会话已失效，请重新登录')
    })
    void recheck()
  }, [message, recheck])

  const signOut = async () => {
    setConfirming(true)
    try {
      await logout()
    } catch {
      // 忽略：cookie 可能已过期
    } finally {
      setConfirming(false)
      setAuthed(false)
    }
  }

  if (checking) {
    return (
      <div style={{ minHeight: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <Spin tip="正在检查会话…" />
      </div>
    )
  }

  if (!authed) {
    return <LoginView onSuccess={recheck} />
  }

  const items = [
    { key: 'overview', label: <span><DashboardOutlined /> 概览</span>, children: <Overview /> },
    { key: 'runtime', label: <span><ThunderboltOutlined /> 运行</span>, children: <Runtime /> },
    { key: 'audit', label: <span><FileSearchOutlined /> 审计</span>, children: <Audit /> },
    { key: 'quota', label: <span><BarChartOutlined /> 用量</span>, children: <Quota /> },
    { key: 'clients', label: <span><TeamOutlined /> 客户端</span>, children: <Clients /> },
    { key: 'capabilities', label: <span><ApiOutlined /> 能力</span>, children: <Capabilities /> },
    { key: 'integration', label: <span><LinkOutlined /> 接入测试</span>, children: <Integration /> },
    { key: 'tools', label: <span><ToolOutlined /> 工具</span>, children: <Tools /> },
  ]

  return (
    <Layout style={{ minHeight: '100%' }}>
      <Header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingInline: 24,
        }}
      >
        <Space size={10}>
          <Title level={5} style={{ margin: 0 }}>
            业务桥接 · 管理台
          </Title>
          <Tag color="blue">独立管理面</Tag>
          <Text type="secondary" style={{ fontSize: 12 }}>
            仅限本机/内网
          </Text>
        </Space>
        <Space>
          <Button icon={<LogoutOutlined />} loading={confirming} onClick={signOut} size="small">
            登出
          </Button>
        </Space>
      </Header>
      <Content style={{ padding: '0 24px 24px' }}>
        <Tabs
          items={items}
          destroyOnHidden={false}
          tabBarExtraContent={<Text type="secondary" style={{ fontSize: 12 }}>{TAB_HINTS[tabKey]}</Text>}
          onChange={setTabKey}
          activeKey={tabKey}
        />
      </Content>
    </Layout>
  )
}
