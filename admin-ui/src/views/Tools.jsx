/**
 * 工具（P5.x R7）：从旧 `utils.html` 吸收的实用功能。
 *
 * - RSA-2048 密钥对生成（公钥给客户端登记，私钥自行保管，管理台永不接收私钥）
 * - 模型配置同步（与 /api/v1/sync 同一实现）
 * - 时间转换（epoch 秒 ↔ ISO）
 * - 接入说明（签名头、签名串、错误体、路由表）
 */

import { useState } from 'react'
import {
  Alert, Button, Card, Col, Descriptions, Input, Row, Space, Table, Tabs, Tag, Typography, App as AntApp, Form,
} from 'antd'
import { KeyOutlined, SyncOutlined } from '@ant-design/icons'
import { api } from '../api.js'

const { Text, Paragraph } = Typography

const PEM_HEADERS = {
  public: ['-----BEGIN PUBLIC KEY-----', '-----END PUBLIC KEY-----'],
  private: ['-----BEGIN PRIVATE KEY-----', '-----END PRIVATE KEY-----'],
}

function toPem(kind, base64) {
  const [head, tail] = PEM_HEADERS[kind]
  const lines = base64.match(/.{1,64}/g) ?? []
  return `${head}\n${lines.join('\n')}\n${tail}\n`
}

function bufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

const ROUTES = [
  { route: 'POST /api/v1/stream', scope: 'stream', note: '流式响应（SSE），事件 start/chunk/reasoning/done/error' },
  { route: 'POST /api/v1/callback', scope: 'callback', note: '回调响应入队，立即返回 task_id' },
  { route: 'POST /api/v1/tasks/list', scope: 'stream/callback', note: '任务列表（限本客户端）' },
  { route: 'POST /api/v1/tasks/{id}', scope: 'stream/callback', note: '任务详情' },
  { route: 'POST /api/v1/tasks/{id}/logs', scope: 'stream/callback', note: '任务日志' },
  { route: 'POST /api/v1/tasks/{id}/cancel', scope: 'stream/callback', note: '取消任务' },
  { route: 'POST /api/v1/stats', scope: 'stream/callback', note: '运行统计' },
  { route: 'POST /api/v1/models', scope: 'stream/callback', note: '可用模型目录' },
  { route: 'POST /api/v1/sessions/{id}/messages', scope: 'admin', note: '会话消息投影' },
  { route: 'POST /api/v1/callback-test/{id}', scope: 'callback', note: '回调追踪（测试接收器状态）' },
  { route: 'POST /api/v1/sync', scope: '同源免签', note: '模型配置同步（第一方工具）' },
]

