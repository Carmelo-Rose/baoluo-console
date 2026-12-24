const BUILTIN_ROLE_LABELS: Record<string, string> = {
  admin: '管理员',
  designer: '设计师',
  member: '普通成员',
}

let backendRoleLabels: Record<string, string> = {}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function collectLabels(target: Record<string, string>, source: unknown) {
  const record = asRecord(source)
  if (!record) return
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string' && value.trim()) target[key] = value.trim()
  }
}

/** Read role display names from settings/runtime or the roles payload. */
export function readRoleLabelsFromBackend(
  settings: unknown,
  roles: unknown
): Record<string, string> {
  const labels: Record<string, string> = {}
  const settingsRecord = asRecord(settings)
  const runtime = asRecord(settingsRecord?.runtime)
  collectLabels(labels, runtime?.roleLabels)
  collectLabels(labels, runtime?.roleNames)
  collectLabels(labels, settingsRecord?.roleLabels)
  const rolesRecord = asRecord(roles)
  collectLabels(labels, rolesRecord?.labels)
  collectLabels(labels, rolesRecord?.roleLabels)
  const list = Array.isArray(rolesRecord?.roles) ? rolesRecord.roles : []
  for (const item of list) {
    const role = asRecord(item)
    const name = typeof role?.name === 'string' ? role.name : ''
    const label =
      (typeof role?.label === 'string' && role.label) ||
      (typeof role?.displayName === 'string' && role.displayName) ||
      ''
    if (name && label.trim()) labels[name] = label.trim()
  }
  return labels
}

export function setBackendRoleLabels(
  labels: Record<string, string> | null | undefined
) {
  backendRoleLabels = labels ? { ...labels } : {}
}

export function displayRoleName(
  name: string,
  configured?: Record<string, string> | null
): string {
  const map = configured ?? backendRoleLabels
  const fromConfig = map?.[name]?.trim()
  if (fromConfig) return fromConfig
  return BUILTIN_ROLE_LABELS[name] || name
}
