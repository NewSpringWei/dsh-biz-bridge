import { useCallback, useEffect, useState } from 'react'
import { App as AntdApp, Button, Layout, Menu, Space, Spin, Tag, Typography } from 'antd'
import {
  ApiOutlined,
  BarChartOutlined,
  DashboardOutlined,
  FileSearchOutlined,
  FileTextOutlined,
  LinkOutlined,
  LogoutOutlined,
  TeamOutlined,
  ThunderboltOutlined,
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
import ApiDocs from './views/ApiDocs'
import Tools from './views/Tools'
import Quota from './views/Quota'

const { Header, Content, Sider } = Layout
const { Title, Text } = Typography

const PAGES = {
  overview: {
    title: '概览',
    hint: '规模指标、最近审计与接入地址',
    element: <Overview />,
  },
  runtime: {
    title: '运行',
    hint: '检索任务、查看详情与日志，执行取消/重放/重投',
    element: <Runtime />,
  },
  audit: {
    title: '审计',
    hint: '只追加不修改，detail 里的密码/令牌/公钥与内部会话 ID 写入时已脱敏',
    element: <Audit />,
  },
  quota: {
    title: '用量',
    hint: '只记录不拦截，BFF 每轮记 1 次 calls，token 由宿主回传后累加，按 UTC 天分桶',
    element: <Quota />,
  },
  clients: {
    title: '客户端',
    hint: '登记 RSA 公钥与 scope，scope 决定可调用的接口组',
    element: <Clients />,
  },
  capabilities: {
    title: '能力',
    hint: '制品版本、提示词模板与发布状态',
    element: <Capabilities />,
  },
  integration: {
    title: '接入测试',
    hint: '流式/回调代调用与能力接口测试：以选定客户端身份在进程内代调用，浏览器不留私钥',
    element: <Integration />,
  },
  apidocs: {
    title: '接入说明',
    hint: '平台固定 API 与能力接入 API，含签名口径与请求样例',
    element: <ApiDocs />,
  },
  tools: {
    title: '工具',
    hint: '密钥对、模型同步与时间换算',
    element: <Tools />,
  },
}

const MENU_ITEMS = [
  {
    type: 'group',
    label: '观测',
    children: [
      { key: 'overview', icon: <DashboardOutlined />, label: '概览' },
      { key: 'runtime', icon: <ThunderboltOutlined />, label: '运行' },
      { key: 'audit', icon: <FileSearchOutlined />, label: '审计' },
      { key: 'quota', icon: <BarChartOutlined />, label: '用量' },
    ],
  },
  {
    type: 'group',
    label: '配置',
    children: [
      { key: 'clients', icon: <TeamOutlined />, label: '客户端' },
      { key: 'capabilities', icon: <ApiOutlined />, label: '能力' },
    ],
  },
  {
    type: 'group',
    label: '开发',
    children: [
      { key: 'integration', icon: <LinkOutlined />, label: '接入测试' },
      { key: 'apidocs', icon: <FileTextOutlined />, label: '接入说明' },
      { key: 'tools', icon: <ToolOutlined />, label: '工具' },
    ],
  },
]

export default function App() {
  const { message } = AntdApp.useApp()
  const [checking, setChecking] = useState(true)
  const [activeKey, setActiveKey] = useState('overview')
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
      <div
        style={{
          minHeight: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Spin tip="正在检查会话…" />
      </div>
    )
  }

  if (!authed) {
    return <LoginView onSuccess={recheck} />
  }

  const page = PAGES[activeKey] ?? PAGES.overview

  return (
    <Layout style={{ height: '100vh', overflow: 'hidden' }}>
      <Sider
        width={200}
        theme="light"
        style={{ height: '100vh', overflowY: 'auto', borderInlineEnd: '1px solid rgba(0, 0, 0, 0.06)' }}
      >
        <div style={{ padding: '16px 16px 8px' }}>
          <Title level={5} style={{ margin: 0 }}>
            业务桥接 · 管理台
          </Title>
          <Space size={6} wrap style={{ marginTop: 8 }}>
            <Tag color="blue" style={{ marginInlineEnd: 0 }}>
              独立管理面
            </Tag>
            <Text type="secondary" style={{ fontSize: 12 }}>
              仅限本机/内网
            </Text>
          </Space>
        </div>
        <Menu
          mode="inline"
          selectedKeys={[activeKey]}
          onClick={({ key }) => setActiveKey(key)}
          items={MENU_ITEMS}
          style={{ borderInlineEnd: 'none' }}
        />
      </Sider>

      <Layout style={{ minWidth: 0, overflow: 'hidden' }}>
        <Header
          style={{
            background: '#ffffff',
            borderBottom: '1px solid rgba(0, 0, 0, 0.06)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingInline: 24,
            flex: '0 0 auto',
          }}
        >
          <Text strong style={{ fontSize: 15 }}>
            {page.title}
          </Text>
          <Space size={16}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              {page.hint}
            </Text>
            <Button icon={<LogoutOutlined />} loading={confirming} onClick={signOut} size="small">
              登出
            </Button>
          </Space>
        </Header>
        <Content style={{ padding: 24, overflowY: 'auto', minHeight: 0 }}>{page.element}</Content>
      </Layout>
    </Layout>
  )
}
