import type { Entitlements, Role, RolesData } from '../../../shared/baoluo/types'

export const layerNames: Record<string, string> = {
  shared: '共享配置',
  role: '角色配置',
  console: '管理台',
}

export function sourceLabel(source?: { layer: string; file?: string }) {
  if (!source) return '默认配置'
  const layer = layerNames[source.layer] || source.layer
  return source.file ? layer + ' · ' + source.file : layer
}

type FileSource = { layer: string; file?: string }
type RoleLayers = (FileSource & { contributes?: boolean })[]

function roleLayers(role: Role) {
  return (role as Role & { layers?: RoleLayers }).layers
}

function isOwnOverlay(source: FileSource | undefined, role: string) {
  return (
    source?.layer === 'console' &&
    !!source.file &&
    source.file.split(/[\\/]/).pop() === role + '.cordis.patch.yml'
  )
}

/** Follow the gateway's role base chain. Protected roles have no console base. */
function pathTo(role: Role, ancestor: string, roles: Role[]): Role[] | null {
  const path: Role[] = []
  const visited = new Set<string>()
  let cursor: Role | undefined = role
  while (cursor && cursor.name !== ancestor && !visited.has(cursor.name)) {
    visited.add(cursor.name)
    path.push(cursor)
    const parent: string | undefined =
      (cursor as Role & { inheritedFrom?: string }).inheritedFrom ?? cursor.base
    cursor = roles.find((item) => item.name === parent)
  }
  return cursor?.name === ancestor ? path : null
}

export interface AffectedMember {
  name: string
  displayName?: string
  role: string
  running: boolean
  stale: boolean
  inherited: boolean
}

export type RoleMember = {
  name: string
  displayName?: string
  role: string
  running: boolean
  stale: boolean
  inherited: boolean
}

/** Direct holders plus members whose role inherits from this role. */
export function membersForRole(data: RolesData, role: string): RoleMember[] {
  return data.users.flatMap((user) => {
    const memberRole = data.roles.find((item) => item.name === user.role)
    if (!memberRole) return []
    const path = pathTo(memberRole, role, data.roles)
    if (!path) return []
    return [{ ...user, inherited: path.length > 0 }]
  })
}

export function memberStatusOf(member: { running: boolean; stale: boolean }) {
  return !member.running ? 'offline' : member.stale ? 'stale' : 'online'
}

/** An inherited role may override the changed values in its own generated overlay. */
export function affectedMembers(
  data: RolesData,
  role: string,
  featureIds?: string[]
): AffectedMember[] {
  const ancestor = data.roles.find((item) => item.name === role)
  const ancestorLayers = ancestor && roleLayers(ancestor)
  const ancestorFiles = ancestorLayers
    ? new Set(ancestorLayers.map((layer) => layer.file))
    : null
  return data.users.flatMap((user) => {
    const memberRole = data.roles.find((item) => item.name === user.role)
    if (!memberRole) return []
    const path = pathTo(memberRole, role, data.roles)
    if (!path) return []
    if (path.length) {
      if (featureIds) {
        const allOverridden = featureIds.every((id) => {
          const source = memberRole.featureStates[id]?.source as
            FileSource | undefined
          return (
            !!(
              source?.file &&
              ancestorFiles &&
              !ancestorFiles.has(source.file)
            ) || path.some((item) => isOwnOverlay(source, item.name))
          )
        })
        if (allOverridden) return []
      } else {
        // An entitlement policy replaces the entire lower policy, including omitted keys.
        const layers = roleLayers(memberRole)
        if (
          layers?.some(
            (layer) =>
              layer.contributes &&
              (!!(
                layer.file &&
                ancestorFiles &&
                !ancestorFiles.has(layer.file)
              ) ||
                path.some((item) => isOwnOverlay(layer, item.name)))
          )
        )
          return []
      }
    }
    return [{ ...user, inherited: path.length > 0 }]
  })
}

export function copyData<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function quotaFromRole(role: Role): Entitlements {
  const effective = role.entitlementSources.effective
  const allow: Entitlements['allow'] = {}
  const dailyLimits: Entitlements['dailyLimits'] = {}
  for (const [key, values] of Object.entries(effective.allow)) {
    if (values !== undefined) allow[key] = values.map(String)
  }
  for (const [key, limits] of Object.entries(effective.dailyLimits))
    dailyLimits[key] = { ...limits }
  return {
    allow,
    dailyLimits,
    ...(effective.resetTimezone
      ? { resetTimezone: effective.resetTimezone }
      : {}),
  }
}

export function quotaChanges(
  before: Entitlements,
  after: Entitlements,
  data: RolesData
) {
  const changes: { label: string; before: string; after: string }[] = []
  const formatAllow = (values?: string[]) =>
    values === undefined
      ? '全部可用'
      : values.length
        ? values.join('、')
        : '全部禁用'
  const keys = new Set([
    ...data.catalog.keys.map((entry) => entry.key),
    ...Object.keys(before.allow),
    ...Object.keys(after.allow),
    ...Object.keys(before.dailyLimits),
    ...Object.keys(after.dailyLimits),
  ])
  for (const key of keys) {
    const entry = data.catalog.keys.find((item) => item.key === key)
    const label = entry ? entry.moduleNameZh + ' · ' + entry.axisNameZh : key
    const a = before.allow[key]
    const b = after.allow[key]
    if (
      JSON.stringify(a?.slice().sort()) !== JSON.stringify(b?.slice().sort())
    ) {
      changes.push({
        label: label + ' · 可用范围',
        before: formatAllow(a),
        after: formatAllow(b),
      })
    }
    const values = new Set([
      ...(entry?.values.map(String) || []),
      ...Object.keys(before.dailyLimits[key] || {}),
      ...Object.keys(after.dailyLimits[key] || {}),
    ])
    for (const value of values) {
      const oldLimit = before.dailyLimits[key]?.[value]
      const newLimit = after.dailyLimits[key]?.[value]
      if (oldLimit !== newLimit)
        changes.push({
          label: label + ' · ' + value + ' · 每日上限',
          before: oldLimit === undefined ? '不限' : String(oldLimit),
          after: newLimit === undefined ? '不限' : String(newLimit),
        })
    }
  }
  if ((before.resetTimezone || '') !== (after.resetTimezone || '')) {
    changes.push({
      label: '配额重置时区',
      before: before.resetTimezone || '默认',
      after: after.resetTimezone || '默认',
    })
  }
  return changes
}
