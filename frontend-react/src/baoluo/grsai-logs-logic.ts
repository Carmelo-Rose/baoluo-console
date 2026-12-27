/** Platform consumption log helpers. Query shape matches GET /api/grsai/logs. */
import type { GrsaiLogRow } from '../../../shared/baoluo/types'
import { presetDays } from './usage-logic'

export const LOG_PAGE_SIZES = [20, 50, 100] as const
export const LOG_VIEWS = ['detail', 'day', 'model'] as const
export type LogView = (typeof LOG_VIEWS)[number]
export type LogSort = 'time' | 'credits' | 'model'
export type LogOrder = 'asc' | 'desc'

export const LOG_RESULT_OPTIONS = [
  { label: '全部结果', value: '' },
  { label: '成功', value: '0' },
  { label: '失败', value: '1' },
  { label: '退款', value: '2' },
] as const

export function defaultLogRange(now = Date.now()): [string, string] {
  const days = presetDays(now, 30)
  return [days[0].date, days[days.length - 1].date]
}

export function resultLabel(value: number | null | undefined) {
  if (value === 2) return '退款'
  if (value === 1) return '失败'
  return '成功'
}

export function resultTone(
  value: number | null | undefined
): 'success' | 'warning' | 'destructive' {
  if (value === 2) return 'warning'
  if (value === 1) return 'destructive'
  return 'success'
}

export function readLogView(raw: string | null): LogView {
  return raw && (LOG_VIEWS as readonly string[]).includes(raw)
    ? (raw as LogView)
    : 'detail'
}

export function nextLogSort(
  currentSort: LogSort,
  currentOrder: LogOrder,
  column: LogSort
): { sort: LogSort; order: LogOrder } {
  if (currentSort !== column) return { sort: column, order: 'desc' }
  return { sort: column, order: currentOrder === 'desc' ? 'asc' : 'desc' }
}

export function buildLogsQuery(input: {
  since: string
  until: string
  model: string
  resultType: string
  keyword: string
  page: number
  pageSize: number
  sort: LogSort
  order: LogOrder
}) {
  const query = new URLSearchParams({
    since: input.since,
    until: input.until,
    page: String(input.page),
    pageSize: String(input.pageSize),
    sort: input.sort,
    order: input.order,
  })
  if (input.model) query.set('model', input.model)
  if (input.resultType !== '') query.set('resultType', input.resultType)
  if (input.keyword.trim()) query.set('keyword', input.keyword.trim())
  return query
}

export function logDetailRows(row: GrsaiLogRow) {
  return [
    { label: '时间', value: row.createTime ?? '—' },
    { label: 'taskId', value: row.taskId ?? '—' },
    { label: '模型', value: row.model ?? '—' },
    { label: 'service', value: row.service ?? '—' },
    { label: '积分', value: String(row.credits ?? '—') },
    { label: '耗时', value: (row.useSecond ?? 0) + ' s' },
    { label: '结果', value: resultLabel(row.resultType) },
    { label: '备注', value: row.remark ?? '—' },
  ]
}

export function pageCount(total: number, pageSize: number) {
  if (pageSize <= 0) return 1
  return Math.max(1, Math.ceil(total / pageSize))
}

export type LogsLoadState<T> = {
  key: string
  data: T | null
  error: string
}

/** Keep the last successful payload while a newer logs request is in flight. */
export function visibleLogsLoad<T>(
  result: LogsLoadState<T> | null,
  requestKey: string
): { data: T | null; error: string; loading: boolean } {
  const matched = result?.key === requestKey
  return {
    data: result?.data ?? null,
    error: matched ? (result?.error ?? '') : '',
    loading: !matched,
  }
}
