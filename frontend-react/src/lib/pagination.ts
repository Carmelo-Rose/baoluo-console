export const PAGE_SIZES = [20, 50, 100] as const
export type PageSize = (typeof PAGE_SIZES)[number]

export function pageCount(total: number, pageSize: number) {
  if (pageSize <= 0) return 1
  return Math.max(1, Math.ceil(Math.max(0, total) / pageSize))
}

export function clampPage(page: number, total: number, pageSize: number) {
  const pages = pageCount(total, pageSize)
  if (!Number.isFinite(page) || page < 1) return 1
  return Math.min(Math.floor(page), pages)
}

export function slicePage<T>(rows: readonly T[], page: number, pageSize: number) {
  const current = clampPage(page, rows.length, pageSize)
  const start = (current - 1) * pageSize
  return rows.slice(start, start + pageSize)
}

export function showPager(total: number, pageSize: number) {
  return total > pageSize
}

export function showPageSize(
  total: number,
  pageSizes: readonly number[] = PAGE_SIZES
) {
  const minSize = Math.min(...pageSizes)
  return Number.isFinite(minSize) && total > minSize
}
