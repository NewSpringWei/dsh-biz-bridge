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

/** 数据列表的序号列：offset 是当前页第一条数据的全局序号（从 0 开始）。 */
export function rowIndexColumn(offset = 0) {
  return {
    title: '序号',
    key: '__index',
    width: 72,
    align: 'center',
    render: (_, __, index) => offset + index + 1,
  }
}

/** 给数据列表在最前面加一列序号；分页时按当前页偏移连续编号。 */
export function withRowIndex(columns, offset = 0) {
  return Array.isArray(columns) ? [rowIndexColumn(offset), ...columns] : columns
}

/**
 * 分页表格的数据侧：拉一页、记总数、切页/筛选/重载。
 *
 * fetchPage({ page, pageSize }) 期望返回 `{ rows, total }`；抛错由调用方处理
 * （组件里已经兜过一层，避免未捕获的 rejection 打崩整页）。
 *
 * 切页只拉当前页；筛选条件（deps）变化时回到第 1 页再拉。
 */
export function usePagedTable(fetchPage, { deps = [] } = {}) {
  const [page, setPage] = useState(1)
  const [rows, setRows] = useState([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)

  const fetchRef = useRef(fetchPage)
  fetchRef.current = fetchPage
  // 只认最后一次请求的结果，避免快速切页时旧响应覆盖新页。
  const seqRef = useRef(0)

  const load = useCallback(async (nextPage) => {
    const seq = ++seqRef.current
    setLoading(true)
    try {
      const result = await fetchRef.current({ page: nextPage, pageSize: DEFAULT_PAGE_SIZE })
      if (seq !== seqRef.current) return
      setRows(Array.isArray(result?.rows) ? result.rows : [])
      setTotal(Number(result?.total) || 0)
    } catch {
      if (seq !== seqRef.current) return
      setRows([])
      setTotal(0)
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }, [])

  // 筛选条件与页码共用一条加载链路：条件变化时先回第 1 页，否则只拉当前页。
  // 条件用序列化后的值做依赖，调用方每次传新对象（如查询参数）也不会被误判为变化。
  const depsKey = JSON.stringify(deps ?? [])
  const lastDepsKey = useRef(depsKey)
  useEffect(() => {
    const changed = lastDepsKey.current !== depsKey
    lastDepsKey.current = depsKey
    if (changed && page !== 1) {
      setPage(1)
      return
    }
    void load(page)
  }, [page, depsKey, load])

  const reload = useCallback(() => load(page), [load, page])

  return {
    page,
    total,
    rows,
    loading,
    offset: (page - 1) * DEFAULT_PAGE_SIZE,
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
 * 带卡片外壳的服务端分页表格，默认在最前面加一列序号（按页码连续编号）。
 * `actions` 可以是节点，也可以是 `(reload) => ReactNode`，方便把「刷新」按钮接进来。
 */
export const PagedTable = forwardRef(function PagedTable(
  { title, actions, toolbar, rowKey, columns, fetchPage, deps, size = 'small', scroll, expandable, showIndex = true },
  ref,
) {
  const { tableProps, reload, offset } = usePagedTable(fetchPage, { deps })
  useImperativeHandle(ref, () => ({ reload }), [reload])
  const extra = typeof actions === 'function' ? actions(reload) : actions
  const indexedColumns = showIndex ? withRowIndex(columns, offset) : columns

  return (
    <Card title={title} extra={extra} styles={{ body: { padding: toolbar ? '12px 0 0' : 0 } }}>
      {toolbar ? <div style={{ padding: '0 12px 12px' }}>{toolbar}</div> : null}
      <Table rowKey={rowKey} columns={indexedColumns} scroll={scroll} expandable={expandable} {...tableProps} size={size} />
    </Card>
  )
})

/**
 * 本地分页表格（数据已全量在手）：统一每页 20 条与分页样式，只有一页时不显示分页器。
 * 默认在最前面加一列序号，序号按当前页码连续编号。
 */
export function LocalTable({ rowKey, columns, dataSource, loading, scroll, expandable, showIndex = true, ...rest }) {
  const total = Array.isArray(dataSource) ? dataSource.length : 0
  const [page, setPage] = useState(1)
  const pageCount = Math.max(1, Math.ceil(total / DEFAULT_PAGE_SIZE))
  useEffect(() => {
    if (page > pageCount) setPage(pageCount)
  }, [page, pageCount])
  const indexedColumns = showIndex ? withRowIndex(columns, (page - 1) * DEFAULT_PAGE_SIZE) : columns

  return (
    <Table
      size="small"
      rowKey={rowKey}
      columns={indexedColumns}
      dataSource={dataSource}
      loading={loading}
      scroll={scroll}
      expandable={expandable}
      pagination={paginationOf({ current: page, total, onChange: (next) => setPage(next) })}
      {...rest}
    />
  )
}