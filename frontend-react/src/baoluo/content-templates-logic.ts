import type { ProductTemplateUsage } from '../../../shared/baoluo/types'

export type CatalogView = 'used' | 'all'

export function catalogStatusLabel(available: boolean | null | undefined) {
  if (available === true) return '可选'
  if (available === false) return '未上架'
  return '待确认'
}

export function catalogStatusTone(
  available: boolean | null | undefined
): 'success' | 'warning' | 'muted' {
  if (available === true) return 'success'
  if (available === false) return 'muted'
  return 'warning'
}

export function tenantCatalogActive(tenant: string, catalogView: CatalogView) {
  return tenant !== '' && catalogView === 'used'
}

export function scopeTemplatesForTenant(
  templates: readonly ProductTemplateUsage[],
  tenant: string
) {
  return templates.map((row) => {
    if (!tenant) return row
    const usage = row.tenants.find((item) => item.user === tenant)
    return {
      ...row,
      useCount: usage?.useCount || 0,
      tenantCount: usage ? 1 : 0,
      firstUsedAt: usage?.firstUsedAt ?? null,
      lastUsedAt: usage?.lastUsedAt ?? null,
      tenants: usage ? [usage] : [],
    }
  })
}

export function filterCatalogRows(
  rows: readonly ProductTemplateUsage[],
  options: { tenant: string; catalogView: CatalogView }
) {
  if (!tenantCatalogActive(options.tenant, options.catalogView)) return [...rows]
  return rows.filter((row) => row.useCount > 0)
}

export function unrecordedTenantCount(
  tenants: readonly { user: string; recorded: boolean; error?: string }[],
  tenant: string
) {
  return tenants.filter(
    (item) => (!tenant || item.user === tenant) && !item.recorded && !item.error
  ).length
}

export function catalogHint(catalogView: CatalogView) {
  return catalogView === 'used'
    ? '只列出该租户使用次数大于 0 的模板，上面四个数字也按这份名单计算。本页签不能筛「零次使用」；要看次数为 0 的模板，请切到「全目录对照」。'
    : '列出当前版本筛选下的全部目录模板，该租户没用过的记为 0 次，上面四个数字也按这份名单计算。'
}
