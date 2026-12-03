/**
 * 接入测试（P5.x R7）：业务系统对接联调。
 *
 * - 流式试跑：进程内代调用业务 SSE 链路（选已授权的 client，零私钥）
 * - 回调试跑：入队 + 回调追踪，上面是测试内容、下面是追踪
 * - 能力接口测试：核对 SDK 生效制品与指纹，浏览器直传附件后代调用能力对话
 *
 * 模型不由管理台指定：能力对话使用 client 上锁定的模型，平台流式/回调跟随宿主默认。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  App as AntApp,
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
} from 'antd'
import { PlayCircleOutlined, StopOutlined, ReloadOutlined, UploadOutlined } from '@ant-design/icons'
import { api, streamApi } from '../api.js'
import { formatTime } from '../format.js'

const { Text } = Typography

function randomId(prefix) {
  const stamp = Date.now().toString(36)
  const noise = Math.random().toString(36).slice(2, 6)
  return prefix + '-' + stamp + noise
}

/** 带「生成」按钮的 id 输入：Form.Item 会注入 value/onChange。 */
function IdInput({ value, onChange, prefix, placeholder }) {
  return (
    <Space.Compact style={{ width: '100%' }}>
      <Input value={value} placeholder={placeholder} onChange={(event) => onChange?.(event.target.value)} />
      <Button onClick={() => onChange?.(randomId(prefix))}>生成</Button>
    </Space.Compact>
  )
}

/** session_id / biz_id 统一一行两列，各自可生成新 id。 */
function IdFields() {
  return (
    <Row gutter={16}>
      <Col span={12}>
        <Form.Item name="sessionId" label="session_id" rules={[{ required: true }]}>
          <IdInput prefix="session" placeholder="业务会话 id" />
        </Form.Item>
      </Col>
      <Col span={12}>
        <Form.Item name="bizId" label="biz_id" rules={[{ required: true }]}>
          <IdInput prefix="biz" placeholder="本轮业务单号" />
        </Form.Item>
      </Col>
    </Row>
  )
}

/** SSE 事件 → 可读文本（流式试跑与能力对话同一口径）。 */
function renderEvents(events) {
  return events
    .map((event) => {
      if (event.event === 'chunk' || event.event === 'reasoning') return event.content
      if (event.event === 'raw') return event.content
      return '\n[' + event.event + '] ' + JSON.stringify(event) + '\n'
    })
    .join('')
}

function eventStream(events, placeholder) {
  const text = renderEvents(events)
  if (text === '') return <Text type="secondary">{placeholder}</Text>
  return text
}

