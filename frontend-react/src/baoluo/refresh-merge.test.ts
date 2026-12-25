import { describe, expect, it } from 'vitest'
import { empty, type Data } from './core'
import { mergeRefreshData, rolesRefreshHint } from './refresh-merge'

const cachedRoles = {
  users: [
    {
      name: 'alice',
      displayName: '小张',
      role: '运营',
      running: true,
      stale: false,
    },
  ],
  roles: [],
} as unknown as Data['roles']

describe('refresh merge', () => {
  it('keeps the last successful roles list when a later refresh fails', () => {
    const previous: Data = { ...empty, roles: cachedRoles }
    const next = mergeRefreshData(previous, {
      hosts: [],
      projects: [],
    })
    expect(next.roles).toBe(cachedRoles)
    expect(next.roles?.users).toHaveLength(1)
    expect(next.roles?.users[0]?.displayName).toBe('小张')
  })

  it('does not write a failed field back to the empty snapshot', () => {
    const previous: Data = {
      ...empty,
      roles: cachedRoles,
      usage: { report: null, status: { running: false } } as Data['usage'],
    }
    const failed = mergeRefreshData(previous, {})
    expect(failed.roles).toEqual(cachedRoles)
    expect(failed.usage).toBe(previous.usage)
    expect(failed.roles).not.toBeNull()
  })

  it('replaces a field only after that request succeeds', () => {
    const previous: Data = { ...empty, roles: cachedRoles }
    const refreshed = {
      ...cachedRoles!,
      users: [
        ...cachedRoles!.users,
        {
          name: 'bob',
          displayName: '小李',
          role: '设计',
          running: false,
          stale: false,
        },
      ],
    }
    const next = mergeRefreshData(previous, { roles: refreshed })
    expect(next.roles?.users).toHaveLength(2)
    expect(next.hosts).toEqual([])
  })
})

describe('roles refresh hint', () => {
  it('explains that the usage page is still using the cached member list', () => {
    expect(rolesRefreshHint('读取超时', true)).toBe(
      '成员名单刷新失败，当前沿用上次缓存。读取超时'
    )
    expect(rolesRefreshHint('读取超时', false)).toBe(
      '成员名单刷新失败。读取超时'
    )
    expect(rolesRefreshHint(undefined, true)).toBe('')
  })
})
