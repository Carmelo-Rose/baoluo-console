import { describe, expect, it } from 'vitest'
import {
  confirmedStorageActions,
  storageBytes,
  storageLabel,
  storagePercent,
  storageTime,
} from './storage-logic'

describe('storage presentation helpers', () => {
  it('formats unknown and byte metrics without inventing samples', () => {
    expect(storageBytes(null)).toBe('未知')
    expect(storageBytes(2048)).toBe('2.00 KiB')
    expect(storagePercent(null)).toBe('未知')
    expect(storagePercent(0.5)).toBe('50.0%')
  })
  it('labels known states and guards all destructive/configuration actions', () => {
    expect(storageLabel('online')).toBe('在线')
    expect(storageLabel('waiting')).toBe('等待索引')
    expect(storageLabel('disabled')).toBe('未开启')
    expect(storageLabel('retrying')).toBe('等待重试')
    expect(storageLabel(null)).toBe('未知')
    for (const action of [
      'index.rebuild',
      'tenant.cache.clear',
      'cache.expired.clear',
      'migration.switch',
      'migration.rollback',
      'config.update',
    ])
      expect(confirmedStorageActions.has(action)).toBe(true)
  })
  it('keeps invalid timestamps visibly unknown', () =>
    expect(storageTime('invalid')).toBe('未知'))
})
