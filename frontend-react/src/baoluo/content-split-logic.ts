export type UsageSection = 'overview' | 'rank' | 'share' | 'members'
export type ProductView = 'catalog' | 'inspiration'

export const USAGE_SECTIONS: { id: UsageSection; label: string }[] = [
  { id: 'overview', label: '总览' },
  { id: 'rank', label: '排行' },
  { id: 'share', label: '分布' },
  { id: 'members', label: '成员' },
]

export function readUsageSection(raw: string | null): UsageSection {
  if (raw === 'rank' || raw === 'share' || raw === 'members') return raw
  return 'overview'
}

export function usageSectionParam(section: UsageSection): string {
  return section === 'overview' ? '' : section
}

export function readProductView(raw: string | null): ProductView {
  return raw === 'inspiration' ? 'inspiration' : 'catalog'
}

export function productViewParam(view: ProductView): string {
  return view === 'inspiration' ? 'inspiration' : ''
}

export function resolveNamedItem<T>(
  items: readonly T[],
  requested: string,
  key: (item: T) => string
): T | undefined {
  if (!items.length) return undefined
  return items.find((item) => key(item) === requested) || items[0]
}

export function resolveShelfKey(
  keys: readonly string[],
  requested: string
): string {
  if (!requested) return ''
  return keys.includes(requested) ? requested : ''
}

export function pickVisibleSelection(
  ids: readonly string[],
  selected: string | null
): string | null {
  if (!ids.length) return null
  if (selected && ids.includes(selected)) return selected
  return ids[0]
}

export function templateEditorDirty(options: {
  nameDraft: string
  creatorDraft: string
  currentName: string
  currentCreator: string
}): boolean {
  return (
    options.nameDraft !== options.currentName ||
    options.creatorDraft !== options.currentCreator
  )
}

export function groupConsecutive<T>(
  rows: readonly T[],
  key: (row: T) => string
): { key: string; rows: T[] }[] {
  const groups: { key: string; rows: T[] }[] = []
  for (const row of rows) {
    const id = key(row)
    const last = groups[groups.length - 1]
    if (last && last.key === id) last.rows.push(row)
    else groups.push({ key: id, rows: [row] })
  }
  return groups
}
