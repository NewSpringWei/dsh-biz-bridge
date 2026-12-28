/**
 * 从技能仓库（SkillRepository 对外只读 API）浏览并导入 Skill 为 bridge 内部草稿。
 *
 * - 由 bridge 后端代理请求（不依赖浏览器 CORS）；baseUrl 来自 profile 配置
 *   biz.skillRepository.baseUrl，默认未启用。
 * - 仅展示远程当前对外可见（已启用且有发布）的 Skill；远程不提供历史版本与搜索，
 *   这里的搜索只是在已拉取的列表上做本地筛选。
 * - 导入只生成内部草稿（不发布、不生效、不覆盖已有版本）；user_template 由后端沿用
 *   当前生效版本，导入后可在编辑器里修改。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert, Button, Col, Descriptions, Empty, Input, Modal, Row, Space, Spin, Table, Tag, Tooltip, Typography, message,
} from 'antd'
import { CloudDownloadOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import { api } from '../api'
import { formatLocalTime } from '../format'
import { suggestNextVersion, validateVersion } from './skillEditorModel'

const { Text } = Typography

const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace'

export default function RemoteSkillImport({ open, capability, prompts = [], onClose, onImported }) {
  const [messageApi, holder] = message.useMessage()
  const [loading, setLoading] = useState(false)
  const [configured, setConfigured] = useState(false)
  const [baseUrl, setBaseUrl] = useState('')
  const [items, setItems] = useState([])
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [selectedName, setSelectedName] = useState('')
  const [detail, setDetail] = useState(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [localVersion, setLocalVersion] = useState('')
  const [importError, setImportError] = useState('')
  const [busy, setBusy] = useState(false)
  const cacheRef = useRef(new Map())
  const detailSeq = useRef(0)

  const localVersions = useMemo(() => prompts.map((item) => item.version), [prompts])

  const importedFor = (item) => prompts.find((local) => local.source_kind === 'skill-repository'
    && local.source_name === item.name
    && Number(local.source_version) === Number(item.version)
    && local.source_sha512 === item.sha512) ?? null

  const selectItem = async (name, sourceItems = items) => {
    const seq = ++detailSeq.current
    setSelectedName(name)
    setDetailError('')
    setImportError('')
    setDetail(null)
    const cached = cacheRef.current.get(name)
    if (cached !== undefined) {
      setDetailLoading(false)
      setDetail(cached)
      setLocalVersion(suggestNextVersion(localVersions) || '1.0.0')
      return
    }
    setDetailLoading(true)
    try {
      const payload = await api('/capabilities/prompt', { action: 'remote-detail', name })
      if (seq !== detailSeq.current) return
      const item = payload?.item
      if (!item || typeof item.content !== 'string') throw new Error('技能仓库未返回 Skill 详情')
      cacheRef.current.set(name, item)
      setDetail(item)
      setLocalVersion(suggestNextVersion(localVersions) || '1.0.0')
    } catch (cause) {
      if (seq !== detailSeq.current) return
      setDetailError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (seq === detailSeq.current) setDetailLoading(false)
    }
  }

  const loadList = async (selectFirst) => {
    setLoading(true)
    setError('')
    try {
      const payload = await api('/capabilities/prompt', { action: 'remote-list' })
      const ready = payload?.configured === true
      const list = Array.isArray(payload?.items) ? payload.items : []
      setConfigured(ready)
      setBaseUrl(String(payload?.baseUrl ?? ''))
      setItems(list)
      setSelectedName('')
      setDetail(null)
      setDetailError('')
      setImportError('')
      if (selectFirst && ready && list.length > 0) void selectItem(list[0].name, list)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setItems([])
      setSelectedName('')
      setDetail(null)
      setConfigured(false)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!open) return
    cacheRef.current = new Map()
    detailSeq.current += 1
    setSearch('')
    setImportError('')
    setDetailError('')
    setDetail(null)
    setSelectedName('')
    setLocalVersion('')
    void loadList(true)
    return () => { detailSeq.current += 1 }
  }, [open])

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    if (keyword === '') return items
    return items.filter((item) => item.name.toLowerCase().includes(keyword)
      || String(item.description ?? '').toLowerCase().includes(keyword))
  }, [items, search])

  const columns = [
    {
      title: 'Skill',
      dataIndex: 'name',
      render: (value, record) => (
        <div>
          <Space size={6} wrap>
            <Text strong className="biz-mono">{value}</Text>
            {importedFor(record) !== null && (
              <Tooltip title={'已导入为本地草稿 v' + importedFor(record).version}>
                <Tag color="green">已导入</Tag>
              </Tooltip>
            )}
          </Space>
          <Text
            type="secondary"
            ellipsis
            style={{ display: 'block', maxWidth: 280, fontSize: 12 }}
            title={record.description}
          >
            {record.description || '—'}
          </Text>
        </div>
      ),
    },
    {
      title: '远程版本',
      dataIndex: 'version',
      width: 90,
      render: (value) => <span className="biz-mono">v{value}</span>,
    },
    {
      title: '更新时间',
      dataIndex: 'updatedAt',
      width: 150,
      render: (value) => <span className="biz-mono" style={{ fontSize: 12 }}>{formatLocalTime(new Date(value).toISOString())}</span>,
    },
  ]

  const doImport = async () => {
    if (detail === null) return
    const version = String(localVersion).trim()
    if (!validateVersion(version)) {
      setImportError('本地版本号必须是三段式（0–999），如 2.9.0')
      return
    }
    if (localVersions.includes(version)) {
      setImportError('本地版本号 ' + version + ' 已存在，请换一个版本号')
      return
    }
    setImportError('')
    setBusy(true)
    try {
      const payload = await api('/capabilities/prompt', {
        action: 'remote-import', capabilityId: capability.id, name: detail.name, version,
      })
      const row = payload?.prompt
      messageApi.success('已从技能仓库导入为草稿 v' + version + '（' + detail.name + ' 远程 v' + detail.version + '）')
      await onImported?.(row)
    } catch (cause) {
      setImportError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const localAlready = detail !== null ? importedFor(detail) : null

  return (
    <>
      {holder}
      <Modal
        title={(
          <Space>
            <CloudDownloadOutlined />
            <span>从技能仓库导入 Skill</span>
          </Space>
        )}
        open={open}
        onCancel={onClose}
        width={1180}
        footer={null}
        destroyOnHidden
        maskClosable={false}
        styles={{ body: { maxHeight: 'calc(100vh - 170px)', overflowY: 'auto' } }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <Space wrap size={[8, 4]}>
            <Text strong>技能仓库</Text>
            {configured && <Text type="secondary" className="biz-mono" style={{ fontSize: 12 }}>{baseUrl}</Text>}
            {configured && <Text type="secondary">共 {items.length} 个对外可见 Skill</Text>}
          </Space>
          <Space wrap>
            <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void loadList(true)}>刷新</Button>
          </Space>
        </div>

        {error !== '' && (
          <Alert
            type="error"
            showIcon
            style={{ marginBottom: 12 }}
            title="读取技能仓库失败"
            description={error}
            action={(
              <Button size="small" onClick={() => void loadList(true)}>重试</Button>
            )}
          />
        )}

        {!configured && !loading && error === '' && (
          <Alert
            type="info"
            showIcon
            title="尚未配置技能仓库"
            description={(
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span>
                  在桥接 profile 的插件配置里设置 <span className="biz-mono">biz.skillRepository.baseUrl</span>，例如
                  {' '}<span className="biz-mono">http://127.0.0.1:8080/api/app/v1</span>，保存后重启桥接即可从技能仓库浏览并导入。
                </span>
                <span>默认未启用远程获取；bridge 内的提示词模板与管理不受影响。</span>
              </div>
            )}
          />
        )}

        {loading && items.length === 0 && configured === false && error === '' && (
          <div style={{ padding: '48px 0', textAlign: 'center' }}>
            <Spin tip="正在读取技能仓库列表…" />
          </div>
        )}

        {configured && (
          <Row gutter={[16, 16]}>
            <Col xs={24} lg={10}>
              <Input
                allowClear
                prefix={<SearchOutlined />}
                placeholder="按 Skill 名称或描述筛选"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                style={{ marginBottom: 10 }}
              />
              <Table
                rowKey="name"
                size="small"
                columns={columns}
                dataSource={filtered}
                pagination={false}
                scroll={{ y: 380 }}
                rowSelection={{
                  type: 'radio',
                  selectedRowKeys: selectedName === '' ? [] : [selectedName],
                  onChange: (keys) => { if (keys.length > 0) void selectItem(String(keys[0])) },
                }}
                onRow={(record) => ({
                  onClick: () => { if (record.name !== selectedName) void selectItem(record.name) },
                  style: { cursor: 'pointer' },
                })}
                locale={{
                  emptyText: (
                    <Empty
                      image={Empty.PRESENTED_IMAGE_SIMPLE}
                      description={items.length === 0 ? '技能仓库还没有已发布的 Skill' : '没有匹配的 Skill'}
                    />
                  ),
                }}
              />
              <Text type="secondary" style={{ display: 'block', marginTop: 8, fontSize: 12 }}>
                技能仓库对外只提供当前已启用且有发布的 Skill；没有搜索/分页接口，上方筛选仅作用于已拉取的列表。
              </Text>
            </Col>

            <Col xs={24} lg={14}>
              {detailLoading && (
                <div style={{ padding: '48px 0', textAlign: 'center' }}>
                  <Spin tip="正在读取远程 Skill 详情…" />
                </div>
              )}
              {!detailLoading && detailError !== '' && (
                <Alert
                  type="error"
                  showIcon
                  title="读取 Skill 详情失败"
                  description={detailError}
                  action={(
                    <Button size="small" disabled={selectedName === ''} onClick={() => void selectItem(selectedName)}>
                      重试
                    </Button>
                  )}
                />
              )}
              {!detailLoading && detailError === '' && detail === null && (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="从左侧选择一个 Skill 查看当前发布快照" />
              )}
              {!detailLoading && detailError === '' && detail !== null && (
                <div>
                  <Space wrap size={[8, 6]} style={{ marginBottom: 4 }}>
                    <Text strong style={{ fontSize: 16 }} className="biz-mono">{detail.name}</Text>
                    <Tag color="blue">远程发布 v{detail.version}</Tag>
                    {localAlready !== null && <Tag color="green">本地已有草稿 v{localAlready.version}</Tag>}
                  </Space>
                  <Text type="secondary" style={{ display: 'block', marginBottom: 10 }}>{detail.description}</Text>
                  <Descriptions
                    size="small"
                    column={2}
                    style={{ marginBottom: 10 }}
                    items={[
                      { key: 'version', label: '远程版本', children: 'v' + detail.version },
                      {
                        key: 'updated',
                        label: '远程更新时间',
                        children: formatLocalTime(new Date(detail.updatedAt).toISOString()),
                      },
                      {
                        key: 'sha',
                        label: 'sha512',
                        span: 2,
                        children: (
                          <Tooltip title={detail.sha512}>
                            <Text code style={{ fontSize: 12 }}>{detail.sha512.slice(0, 40)}…</Text>
                          </Tooltip>
                        ),
                      },
                    ]}
                  />
                  {localAlready !== null && (
                    <Alert
                      type="info"
                      showIcon
                      style={{ marginBottom: 10 }}
                      title={'该远程发布版本已导入为本地草稿 v' + localAlready.version}
                      description="再次导入会生成一个新的本地草稿版本，不会覆盖已有草稿、已发布版本或生效版本。"
                    />
                  )}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, marginBottom: 6 }}>
                    <Text strong>SKILL.md（远程当前发布快照原文）</Text>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {String(detail.content).length.toLocaleString('en-US')} 字符 · 只读预览
                    </Text>
                  </div>
                  <Input.TextArea
                    readOnly
                    aria-label="远程 SKILL.md 原文"
                    value={detail.content}
                    autoSize={{ minRows: 10, maxRows: 20 }}
                    style={{ fontFamily: MONO_FONT, fontSize: 12.5, background: '#fafafa' }}
                  />
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end', marginTop: 12 }}>
                    <div>
                      <Text strong>本地版本号</Text>
                      <Input
                        aria-label="本地版本号"
                        value={localVersion}
                        onChange={(event) => { setLocalVersion(event.target.value); setImportError('') }}
                        placeholder="如 2.9.0"
                        status={importError !== '' ? 'error' : undefined}
                        style={{ width: 180, marginTop: 4 }}
                      />
                    </div>
                    <Button
                      type="primary"
                      icon={<CloudDownloadOutlined />}
                      loading={busy}
                      onClick={() => void doImport()}
                    >
                      导入为内部草稿
                    </Button>
                  </div>
                  {importError !== '' && (
                    <Alert type="error" showIcon style={{ marginTop: 8 }} title={importError} />
                  )}
                  <Text type="secondary" style={{ display: 'block', marginTop: 8, fontSize: 12 }}>
                    导入只生成内部草稿：不会自动发布或生效，也不会覆盖已有草稿、已发布版本或当前生效版本；
                    用户模板沿用当前生效版本（可在导入后编辑）。远程版本号与 bridge 的三段式本地版本相互独立，导入后来源字段会记录两者。
                  </Text>
                </div>
              )}
            </Col>
          </Row>
        )}
      </Modal>
    </>
  )
}
