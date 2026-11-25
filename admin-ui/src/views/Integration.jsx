/**
 * 接入测试（P5.x R7）：业务系统对接联调。
 *
 * - 流式试跑：进程内代调用业务 SSE 链路（选已授权的 client，零私钥）
 * - 回调试跑：入队 + 回调追踪
 * - 模型目录：从宿主 LLM 注册表实时投影，供表单选择 provider/model
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Col,
  Form,
  Input,
  InputNumber,
  Radio,
  Row,
  Select,
  Space,
  Tabs,
  Tag,
  Typography,
  App as AntApp,
} from 'antd'
import { PlayCircleOutlined, StopOutlined, ReloadOutlined } from '@ant-design/icons'
import { api, streamApi } from '../api.js'
import { formatTime } from '../format.js'

const { Text } = Typography

function randomId(prefix) {
  const stamp = Date.now().toString(36)
  const noise = Math.random().toString(36).slice(2, 6)
  return `${prefix}-${stamp}${noise}`
}

export default function Integration() {
  const { message } = AntApp.useApp()
  const [clients, setClients] = useState([])
  const [clientId, setClientId] = useState(undefined)
  const [catalog, setCatalog] = useState({ providers: [] })

  const [streamForm] = Form.useForm()
  const [mode, setMode] = useState('stream')
  const [running, setRunning] = useState(false)
  const [events, setEvents] = useState([])
  const abortRef = useRef(null)

  const [callbackForm] = Form.useForm()
  const [enqueued, setEnqueued] = useState(null)
  const [traceTaskId, setTraceTaskId] = useState('')
  const [trace, setTrace] = useState(null)
  const [autoTrace, setAutoTrace] = useState(false)

  useEffect(() => {
    let alive = true
    api('/clients', { action: 'list' })
      .then((result) => {
        if (!alive) return
        const list = (result.items ?? []).filter((item) => item.status === 'active')
        setClients(list)
        if (list.length > 0) setClientId((prev) => prev ?? list[0].client_id)
      })
      .catch((error) => message.error(error.message))
    api('/integration/models')
      .then((result) => alive && setCatalog(result))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [message])

  useEffect(() => {
    if (!autoTrace || traceTaskId === '') return undefined
    let alive = true
    const tick = async () => {
      try {
        const result = await api('/integration/callback-trace', {
          task_id: traceTaskId,
        })
        if (alive) setTrace(result)
      } catch {
        /* 轮询失败静默，等下一次 */
      }
    }
    tick()
    const timer = setInterval(tick, 2000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [autoTrace, traceTaskId])

  const selectedClient = useMemo(() => clients.find((item) => item.client_id === clientId), [clients, clientId])
  const providers = catalog.providers ?? []
  const providerModels = useMemo(() => {
    const provider = streamForm.getFieldValue('provider')
    const hit = providers.find((item) => item.id === provider)
    return hit?.models ?? []
  }, [providers, streamForm])

  const scopes = selectedClient?.scope ?? []

  const startStream = async () => {
    const values = await streamForm.validateFields()
    const body = {
      clientId,
      session_id: values.sessionId,
      biz_id: values.bizId,
      prompt: values.prompt,
      params: {
        provider: values.provider,
        model: values.model,
        reasoning_effort: values.reasoningEffort,
        max_tokens: values.maxTokens,
      },
    }
    setEvents([])
    setRunning(true)
    const controller = new AbortController()
    abortRef.current = controller
    try {
      await streamApi('/integration/stream', body, {
        signal: controller.signal,
        onEvent: (event) => setEvents((prev) => [...prev, event]),
      })
    } catch (error) {
      if (error.name !== 'AbortError') message.error(error.message)
    } finally {
      setRunning(false)
      abortRef.current = null
    }
  }

  const stopStream = () => {
    abortRef.current?.abort()
    message.info('已断开流式连接')
  }

  const submitCallback = async () => {
    const values = await callbackForm.validateFields()
    try {
      const result = await api('/integration/callback', {
        clientId,
        session_id: values.sessionId,
        biz_id: values.bizId,
        prompt: values.prompt,
        callback_url: values.callbackUrl,
        priority: values.priority ?? 0,
      })
      setEnqueued(result)
      setTraceTaskId(result.task_id)
      message.success('已入队')
    } catch (error) {
      message.error(error.message)
    }
  }

  const fillTestReceiver = async () => {
    const base = window.location.origin
    callbackForm.setFieldValue('callbackUrl', `${base}/bizbridge/api/v1/callback-test/receive`)
  }

  const queryTrace = async () => {
    if (traceTaskId === '') return
    try {
      setTrace(await api('/integration/callback-trace', { task_id: traceTaskId }))
    } catch (error) {
      message.error(error.message)
    }
  }

  const output = events
    .map((event) => {
      if (event.event === 'chunk' || event.event === 'reasoning') return event.content
      if (event.event === 'raw') return event.content
      return `\n[${event.event}] ${JSON.stringify(event)}\n`
    })
    .join('')

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small">
        <Space wrap>
          <Text type="secondary">代调用身份</Text>
          <Select
            style={{ width: 220 }}
            value={clientId}
            onChange={setClientId}
            options={clients.map((item) => ({
              value: item.client_id,
              label: item.client_id,
            }))}
            placeholder="选择业务客户端"
          />
          <Text type="secondary">已登记 scope：</Text>
          {scopes.length === 0 ? <Tag>无</Tag> : scopes.map((scope) => <Tag key={scope}>{scope}</Tag>)}
          <Alert
            type="info"
            showIcon
            style={{ flex: 1, minWidth: 260 }}
            title="后台代调用：请求在进程内直达既有处理链，浏览器里不留任何私钥。只会模拟该客户端已登记的 scope。"
          />
        </Space>
      </Card>

      <Tabs
        activeKey={mode}
        onChange={setMode}
        items={[
          { key: 'stream', label: '流式响应' },
          { key: 'callback', label: '回调响应' },
        ]}
      />

      {mode === 'stream' ? (
        <Row gutter={16}>
          <Col span={24}>
            <Card
              size="small"
              title="流式试跑（stream）"
              extra={
                <Space>
                  <Button
                    type="primary"
                    icon={<PlayCircleOutlined />}
                    disabled={running || !clientId || !scopes.includes('stream')}
                    onClick={startStream}
                  >
                    开始流式
                  </Button>
                  <Button icon={<StopOutlined />} disabled={!running} onClick={stopStream}>
                    断开
                  </Button>
                </Space>
              }
            >
              <Form
                form={streamForm}
                layout="vertical"
                initialValues={{
                  sessionId: randomId('session'),
                  bizId: randomId('biz'),
                  prompt: '用三句话介绍你自己。',
                }}
              >
                <Row gutter={16}>
                  <Col span={12}>
                    <Form.Item name="sessionId" label="session_id" rules={[{ required: true }]}>
                      <Input />
                    </Form.Item>
                  </Col>
                  <Col span={12}>
                    <Form.Item name="bizId" label="biz_id" rules={[{ required: true }]}>
                      <Input />
                    </Form.Item>
                  </Col>
                </Row>
                <Form.Item name="prompt" label="prompt" rules={[{ required: true }]}>
                  <Input.TextArea autoSize={{ minRows: 3, maxRows: 8 }} />
                </Form.Item>
                <Row gutter={16}>
                  <Col span={8}>
                    <Form.Item name="provider" label="provider">
                      <Select
                        allowClear
                        placeholder="跟随默认"
                        options={providers.map((item) => ({
                          value: item.id,
                          label: `${item.name ?? item.id}`,
                        }))}
                        onChange={() => streamForm.setFieldValue('model', undefined)}
                      />
                    </Form.Item>
                  </Col>
                  <Col span={8}>
                    <Form.Item name="model" label="model">
                      <Select
                        allowClear
                        placeholder="跟随默认"
                        options={providerModels.map((m) => ({
                          value: m.id,
                          label: m.name ?? m.id,
                        }))}
                      />
                    </Form.Item>
                  </Col>
                  <Col span={4}>
                    <Form.Item name="reasoningEffort" label="reasoning">
                      <Select
                        allowClear
                        placeholder="默认"
                        options={['minimal', 'low', 'medium', 'high'].map((v) => ({
                          value: v,
                          label: v,
                        }))}
                      />
                    </Form.Item>
                  </Col>
                  <Col span={4}>
                    <Form.Item name="maxTokens" label="max_tokens">
                      <InputNumber style={{ width: '100%' }} min={1} placeholder="默认" />
                    </Form.Item>
                  </Col>
                </Row>
              </Form>
              <div className="biz-stream" aria-live="polite">
                {output === '' ? <Text type="secondary">输出会实时出现在这里。</Text> : output}
              </div>
            </Card>
          </Col>
        </Row>
      ) : (
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            title="测试接收地址"
            description="“填入测试接收地址”填的是本插件端口上的 /api/v1/callback-test/receive：它只接受本插件调度器的投递（每次启动随机内部令牌，外部无法写入伪造记录）。入队后可在右侧「回调追踪」查看投递记录。"
          />
          <Row gutter={16}>
            <Col span={14}>
              <Card
                size="small"
                title="回调试跑（callback）"
                extra={
                  <Button type="primary" disabled={!clientId || !scopes.includes('callback')} onClick={submitCallback}>
                    入队
                  </Button>
                }
              >
                <Form
                  form={callbackForm}
                  layout="vertical"
                  initialValues={{
                    sessionId: randomId('session'),
                    bizId: randomId('biz'),
                    prompt: '给出一份季度经营摘要。',
                    priority: 0,
                  }}
                >
                  <Form.Item name="callbackUrl" label="callback_url" rules={[{ required: true }]}>
                    <Input
                      placeholder="https://your-host/callback"
                      addonAfter={
                        <Button type="link" size="small" style={{ padding: 0 }} onClick={fillTestReceiver}>
                          填入测试接收地址
                        </Button>
                      }
                    />
                  </Form.Item>
                  <Form.Item name="prompt" label="prompt" rules={[{ required: true }]}>
                    <Input.TextArea autoSize={{ minRows: 2, maxRows: 6 }} />
                  </Form.Item>
                  <Row gutter={16}>
                    <Col span={12}>
                      <Form.Item name="sessionId" label="session_id" rules={[{ required: true }]}>
                        <Input />
                      </Form.Item>
                    </Col>
                    <Col span={6}>
                      <Form.Item name="bizId" label="biz_id" rules={[{ required: true }]}>
                        <Input />
                      </Form.Item>
                    </Col>
                    <Col span={6}>
                      <Form.Item name="priority" label="优先级">
                        <InputNumber style={{ width: '100%' }} min={0} />
                      </Form.Item>
                    </Col>
                  </Row>
                </Form>
                {enqueued !== null && (
                  <Alert type="success" showIcon title={`已入队：${enqueued.task_id}`} description={enqueued.message} />
                )}
              </Card>
            </Col>
            <Col span={10}>
              <Card
                size="small"
                title="回调追踪"
                extra={
                  <Space>
                    <Radio.Group
                      size="small"
                      value={autoTrace}
                      onChange={(event) => setAutoTrace(event.target.value)}
                      options={[
                        { value: false, label: '手动' },
                        { value: true, label: '每 2 秒' },
                      ]}
                      optionType="button"
                    />
                    <Button size="small" icon={<ReloadOutlined />} onClick={queryTrace}>
                      查询
                    </Button>
                  </Space>
                }
              >
                <Space.Compact style={{ width: '100%' }}>
                  <Input
                    placeholder="task_id"
                    value={traceTaskId}
                    onChange={(event) => setTraceTaskId(event.target.value.trim())}
                  />
                </Space.Compact>
                <div style={{ marginTop: 12 }}>
                  {trace === null ? (
                    <Text type="secondary">粘贴 task_id 后查询调度器写入测试接收器的投递记录。</Text>
                  ) : (
                    <Space direction="vertical" size={6} style={{ width: '100%' }}>
                      <Space wrap>
                        <Tag color={trace.received ? 'green' : 'default'}>
                          {trace.received ? '已收到回调' : '尚未收到'}
                        </Tag>
                        {trace.task_status !== null && <Tag>任务 {trace.task_status}</Tag>}
                        {trace.received_at !== undefined && (
                          <Text type="secondary">{formatTime(trace.received_at)}</Text>
                        )}
                      </Space>
                      {trace.result !== undefined && trace.received && (
                        <pre className="biz-stream" style={{ maxHeight: 160 }}>
                          {JSON.stringify(trace.result, null, 2)}
                        </pre>
                      )}
                    </Space>
                  )}
                </div>
              </Card>
            </Col>
          </Row>
        </Space>
      )}
    </Space>
  )
}
