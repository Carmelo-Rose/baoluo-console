import { describe, expect, it } from 'vitest'
import type { RolesData } from '../../../shared/baoluo/types'
import { memberStatusOf, membersForRole } from './roles-logic'

const data = {
  users: [
    {
      name: 'direct',
      displayName: '直接',
      role: 'designer',
      running: true,
      stale: false,
    },
    {
      name: 'child',
      displayName: '继承',
      role: 'lead',
      running: true,
      stale: true,
    },
    {
      name: 'other',
      displayName: '其他',
      role: 'member',
      running: false,
      stale: false,
    },
  ],
  roles: [
    { name: 'member', holders: 1, isAdmin: false, isProtected: true },
    {
      name: 'designer',
      holders: 1,
      isAdmin: false,
      isProtected: false,
      base: 'member',
    },
    {
      name: 'lead',
      holders: 1,
      isAdmin: false,
      isProtected: false,
      base: 'designer',
    },
  ],
} as RolesData

describe('role member listing', () => {
  it('lists direct and inherited members for a role', () => {
    const members = membersForRole(data, 'designer')
    expect(members.map((item) => [item.name, item.inherited])).toEqual([
      ['direct', false],
      ['child', true],
    ])
  })

  it('uses the same online / stale / offline status words as member management', () => {
    expect(memberStatusOf({ running: true, stale: false })).toBe('online')
    expect(memberStatusOf({ running: true, stale: true })).toBe('stale')
    expect(memberStatusOf({ running: false, stale: false })).toBe('offline')
  })
})
