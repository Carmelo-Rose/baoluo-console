import type { FeedbackItem, FeedbackTally } from '../../../shared/baoluo/types'
import { download, toCsv, toJsonl } from '../../../shared/baoluo/feedback'

export { download, toCsv, toJsonl }

export const FEEDBACK_PAGE_SIZES = [20, 50, 100] as const
export const FEEDBACK_FILTER_DELAY_MS = 250

export type FeedbackFilters = {
  q: string
  tenant: string
  rating: string
  kind: string
  status: string
  category: string
  tag: string
  model: string
  from: string
  to: string
}

export const emptyFeedbackFilters = (): FeedbackFilters => ({
  q: '',
  tenant: '',
  rating: '',
  kind: '',
  status: '',
  category: '',
  tag: '',
  model: '',
  from: '',
  to: '',
})

export function beijingDayBound(date: string, end: boolean): string {
  return String(
    new Date(
      `${date}T${end ? '23:59:59.999' : '00:00:00'}+08:00`
    ).getTime()
  )
}

export function buildFeedbackQuery(
  filters: FeedbackFilters,
  page: number,
  pageSize: number,
  paging = true
): URLSearchParams {
  const params = new URLSearchParams()
  if (paging) {
    params.set('offset', String(page * pageSize))
    params.set('limit', String(pageSize))
  }
  const entries: [keyof FeedbackFilters, string][] = [
    ['q', filters.q],
    ['tenant', filters.tenant],
    ['rating', filters.rating],
    ['kind', filters.kind],
    ['status', filters.status],
    ['category', filters.category],
    ['tag', filters.tag],
    ['model', filters.model],
  ]
  for (const [key, value] of entries) {
    if (value.trim()) params.set(key, value.trim())
  }
  if (filters.from) params.set('from', beijingDayBound(filters.from, false))
  if (filters.to) params.set('to', beijingDayBound(filters.to, true))
  return params
}

export function exportStamp(now = new Date()): string {
  return now.toISOString().slice(0, 10)
}

export function feedbackExportPayload(
  items: readonly FeedbackItem[],
  format: 'jsonl' | 'csv',
  now = new Date()
): { name: string; content: string; type: string } {
  const stamp = exportStamp(now)
  if (format === 'jsonl')
    return {
      name: `feedback-${stamp}.jsonl`,
      content: toJsonl(items),
      type: 'application/x-ndjson;charset=utf-8',
    }
  return {
    name: `feedback-${stamp}.csv`,
    content: toCsv(items),
    type: 'text/csv;charset=utf-8',
  }
}

export function nextFeedbackKey(
  items: readonly Pick<FeedbackItem, 'key'>[],
  current: string
): string | null {
  const index = items.findIndex((item) => item.key === current)
  if (index < 0) return items[0]?.key ?? null
  return items[index + 1]?.key ?? null
}

export function tallyTotal(row: FeedbackTally): number {
  return row.positive + row.negative + row.session + (row.product || 0)
}

export function tallyRate(row: FeedbackTally): string {
  return row.positive + row.negative === 0
    ? '—'
    : `${Math.round((row.positive / (row.positive + row.negative)) * 100)}%`
}

export function pendingFilterActive(status: string): boolean {
  return status === 'new'
}

export function togglePendingStatus(status: string): string {
  return status === 'new' ? '' : 'new'
}

export function parseTags(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[,，]/)
        .map((tag) => tag.trim())
        .filter(Boolean)
    ),
  ]
}

export function triageDirty(
  item: FeedbackItem,
  status: string,
  tags: string,
  remark: string
): boolean {
  return (
    status !== item.triage.status ||
    parseTags(tags).join('\0') !== item.triage.tags.join('\0') ||
    remark !== item.triage.remark
  )
}
