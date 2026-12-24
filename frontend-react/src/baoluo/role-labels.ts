const BUILTIN_ROLE_LABELS: Record<string, string> = {
  admin: '管理员',
  designer: '设计师',
  member: '普通成员',
}

export function displayRoleName(
  name: string,
  configured?: Record<string, string> | null
): string {
  const fromConfig = configured?.[name]?.trim()
  if (fromConfig) return fromConfig
  return BUILTIN_ROLE_LABELS[name] || name
}
