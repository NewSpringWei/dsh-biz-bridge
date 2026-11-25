import { formatTime } from '../format'
import { useCallback, useEffect, useState } from 'react'
import { Button, Empty, Input, Popconfirm, Space, Table, Tag, Typography, Upload, message } from 'antd'
import { InboxOutlined } from '@ant-design/icons'
import { api, uploadArtifact } from '../api'
import { Section } from '../section'

const { Text } = Typography

export default function CapabilityDetail({ capability, onChanged }) {
  const [messageApi, holder] = message.useMessage()
  const [artifacts, setArtifacts] = useState([])
  const [prompts, setPrompts] = useState([])
  const [version, setVersion] = useState('')
  const [file, setFile] = useState(null)
  const [busy, setBusy] = useState(false)
  const [systemPolicy, setSystemPolicy] = useState('')
  const [userTemplate, setUserTemplate] = useState('')

  const loadArtifacts = useCallback(async () => {
    const payload = await api('/capabilities/artifact/list', {
      clientId: capability.client_id,
      slug: capability.slug,
    })
    setArtifacts(Array.isArray(payload?.items) ? payload.items : [])
  }, [capability.client_id, capability.slug])

  const loadPrompts = useCallback(async () => {
    const payload = await api('/capabilities/prompt', {
      action: 'list',
      capabilityId: capability.id,
    })
    setPrompts(Array.isArray(payload?.items) ? payload.items : [])
  }, [capability.id])

  useEffect(() => {
    void loadArtifacts().catch(() => setArtifacts([]))
    void loadPrompts().catch(() => setPrompts([]))
  }, [loadArtifacts, loadPrompts])

  const doUpload = async () => {
    if (version.trim() === '') {
      messageApi.warning('先填版本号')
      return
    }
    if (file === null) {
      messageApi.warning('先选择 .js 文件')
      return
    }
    setBusy(true)
    try {
      const payload = await uploadArtifact({
        clientId: capability.client_id,
        slug: capability.slug,
        version: version.trim(),
        file,
      })
      messageApi.success(`已上传 ${payload?.artifact?.version ?? version}`)
      setFile(null)
      setVersion('')
      await loadArtifacts()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const publishArtifact = async (record) => {
    try {
      await api('/capabilities/artifact/publish', {
        action: 'publish',
        capabilityId: capability.id,
        version: record.version,
      })
      messageApi.success(`制品 ${record.version} 已发布`)
      await loadArtifacts()
      onChanged()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const rollbackArtifact = async (record) => {
    try {
      await api('/capabilities/artifact/publish', {
        action: 'rollback',
        capabilityId: capability.id,
        version: record.version,
      })
      messageApi.success(`已回滚到 ${record.version}`)
      await loadArtifacts()
      onChanged()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const savePrompt = async () => {
    if (systemPolicy.trim() === '' && userTemplate.trim() === '') {
      messageApi.warning('系统策略与用户模板至少填一项')
      return
    }
    setBusy(true)
    try {
      const payload = await api('/capabilities/prompt', {
        action: 'save',
        capabilityId: capability.id,
        systemPolicy,
        userTemplate,
      })
      messageApi.success(`已保存模板版本 ${payload?.prompt?.version ?? ''}`)
      await loadPrompts()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const publishPrompt = async (record) => {
    try {
      await api('/capabilities/prompt', {
        action: 'publish',
        capabilityId: capability.id,
        version: record.version,
      })
      messageApi.success(`模板 ${record.version} 已发布`)
      await loadPrompts()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  return (
    <>
      {holder}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
        <Section title="SDK 制品" hint="sha256 由服务端计算，发布后 SDK 指纹随之变化">
          <Space direction="vertical" style={{ width: '100%' }} size={16}>
            <Space wrap>
              <Input
                placeholder="版本号，如 1.0.0"
                style={{ width: 160 }}
                value={version}
                onChange={(event) => setVersion(event.target.value)}
              />
              <Upload
                accept=".js"
                maxCount={1}
                beforeUpload={(next) => {
                  setFile(next)
                  return false
                }}
                onRemove={() => setFile(null)}
                fileList={file === null ? [] : [{ uid: '-1', name: file.name, status: 'done' }]}
              >
                <Button icon={<InboxOutlined />}>选择 .js</Button>
              </Upload>
              <Button type="primary" loading={busy} onClick={doUpload}>
                上传
              </Button>
            </Space>
            <Table
              size="small"
              rowKey="id"
              pagination={false}
              dataSource={artifacts}
              locale={{ emptyText: <Empty description="还没有制品" /> }}
              columns={[
                {
                  title: '版本',
                  dataIndex: 'version',
                  width: 110,
                  render: (v) => <span className="biz-mono">{v}</span>,
                },
                { title: '大小', dataIndex: 'size', width: 100 },
                {
                  title: 'sha256',
                  dataIndex: 'sha256',
                  width: 160,
                  render: (v) => <span className="biz-mono">{(v ?? '').slice(0, 12)}…</span>,
                },
                {
                  title: '状态',
                  dataIndex: 'published',
                  width: 90,
                  render: (published) => (published ? <Tag color="green">已发布</Tag> : <Tag>历史</Tag>),
                },
                {
                  title: '上传时间',
                  dataIndex: 'uploaded_at',
                  width: 180,
                  render: (v) => <span className="biz-mono">{formatTime(v)}</span>,
                },
                {
                  title: '操作',
                  key: 'actions',
                  width: 130,
                  render: (_, record) => (
                    <Space size={0}>
                      <Popconfirm
                        title={`把 ${record.version} 发布为当前版本`}
                        okText="发布"
                        cancelText="取消"
                        onConfirm={() => publishArtifact(record)}
                      >
                        <Button type="link" size="small">
                          发布
                        </Button>
                      </Popconfirm>
                      <Popconfirm
                        title={`回滚到 ${record.version}`}
                        okText="回滚"
                        cancelText="取消"
                        onConfirm={() => rollbackArtifact(record)}
                      >
                        <Button type="link" size="small">
                          回滚
                        </Button>
                      </Popconfirm>
                    </Space>
                  ),
                },
              ]}
            />
          </Space>
        </Section>

        <Section title="提示词模板" hint="模板变量用 {{name}} 形式；发布后新请求立即生效">
          <Space direction="vertical" style={{ width: '100%' }} size={16}>
            <Input.TextArea
              rows={3}
              placeholder="系统策略（system_policy）"
              value={systemPolicy}
              onChange={(event) => setSystemPolicy(event.target.value)}
            />
            <Input.TextArea
              rows={5}
              placeholder={'用户模板（user_template），例如：请审阅合同：{{contract}}'}
              value={userTemplate}
              onChange={(event) => setUserTemplate(event.target.value)}
            />
            <div>
              <Button type="primary" loading={busy} onClick={savePrompt}>
                保存为新版本
              </Button>
            </div>
            <Table
              size="small"
              rowKey="id"
              pagination={false}
              dataSource={prompts}
              locale={{ emptyText: <Empty description="还没有模板" /> }}
              columns={[
                {
                  title: '版本',
                  dataIndex: 'version',
                  width: 110,
                  render: (v) => <span className="biz-mono">{v}</span>,
                },
                {
                  title: '状态',
                  dataIndex: 'published',
                  width: 90,
                  render: (published) => (published ? <Tag color="green">已发布</Tag> : <Tag>历史</Tag>),
                },
                {
                  title: '创建者',
                  dataIndex: 'created_by',
                  width: 110,
                  render: (v) => v ?? '—',
                },
                {
                  title: '创建时间',
                  dataIndex: 'created_at',
                  width: 180,
                  render: (v) => <span className="biz-mono">{formatTime(v)}</span>,
                },
                {
                  title: '操作',
                  key: 'actions',
                  width: 100,
                  render: (_, record) => (
                    <Popconfirm
                      title={`发布模板 ${record.version}`}
                      okText="发布"
                      cancelText="取消"
                      onConfirm={() => publishPrompt(record)}
                    >
                      <Button type="link" size="small">
                        发布
                      </Button>
                    </Popconfirm>
                  ),
                },
              ]}
            />
          </Space>
        </Section>
      </div>
    </>
  )
}
