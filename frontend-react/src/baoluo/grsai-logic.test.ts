import { describe, expect, it } from 'vitest'
import type { GrsaiStats, GrsaiTokenStatus } from '../../../shared/baoluo/types'
import {
  bindingDraft,
  bindingLabel,
  statsCsv,
  tokenBanner,
  tokenStatusText,
  tokenWriteError,
  validateBinding,
} from './grsai-logic'

const members = [
  { name: 'alice', displayName: '小张', role: '运营', running: true, stale: false },
]

const stats: GrsaiStats = {
  since: 1,
  until: 2,
  source: 'aggregate',
  creditsPerYuan: 20000,
  totals: {
    consumedCredits: 40000,
    yuan: 2,
    credits: 0,
    tasks: 3,
    keys: 1,
    days: 1,
  },
  byDay: [{ date: '2026-10-21', credits: 0, consumedCredits: 40000, tasks: 3, yuan: 2 }],
  byModel: [
    {
      model: 'gpt-image-2.5',
      name: 'GPT Image',
      category: 'image',
      credits: 0,
      consumedCredits: 40000,
      tasks: 3,
      yuan: 2,
      sharePct: 100,
    },
  ],
  byKey: [
    {
      apikey: 'sk-a********1111',
      tenant: 'alice',
      label: '',
      consumedCredits: 40000,
      yuan: 2,
      videoTasks: 1,
    },
  ],
  byTenant: [
    {
      group: 'alice',
      tenant: 'alice',
      label: '',
      consumedCredits: 40000,
      yuan: 2,
      keys: ['sk-a********1111'],
    },
  ],
  aggregateRows: 3,
}

describe('grsai helpers', () => {
  it('validates binding fields against backend limits', () => {
    expect(
      validateBinding({ apikey: '', tenant: 'alice', label: '', note: '' })
    ).toBe('请选择要绑定的 API Key')
    expect(
      validateBinding({ apikey: 'sk-a********1111', tenant: '', label: '', note: '' })
    ).toBe('租户和标签至少填一项')
    expect(
      validateBinding({
        apikey: 'sk-a********1111',
        tenant: 'a'.repeat(65),
        label: '',
        note: '',
      })
    ).toContain('租户名过长')
    expect(
      validateBinding({
        apikey: 'sk-a********1111',
        tenant: '',
        label: 'b'.repeat(33),
        note: '',
      })
    ).toContain('标签过长')
    expect(
      validateBinding({
        apikey: 'sk-a********1111',
        tenant: 'alice',
        label: '',
        note: 'n'.repeat(201),
      })
    ).toContain('备注过长')
    expect(
      validateBinding({
        apikey: 'sk-a********1111',
        tenant: 'alice',
        label: '图片',
        note: '备注',
      })
    ).toBeNull()
    expect(
      bindingDraft('sk-a********1111', [
        {
          apikey: 'sk-a********1111',
          tenant: 'alice',
          label: '图片',
          note: '预览样本',
        },
      ])
    ).toEqual({
      apikey: 'sk-a********1111',
      tenant: 'alice',
      label: '图片',
      note: '预览样本',
    })
    expect(bindingDraft('sk-new', [])).toEqual({
      apikey: 'sk-new',
      tenant: '',
      label: '',
      note: '',
    })
  })

  it('maps token 400/409 errors and never needs the secret value', () => {
    expect(tokenWriteError(400, 'Token 格式无效')).toBe('Token 格式无效')
    expect(tokenWriteError(409, '')).toContain('冲突')
    expect(tokenWriteError(500, '网关失败')).toBe('网关失败')
    const token: GrsaiTokenStatus = {
      state: 'valid',
      expiresAt: 1,
      daysLeft: 12,
      isAuth: true,
      email: 'ops@example.invalid',
      probedAt: 1,
      error: '',
    }
    expect(tokenBanner(token).title).toContain('剩余 12 天')
    expect(tokenStatusText({ ...token, error: '探测失败' })).toContain('探测失败')
    expect(JSON.stringify(token)).not.toContain('eyJ')
  })

  it('exports current-range CSV for each consumption view', () => {
    expect(bindingLabel({ tenant: 'alice', label: '' }, members)).toBe('小张')
    const day = statsCsv(stats, 'day', members)
    expect(day.startsWith('\uFEFF')).toBe(true)
    expect(day).toContain('2026-10-21')
    expect(statsCsv(stats, 'model', members)).toContain('图片')
    expect(statsCsv(stats, 'key', members)).toContain('小张')
    expect(statsCsv(stats, 'tenant', members)).toContain('alice')
    expect(day).not.toContain('NaN')
  })
})