export default function Integration() {
  const { message } = AntApp.useApp()
  const [clients, setClients] = useState([])
  const [clientId, setClientId] = useState(undefined)
  const [mode, setMode] = useState('stream')

  // 流式响应
  const [streamForm] = Form.useForm()
  const [running, setRunning] = useState(false)
  const [events, setEvents] = useState([])
  const abortRef = useRef(null)

  // 回调响应
  const [callbackForm] = Form.useForm()
  const [enqueued, setEnqueued] = useState(null)
  const [traceTaskId, setTraceTaskId] = useState('')
  const [trace, setTrace] = useState(null)
  const [autoTrace, setAutoTrace] = useState(false)

  // 能力接口测试
  const [capabilities, setCapabilities] = useState([])
  const [capabilitySlug, setCapabilitySlug] = useState(undefined)
  const [capabilityInfo, setCapabilityInfo] = useState(null)
  const [capabilityPrompts, setCapabilityPrompts] = useState([])
  const [capabilityLoading, setCapabilityLoading] = useState(false)
  const [capabilityForm] = Form.useForm()
  const [attachments, setAttachments] = useState([])
  const [uploading, setUploading] = useState(false)
  const [capRunning, setCapRunning] = useState(false)
  const [capEvents, setCapEvents] = useState([])
  const capAbortRef = useRef(null)
  const fileInputRef = useRef(null)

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
    // 服务端 pageSize 上限 100；超限会 400，导致能力下拉为空。
    api('/capabilities', { action: 'list', page: 1, pageSize: 100 })
      .then((result) => {
        if (!alive) return
        const list = Array.isArray(result.items) ? result.items : []
        setCapabilities(list)
        if (list.length > 0) setCapabilitySlug((prev) => prev ?? list[0].slug)
      })
      .catch((error) => {
        if (alive) message.error('能力列表加载失败：' + error.message)
      })
    return () => {
      alive = false
    }
  }, [message])

  useEffect(() => {
    if (!autoTrace || traceTaskId === '') return undefined
    let alive = true
    const tick = async () => {
      try {
        const result = await api('/integration/callback-trace', { task_id: traceTaskId })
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

  // 能力或 client 变化时重新读取生效制品/提示词（也顺带校验分配关系）。
  useEffect(() => {
    if (clientId === undefined || capabilitySlug === undefined) {
      setCapabilityInfo(null)
      setCapabilityPrompts([])
      return undefined
    }
    let alive = true
    setCapabilityLoading(true)
    api('/integration/capability/sdk', { clientId, slug: capabilitySlug })
      .then((result) => {
        if (!alive) return
        setCapabilityInfo(result)
        const capabilityId = result?.capability?.id
        if (capabilityId === undefined) return
        // 提示词版本下拉：已发布与草稿都列出，草稿用于发布前预览。
        api('/capabilities', { action: 'get', id: capabilityId })
          .then((payload) => {
            if (alive) setCapabilityPrompts(Array.isArray(payload?.prompts) ? payload.prompts : [])
          })
          .catch(() => {
            if (alive) setCapabilityPrompts([])
          })
      })
      .catch((error) => {
        if (!alive) return
        setCapabilityInfo(null)
        setCapabilityPrompts([])
        message.error(error.message)
      })
      .finally(() => {
        if (alive) setCapabilityLoading(false)
      })
    return () => {
      alive = false
    }
  }, [clientId, capabilitySlug, message])

  const selectedClient = useMemo(() => clients.find((item) => item.client_id === clientId), [clients, clientId])
  const scopes = selectedClient?.scope ?? []

  const startStream = async () => {
    const values = await streamForm.validateFields()
    const body = {
      clientId,
      session_id: values.sessionId,
      biz_id: values.bizId,
      prompt: values.prompt,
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

  const fillTestReceiver = () => {
    callbackForm.setFieldValue('callbackUrl', window.location.origin + '/bizbridge/api/v1/callback-test/receive')
  }

  const queryTrace = async () => {
    if (traceTaskId === '') return
    try {
      setTrace(await api('/integration/callback-trace', { task_id: traceTaskId }))
    } catch (error) {
      message.error(error.message)
    }
  }

  const uploadAttachment = async (file) => {
    if (capabilityInfo === null || clientId === undefined) return
    const base = '/bizbridge/cap/' + encodeURIComponent(clientId) + '/' + encodeURIComponent(capabilityInfo.capability.slug)
    setUploading(true)
    try {
      const response = await fetch(base + '/upload?name=' + encodeURIComponent(file.name), {
        method: 'POST',
        headers: {
          'x-sdk-fingerprint': capabilityInfo.artifact.fingerprint,
          'content-type': file.type || 'application/octet-stream',
        },
        body: file,
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(payload?.error?.message ?? '上传失败（HTTP ' + response.status + '）')
      }
      setAttachments((prev) => [...prev, { id: payload.id, name: payload.name, mime: payload.mime, bytes: payload.bytes }])
      message.success('附件已直传桥接：' + payload.id)
    } catch (error) {
      message.error(error.message)
    } finally {
      setUploading(false)
    }
  }

  const pickAttachment = () => fileInputRef.current?.click()

  const onAttachmentPicked = (event) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file) void uploadAttachment(file)
  }

  const startCapabilityChat = async () => {
    if (capabilityInfo === null) return
    const values = await capabilityForm.validateFields()
    const body = {
      clientId,
      slug: capabilityInfo.capability.slug,
      session_id: values.sessionId,
      biz_id: values.bizId,
      promptVersion: values.promptVersion || undefined,
      prompt: values.prompt,
      attachments: attachments.map((item) => ({
        id: item.id,
        type: (item.mime ?? '').startsWith('image/') ? 'image' : 'file',
        name: item.name,
        mime: item.mime,
      })),
    }
    setCapEvents([])
    setCapRunning(true)
    const controller = new AbortController()
    capAbortRef.current = controller
    try {
      await streamApi('/integration/capability/chat', body, {
        signal: controller.signal,
        onEvent: (event) => setCapEvents((prev) => [...prev, event]),
      })
    } catch (error) {
      if (error.name !== 'AbortError') message.error(error.message)
    } finally {
      setCapRunning(false)
      capAbortRef.current = null
    }
  }

  const stopCapabilityChat = () => {
    capAbortRef.current?.abort()
    message.info('已断开能力对话连接')
  }

  const capabilityOptions = capabilities.map((item) => ({
    value: item.slug,
    label: (item.name || item.slug) + '（' + item.slug + '）',
  }))
  const uploadUrl = capabilityInfo === null
    ? ''
    : '/bizbridge/cap/' + clientId + '/' + capabilityInfo.capability.slug + '/upload'

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small">
        <Space wrap>
          <Text type="secondary">代调用身份</Text>
          <Select
            style={{ width: 220 }}
            value={clientId}
            onChange={setClientId}
            options={clients.map((item) => ({ value: item.client_id, label: item.client_id }))}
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
          { key: 'capability', label: '能力接口测试' },
        ]}
      />

      {mode === 'stream' && (
        <Card
          size="small"
          title="流式响应测试"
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
            <IdFields />
            <Form.Item name="prompt" label="prompt" rules={[{ required: true }]}>
              <Input.TextArea autoSize={{ minRows: 3, maxRows: 8 }} />
            </Form.Item>
          </Form>
          <div className="biz-stream" aria-live="polite">
            {eventStream(events, '输出会实时出现在这里。')}
          </div>
        </Card>
      )}

      {mode === 'callback' && (
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            title="测试接收地址"
            description="“填入测试接收地址”填的是本插件端口上的 /api/v1/callback-test/receive：它只接受本插件调度器的投递（每次启动随机内部令牌，外部无法写入伪造记录）。入队后可在下方「回调追踪」查看投递记录。"
          />
          <Card
            size="small"
            title="回调响应测试"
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
              <IdFields />
              <Form.Item name="prompt" label="prompt" rules={[{ required: true }]}>
                <Input.TextArea autoSize={{ minRows: 3, maxRows: 8 }} />
              </Form.Item>
              <Row gutter={16}>
                <Col span={18}>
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
                </Col>
                <Col span={6}>
                  <Form.Item name="priority" label="优先级">
                    <InputNumber style={{ width: '100%' }} min={0} />
                  </Form.Item>
                </Col>
              </Row>
            </Form>
            {enqueued !== null && (
              <Alert
                type="success"
                showIcon
                style={{ marginTop: 12 }}
                title={'已入队：' + enqueued.task_id}
                description={enqueued.message}
              />
            )}
          </Card>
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
        </Space>
      )}

      {mode === 'capability' && (
        <Card
          size="small"
          title="能力接口测试（浏览器经 SDK 直连桥接）"
          extra={
            <Space>
              <Button
                type="primary"
                icon={<PlayCircleOutlined />}
                disabled={capabilityInfo === null || capRunning}
                onClick={startCapabilityChat}
              >
                开始对话
              </Button>
              <Button icon={<StopOutlined />} disabled={!capRunning} onClick={stopCapabilityChat}>
                断开
              </Button>
            </Space>
          }
        >
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Space wrap>
              <Text type="secondary">能力</Text>
              <Select
                style={{ width: 280 }}
                value={capabilitySlug}
                onChange={setCapabilitySlug}
                options={capabilityOptions}
                placeholder="选择能力"
                showSearch
                optionFilterProp="label"
              />
              {capabilityLoading && <Text type="secondary">读取生效制品…</Text>}
              {capabilityInfo !== null && (
                <Space size={6} wrap>
                  <Tag color="blue">制品 {capabilityInfo.artifact.version}</Tag>
                  <Tag>提示词 {capabilityInfo.prompt.version}</Tag>
                  <Text type="secondary" className="biz-mono" style={{ fontSize: 12 }}>
                    {capabilityInfo.artifact.fingerprint}
                  </Text>
                </Space>
              )}
            </Space>
            <Space wrap>
              <Text type="secondary">附件</Text>
              <input ref={fileInputRef} type="file" style={{ display: 'none' }} onChange={onAttachmentPicked} />
              <Button
                size="small"
                icon={<UploadOutlined />}
                loading={uploading}
                disabled={capabilityInfo === null}
                onClick={pickAttachment}
              >
                选择文件直传
              </Button>
              {attachments.length === 0 ? (
                <Text type="secondary">未上传，chat 时将不带附件</Text>
              ) : (
                attachments.map((item) => (
                  <Tag
                    key={item.id}
                    closable
                    onClose={() => setAttachments((prev) => prev.filter((one) => one.id !== item.id))}
                  >
                    {item.name} · {item.bytes} B
                  </Tag>
                ))
              )}
            </Space>
            {uploadUrl !== '' && (
              <Text type="secondary" className="biz-mono" style={{ fontSize: 12 }}>
                直传端点（SDK 同款）：{uploadUrl}
              </Text>
            )}
            <Form
              form={capabilityForm}
              layout="vertical"
              initialValues={{
                sessionId: randomId('session'),
                bizId: randomId('biz'),
                prompt: '请把附件里的信息填到表单里。',
              }}
            >
              <IdFields />
              <Form.Item
                name="promptVersion"
                label="提示词版本（可选）"
                extra="留空用运行时生效版本；可选已发布版本或草稿，草稿用于发布前预览。"
              >
                <Select
                  allowClear
                  placeholder="生效版本"
                  options={capabilityPrompts.map((item) => ({
                    value: item.version,
                    label: 'v' + item.version
                      + (item.version === capabilityInfo?.prompt?.version ? '（当前生效）' : '')
                      + (item.published ? '' : '（草稿）'),
                  }))}
                />
              </Form.Item>
              <Form.Item name="prompt" label="prompt" rules={[{ required: true }]}>
                <Input.TextArea autoSize={{ minRows: 3, maxRows: 8 }} />
              </Form.Item>
            </Form>
            <div className="biz-stream" aria-live="polite">
              {eventStream(capEvents, '能力对话的输出会实时出现在这里；附件已可被提示词引用。')}
            </div>
          </Space>
        </Card>
      )}
    </Space>
  )
}