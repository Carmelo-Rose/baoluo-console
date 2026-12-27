import type {
  CatalogKey,
  Entitlements,
  Feature,
  Role,
} from '../../../shared/baoluo/types'

const FEATURE_GROUPS = [
  { id: 'chip', title: '对话框工具' },
  { id: 'tool', title: '后台工具' },
  { id: 'service', title: '后台服务' },
] as const

export type FeatureGroup = {
  id: string
  title: string
  items: Feature[]
}

export function groupFeatures(features: Feature[]): FeatureGroup[] {
  const known = new Set<string>(FEATURE_GROUPS.map((group) => group.id))
  const groups: FeatureGroup[] = FEATURE_GROUPS.map((group) => ({
    id: group.id,
    title: group.title,
    items: features.filter((feature) => feature.kind === group.id),
  })).filter((group) => group.items.length > 0)
  const other = features.filter((feature) => !known.has(feature.kind))
  if (other.length)
    groups.push({ id: 'other', title: '其他功能', items: other })
  return groups
}

export function groupQuotaKeys(keys: CatalogKey[]) {
  const groups: { id: string; title: string; items: CatalogKey[] }[] = []
  for (const entry of keys) {
    const existing = groups.find((group) => group.id === entry.module)
    if (existing) existing.items.push(entry)
    else
      groups.push({
        id: entry.module,
        title: entry.moduleNameZh || entry.module,
        items: [entry],
      })
  }
  return groups
}

export function featureEnabled(
  role: Role,
  featureId: string,
  draft?: Record<string, boolean>
) {
  return draft?.[featureId] ?? role.featureStates[featureId]?.enabled ?? true
}

export function quotaAxisCounts(quota: Entitlements, entry: CatalogKey) {
  const values = entry.values.map(String)
  const allowed = quota.allow[entry.key]
  const selected =
    allowed === undefined
      ? values.length
      : values.filter((value) => allowed.includes(value)).length
  return { selected, total: values.length }
}
