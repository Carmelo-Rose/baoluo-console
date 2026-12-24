/** Display priority only. Unlisted IDs keep their API/configuration order. */
export const preferredProjectIds: readonly string[] = ['dsh-gateway', 'dsh-web']

export function prioritizeProjects<T extends { id: string }>(
  projects: readonly T[],
  preferredIds: readonly string[] = preferredProjectIds
): T[] {
  const rank = (id: string) => {
    const index = preferredIds.indexOf(id)
    return index < 0 ? preferredIds.length : index
  }
  return [...projects].sort((a, b) => rank(a.id) - rank(b.id))
}
