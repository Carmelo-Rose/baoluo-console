import { afterEach, describe, expect, it } from 'vitest'
import {
  displayRoleName,
  readRoleLabelsFromBackend,
  setBackendRoleLabels,
} from './role-labels'

afterEach(() => {
  setBackendRoleLabels(null)
})

describe('displayRoleName', () => {
  it('prefers configured Chinese names and maps built-in roles', () => {
    expect(displayRoleName('admin', { admin: '业务管理员' })).toBe('业务管理员')
    expect(displayRoleName('admin')).toBe('管理员')
    expect(displayRoleName('designer')).toBe('设计师')
    expect(displayRoleName('member')).toBe('普通成员')
  })
  it('falls back to the original id for unknown custom roles', () => {
    expect(displayRoleName('ops-lead')).toBe('ops-lead')
    expect(displayRoleName('finance')).toBe('finance')
  })
  it('uses backend role labels when callers omit the map', () => {
    const labels = readRoleLabelsFromBackend(
      { runtime: { roleLabels: { finance: '财务' } } },
      { roles: [{ name: 'ops-lead', label: '值班负责人' }] }
    )
    expect(labels).toEqual({ finance: '财务', 'ops-lead': '值班负责人' })
    setBackendRoleLabels(labels)
    expect(displayRoleName('finance')).toBe('财务')
    expect(displayRoleName('ops-lead')).toBe('值班负责人')
    expect(displayRoleName('admin')).toBe('管理员')
  })
})
