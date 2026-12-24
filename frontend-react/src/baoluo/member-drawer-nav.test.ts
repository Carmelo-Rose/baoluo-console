import { describe, expect, it } from 'vitest'
import { rolesPath } from './roles-leave'
import {
  archiveFromRoute,
  clearMemberDrawerQuery,
  memberDrawerPath,
  memberDrawerQuery,
  staysOnPage,
} from './member-drawer-nav'

describe('in-place member drawer navigation', () => {
  it('keeps the roles path when opening a member drawer query', () => {
    const query = memberDrawerQuery('linxiao', 'permissions')
    const next = `#/baoluo/roles?member=${query.member}&tab=${query.tab}`
    expect(memberDrawerPath(next)).toBe('/baoluo/roles')
    expect(rolesPath(next)).toBe('/baoluo/roles')
    expect(staysOnPage('#/baoluo/roles', next)).toBe(true)
  })

  it('does not treat a full member archive route as staying on roles', () => {
    expect(
      staysOnPage(
        '#/baoluo/roles',
        '#/member/linxiao?from=/baoluo/roles&tab=permissions'
      )
    ).toBe(false)
  })

  it('clears drawer query keys without changing the page path', () => {
    expect(clearMemberDrawerQuery()).toEqual({ member: '', tab: '' })
    expect(memberDrawerPath('#/baoluo/usage?member=chenke&tab=usage')).toBe(
      '/baoluo/usage'
    )
  })

  it('strips in-place drawer query before opening the full archive', () => {
    expect(
      archiveFromRoute('/baoluo/roles?member=chenke&tab=basic&role=ops')
    ).toBe('/baoluo/roles?role=ops')
    expect(archiveFromRoute('/baoluo/users?q=chen&page=2')).toBe(
      '/baoluo/users?q=chen&page=2'
    )
    expect(
      archiveFromRoute('#/baoluo/roles?member=chenke&tab=basic')
    ).toBe('/baoluo/roles')
  })
})
