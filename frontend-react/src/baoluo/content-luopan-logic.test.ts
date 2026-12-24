import { describe, expect, it } from 'vitest'
import {
  BACKFILL_LOST_HINT,
  FINGERPRINT_STALE_HINT,
  UNSAVED_BACKFILL_HINT,
  anyLaneDirty,
  backfillBlockReason,
  fingerprintError,
  isPicksLane,
  laneDirty,
  recipientsSignature,
  restartNotice,
  summarizeBatchPreview,
  validateRecipients,
  workspaceNameError,
} from './content-luopan-logic'

describe('luopan recipient validation', () => {
  it('requires every recipient and rejects duplicates on the same lane', () => {
    expect(validateRecipients([{ user: '', workspaceName: '罗盘报告' }])).toBe(
      '请选择第 1 位收件人。'
    )
    expect(
      validateRecipients([
        { user: 'linxiao', workspaceName: '运营' },
        { user: 'linxiao', workspaceName: '备份' },
      ])
    ).toBe('linxiao 在同一线路中重复了。')
    expect(
      validateRecipients([{ user: 'linxiao', workspaceName: '运营工作区' }])
    ).toBe('')
  })

  it('rejects reserved workspace names and path characters', () => {
    expect(workspaceNameError('.')).toContain('.')
    expect(workspaceNameError('..')).toContain('..')
    expect(workspaceNameError('a/b')).toContain('工作区名')
    expect(workspaceNameError('a\\b')).toContain('工作区名')
    expect(workspaceNameError('foo:bar')).toContain('工作区名')
    expect(workspaceNameError('ok name')).toBe('')
    expect(
      validateRecipients([{ user: 'linxiao', workspaceName: 'bad|name' }])
    ).toContain('第 1 位收件人')
  })
})

describe('luopan dirty and backfill guards', () => {
  it('detects unsaved recipient edits', () => {
    const saved = [{ user: 'linxiao', workspaceName: '运营工作区' }]
    const base = recipientsSignature(saved)
    expect(laneDirty(saved, base)).toBe(false)
    expect(
      laneDirty([{ user: 'zhouning', workspaceName: '运营工作区' }], base)
    ).toBe(true)
    expect(
      anyLaneDirty(
        { 运营报告: [{ user: 'zhouning', workspaceName: '' }] },
        { 运营报告: base }
      )
    ).toBe(true)
  })

  it('blocks picks, unsaved lanes, and empty eligible recipients', () => {
    expect(isPicksLane('picks')).toBe(true)
    expect(
      backfillBlockReason({ lane: 'picks', dirty: false, eligibleCount: 2 })
    ).toContain('AI 选品')
    expect(
      backfillBlockReason({ lane: '运营报告', dirty: true, eligibleCount: 1 })
    ).toBe(UNSAVED_BACKFILL_HINT)
    expect(
      backfillBlockReason({ lane: '运营报告', dirty: false, eligibleCount: 0 })
    ).toContain('已注册')
    expect(
      backfillBlockReason({ lane: '运营报告', dirty: false, eligibleCount: 1 })
    ).toBe('')
  })

  it('rewrites fingerprint failures and summarizes batch preview', () => {
    expect(fingerprintError('预览已失效，请重新预览后再补发')).toBe(
      FINGERPRINT_STALE_HINT
    )
    expect(fingerprintError('网络中断')).toBe('网络中断')
    expect(restartNotice(['linxiao', 'zhouning'])).toContain('重启后端')
    expect(BACKFILL_LOST_HINT).toContain('网关重启')
    expect(
      summarizeBatchPreview([
        {
          user: 'a',
          preview: {
            user: 'a',
            lane: '运营报告',
            startDate: '2026-12-23',
            endDate: '2026-12-24',
            total: 2,
            fingerprint: 'x',
          },
        },
        {
          user: 'b',
          preview: {
            user: 'b',
            lane: '运营报告',
            startDate: '2026-12-23',
            endDate: '2026-12-24',
            total: 0,
            fingerprint: 'y',
          },
        },
        { user: 'c', error: '该成员不是此线路的收件人' },
      ])
    ).toEqual({ ready: 1, empty: 1, failed: 1 })
  })
})
