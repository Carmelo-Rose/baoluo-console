import { describe, expect, it } from 'vitest'
import {
  clampPage,
  pageCount,
  showPageSize,
  showPager,
  slicePage,
} from './pagination'

describe('pagination helpers', () => {
  it('counts pages and clamps overflow to the last page', () => {
    expect(pageCount(0, 20)).toBe(1)
    expect(pageCount(20, 20)).toBe(1)
    expect(pageCount(21, 20)).toBe(2)
    expect(clampPage(9, 21, 20)).toBe(2)
    expect(clampPage(0, 21, 20)).toBe(1)
  })

  it('slices the current page and hides the pager when a page holds every row', () => {
    const rows = Array.from({ length: 25 }, (_, index) => index + 1)
    expect(slicePage(rows, 2, 20)).toEqual([21, 22, 23, 24, 25])
    expect(showPager(20, 20)).toBe(false)
    expect(showPager(21, 20)).toBe(true)
  })

  it('keeps the page-size selector after switching to a larger page size', () => {
    expect(showPageSize(20)).toBe(false)
    expect(showPageSize(21)).toBe(true)
    expect(showPageSize(30)).toBe(true)
    expect(showPager(30, 50)).toBe(false)
    expect(showPageSize(30, [20, 50, 100])).toBe(true)
  })
})
