import { describe, expect, it } from 'vitest'
import {
  creatorBlockReason,
  creatorEditBlocked,
  creatorPayload,
  validateCreator,
  validateDisplayName,
} from './content-template-names-logic'

describe('template display names', () => {
  it('rejects empty, oversized, and control-character names', () => {
    expect(validateDisplayName('   ', '白底主图').error).toContain('不能为空')
    expect(validateDisplayName('名'.repeat(41), '原名').error).toContain('40')
    expect(validateDisplayName('坏\n名', '原名').error).toContain('控制字符')
  })

  it('clears the override when the draft matches the original name', () => {
    expect(validateDisplayName(' 白底主图 ', '白底主图')).toEqual({
      error: '',
      name: null,
    })
    expect(validateDisplayName('新名称', '白底主图')).toEqual({
      error: '',
      name: '新名称',
    })
  })
})

describe('template creators', () => {
  it('allows free-text names and rejects overflow or multiline values', () => {
    expect(validateCreator('林晓')).toBe('')
    expect(validateCreator('')).toBe('')
    expect(validateCreator('a'.repeat(101))).toContain('100')
    expect(validateCreator('林\n晓')).toContain('单行')
    expect(creatorPayload('  林晓  ')).toBe('林晓')
  })

  it('disables editing when usage failed or metadataError is present', () => {
    expect(
      creatorEditBlocked({
        usageReady: true,
        usageError: '',
        metadataError: '文件损坏',
      })
    ).toBe(true)
    expect(
      creatorEditBlocked({
        usageReady: false,
        usageError: '读取失败',
      })
    ).toBe(true)
    expect(
      creatorEditBlocked({
        usageReady: true,
        usageError: '',
      })
    ).toBe(false)
    expect(
      creatorBlockReason({
        usageReady: true,
        usageError: '',
        metadataError: '文件损坏',
      })
    ).toBe('文件损坏')
  })
})
