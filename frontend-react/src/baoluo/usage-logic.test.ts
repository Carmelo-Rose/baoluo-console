import { describe, expect, it } from 'vitest'
import type { UsageDay, UsageReportData } from '../../../shared/baoluo/types'
import {
  categoryShare,
  compareDelta,
  dailyTrend,
  filterMembers,
  formatRate,
  formatYuan,
  IMAGE_CALL_PRICE_MILLI,
  imageCostSummary,
  imageModelUsage,
  isHighErrorMember,
  isSilentMember,
  modelShare,
  presetDays,
  previousAvailable,
  previousDays,
  rangeDays,
  rankByKind,
  rowsCsv,
  safeRate,
  siteTotals,
  sortMembers,
  tenantRows,
  topShareText,
} from './usage-logic'

const NOW = Date.parse('2026-10-21T10:00:00+08:00')
const zero = {
  sessions: 0,
  forks: 0,
  subagentSessions: 0,
  userMessages: 0,
  turns: 0,
  toolCalls: 0,
  toolErrors: 0,
  image2Jobs: 0,
  image2Images: 0,
  image2Failed: 0,
  productOk: 0,
  productFailed: 0,
  productOther: 0,
  scriptCutTasks: 0,
}
const day = (date: string, extra: Partial<UsageDay>): UsageDay => ({
  ...zero,
  date,
  active: true,
  features: [],
  ...extra,
})

const report: UsageReportData = {
  version: 1,
  generatedAt: NOW,
  durationMs: 1200,
  timeZone: 'Asia/Shanghai',
  scanned: 'demo',
  since: null,
  until: null,
  categories: {
    tool: '工具',
    image2ModelImagesMissing: 'Image2模型出图数缺失',
  },
  warningCount: 0,
  warnings: [],
  tenants: [
    {
      user: 'alice',
      sessionLogVersions: { v4: 2 },
      features: [],
      totals: {
        ...zero,
        activeDays: 2,
        firstActive: NOW - 86_400_000 * 20,
        lastActive: NOW - 3_600_000,
      },
      days: [
        day('2026-10-21', {
          sessions: 2,
          turns: 8,
          userMessages: 5,
          toolCalls: 30,
          toolErrors: 6,
          image2Jobs: 4,
          image2Images: 6,
          image2Failed: 1,
          productOk: 2,
          productFailed: 1,
          scriptCutTasks: 3,
          features: [
            ['tool', 'product_set', 25, 3],
            ['tool', 'pwsh', 5, 0],
            ['skill', 'storyboard', 4, 1],
            ['model', 'deepseek/deepseek-flash', 6, 0],
            ['model', 'qwen/qwen-max', 2, 0],
            ['ui', 'image2/storyboard', 2, 0],
            ['ui', 'image2/retry', 1, 0],
            ['image2Model', 'gpt-image-2.5', 4, 1],
            ['image2ModelImages', 'gpt-image-2.5', 6, 0],
            ['image2Ratio', '1:1', 3, 0],
            ['image2Ratio', '3:4', 1, 0],
            ['productTemplate', 'cap-v1', 2, 1],
            ['productRange', 'main', 3, 0],
            ['scriptCutMode', 'silence', 3, 0],
          ],
        }),
        day('2026-10-01', {
          userMessages: 40,
          turns: 40,
          features: [['tool', 'read', 40, 0]],
        }),
      ],
    },
    {
      user: 'bob',
      sessionLogVersions: {},
      features: [],
      totals: {
        ...zero,
        activeDays: 1,
        firstActive: NOW - 86_400_000 * 9,
        lastActive: NOW - 86_400_000 * 9,
      },
      days: [
        day('2026-10-12', {
          image2Jobs: 2,
          image2Images: 3,
          features: [['image2Model', 'gpt-image-2.5', 2, 1]],
        }),
      ],
    },
  ],
}

const members = [
  {
    name: 'alice',
    displayName: '小张',
    role: '运营',
    running: true,
    stale: false,
  },
  {
    name: 'carol',
    displayName: '小李',
    role: '设计',
    running: false,
    stale: false,
  },
]
const dates = (span: number) =>
  new Set(rangeDays(NOW, span).map((item) => item.date))

