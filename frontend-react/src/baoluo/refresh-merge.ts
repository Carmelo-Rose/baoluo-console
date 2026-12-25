import type { Data } from './core'

/** Keep the last successful value when a refresh request fails. */
export function mergeRefreshData(
  previous: Data,
  succeeded: Partial<Data>
): Data {
  return { ...previous, ...succeeded }
}

export function rolesRefreshHint(
  error: string | undefined,
  hasCachedRoles: boolean
) {
  if (!error) return ''
  return hasCachedRoles
    ? `成员名单刷新失败，当前沿用上次缓存。${error}`
    : `成员名单刷新失败。${error}`
}
