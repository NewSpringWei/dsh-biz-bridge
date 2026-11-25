/**
 * 工具（P5.x R7）：从旧 `utils.html` 吸收的实用功能。
 *
 * - RSA-2048 密钥对生成（公钥给客户端登记，私钥自行保管，管理台永不接收私钥）
 * - 模型配置同步（与 /api/v1/sync 同一实现）
 * - 时间转换（epoch 秒 ↔ ISO）
 * - 接入说明（签名头、签名串、错误体、路由表）
 */

import { useEffect, useState } from 'react'
import {
  Alert, Button, Card, Input, Space, Table, Tabs, Tag, Typography, App as AntApp, Form,
} from 'antd'
import { KeyOutlined, SyncOutlined } from '@ant-design/icons'
import { api } from '../api.js'
import { Section } from '../section'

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


export default function Tools() {
  const { message } = AntApp.useApp()
  const [keyPair, setKeyPair] = useState(null)
  const [generating, setGenerating] = useState(false)
  const [syncResult, setSyncResult] = useState(null)
  const [syncing, setSyncing] = useState(false)

  const [convertForm] = Form.useForm()
  const [converted, setConverted] = useState('')
  const [groups, setGroups] = useState([])

  useEffect(() => {
    let alive = true
    api('/docs')
      .then(result => alive && setGroups(result.groups ?? []))
      .catch(error => message.error(error.message))
    return () => {
      alive = false
    }
  }, [message])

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
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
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
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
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
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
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
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          {groups.length === 0 && <Text type="secondary">正在加载接口说明…</Text>}
          {groups.map(group => (
            <Card
              key={group.key}
              size="small"
              title={group.title}
              extra={<Text type="secondary" style={{ fontSize: 12 }}>{group.summary}</Text>}
            >
              <Table
                size="small"
                rowKey={record => `${record.method} ${record.path}`}
                pagination={false}
                dataSource={group.routes}
                columns={[
                  { title: '方法', dataIndex: 'method', width: 72, render: value => <Tag color={value === 'GET' ? 'blue' : 'default'}>{value}</Tag> },
                  { title: '路径', dataIndex: 'path', render: value => <span className="biz-mono" style={{ fontSize: 12 }}>{value}</span> },
                  { title: '认证', dataIndex: 'auth', width: 150, render: value => <Tag>{value}</Tag> },
                  { title: '说明', dataIndex: 'note' },
                ]}
              />
              {(group.notes ?? []).length > 0 && (
                <Alert
                  style={{ marginTop: 16 }}
                  type="info"
                  showIcon
                  title={<ul style={{ margin: 0, paddingInlineStart: 18 }}>{group.notes.map(item => <li key={item}>{item}</li>)}</ul>}
                />
              )}
              {(group.samples ?? []).length > 0 && (
                <Space direction="vertical" size={16} style={{ width: '100%', marginTop: 16 }}>
                  {group.samples.map(sample => (
                    <Section key={sample.title} title={sample.title}>
                      <pre className="biz-stream" style={{ maxHeight: 220 }}>{sample.body}</pre>
                    </Section>
                  ))}
                </Space>
              )}
            </Card>
          ))}
        </Space>
      ),
    },
  ]

  return <Tabs items={tabs} />
}