describe('usage aggregation', () => {
  it('aggregates only selected Shanghai days and adds members with no data', () => {
    const rows = tenantRows(report, dates(7), members)
    const alice = rows.find((row) => row.user === 'alice')!
    expect(alice).toMatchObject({
      name: '小张',
      role: '运营',
      sessions: 2,
      turns: 8,
      toolCalls: 30,
      activeDays: 1,
      hasData: true,
    })
    expect(rows.find((row) => row.user === 'bob')!.turns).toBe(0)
    expect(rows.find((row) => row.user === 'carol')).toMatchObject({
      name: '小李',
      hasData: false,
      lastActive: null,
    })
    expect(presetDays(NOW, -1).map((item) => item.date)).toEqual(['2026-10-20'])
    expect(previousDays(rangeDays(NOW, 7))[0].date).toBe('2026-10-08')
    expect(previousAvailable(30, 90)).toBe(true)
    expect(previousAvailable(90, 90)).toBe(false)
  })

  it('ranks tools, skills, UI clicks, chat models and image models with user counts', () => {
    const rows = tenantRows(report, dates(7), members)
    expect(
      rankByKind(rows, 'tool').map((item) => [
        item.id,
        item.count,
        item.tenants,
      ])
    ).toEqual([
      ['product_set', 25, 1],
      ['pwsh', 5, 1],
    ])
    expect(rankByKind(rows, 'skill')[0]).toMatchObject({
      id: 'storyboard',
      count: 4,
      errors: 1,
      tenants: 1,
    })
    expect(rankByKind(rows, 'ui').map((item) => item.label)).toEqual([
      '图片生成 · 分镜',
      '图片生成 · 重试',
    ])
    expect(rankByKind(rows, 'model')[0]).toMatchObject({
      id: 'deepseek/deepseek-flash',
      count: 6,
    })
    expect(rankByKind(rows, 'image2Model')[0]).toMatchObject({
      id: 'gpt-image-2.5',
      count: 4,
      errors: 1,
    })
  })

  it('computes site totals, rates and daily trend without NaN', () => {
    const rows = tenantRows(report, dates(7), members)
    const totals = siteTotals(rows)
    expect(totals).toMatchObject({
      active: 1,
      sessions: 2,
      turns: 8,
      toolCalls: 30,
      toolErrors: 6,
      image2Jobs: 4,
      image2Images: 6,
      image2Failed: 1,
      productOk: 2,
      scriptCutTasks: 3,
    })
    expect(safeRate(1, 0)).toBeNull()
    expect(formatRate(1, 0)).toBe('—')
    expect(formatRate(6, 30)).toBe('20%')
    const trend = dailyTrend(report, rangeDays(NOW, 7))
    expect(trend.at(-1)).toMatchObject({
      date: '2026-10-21',
      active: 1,
      turns: 8,
      image2Images: 6,
      image2Failed: 1,
      toolCalls: 30,
      toolErrors: 6,
    })
    expect(trend.every((point) => Number.isFinite(point.turns))).toBe(true)
    const aliceTrend = dailyTrend(report, rangeDays(NOW, 7), 'alice')
    expect(aliceTrend.at(-1)).toMatchObject({
      date: '2026-10-21',
      active: 1,
      turns: 8,
      image2Images: 6,
    })
    expect(dailyTrend(report, rangeDays(NOW, 7), 'bob').at(-1)).toMatchObject({
      turns: 0,
      image2Images: 0,
    })
  })

  it('prices successful images, keeps unknown models unpriced, and bills layer splits per task', () => {
    const priced: UsageReportData = {
      ...report,
      tenants: [
        {
          ...report.tenants[0]!,
          days: [
            day('2026-10-21', {
              features: [
                ['image2Model', 'gpt-image-2.5', 1, 0],
                ['image2ModelImages', 'gpt-image-2.5', 1, 0],
                ['image2Model', 'nano-banana-2-lite', 3, 0],
                ['image2ModelImages', 'nano-banana-2-lite', 0, 0],
                ['image2Model', 'custom', 2, 0],
                ['image2ModelImages', 'custom', 2, 0],
                ['image2Model', 'nano-banana-3', 2, 0],
                ['image2ModelImages', 'nano-banana-3', 4, 0],
                ['image2Model', 'gpt-image-2-vip', 1, 0],
                ['image2Model', 'gpt-image-2.6', 2, 0],
                ['image2ModelImages', 'gpt-image-2.6', 2, 0],
                ['image2ModelImagesMissing', 'gpt-image-2.6', 1, 0],
                ['image2Model', 'nano-banana-3 图层拆分 · Grsai', 2, 0],
                ['image2ModelImages', 'nano-banana-3 图层拆分 · Grsai', 6, 0],
              ],
            }),
          ],
        },
      ],
    }
    const usage = imageModelUsage(
      tenantRows(priced, dates(7), members).find((row) => row.user === 'alice')!
    )
    expect(usage.find((item) => item.model === 'gpt-image-2.5')?.amount).toBe(
      30
    )
    expect(
      usage.find((item) => item.model === 'nano-banana-2-lite')?.amount
    ).toBe(0)
    expect(usage.find((item) => item.model === 'nano-banana-3')).toEqual({
      model: 'nano-banana-3',
      jobs: 2,
      images: 4,
      amount: 280,
    })
    expect(usage.find((item) => item.model === 'custom')?.amount).toBeNull()
    expect(
      usage.find((item) => item.model === 'gpt-image-2-vip')
    ).toMatchObject({
      images: null,
      amount: null,
    })
    expect(usage.find((item) => item.model === 'gpt-image-2.6')).toMatchObject({
      images: null,
      amount: null,
    })
    expect(
      usage.find((item) => item.model === 'nano-banana-3 图层拆分 · Grsai')
    ).toMatchObject({
      jobs: 2,
      images: 6,
      amount: null,
    })
    IMAGE_CALL_PRICE_MILLI['nano-banana-3 图层拆分 · Grsai'] = 70
    try {
      const layered = imageModelUsage(
        tenantRows(priced, dates(7), members).find(
          (row) => row.user === 'alice'
        )!
      )
      expect(
        layered.find((item) => item.model === 'nano-banana-3 图层拆分 · Grsai')
          ?.amount
      ).toBe(140)
    } finally {
      delete IMAGE_CALL_PRICE_MILLI['nano-banana-3 图层拆分 · Grsai']
    }
    const summary = imageCostSummary(usage)
    expect(summary.total).toBe(30 + 0 + 280)
    expect(summary.unpriced).toBe(4)
    const old = {
      ...priced,
      categories: { image2ModelImages: 'Image2模型出图' },
    }
    expect(
      imageModelUsage(tenantRows(old, dates(7), members)[0]!).every(
        (item) => item.amount === null
      )
    ).toBe(true)
    expect(formatYuan(30)).toBe('¥0.03')
    expect(formatYuan(22)).toBe('¥0.022')
    expect(formatYuan(120)).toBe('¥0.12')
  })

  it('compares equal-length windows and degrades when previous is missing', () => {
    expect(compareDelta(12, 10)).toMatchObject({
      text: '较前一段 +20%',
      tone: 'up',
      pct: 20,
    })
    expect(compareDelta(10, 10)).toMatchObject({ tone: 'flat' })
    expect(compareDelta(5, 0)).toMatchObject({ text: '前一段为 0', pct: null })
    expect(compareDelta(5, null)).toMatchObject({
      text: '无环比',
      tone: 'none',
    })
    expect(compareDelta(Number.NaN, 3).text).toBe('无环比')
  })

  it('filters silent and high-error members, then sorts and exports CSV', () => {
    const rows = tenantRows(report, dates(7), members)
    const alice = rows.find((row) => row.user === 'alice')!
    const bob = rows.find((row) => row.user === 'bob')!
    expect(isSilentMember(bob)).toBe(true)
    expect(isHighErrorMember(alice)).toBe(true)
    expect(filterMembers(rows, '', 'silent').map((row) => row.user)).toEqual([
      'bob',
    ])
    expect(
      filterMembers(rows, '小张', 'errors').map((row) => row.user)
    ).toEqual(['alice'])
    expect(sortMembers(rows, 'turns', 'desc')[0].user).toBe('alice')
    expect(topShareText(modelShare([alice]))).toContain(
      'deepseek/deepseek-flash'
    )
    expect(
      categoryShare([alice], 'image2Ratio').map((item) => item.id)
    ).toEqual(['1:1', '3:4'])
    const csv = rowsCsv([alice], NOW)
    expect(csv.startsWith('\uFEFF')).toBe(true)
    expect(csv).toContain('对话轮次')
    expect(csv).toContain('小张')
    expect(csv).not.toContain('NaN')
  })
})
