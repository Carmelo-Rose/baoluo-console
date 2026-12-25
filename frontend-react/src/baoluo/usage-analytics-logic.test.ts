import { describe, expect, it } from 'vitest'
import {
  ANALYTICS_EMPTY_HINT,
  actionDisplayName,
  actionShareItems,
  adoptionActionLabel,
  adoptionRows,
  analyticsRangeQuery,
  costCompareColumns,
  costNote,
  emptyImageGenFunnel,
  featureDisplayName,
  formatCohortCell,
  formatConversion,
  formatRetentionValue,
  formatYuanValue,
  funnelSampleSize,
  hasAnalyticsData,
  isNonUsageResultAction,
  memberAnalytics,
  resultUsageActions,
  retentionSampleSize,
  retentionStatusLabel,
  showFunnelConversion,
  showRetentionPercent,
  type AdoptionFeature,
  type CostCompare,
  type ImageGenFunnel,
  type UsageAnalyticsReport,
} from './usage-analytics-logic'

const funnel: ImageGenFunnel = {
  steps: [
    {
      id: 'submit',
      event: 'image_gen.submit',
      label: '提交',
      jobs: 8,
      events: 9,
      users: 4,
    },
    {
      id: 'completed',
      event: 'image_gen.completed',
      label: '完成',
      jobs: 6,
      events: 6,
      users: 3,
    },
    {
      id: 'resultUsed',
      event: 'image_gen.result_action',
      label: '结果被使用',
      jobs: 3,
      events: 4,
      users: 2,
    },
  ],
  conversion: {
    submitToCompleted: 0.75,
    completedToResultUsed: 0.5,
    submitToResultUsed: 0.375,
  },
  entryActions: [
    { action: 'template_card', count: 5, users: 3 },
    { action: 'history', count: 5, users: 2 },
  ],
  resultActions: [{ action: 'download', count: 3, users: 2 }],
  jobLinked: { submitted: 8, completed: 6, resultUsed: 3 },
}

const costs: CostCompare = {
  note: '生图费用估算与 grsai 平台参考金额口径不同，两个字段独立返回，绝不相加。',
  imageEstimate: {
    label: '生图费用估算',
    caption: '按出图单价估算',
    available: true,
    totalYuan: 0.06,
  },
  grsaiReference: {
    label: 'grsai 平台参考金额',
    caption: '来自现有平台消费日汇总',
    available: true,
    totalYuan: 2,
  },
  byDay: [
    { date: '2026-12-24', imageEstimateYuan: 0.06, grsaiReferenceYuan: 2 },
  ],
  byModel: [
    {
      model: 'gpt-image-2.5',
      imageEstimateYuan: 0.06,
      grsaiReferenceYuan: 2,
    },
  ],
  totals: { imageEstimateYuan: 0.06, grsaiReferenceYuan: 2 },
}

const report = {
  range: {
    start: '2026-12-18',
    end: '2026-12-24',
    days: 7,
    timeZone: 'Asia/Shanghai',
  },
  sources: { hasAnalyticsData: true },
  retention: {
    summary: {
      new: 2,
      continuing: 3,
      returning: 1,
      silent: 2,
      labels: {
        new: '新活跃',
        continuing: '持续活跃',
        returning: '回流',
        silent: '沉默',
      },
    },
    cohorts: [],
    members: [],
  },
  adoption: { features: [] },
  funnel: { imageGen: funnel },
  costs,
  members: [
    {
      user: 'chenke',
      hasAnalyticsData: true,
      retentionStatus: 'continuing',
      retentionStatusLabel: '持续活跃',
      adoption: [],
      funnel,
    },
  ],
} as UsageAnalyticsReport

