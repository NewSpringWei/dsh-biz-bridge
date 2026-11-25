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

export default function App() {
  const { message } = AntdApp.useApp()
  const [checking, setChecking] = useState(true)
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
    { key: 'integration', label: <span><LinkOutlined /> 接入测试</span>, children: <Integration /> },
    { key: 'clients', label: <span><TeamOutlined /> 客户端</span>, children: <Clients /> },
    { key: 'capabilities', label: <span><ApiOutlined /> 能力</span>, children: <Capabilities /> },
    { key: 'audit', label: <span><FileSearchOutlined /> 审计</span>, children: <Audit /> },
    { key: 'quota', label: <span><BarChartOutlined /> 用量</span>, children: <Quota /> },
    { key: 'tools', label: <span><ToolOutlined /> 工具</span>, children: <Tools /> },
  ]

  return (
    <Layout style={{ minHeight: '100%' }}>
      <Header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingInline: 20,
          borderBottom: '1px solid rgba(0,0,0,0.06)',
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
      <Content style={{ padding: '16px 20px 28px' }}>
        <Tabs items={items} destroyInactiveTabPane={false} />
      </Content>
    </Layout>
  )
}
