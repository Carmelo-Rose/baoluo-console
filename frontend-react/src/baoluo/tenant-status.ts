import type { Member, Tenant } from '../../../shared/baoluo/types'

export type TenantSummary = {
  running: number
  abnormal: number
  stopped: number
  abnormalTenants: Tenant[]
}

export function summarizeTenantStatus(
  tenants: Tenant[] | null | undefined,
  members: Member[] | null | undefined
): TenantSummary {
  const list = tenants ?? []
  const abnormalTenants = list
    .filter((tenant) => !tenant.ready || tenant.stale)
    .sort((left, right) => left.user.localeCompare(right.user))
  const running = list.filter((tenant) => tenant.ready && !tenant.stale).length
  const stopped = (members ?? []).filter((member) => !member.running).length
  return {
    running,
    abnormal: abnormalTenants.length,
    stopped,
    abnormalTenants,
  }
}

export function tenantStateLabel(tenant: Tenant): string {
  if (!tenant.ready) return '启动中'
  if (tenant.stale) return '待重启'
  return '就绪'
}

export function tenantMatchesStatus(tenant: Tenant, status: string): boolean {
  if (!status) return true
  if (status === 'ready') return tenant.ready && !tenant.stale
  if (status === 'stale') return tenant.ready && tenant.stale
  if (status === 'starting') return !tenant.ready
  return true
}