describe('usage analytics presentation helpers', () => {
  it('builds a closed Shanghai date query from the usage day list', () => {
    expect(analyticsRangeQuery([])).toBe('')
    expect(
      analyticsRangeQuery([{ date: '2026-12-18' }, { date: '2026-12-24' }])
    ).toBe('start=2026-12-18&end=2026-12-24')
  })

  it('hides misleading retention percentages when the sample is under 5', () => {
    expect(showRetentionPercent(4)).toBe(false)
    expect(showRetentionPercent(5)).toBe(true)
    expect(formatRetentionValue(2, 4)).toBe('2 人')
    expect(formatRetentionValue(2, 8)).toBe('2 人 · 25%')
    expect(formatCohortCell(1, 3, 0.3333)).toBe('1 人')
    expect(formatCohortCell(2, 5, 0.4)).toBe('2 人 · 40%')
    expect(formatCohortCell(0, 5, null)).toBe('—')
    expect(
      retentionSampleSize({
        new: 1,
        continuing: 1,
        returning: 0,
        silent: 2,
      })
    ).toBe(4)
  })

  it('shows registered Chinese names and raw names for unknown features', () => {
    expect(
      featureDisplayName({
        feature: 'image_gen',
        label: 'Image2 生图',
        registered: true,
      })
    ).toBe('Image2 生图')
    expect(
      featureDisplayName({
        feature: 'luopan_board',
        label: 'luopan_board',
        registered: false,
      })
    ).toBe('luopan_board')
    const rows: AdoptionFeature[] = [
      {
        feature: 'zeta',
        label: 'zeta',
        registered: false,
        funnel: false,
        users: 9,
        events: 9,
        actions: [],
      },
      {
        feature: 'image_gen',
        label: 'Image2 生图',
        registered: true,
        funnel: true,
        users: 1,
        events: 2,
        actions: [],
      },
    ]
    expect(adoptionRows(rows).map((item) => item.feature)).toEqual([
      'image_gen',
      'zeta',
    ])
  })

  it('renders funnel conversion as an em dash when the denominator is 0', () => {
    expect(formatConversion(null)).toBe('—')
    expect(formatConversion(undefined)).toBe('—')
    expect(formatConversion(0.5)).toBe('50%')
    expect(formatConversion(0.375)).toBe('37.5%')
    expect(funnelSampleSize(funnel)).toBe(8)
    expect(showFunnelConversion(funnel)).toBe(true)
    expect(
      showFunnelConversion({
        ...funnel,
        steps: funnel.steps.map((step) =>
          step.id === 'submit' ? { ...step, jobs: 2 } : step
        ),
      })
    ).toBe(false)
  })

  it('keeps the two cost columns independent and never derives a combined total', () => {
    const columns = costCompareColumns(costs)
    expect(columns).toHaveLength(2)
    expect(columns[0].totalYuan).toBe(0.06)
    expect(columns[1].totalYuan).toBe(2)
    expect(columns.map((item) => item.id)).toEqual([
      'imageEstimate',
      'grsaiReference',
    ])
    expect(costNote(costs)).toContain('绝不相加')
    expect(formatYuanValue(0.06)).toBe('¥0.06')
    expect(formatYuanValue(2)).toBe('¥2.00')
    expect(formatYuanValue(null)).toBe('—')
    expect(JSON.stringify(columns)).not.toContain('2.06')
    expect(JSON.stringify(columns)).not.toContain('1.94')
  })

  it('maps known entry and result actions and matches members by login name', () => {
    expect(actionDisplayName('template_card', 'entry')).toBe('模板卡')
    expect(actionDisplayName('history', 'entry')).toBe('历史')
    expect(actionDisplayName('download', 'result')).toBe('下载')
    expect(actionDisplayName('custom_entry', 'entry')).toBe('custom_entry')
    expect(actionShareItems(funnel.entryActions, 'entry')[0]).toMatchObject({
      label: '模板卡',
      pct: 50,
    })
    expect(hasAnalyticsData(report)).toBe(true)
    expect(hasAnalyticsData(null)).toBe(false)
    expect(memberAnalytics(report, 'chenke')?.retentionStatusLabel).toBe(
      '持续活跃'
    )
    expect(memberAnalytics(report, '陈可')).toBeNull()
    expect(retentionStatusLabel('returning')).toBe('回流')
  })

  it('does not treat toggle_select or batch_clear_selection as result usage', () => {
    expect(isNonUsageResultAction('toggle_select')).toBe(true)
    expect(isNonUsageResultAction('batch_clear_selection')).toBe(true)
    expect(isNonUsageResultAction('download')).toBe(false)
    expect(actionDisplayName('toggle_select', 'result')).toBe('勾选')
    expect(actionDisplayName('batch_clear_selection', 'result')).toBe('清除选择')
    expect(actionDisplayName('toggle_select', 'result')).not.toBe('结果被使用')
    const mixed = [
      { action: 'download', count: 2, users: 1 },
      { action: 'toggle_select', count: 5, users: 2 },
      { action: 'batch_clear_selection', count: 3, users: 1 },
      { action: 'reedit', count: 1, users: 1 },
    ]
    expect(resultUsageActions(mixed).map((item) => item.action)).toEqual([
      'download',
      'reedit',
    ])
    expect(actionShareItems(mixed, 'result').map((item) => item.id)).toEqual([
      'download',
      'reedit',
    ])
    expect(actionShareItems(mixed, 'result')[0].pct).toBeCloseTo(66.666, 2)
    expect(
      adoptionActionLabel({ action: 'toggle_select', label: '结果被使用' })
    ).toBe('勾选')
    expect(
      adoptionActionLabel({
        action: 'batch_clear_selection',
        label: '结果被使用',
      })
    ).toBe('清除选择')
    expect(
      adoptionActionLabel({ action: 'result_action', label: '结果被使用' })
    ).toBe('结果被使用')
  })

  it('shows unregistered prompt_reverse by the raw feature name', () => {
    expect(
      featureDisplayName({
        feature: 'prompt_reverse',
        label: 'prompt_reverse',
        registered: false,
      })
    ).toBe('prompt_reverse')
    const rows: AdoptionFeature[] = [
      {
        feature: 'prompt_reverse',
        label: 'prompt_reverse',
        registered: false,
        funnel: false,
        users: 2,
        events: 4,
        actions: [
          { action: 'start', label: 'start', users: 2, events: 2 },
          { action: 'complete', label: 'complete', users: 1, events: 2 },
        ],
      },
      {
        feature: 'image_gen',
        label: 'Image2 生图',
        registered: true,
        funnel: true,
        users: 1,
        events: 3,
        actions: [],
      },
    ]
    expect(adoptionRows(rows).map((item) => item.feature)).toEqual([
      'image_gen',
      'prompt_reverse',
    ])
    expect(rows[0].funnel).toBe(false)
  })

  it('keeps an empty analytics state when tracking data is missing', () => {
    expect(ANALYTICS_EMPTY_HINT).toBe('埋点数据尚未产生')
    expect(hasAnalyticsData(null)).toBe(false)
    expect(
      hasAnalyticsData({
        ...report,
        sources: { hasAnalyticsData: false },
      })
    ).toBe(false)
    const empty = emptyImageGenFunnel()
    expect(empty.steps.map((step) => step.id)).toEqual([
      'submit',
      'completed',
      'resultUsed',
    ])
    expect(empty.steps[2].label).toBe('结果被使用')
    expect(empty.steps[2].events).toBe(0)
    expect(empty.resultActions).toEqual([])
    expect(funnelSampleSize(empty)).toBe(0)
    expect(showFunnelConversion(empty)).toBe(false)
  })
})
