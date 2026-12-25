export type UsageSection = 'overview' | 'funnel' | 'members'
export type ProductView = 'catalog' | 'inspiration'

export const USAGE_SECTIONS: { id: UsageSection; label: string }[] = [
  { id: 'overview', label: '数据总览' },
  { id: 'funnel', label: '功能与漏斗' },
  { id: 'members', label: '成员总表' },
]

export function readUsageSection(raw: string | null): UsageSection {
  if (raw === 'members') return 'members'
  if (raw === 'funnel') return 'funnel'
  return 'overview'
}

export function usageSectionParam(section: UsageSection): string {
  if (section === 'members') return 'members'
  if (section === 'funnel') return 'funnel'
  return ''
}

export function usageMembersTabLabel(count: number): string {
  return `成员总表（${Math.max(0, count)}）`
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
  'min-h-0 min-w-0 max-w-full flex-1 overflow-auto lg:[&_[data-slot=table-container]]:overflow-visible'

export const USAGE_MEMBERS_TABLE_SCROLL =
  'min-w-0 max-w-full overflow-x-auto px-0 max-h-[calc(100vh-23.5rem)] overflow-auto lg:max-h-[calc(100vh-21.25rem)] lg:[&_[data-slot=table-container]]:overflow-visible'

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
