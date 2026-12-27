import { describe, expect, it } from 'vitest'
import type { FeedbackItem } from '../../../shared/baoluo/types'
import {
  beijingDayBound,
  buildFeedbackQuery,
  emptyFeedbackFilters,
  feedbackExportPayload,
  nextFeedbackKey,
  tallyRate,
  tallyTotal,
  togglePendingStatus,
  triageDirty,
} from './content-feedback-logic'

const sample: FeedbackItem = {
  key: 'linxiao:1',
  tenant: 'linxiao',
  tenantName: '林晓',
  kind: 'message',
  rating: 'negative',
  category: 'bug',
  note: '含,逗号和"引号"',
  createdAt: Date.parse('2026-12-24T01:00:00+08:00'),
  updatedAt: Date.parse('2026-12-24T02:00:00+08:00'),
  prompt: '第一行\n第二行',
  response: '回答',
  triage: {
    status: 'new',
    tags: ['出图'],
    remark: '',
    revision: 'r1',
  },
}

describe('feedback query and dates', () => {
  it('converts Beijing calendar days to millisecond bounds', () => {
    expect(beijingDayBound('2026-12-24', false)).toBe(
      String(Date.parse('2026-12-24T00:00:00+08:00'))
    )
    expect(beijingDayBound('2026-12-24', true)).toBe(
      String(Date.parse('2026-12-24T23:59:59.999+08:00'))
    )
  })

  it('builds list and export queries from the current filters', () => {
    const filters = {
      ...emptyFeedbackFilters(),
      q: ' 出图 ',
      status: 'new',
      tag: '出图',
      model: 'demo',
      from: '2026-12-23',
      to: '2026-12-24',
    }
    const list = buildFeedbackQuery(filters, 1, 50)
    expect(list.get('offset')).toBe('50')
    expect(list.get('limit')).toBe('50')
    expect(list.get('q')).toBe('出图')
    expect(list.get('status')).toBe('new')
    expect(list.get('from')).toBe(beijingDayBound('2026-12-23', false))
    expect(list.get('to')).toBe(beijingDayBound('2026-12-24', true))
    const exported = buildFeedbackQuery(filters, 0, 20, false)
    expect(exported.get('offset')).toBeNull()
    expect(exported.get('limit')).toBeNull()
    expect(exported.get('tag')).toBe('出图')
  })
})

describe('feedback export and triage helpers', () => {
  it('writes JSONL and BOM CSV with escaped cells', () => {
    const jsonl = feedbackExportPayload(
      [sample],
      'jsonl',
      new Date('2026-12-24T00:00:00Z')
    )
    expect(jsonl.name).toBe('feedback-2026-12-24.jsonl')
    expect(jsonl.content.endsWith('\n')).toBe(true)
    expect(JSON.parse(jsonl.content.trim()).key).toBe(sample.key)

    const csv = feedbackExportPayload(
      [sample],
      'csv',
      new Date('2026-12-24T00:00:00Z')
    )
    expect(csv.name).toBe('feedback-2026-12-24.csv')
    expect(csv.content.startsWith('\uFEFF')).toBe(true)
    expect(csv.content).toContain('"含,逗号和""引号"""')
    expect(csv.content).toContain('"第一行\n第二行"')
    expect(csv.content.endsWith('\r\n')).toBe(true)
  })

  it('finds the next row, toggles pending filter, and scores tallies', () => {
    expect(nextFeedbackKey([{ key: 'a' }, { key: 'b' }], 'a')).toBe('b')
    expect(nextFeedbackKey([{ key: 'a' }, { key: 'b' }], 'b')).toBeNull()
    expect(togglePendingStatus('')).toBe('new')
    expect(togglePendingStatus('new')).toBe('')
    expect(tallyTotal({ positive: 1, negative: 1, session: 2, product: 3 })).toBe(
      7
    )
    expect(tallyRate({ positive: 1, negative: 1, session: 0 })).toBe('50%')
    expect(tallyRate({ positive: 0, negative: 0, session: 2 })).toBe('—')
    expect(triageDirty(sample, 'new', '出图', '')).toBe(false)
    expect(triageDirty(sample, 'confirmed', '出图', '')).toBe(true)
  })
})
