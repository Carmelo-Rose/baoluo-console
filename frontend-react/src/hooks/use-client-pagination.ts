import { useMemo, useState } from 'react'
import {
  PAGE_SIZES,
  clampPage,
  slicePage,
  type PageSize,
} from '@/lib/pagination'

export function useClientPagination<T>(
  rows: readonly T[],
  options?: { resetKey?: string; defaultPageSize?: PageSize }
) {
  const defaultPageSize = options?.defaultPageSize ?? 20
  const resetKey = options?.resetKey ?? ''
  const [page, setPage] = useState(1)
  const [pageSize, setPageSizeState] = useState<PageSize>(defaultPageSize)
  const [seenResetKey, setSeenResetKey] = useState(resetKey)

  if (seenResetKey !== resetKey) {
    setSeenResetKey(resetKey)
    setPage(1)
  }

  const total = rows.length
  const current = clampPage(
    seenResetKey !== resetKey ? 1 : page,
    total,
    pageSize
  )
  if (page !== current) setPage(current)

  const pageRows = useMemo(
    () => slicePage(rows, current, pageSize),
    [rows, current, pageSize]
  )

  function setPageSize(next: number) {
    const size = (PAGE_SIZES as readonly number[]).includes(next)
      ? (next as PageSize)
      : defaultPageSize
    setPageSizeState(size)
    setPage(1)
  }

  return {
    page: current,
    pageSize,
    total,
    pageRows,
    setPage,
    setPageSize,
  }
}
