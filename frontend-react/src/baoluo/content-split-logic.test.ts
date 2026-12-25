import { describe, expect, it } from 'vitest'
import {
  groupConsecutive,
  pickVisibleSelection,
  productViewParam,
  readProductView,
  readUsageSection,
  resolveNamedItem,
  resolveShelfKey,
  templateEditorDirty,
  usageSectionParam,
} from './content-split-logic'

describe('split layout selection helpers', () => {
  it('falls back to the first lane when the requested name is missing', () => {
    const lanes = [{ name: '运营报告' }, { name: 'picks' }]
    expect(resolveNamedItem(lanes, 'picks', (item) => item.name)?.name).toBe(
      'picks'
    )
    expect(resolveNamedItem(lanes, 'missing', (item) => item.name)?.name).toBe(
      '运营报告'
    )
    expect(resolveNamedItem([], '运营报告', (item) => item.name)).toBeUndefined()
  })

  it('keeps a valid shelf key and otherwise returns the all-groups sentinel', () => {
    expect(resolveShelfKey(['demo/apparel'], 'demo/apparel')).toBe(
      'demo/apparel'
    )
    expect(resolveShelfKey(['demo/apparel'], 'other')).toBe('')
    expect(resolveShelfKey(['demo/apparel'], '')).toBe('')
  })

  it('selects the first visible row when the previous selection left the page', () => {
    expect(pickVisibleSelection(['a', 'b'], 'b')).toBe('b')
    expect(pickVisibleSelection(['a', 'b'], 'c')).toBe('a')
    expect(pickVisibleSelection([], 'a')).toBeNull()
  })

  it('parses usage sections and product views from URL params', () => {
    expect(readUsageSection(null)).toBe('overview')
    expect(readUsageSection('members')).toBe('members')
    expect(readUsageSection('unknown')).toBe('overview')
    expect(usageSectionParam('overview')).toBe('')
    expect(usageSectionParam('rank')).toBe('rank')
    expect(readProductView('inspiration')).toBe('inspiration')
    expect(readProductView(null)).toBe('catalog')
    expect(productViewParam('catalog')).toBe('')
  })

  it('detects unsaved template editor drafts and groups consecutive rows', () => {
    expect(
      templateEditorDirty({
        nameDraft: '新名',
        creatorDraft: '林晓',
        currentName: '新名',
        currentCreator: '林晓',
      })
    ).toBe(false)
    expect(
      templateEditorDirty({
        nameDraft: '改过',
        creatorDraft: '林晓',
        currentName: '新名',
        currentCreator: '林晓',
      })
    ).toBe(true)
    expect(
      groupConsecutive(
        [
          { shelf: 'a', id: 1 },
          { shelf: 'a', id: 2 },
          { shelf: 'b', id: 3 },
        ],
        (row) => row.shelf
      )
    ).toEqual([
      { key: 'a', rows: [{ shelf: 'a', id: 1 }, { shelf: 'a', id: 2 }] },
      { key: 'b', rows: [{ shelf: 'b', id: 3 }] },
    ])
  })
})
