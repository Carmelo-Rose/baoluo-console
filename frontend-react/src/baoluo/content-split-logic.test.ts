import { describe, expect, it } from 'vitest'
import {
  groupConsecutive,
  pickVisibleSelection,
  productViewParam,
  readProductView,
  readUsageSection,
  resolveNamedItem,
  resolveShelfKey,
  USAGE_MEMBERS_TABLE_SCROLL,
  USAGE_RANK_TABLE_SCROLL,
  creatorEditorSurface,
  normalizeSavedInlineDraft,
  productCatalogShowsWorkflowId,
  resolveInlineEditorTarget,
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

  it('opens orphan creator editing inline on xl and keeps the dialog below xl', () => {
    expect(creatorEditorSurface(true)).toBe('inline')
    expect(creatorEditorSurface(false)).toBe('dialog')
    expect(
      resolveInlineEditorTarget(['demo-template'], ['pending-template'], 'pending-template')
    ).toBe('orphan')
    expect(
      resolveInlineEditorTarget(['demo-template'], ['demo-template'], 'demo-template')
    ).toBe('catalog')
    expect(resolveInlineEditorTarget(['demo-template'], [], null)).toBeNull()
  })

  it('writes trimmed inline drafts back after a successful save', () => {
    expect(
      normalizeSavedInlineDraft({
        nameDraft: '  新显示名  ',
        creatorDraft: '  林晓  ',
        originalName: '白底主图',
        nameSaved: true,
        creatorSaved: true,
        savedName: '新显示名',
      })
    ).toEqual({ nameDraft: '新显示名', creatorDraft: '林晓' })
    expect(
      normalizeSavedInlineDraft({
        nameDraft: '白底主图',
        creatorDraft: '  ',
        originalName: '白底主图',
        nameSaved: true,
        creatorSaved: false,
        savedName: null,
      })
    ).toEqual({ nameDraft: '白底主图', creatorDraft: '  ' })
    expect(
      templateEditorDirty({
        nameDraft: '新显示名',
        creatorDraft: '林晓',
        currentName: '新显示名',
        currentCreator: '林晓',
      })
    ).toBe(false)
  })

  it('keeps product workflow ids visible and usage tables independently scrollable', () => {
    expect(productCatalogShowsWorkflowId()).toBe(true)
    expect(USAGE_RANK_TABLE_SCROLL).toContain('lg:max-h-[calc(100vh-20rem)]')
    expect(USAGE_RANK_TABLE_SCROLL).toContain('lg:overflow-auto')
    expect(USAGE_MEMBERS_TABLE_SCROLL).toContain('lg:max-h-[calc(100vh-22rem)]')
    expect(USAGE_MEMBERS_TABLE_SCROLL).toContain(
      '[&_[data-slot=table-container]]:overflow-visible'
    )
  })
})
