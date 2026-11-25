import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { Card, Table } from 'antd'

/**
 * 分页表格的数据侧：只做「拉一页 + 记总数 + 重载」三件事。
 *
 * fetchPage({ page, pageSize }) 期望返回 `{ rows, total }`；抛错由调用方处理
 * （组件里已经兜过一层，避免未捕获的 rejection 打崩整页）。
 */
export function usePagedTable(fetchPage, { deps = [], pageSize: initialPageSize = 20, sizeChanger = false } = {}) {
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(initialPageSize)
  const [rows, setRows] = useState([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)

  const fetchRef = useRef(fetchPage)
  fetchRef.current = fetchPage
  const aliveRef = useRef(true)

  const load = useCallback(async (nextPage, nextPageSize) => {
    setLoading(true)
    try {
      const result = await fetchRef.current({
        page: nextPage,
        pageSize: nextPageSize,
      })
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

  // 筛选条件变化时回到第一页，再按新的 page/pageSize 拉一次。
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
    void load(page, pageSize)
    return () => {
      aliveRef.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pageSize, ...deps])

  const reload = useCallback(() => load(page, pageSize), [load, page, pageSize])

  return {
    rows,
    loading,
    total,
    reload,
    tableProps: {
      size: 'small',
      dataSource: rows,
      loading,
      pagination: {
        current: page,
        pageSize,
        total,
        showSizeChanger: sizeChanger,
        pageSizeOptions: ['20', '50', '100'],
        showTotal: (count) => `共 ${count} 条`,
        onChange: (nextPage, nextPageSize) => {
          if (nextPageSize !== pageSize) {
            setPageSize(nextPageSize)
            setPage(1)
            return
          }
          setPage(nextPage)
        },
      },
    },
  }
}

/**
 * 带卡片外壳的分页表格。
 * `actions` 可以是节点，也可以是 `(reload) => ReactNode`，方便把「刷新」按钮接进来。
 */
export const PagedTable = forwardRef(function PagedTable(
  {
    title,
    actions,
    toolbar,
    rowKey,
    columns,
    fetchPage,
    deps,
    pageSize,
    sizeChanger = false,
    size = 'small',
    scroll,
    expandable,
  },
  ref,
) {
  const { tableProps, reload } = usePagedTable(fetchPage, {
    deps,
    pageSize,
    sizeChanger,
  })
  useImperativeHandle(ref, () => ({ reload }), [reload])
  const extra = typeof actions === 'function' ? actions(reload) : actions

  return (
    <Card title={title} extra={extra} styles={{ body: { padding: toolbar ? '12px 0 0' : 0 } }}>
      {toolbar ? <div style={{ padding: '0 12px 12px' }}>{toolbar}</div> : null}
      <Table rowKey={rowKey} columns={columns} scroll={scroll} expandable={expandable} {...tableProps} size={size} />
    </Card>
  )
})
