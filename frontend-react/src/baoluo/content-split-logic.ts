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

export function creatorEditorSurface(xl: boolean): 'inline' | 'dialog' {
  return xl ? 'inline' : 'dialog'
}

export function resolveInlineEditorTarget(
  catalogIds: readonly string[],
  usageIds: readonly string[],
  inlineId: string | null
): 'catalog' | 'orphan' | null {
  if (!inlineId) return null
  if (catalogIds.includes(inlineId)) return 'catalog'
  if (usageIds.includes(inlineId)) return 'orphan'
  return null
}

export function normalizeSavedInlineDraft(options: {
  nameDraft: string
  creatorDraft: string
  originalName: string
  nameSaved: boolean
  creatorSaved: boolean
  savedName: string | null
}): { nameDraft: string; creatorDraft: string } {
  return {
    nameDraft: options.nameSaved
      ? (options.savedName ?? options.originalName)
      : options.nameDraft,
    creatorDraft: options.creatorSaved
      ? options.creatorDraft.trim()
      : options.creatorDraft,
  }
}

export function productCatalogShowsWorkflowId(): boolean {
  return true
}

export const USAGE_RANK_TABLE_SCROLL =
  'min-w-0 max-w-full overflow-x-auto lg:max-h-[calc(100vh-20rem)] lg:overflow-auto lg:[&_[data-slot=table-container]]:overflow-visible'

export const USAGE_MEMBERS_TABLE_SCROLL =
  'min-w-0 max-w-full overflow-x-auto px-0 lg:max-h-[calc(100vh-22rem)] lg:overflow-auto lg:[&_[data-slot=table-container]]:overflow-visible'

export function luopanStayHash(hash: string): string {
  const raw = hash.startsWith('#') ? hash : '#' + hash
  const path = raw.slice(1).split('?')[0].replace(/\/$/, '') || '/overview'
  return path === '/baoluo/luopan' ? raw : '#/baoluo/luopan'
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
