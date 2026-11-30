import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { Card, Table } from 'antd'

/**
 * 管理台统一分页规格：每页 20 条、不提供页大小切换、只有一页时隐藏分页器。
 * 服务端分页（PagedTable / usePagedTable）与本地分页（LocalTable）都用这一份配置。
 */
export const DEFAULT_PAGE_SIZE = 20

/** 统一分页配置：分页样式与逻辑只在这里定义一次。 */
export function paginationOf({ current, total, onChange } = {}) {
  return {
    current,
    pageSize: DEFAULT_PAGE_SIZE,
    total,
    showSizeChanger: false,
    hideOnSinglePage: true,
    showTotal: (count) => `共 ${count} 条`,
    onChange,
  }
}

/**
 * 分页表格的数据侧：只做「拉一页 + 记总数 + 重载」三件事。
 *
 * fetchPage({ page, pageSize }) 期望返回 `{ rows, total }`；抛错由调用方处理
 * （组件里已经兜过一层，避免未捕获的 rejection 打崩整页）。
 */
export function usePagedTable(fetchPage, { deps = [] } = {}) {
  const [page, setPage] = useState(1)
  const [rows, setRows] = useState([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)

  const fetchRef = useRef(fetchPage)
  fetchRef.current = fetchPage
  const aliveRef = useRef(true)

  const load = useCallback(async (nextPage) => {
    setLoading(true)
    try {
      const result = await fetchRef.current({ page: nextPage, pageSize: DEFAULT_PAGE_SIZE })
      if (!aliveRef.current) return
      setRows(Array.isArray(result?.rows) ? result.rows : [])
      setTotal(Number(result?.total) || 0)
    } catch {
      if (!aliveRef.current) return
      setRows([])
      setTotal(0)
    } finally {
      if (aliveRef.current) setLoading(false)
    }
  }, [])

  // 筛选条件变化时回到第一页，再按新的 page 拉一次。
  const firstRun = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    if (firstRun.current) {
      firstRun.current = false
    } else if (page !== 1) {
      setPage(1)
      return () => {
        aliveRef.current = false
      }
    }
    void load(page)
    return () => {
      aliveRef.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, ...deps])

  const reload = useCallback(() => load(page), [load, page])

  return {
    rows,
    loading,
    total,
    reload,
    tableProps: {
      size: 'small',
      dataSource: rows,
      loading,
      pagination: paginationOf({
        current: page,
        total,
        onChange: (nextPage) => setPage(nextPage),
      }),
    },
  }
}

/**
 * 带卡片外壳的服务端分页表格。
 * `actions` 可以是节点，也可以是 `(reload) => ReactNode`，方便把「刷新」按钮接进来。
 */
export const PagedTable = forwardRef(function PagedTable(
  { title, actions, toolbar, rowKey, columns, fetchPage, deps, size = 'small', scroll, expandable },
  ref,
) {
  const { tableProps, reload } = usePagedTable(fetchPage, { deps })
  useImperativeHandle(ref, () => ({ reload }), [reload])
  const extra = typeof actions === 'function' ? actions(reload) : actions

  return (
    <Card title={title} extra={extra} styles={{ body: { padding: toolbar ? '12px 0 0' : 0 } }}>
      {toolbar ? <div style={{ padding: '0 12px 12px' }}>{toolbar}</div> : null}
      <Table rowKey={rowKey} columns={columns} scroll={scroll} expandable={expandable} {...tableProps} size={size} />
    </Card>
  )
})

/**
 * 本地分页表格（数据已全量在手）：统一每页 20 条与分页样式，只有一页时不显示分页器。
 * 用于抽屉/分区内的次级列表，避免各处手写 pagination。
 */
export function LocalTable({ rowKey, columns, dataSource, loading, scroll, expandable, ...rest }) {
  return (
    <Table
      size="small"
      rowKey={rowKey}
      columns={columns}
      dataSource={dataSource}
      loading={loading}
      scroll={scroll}
      expandable={expandable}
      pagination={paginationOf({ total: Array.isArray(dataSource) ? dataSource.length : 0 })}
      {...rest}
    />
  )
}
