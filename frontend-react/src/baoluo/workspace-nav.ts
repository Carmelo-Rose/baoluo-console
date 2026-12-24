/** Sidebar visibility and badges for the React console. */

export function luopanMenuVisible(enabled: boolean | undefined) {
  return enabled !== false
}

export function staleTenantCount(
  tenants: readonly { stale?: boolean }[] | null | undefined
) {
  return (tenants ?? []).filter((tenant) => tenant.stale).length
}

export function statusMenuBadge(count: number) {
  return count > 0 ? String(count) : undefined
}
