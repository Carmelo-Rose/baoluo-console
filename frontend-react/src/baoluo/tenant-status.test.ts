import { describe, expect, it } from 'vitest'
import type { Member, Tenant } from '../../../shared/baoluo/types'
import {
  summarizeTenantStatus,
  tenantMatchesStatus,
  tenantStateLabel,
} from './tenant-status'

const tenant = (partial: Partial<Tenant> & Pick<Tenant, 'user'>): Tenant => ({
  role: 'member',
  ready: true,
  stale: false,
  activeSockets: 0,
  idleFor: '1m',
  port: 3000,
  ...partial,
})

describe('summarizeTenantStatus', () => {
  it('counts running, abnormal and stopped tenants and lists abnormal first', () => {
    const tenants: Tenant[] = [
      tenant({ user: 'ok' }),
      tenant({ user: 'stale-user', stale: true }),
      tenant({ user: 'starting', ready: false }),
    ]
    const members: Member[] = [
      { name: 'ok', role: 'member', running: true, stale: false },
      { name: 'offline', role: 'member', running: false, stale: false },
    ]
    const summary = summarizeTenantStatus(tenants, members)
    expect(summary.running).toBe(1)
    expect(summary.abnormal).toBe(2)
    expect(summary.stopped).toBe(1)
    expect(summary.abnormalTenants.map((item) => item.user)).toEqual([
      'stale-user',
      'starting',
    ])
    expect(tenantStateLabel(tenants[1]!)).toBe('待重启')
    expect(tenantMatchesStatus(tenants[0]!, 'ready')).toBe(true)
    expect(tenantMatchesStatus(tenants[1]!, 'stale')).toBe(true)
    expect(tenantMatchesStatus(tenants[2]!, 'starting')).toBe(true)
  })
  it('returns empty counts when status data is missing', () => {
    expect(summarizeTenantStatus(null, null)).toEqual({
      running: 0,
      abnormal: 0,
      stopped: 0,
      abnormalTenants: [],
    })
  })
})
