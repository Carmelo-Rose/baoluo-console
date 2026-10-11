export interface Host { id: string; name: string; online: boolean }
export interface Project {
  id: string; name: string; name_zh?: string; host: string; cwd: string; port?: number; pid?: number;
  tags: string[]; host_online: boolean; status: string; external: boolean; manage: string;
  message?: string; data_dir?: string; log_dir?: string; runtime_dir?: string;
}
export interface Task { Name: string; Path: string; display_name?: string; host: string; host_online: boolean; State: string; LastTaskResult?: number; LastRunTime?: string; NextRunTime?: string; tags?: string[] }
export interface Member { name: string; displayName?: string; role: string; running: boolean; stale: boolean; explicit?: boolean; hasPassword?: boolean }
export interface Entitlements { allow: Record<string, string[] | undefined>; dailyLimits: Record<string, Record<string, number>>; resetTimezone?: string }
export interface Role {
  name: string; holders: number; base?: string; isAdmin: boolean; isProtected: boolean;
  featureStates: Record<string, { enabled: boolean; partial?: boolean; source?: { layer: string } }>;
  entitlementSources: { effective: Entitlements; allowSources: Record<string, { layer: string }>; dailyLimitSources: Record<string, { layer: string }>; resetTimezoneSource?: { layer: string } };
}
export interface Feature { id: string; name: string; description: string; kind: string }
export interface CatalogKey { key: string; module: string; moduleNameZh: string; axisNameZh: string; values: (string | number)[] }
export interface RolesData { users: Member[]; roles: Role[]; features: Feature[]; defaultRole: string; adminRoles: string[]; writable: boolean; catalogReady: boolean; catalog: { keys: CatalogKey[] } }
export interface Tenant { user: string; displayName?: string; role: string; ready: boolean; stale: boolean; activeSockets: number; idleFor: string; port: number; pid?: number }
export interface GatewayStatus { tenants: Tenant[]; gateway: { maxActive: number; uptime: string; idleTimeout: string; listen: string; tenantRoot: string } }
export interface Recipient { user: string; workspaceName: string }
export interface Lane { name: string; scopePrefixes: string[]; recipients: Recipient[]; source?: string }
export interface Settings {
  template: { path: string; source: string; configPath: string; summary?: { exists: boolean; copied: string[]; skipped: string[]; dropsRecords: boolean } };
  luopan: { enabled: boolean; lanes: Lane[] }; users: Member[];
  runtime: Record<string, unknown>;
}
export interface AuditEntry { ts: string; actor: string; action: string; target: string; summary: string }
export interface Operation { ts: number; username: string; project_id: string; host_id: string; action: string; ok: boolean; message: string }
export interface Admin { username: string; enabled: boolean }

export interface TemplateTenantUsage {
  user: string; displayName: string; useCount: number; firstUsedAt: number; lastUsedAt: number;
}
export interface ProductTemplateUsage {
  workflowId: string; name: string; brand: string; category: string; available: boolean | null;
  useCount: number; tenantCount: number; firstUsedAt: number | null; lastUsedAt: number | null; tenants: TemplateTenantUsage[];
}
export interface ProductTemplateUsageReport {
  generatedAt: number; catalogError?: string; templates: ProductTemplateUsage[];
  tenants: { user: string; displayName: string; recorded: boolean; error?: string }[];
}
