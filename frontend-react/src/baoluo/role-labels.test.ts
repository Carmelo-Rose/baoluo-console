import { describe, expect, it } from 'vitest'
import { displayRoleName } from './role-labels'

describe('displayRoleName', () => {
  it('prefers configured Chinese names and maps built-in roles', () => {
    expect(displayRoleName('admin', { admin: '业务管理员' })).toBe('业务管理员')
    expect(displayRoleName('admin')).toBe('管理员')
    expect(displayRoleName('designer')).toBe('设计师')
    expect(displayRoleName('member')).toBe('普通成员')
  })
  it('falls back to the original id for unknown custom roles', () => {
    expect(displayRoleName('ops-lead')).toBe('ops-lead')
  })
})
