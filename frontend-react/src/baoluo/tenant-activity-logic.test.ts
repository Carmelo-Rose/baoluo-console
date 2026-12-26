import { describe, expect, it } from 'vitest'
import { activityActionLabel, activityActions, activityPresetDates, activityRequestKey, averageActivityDuration, moduleOverrides, validActivityDates } from './tenant-activity-logic'

describe('tenant activity dates', () => {
  it('uses inclusive Shanghai dates across the UTC date boundary', () => {
    const now = new Date('2026-01-01T16:30:00Z')
    expect(activityPresetDates('today', now)).toEqual({ start: '2026-01-02', end: '2026-01-02' })
    expect(activityPresetDates('7days', now)).toEqual({ start: '2025-12-27', end: '2026-01-02' })
    expect(activityPresetDates('30days', now)).toEqual({ start: '2025-12-04', end: '2026-01-02' })
  })

  it('rejects invalid and reversed custom dates', () => {
    expect(validActivityDates('2026-02-01', '2026-02-28')).toBe(true)
    expect(validActivityDates('2026-02-30', '2026-03-01')).toBe(false)
    expect(validActivityDates('2026-03-01', '2026-02-28')).toBe(false)
    expect(validActivityDates('2025-01-01', '2026-01-02')).toBe(false)
  })

  it('keeps tenant requests distinct and restores a module to inheritance', () => {
    expect(activityRequestKey('a', 'start=x', 1)).not.toBe(activityRequestKey('b', 'start=x', 1))
    expect(activityRequestKey('a', 'start=x', 1)).not.toBe(activityRequestKey('a', 'start=x', 2))
    expect(moduleOverrides({ image: false, video: true }, 'image', undefined)).toEqual({ video: true })
    expect(moduleOverrides({}, 'image', false)).toEqual({ image: false })
  })

  it('labels actions and reports duration samples without inventing an average', () => {
    expect(activityActions({ submit: 3, ingest: 2 })).toBe('提交 3 次、导入 2 次')
    expect(averageActivityDuration(10000, 2)).toBe('5.0 秒（2 条）')
    expect(averageActivityDuration(0, 0)).toBe('暂无样本')
    expect(activityActions({ ui_submit: 1, ui_abandon: 2, ui_error: 3 })).toBe('提交意图 1 次、编辑后未见提交即离开 2 次、错误提示 3 次')
  })

  it('describes UI events without inferring business outcomes', () => {
    const labels: Record<string, string> = { ui_view: '界面出现', ui_click: '点击', ui_change: '变更', ui_submit: '提交意图', ui_exit: '离开', ui_abandon: '编辑后未见提交即离开', ui_repeat: '连续点击', ui_error: '错误提示', ui_slow: '慢交互', ui_load: '加载耗时', ui_blocked: '操作被阻止', ui_stall: '主线程长任务', ui_cancel: '取消', ui_retry: '重试' }
    for (const [action, expected] of Object.entries(labels)) expect(activityActionLabel(action)).toBe(expected)
  })
})