export default function Tools() {
  const { message } = AntApp.useApp()
  const [keyPair, setKeyPair] = useState(null)
  const [generating, setGenerating] = useState(false)
  const [syncResult, setSyncResult] = useState(null)
  const [syncing, setSyncing] = useState(false)

  const [convertForm] = Form.useForm()
  const [converted, setConverted] = useState('')

  const generateKeyPair = async () => {
    setGenerating(true)
    try {
      const pair = await crypto.subtle.generateKey(
        { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        true,
        ['sign', 'verify'],
      )
      const publicPem = toPem('public', bufferToBase64(await crypto.subtle.exportKey('spki', pair.publicKey)))
      const privatePem = toPem('private', bufferToBase64(await crypto.subtle.exportKey('pkcs8', pair.privateKey)))
      setKeyPair({ publicPem, privatePem })
    } catch (error) {
      message.error(`生成失败：${error.message}`)
    } finally {
      setGenerating(false)
    }
  }

  const copy = async text => {
    try {
      await navigator.clipboard.writeText(text)
      message.success('已复制')
    } catch {
      message.error('复制失败，请手动选择')
    }
  }

  const runSync = async () => {
    setSyncing(true)
    try {
      const result = await api('/integration/sync')
      setSyncResult(result)
      message.success('同步完成')
    } catch (error) {
      message.error(error.message)
    } finally {
      setSyncing(false)
    }
  }

  const convertTime = async () => {
    const values = await convertForm.validateFields()
    const raw = String(values.value ?? '').trim()
    if (raw === '') return
    if (/^\d+(\.\d+)?$/.test(raw)) {
      const ms = Number(raw) * 1000
      setConverted(new Date(ms).toISOString())
    } else {
      const parsed = new Date(raw)
      setConverted(Number.isNaN(parsed.getTime()) ? '无法解析' : String(Math.floor(parsed.getTime() / 1000)))
    }
  }

  const tabs = [
    {
      key: 'keys',
      label: 'RSA 密钥对',
      children: (
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space>
            <Button type="primary" icon={<KeyOutlined />} loading={generating} onClick={generateKeyPair}>
              生成 RSA-2048 密钥对
            </Button>
            <Text type="secondary">公钥登记到客户端，私钥只在你自己手里——管理台不保存、不上传。</Text>
          </Space>
          {keyPair !== null && (
            <>
              <Card size="small" title="公钥（填到客户端 publicKey）" extra={<Button size="small" onClick={() => copy(keyPair.publicPem)}>复制</Button>}>
                <Input.TextArea className="biz-mono" autoSize readOnly value={keyPair.publicPem} />
              </Card>
              <Card size="small" title="私钥（自行保存，勿外传）" extra={<Button size="small" onClick={() => copy(keyPair.privatePem)}>复制</Button>}>
                <Input.TextArea className="biz-mono" autoSize readOnly value={keyPair.privatePem} />
              </Card>
            </>
          )}
        </Space>
      ),
    },
    {
      key: 'sync',
      label: '模型同步',
      children: (
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space>
            <Button type="primary" icon={<SyncOutlined />} loading={syncing} onClick={runSync}>
              同步模型配置
            </Button>
            <Text type="secondary">把当前 profile 的模型配置同步到桥接服务（与 /api/v1/sync 同一实现）。</Text>
          </Space>
          {syncResult !== null && <pre className="biz-stream">{JSON.stringify(syncResult, null, 2)}</pre>}
        </Space>
      ),
    },
    {
      key: 'time',
      label: '时间转换',
      children: (
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Form form={convertForm} layout="inline" onFinish={convertTime}>
            <Form.Item name="value" label="时间" rules={[{ required: true }]}>
              <Input style={{ width: 320 }} placeholder="epoch 秒，或 2026-11-25T03:17:09Z" />
            </Form.Item>
            <Button onClick={convertTime}>转换</Button>
          </Form>
          <Text type="secondary">输入纯数字按 epoch 秒解析；否则按日期字符串解析并给出 epoch 秒。</Text>
          {converted !== '' && <Input readOnly value={converted} className="biz-mono" />}
        </Space>
      ),
    },
    {
      key: 'api',
      label: '接入说明',
      children: (
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Descriptions size="small" column={1} bordered>
            <Descriptions.Item label="统一前缀">/bizbridge</Descriptions.Item>
            <Descriptions.Item label="签名头">X-Client-Id / X-Timestamp / X-Nonce / X-Signature</Descriptions.Item>
            <Descriptions.Item label="签名串">METHOD + pathname + timestamp + nonce + SHA256(body)</Descriptions.Item>
            <Descriptions.Item label="签名算法">RSA-SHA256，Base64 输出</Descriptions.Item>
            <Descriptions.Item label="错误体">
              <span className="biz-mono">{'{"error":{"code":"…","message":"…","details":{…}}}'}</span>
            </Descriptions.Item>
          </Descriptions>
          <Table
            size="small"
            rowKey="route"
            pagination={false}
            dataSource={ROUTES}
            columns={[
              { title: '路由', dataIndex: 'route', render: value => <span className="biz-mono">{value}</span> },
              { title: 'scope', dataIndex: 'scope', width: 150, render: value => <Tag>{value}</Tag> },
              { title: '说明', dataIndex: 'note' },
            ]}
          />
          <Alert
            type="info"
            showIcon
            message="浏览器端不要嵌入私钥"
            description="接入测试里的流式/回调试跑由管理台在服务端代调用，业务前端只需携带自己的业务凭证并经业务系统确认；管理台从不接收也不展示任何业务私钥。"
          />
        </Space>
      ),
    },
  ]

  return <Tabs items={tabs} />
}
