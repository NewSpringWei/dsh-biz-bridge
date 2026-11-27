import { formatLocalTime } from '../format'
import { useCallback, useEffect, useState } from 'react'
import {
  Button, Empty, Form, Input, Modal, Popconfirm, Select, Space, Table, Tabs, Tag, Typography, Upload, message,
} from 'antd'
import { InboxOutlined } from '@ant-design/icons'
import { api, downloadArtifact, uploadArtifact } from '../api'
import { Section } from '../section'

const { Text, Paragraph } = Typography

const VERSION_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/
const VERSION_RULE = { pattern: VERSION_RE, message: '版本号必须是三段式（0–999），如 1.0.0' }

function versionTag(value) {
  return value ? <span className="biz-mono">{value}</span> : <Text type="secondary">—</Text>
}

export default function CapabilityDetail({ capability, onChanged, onDeleted }) {
  const [messageApi, holder] = message.useMessage()
  const [artifacts, setArtifacts] = useState([])
  const [grants, setGrants] = useState([])
  const [prompts, setPrompts] = useState([])
  const [versions, setVersions] = useState([])
  const [clients, setClients] = useState([])
  const [file, setFile] = useState(null)
  const [busy, setBusy] = useState(false)
  const [viewPrompt, setViewPrompt] = useState(null)
  const [viewVersion, setViewVersion] = useState(null)
  const [publishOpen, setPublishOpen] = useState(false)

  const [artifactForm] = Form.useForm()
  const [promptForm] = Form.useForm()
  const [grantForm] = Form.useForm()
  const [publishForm] = Form.useForm()

  const loadArtifacts = useCallback(async () => {
    const payload = await api('/capabilities/artifact/list', { slug: capability.slug })
    setArtifacts(Array.isArray(payload?.items) ? payload.items : [])
  }, [capability.slug])

  const loadGrants = useCallback(async () => {
    const payload = await api('/capabilities/grants', { action: 'list', capabilityId: capability.id })
    setGrants(Array.isArray(payload?.items) ? payload.items : [])
  }, [capability.id])

  const loadPrompts = useCallback(async () => {
    const payload = await api('/capabilities/prompt', { action: 'list', capabilityId: capability.id })
    setPrompts(Array.isArray(payload?.items) ? payload.items : [])
  }, [capability.id])

  const loadVersions = useCallback(async () => {
    const payload = await api('/capabilities', { action: 'versions', capabilityId: capability.id })
    setVersions(Array.isArray(payload?.items) ? payload.items : [])
  }, [capability.id])

  const loadClients = useCallback(async () => {
    const payload = await api('/clients', { action: 'list' })
    setClients(Array.isArray(payload?.items) ? payload.items : [])
  }, [])

  useEffect(() => {
    void loadArtifacts().catch(() => setArtifacts([]))
    void loadGrants().catch(() => setGrants([]))
    void loadPrompts().catch(() => setPrompts([]))
    void loadVersions().catch(() => setVersions([]))
    void loadClients().catch(() => setClients([]))
  }, [loadArtifacts, loadGrants, loadPrompts, loadVersions, loadClients])

  const doUpload = async () => {
    const version = String(artifactForm.getFieldValue('version') ?? '').trim()
    if (!VERSION_RE.test(version)) {
      messageApi.warning('先填三段式版本号（如 1.0.0）')
      return
    }
    if (file === null) {
      messageApi.warning('先选择 .js 文件')
      return
    }
    setBusy(true)
    try {
      const payload = await uploadArtifact({ slug: capability.slug, version, file })
      messageApi.success(`已上传 ${payload?.artifact?.version ?? version}`)
      setFile(null)
      artifactForm.resetFields()
      await loadArtifacts()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const savePrompt = async () => {
    const values = await promptForm.validateFields()
    const filled = ['systemPolicy', 'userTemplate', 'description', 'whenToUse', 'outputContract', 'examples']
      .some((key) => String(values[key] ?? '').trim() !== '')
    if (!filled) {
      messageApi.warning('提示词内容至少填一项')
      return
    }
    setBusy(true)
    try {
      const payload = await api('/capabilities/prompt', {
        action: 'save',
        capabilityId: capability.id,
        version: values.version.trim(),
        description: values.description ?? '',
        whenToUse: values.whenToUse ?? '',
        outputContract: values.outputContract ?? '',
        examples: values.examples ?? '',
        systemPolicy: values.systemPolicy ?? '',
        userTemplate: values.userTemplate ?? '',
      })
      messageApi.success(`已保存模板版本 ${payload?.prompt?.version ?? ''}`)
      promptForm.resetFields(['version', 'description', 'whenToUse', 'outputContract', 'examples', 'systemPolicy', 'userTemplate'])
      await loadPrompts()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const removeCapability = async () => {
    setBusy(true)
    try {
      await api('/capabilities', { action: 'delete', id: capability.id })
      messageApi.success('能力 ' + capability.slug + ' 已删除')
      onDeleted?.()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }
  const publishVersion = async () => {
    const values = await publishForm.validateFields()
    setBusy(true)
    try {
      const payload = await api('/capabilities', {
        action: 'publish',
        id: capability.id,
        version: values.version.trim(),
        artifactVersion: values.artifactVersion,
        promptVersion: values.promptVersion,
        note: (values.note ?? '').trim(),
      })
      messageApi.success(`已发布版本 ${payload?.version?.version ?? values.version}`)
      setPublishOpen(false)
      publishForm.resetFields()
      await loadVersions()
      onChanged()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const saveGrant = async () => {
    const values = await grantForm.validateFields()
    setBusy(true)
    try {
      await api('/capabilities/grants', {
        action: 'grant',
        capabilityId: capability.id,
        clientId: values.clientId,
        confirmUrl: (values.confirmUrl ?? '').trim(),
        note: (values.note ?? '').trim(),
      })
      messageApi.success(`已分配给 ${values.clientId}`)
      grantForm.resetFields()
      await loadGrants()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const revokeGrant = async (record) => {
    try {
      await api('/capabilities/grants', {
        action: 'revoke',
        capabilityId: capability.id,
        clientId: record.client_id,
      })
      messageApi.success(`已撤销 ${record.client_id}`)
      await loadGrants()
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const download = async (record) => {
    try {
      await downloadArtifact(record.id, `${capability.slug}-${record.version}.js`)
    } catch (cause) {
      messageApi.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const downloadLinkedArtifact = async () => {
    if (viewVersion === null) return
    const linked = artifacts.find((item) => item.version === viewVersion.artifact_version)
    if (linked === undefined) {
      messageApi.warning(`制品 ${viewVersion.artifact_version ?? ''} 不在列表中`)
      return
    }
    await download(linked)
  }

  return (
    <>
      {holder}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}><Section
          title="能力信息"
          hint="能力池中的注册信息；运行中的请求按「当前版本」指针取制品与模板"
          extra={
            <Popconfirm
              title={`删除能力 ${capability.slug}？`}
              description="制品、模板、版本与分配记录会一并删除，不可恢复。"
              okText="删除"
              cancelText="取消"
              onConfirm={removeCapability}
            >
              <Button danger size="small" loading={busy}>删除能力</Button>
            </Popconfirm>
          }
        >
          <Space direction="vertical" size={4} style={{ width: '100%' }}>
            <Space wrap>
              <Text type="secondary">slug</Text>
              <span className="biz-mono">{capability.slug}</span>
              <Text type="secondary">路由</Text>
              <span className="biz-mono">{capability.route}</span>
            </Space>
            <Space wrap>
              <Text type="secondary">当前版本</Text>
              {versionTag(capability.current_version)}
              <Text type="secondary">版本更新时间</Text>
              <span className="biz-mono">{formatLocalTime(capability.version_updated_at)}</span>
            </Space>
            <Paragraph type="secondary" style={{ margin: 0 }}>{capability.description || '（无说明）'}</Paragraph>
          </Space>
        </Section>

      <Tabs
        defaultActiveKey="grants"
        items={[
          {
            key: 'grants',
            label: '分配',
            children: (
              <Section
                        title="分配给客户端"
                        hint="未分配的能力对任何 client 都不可用；确认地址留空时沿用 client 自己的 authorize_url"
                        extra={<Text type="secondary">{grants.filter((item) => item.status === 'active').length} 个生效</Text>}
                      >
                        <Space direction="vertical" size={12} style={{ width: '100%' }}>
                          <Form form={grantForm} layout="inline" requiredMark={false}>
                            <Form.Item name="clientId" rules={[{ required: true, message: '选择客户端' }]}>
                              <Select
                                style={{ width: 180 }}
                                placeholder="客户端"
                                showSearch
                                options={clients.map((item) => ({ label: item.client_id, value: item.client_id }))}
                              />
                            </Form.Item>
                            <Form.Item name="confirmUrl">
                              <Input style={{ width: 280 }} placeholder="确认接口地址（可选）" />
                            </Form.Item>
                            <Form.Item name="note">
                              <Input style={{ width: 160 }} placeholder="备注（可选）" />
                            </Form.Item>
                            <Form.Item>
                              <Button type="primary" loading={busy} onClick={saveGrant}>分配</Button>
                            </Form.Item>
                          </Form>
                          <Table
                            size="small"
                            rowKey="id"
                            pagination={false}
                            dataSource={grants}
                            locale={{ emptyText: <Empty description="还没有分配" /> }}
                            columns={[
                              {
                                title: '客户端',
                                dataIndex: 'client_id',
                                width: 160,
                                render: (v) => <span className="biz-mono">{v}</span>,
                              },
                              {
                                title: '确认地址',
                                dataIndex: 'confirm_url',
                                ellipsis: true,
                                render: (v) => (v ? <span className="biz-mono">{v}</span> : <Text type="secondary">沿用 client 配置</Text>),
                              },
                              {
                                title: '状态',
                                dataIndex: 'status',
                                width: 90,
                                render: (v) => (v === 'active' ? <Tag color="green">生效</Tag> : <Tag>已撤销</Tag>),
                              },
                              {
                                title: '分配时间',
                                dataIndex: 'granted_at',
                                width: 170,
                                render: (v) => <span className="biz-mono">{formatLocalTime(v)}</span>,
                              },
                              {
                                title: '备注',
                                dataIndex: 'note',
                                width: 140,
                                ellipsis: true,
                                render: (v) => v ?? '—',
                              },
                              {
                                title: '操作',
                                key: 'actions',
                                width: 80,
                                render: (_, record) => (
                                  record.status === 'active' ? (
                                    <Popconfirm
                                      title={`撤销对 ${record.client_id} 的分配`}
                                      okText="撤销"
                                      cancelText="取消"
                                      onConfirm={() => revokeGrant(record)}
                                    >
                                      <Button type="link" size="small" danger>撤销</Button>
                                    </Popconfirm>
                                  ) : <Text type="secondary">—</Text>
                                ),
                              },
                            ]}
                          />
                        </Space>
                      </Section>
            ),
          },
          {
            key: 'artifacts',
            label: 'SDK 制品',
            children: (
              <Section
                        title="SDK 制品"
                        hint="上传后需在「版本历史」里发布成能力版本，SDK 指纹随发布切换"
                      >
                        <Space direction="vertical" size={12} style={{ width: '100%' }}>
                          <Form form={artifactForm} layout="inline" requiredMark={false}>
                            <Form.Item name="version" rules={[VERSION_RULE]}>
                              <Input style={{ width: 150 }} placeholder="制品版本，如 1.0.0" />
                            </Form.Item>
                            <Form.Item>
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
                            </Form.Item>
                            <Form.Item>
                              <Button type="primary" loading={busy} onClick={doUpload}>上传</Button>
                            </Form.Item>
                          </Form>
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
                                width: 100,
                                render: (v) => <span className="biz-mono">{v}</span>,
                              },
                              { title: '大小', dataIndex: 'size', width: 90 },
                              {
                                title: 'sha256',
                                dataIndex: 'sha256',
                                width: 150,
                                render: (v) => <span className="biz-mono">{(v ?? '').slice(0, 12)}…</span>,
                              },
                              {
                                title: '上传时间',
                                dataIndex: 'uploaded_at',
                                width: 170,
                                render: (v) => <span className="biz-mono">{formatLocalTime(v)}</span>,
                              },
                              {
                                title: '操作',
                                key: 'actions',
                                width: 80,
                                render: (_, record) => (
                                  <Button type="link" size="small" onClick={() => download(record)}>下载</Button>
                                ),
                              },
                            ]}
                          />
                        </Space>
                      </Section>
            ),
          },
          {
            key: 'prompts',
            label: '提示词模板',
            children: (
              <Section
                        title="提示词模板"
                        hint="skill 化：能力说明 / 适用场景 / 输出契约 / 示例 + 硬约束 + 用户模板；保存为新版本时填写版本号"
                      >
                        <Space direction="vertical" size={12} style={{ width: '100%' }}>
                          <Form form={promptForm} layout="vertical" requiredMark={false}>
                            <Space wrap align="start">
                              <Form.Item label="版本号" name="version" rules={[{ required: true, message: '填写版本号' }, VERSION_RULE]}>
                                <Input style={{ width: 130 }} placeholder="1.0.0" />
                              </Form.Item>
                            </Space>
                            <Form.Item label="能力说明" name="description">
                              <Input.TextArea rows={2} placeholder="这个能力做什么、何时使用" />
                            </Form.Item>
                            <Form.Item label="适用场景" name="whenToUse">
                              <Input.TextArea rows={2} placeholder="用户在什么场景下调用它" />
                            </Form.Item>
                            <Form.Item label="输出契约" name="outputContract">
                              <Input.TextArea rows={2} placeholder="模型必须返回的结构（如 JSON 形状）" />
                            </Form.Item>
                            <Form.Item label="示例" name="examples">
                              <Input.TextArea rows={3} placeholder="输入 → 输出示例" />
                            </Form.Item>
                            <Form.Item label="硬约束（system policy）" name="systemPolicy">
                              <Input.TextArea rows={3} placeholder="不可违反的规则" />
                            </Form.Item>
                            <Form.Item label="用户模板（user template）" name="userTemplate" extra="变量用 {{payload.xxx}} 形式；渲染失败会直接报错">
                              <Input.TextArea rows={5} placeholder={'请按页面数据填写表单：{{payload.fields}}'} />
                            </Form.Item>
                            <Button type="primary" loading={busy} onClick={savePrompt}>保存为新版本</Button>
                          </Form>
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
                                width: 100,
                                render: (v) => <span className="biz-mono">{v}</span>,
                              },
                              {
                                title: '说明',
                                dataIndex: 'description',
                                ellipsis: true,
                                render: (v) => v || <Text type="secondary">—</Text>,
                              },
                              {
                                title: '创建者',
                                dataIndex: 'created_by',
                                width: 100,
                                render: (v) => v ?? '—',
                              },
                              {
                                title: '创建时间',
                                dataIndex: 'created_at',
                                width: 170,
                                render: (v) => <span className="biz-mono">{formatLocalTime(v)}</span>,
                              },
                              {
                                title: '操作',
                                key: 'actions',
                                width: 80,
                                render: (_, record) => (
                                  <Button type="link" size="small" onClick={() => setViewPrompt(record)}>查看</Button>
                                ),
                              },
                            ]}
                          />
                        </Space>
                      </Section>
            ),
          },
          {
            key: 'versions',
            label: '版本历史',
            children: (
              <Section
                        title="版本历史"
                        hint="能力版本独立递增，发布时记录指向的制品与模板版本；系统不限制大小"
                        extra={
                          <Button
                            type="primary"
                            onClick={() => {
                              publishForm.resetFields()
                              setPublishOpen(true)
                            }}
                          >
                            发布新版本
                          </Button>
                        }
                      >
                        <Table
                          size="small"
                          rowKey="id"
                          pagination={false}
                          dataSource={versions}
                          locale={{ emptyText: <Empty description="还没有发布过版本" /> }}
                          columns={[
                            {
                              title: '能力版本',
                              dataIndex: 'version',
                              width: 100,
                              render: (v) => <span className="biz-mono">{v}</span>,
                            },
                            {
                              title: '制品版本',
                              dataIndex: 'artifact_version',
                              width: 110,
                              render: versionTag,
                            },
                            {
                              title: '模板版本',
                              dataIndex: 'prompt_version',
                              width: 110,
                              render: versionTag,
                            },
                            {
                              title: '备注',
                              dataIndex: 'note',
                              ellipsis: true,
                              render: (v) => v || '—',
                            },
                            {
                              title: '操作者',
                              dataIndex: 'created_by',
                              width: 100,
                              render: (v) => v ?? '—',
                            },
                            {
                              title: '发布时间',
                              dataIndex: 'created_at',
                              width: 170,
                              render: (v) => <span className="biz-mono">{formatLocalTime(v)}</span>,
                            },
                            {
                              title: '操作',
                              key: 'actions',
                              width: 80,
                              render: (_, record) => (
                                <Button type="link" size="small" onClick={() => setViewVersion(record)}>查看</Button>
                              ),
                            },
                          ]}
                        />
                      </Section>
            ),
          },
        ]}
      />
      </div>

      <Modal
        title={viewPrompt === null ? '模板' : `模板 ${viewPrompt.version}`}
        open={viewPrompt !== null}
        onCancel={() => setViewPrompt(null)}
        footer={<Button onClick={() => setViewPrompt(null)}>关闭</Button>}
        width={720}
      >
        {viewPrompt !== null && (
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            {[
              ['能力说明', viewPrompt.description],
              ['适用场景', viewPrompt.when_to_use],
              ['输出契约', viewPrompt.output_contract],
              ['示例', viewPrompt.examples],
              ['硬约束', viewPrompt.system_policy],
              ['用户模板', viewPrompt.user_template],
            ].map(([label, value]) => (
              <div key={label}>
                <Text strong>{label}</Text>
                <Paragraph style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{value || '—'}</Paragraph>
              </div>
            ))}
          </Space>
        )}
      </Modal>

      <Modal
        title={viewVersion === null ? '能力版本' : `能力版本 ${viewVersion.version}`}
        open={viewVersion !== null}
        onCancel={() => setViewVersion(null)}
        footer={[
          <Button key="close" onClick={() => setViewVersion(null)}>关闭</Button>,
          <Button key="download" type="primary" onClick={downloadLinkedArtifact}>下载关联制品</Button>,
        ]}
      >
        {viewVersion !== null && (
          <Space direction="vertical" size={4}>
            <span>能力版本：{versionTag(viewVersion.version)}</span>
            <span>制品版本：{versionTag(viewVersion.artifact_version)}</span>
            <span>模板版本：{versionTag(viewVersion.prompt_version)}</span>
            <span>备注：{viewVersion.note || '—'}</span>
            <span>操作者：{viewVersion.created_by ?? '—'}</span>
            <span>发布时间：{formatLocalTime(viewVersion.created_at)}</span>
          </Space>
        )}
      </Modal>

      <Modal
        title="发布新版本"
        open={publishOpen}
        onCancel={() => setPublishOpen(false)}
        onOk={publishVersion}
        okText="发布"
        cancelText="取消"
        confirmLoading={busy}
        destroyOnHidden
      >
        <Form form={publishForm} layout="vertical" requiredMark={false} style={{ marginTop: 12 }}>
          <Form.Item
            label="能力版本号"
            name="version"
            rules={[{ required: true, message: '填写版本号' }, VERSION_RULE]}
          >
            <Input placeholder="1.0.0" />
          </Form.Item>
          <Form.Item label="指向的制品版本" name="artifactVersion">
            <Select
              allowClear
              placeholder="可选"
              options={artifacts.map((item) => ({ label: item.version, value: item.version }))}
            />
          </Form.Item>
          <Form.Item label="指向的模板版本" name="promptVersion">
            <Select
              allowClear
              placeholder="可选"
              options={prompts.map((item) => ({ label: item.version, value: item.version }))}
            />
          </Form.Item>
          <Form.Item label="备注" name="note">
            <Input.TextArea rows={2} placeholder="本次发布改了什么（可选）" />
          </Form.Item>
        </Form>
      </Modal>
    </>
  )
}
