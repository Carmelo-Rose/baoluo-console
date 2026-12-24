import { describe, expect, it } from 'vitest'
import {
  luopanMenuVisible,
  staleTenantCount,
  statusMenuBadge,
} from './workspace-nav'

describe('workspace nav helpers', () => {
  it('hides the luopan menu only when the gateway disables it', () => {
    expect(luopanMenuVisible(false)).toBe(false)
    expect(luopanMenuVisible(true)).toBe(true)
    expect(luopanMenuVisible(undefined)).toBe(true)
  })

  it('counts stale tenants for the status badge', () => {
    expect(
      staleTenantCount([{ stale: true }, { stale: false }, { stale: true }])
    ).toBe(2)
    expect(statusMenuBadge(2)).toBe('2')
    expect(statusMenuBadge(0)).toBeUndefined()
  })
})
