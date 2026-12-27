import { describe, expect, it } from 'vitest'
import type { ProductTemplateUsage } from '../../../shared/baoluo/types'
import {
  catalogStatusLabel,
  filterCatalogRows,
  scopeTemplatesForTenant,
  tenantCatalogActive,
  unrecordedTenantCount,
} from './content-templates-logic'

const templates: ProductTemplateUsage[] = [
  {
    workflowId: 'used',
    name: '已用模板',
    brand: '品牌',
    category: '服饰',
    available: true,
    release: 'stable',
    creator: '林晓',
    useCount: 4,
    tenantCount: 1,
    firstUsedAt: 1,
    lastUsedAt: 2,
    tenants: [
      {
        user: 'linxiao',
        displayName: '林晓',
        useCount: 4,
        firstUsedAt: 1,
        lastUsedAt: 2,
      },
    ],
  },
  {
    workflowId: 'idle',
    name: '未用模板',
    brand: '品牌',
    category: '服饰',
    available: false,
    release: 'beta',
    creator: '',
    useCount: 0,
    tenantCount: 0,
    firstUsedAt: null,
    lastUsedAt: null,
    tenants: [],
  },
]

describe('template catalog helpers', () => {
  it('maps catalog availability to the three status labels', () => {
    expect(catalogStatusLabel(true)).toBe('可选')
    expect(catalogStatusLabel(false)).toBe('未上架')
    expect(catalogStatusLabel(null)).toBe('待确认')
  })

  it('scopes counts to the selected tenant and can keep only used rows', () => {
    const scoped = scopeTemplatesForTenant(templates, 'linxiao')
    expect(scoped[0]?.useCount).toBe(4)
    expect(scoped[1]?.useCount).toBe(0)
    expect(tenantCatalogActive('linxiao', 'used')).toBe(true)
    expect(
      filterCatalogRows(scoped, { tenant: 'linxiao', catalogView: 'used' }).map(
        (row) => row.workflowId
      )
    ).toEqual(['used'])
    expect(
      filterCatalogRows(scoped, { tenant: 'linxiao', catalogView: 'all' })
    ).toHaveLength(2)
  })

  it('counts tenants without collection records', () => {
    expect(
      unrecordedTenantCount(
        [
          { user: 'linxiao', recorded: true },
          { user: 'zhouning', recorded: false },
          { user: 'chenke', recorded: false, error: '读取失败' },
        ],
        ''
      )
    ).toBe(1)
  })
})
