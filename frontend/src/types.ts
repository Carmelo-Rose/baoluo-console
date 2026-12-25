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
export type CapabilityChangeKind = 'feature-added' | 'feature-removed' | 'feature-changed' | 'value-added' | 'value-removed'
export interface CapabilityReviewChange {
  kind: CapabilityChangeKind; key: string; label: string; value?: string | number; defaultOn?: boolean; unrestricted?: boolean;
}
export interface CapabilityReviewRole { name: string; isAdmin: boolean; changes: CapabilityReviewChange[] }
export interface CatalogKey { key: string; module: string; moduleNameZh: string; axisNameZh: string; values: (string | number)[] }
export interface RolesData { users: Member[]; roles: Role[]; features: Feature[]; defaultRole: string; adminRoles: string[]; writable: boolean; catalogReady: boolean; catalog: { keys: CatalogKey[] } }
export interface Tenant { user: string; displayName?: string; role: string; ready: boolean; stale: boolean; activeSockets: number; idleFor: string; port: number; pid?: number }
export interface GatewayStatus { tenants: Tenant[]; gateway: { maxActive: number; uptime: string; idleTimeout: string; listen: string; tenantRoot: string } }
export interface Recipient { user: string; workspaceName: string }
export interface Lane { name: string; scopePrefixes: string[]; recipients: Recipient[]; source?: string }
export interface ModelProvider { id: string; name: string; api: 'openai-completions' | 'openai-responses'; baseURL: string; models: string[]; hasKey: boolean }
export interface HeroEffectsSettings {
  enabled: boolean;
  showWordmark: boolean;
  showGlow: boolean;
  showGarland: boolean;
  showSnow: boolean;
  locked: boolean;
  logoMode: 'always3d' | 'hoverpop';
  randomLogoMode: boolean;
  logoSkin: 'christmas3d' | 'pop3d';
  randomLogoSkin: boolean;
  ambience: 'subtle' | 'festive' | 'winter';
  renderEngine: 'auto' | 'force3d' | 'fallback';
}
export interface Settings {
  template: { path: string; source: string; configPath: string; summary?: { exists: boolean; copied: string[]; skipped: string[]; dropsRecords: boolean } };
  luopan: { enabled: boolean; lanes: Lane[] }; users: Member[]; modelProviders: ModelProvider[];
  runtime: Record<string, unknown>;
  /** Absent from a Gateway older than the thinking-effort setting. */
  reasoning?: { effort: ReasoningEffort; source: 'default' | 'console'; choices: ReasoningEffort[] };
  /** Absent from a Gateway older than the live hero-effects setting. */
  heroEffects?: HeroEffectsSettings & { source: 'default' | 'console' };
}
export type ReasoningEffort = 'off' | 'low' | 'high' | 'max';
export interface AuditEntry { ts: string; actor: string; action: string; target: string; summary: string }
export interface Operation { ts: number; username: string; project_id: string; host_id: string; action: string; ok: boolean; message: string }
export interface Admin { username: string; enabled: boolean; visibleMenus: string[] | null }

export interface TemplateTenantUsage {
  user: string; displayName: string; useCount: number; firstUsedAt: number; lastUsedAt: number;
}
export type TemplateRelease = 'stable' | 'beta';
export interface ProductTemplateUsage {
  workflowId: string; name: string; brand: string; category: string; available: boolean | null;
  release: TemplateRelease | null; creator: string;
  useCount: number; tenantCount: number; firstUsedAt: number | null; lastUsedAt: number | null; tenants: TemplateTenantUsage[];
}
export interface ImageInspirationUsage {
  id: string; origin: 'builtin' | 'saved'; name: string; count: number; updatedAt: string;
}
export interface TenantImageInspirationUsage {
  user: string; displayName: string; entries: ImageInspirationUsage[]; error?: string;
}
export interface ProductTemplateUsageReport {
  generatedAt: number; catalogError?: string; metadataError?: string; templates: ProductTemplateUsage[];
  tenants: { user: string; displayName: string; recorded: boolean; error?: string }[];
  imageInspirations: TenantImageInspirationUsage[];
}
export type FeedbackStatus = 'new' | 'confirmed' | 'planned' | 'resolved' | 'ignored';
export interface FeedbackTriage {
  status: FeedbackStatus; tags: string[]; remark: string; updatedBy?: string; updatedAt?: number; revision: string | null;
}
export interface FeedbackItem {
  key: string; tenant: string; tenantName: string; kind: 'message' | 'session' | 'product'; rating?: 'positive' | 'negative';
  category?: string; note?: string; screenshot?: string; hasScreenshot?: boolean; sessionId?: string; messageId?: string; seq?: number; createdAt: number; updatedAt: number;
  prompt?: string; promptTruncated?: boolean; response?: string; responseTruncated?: boolean;
  provider?: string; model?: string; tools?: string[]; sessionTitle?: string; cwd?: string; triage: FeedbackTriage;
}
export interface FeedbackTally { positive: number; negative: number; session: number; product?: number }
export interface FeedbackStats extends FeedbackTally {
  total: number; positiveRate: number | null; byStatus: Record<FeedbackStatus, number>;
  byCategory: ({ category: string } & FeedbackTally)[];
  byTenant: ({ user: string; displayName: string } & FeedbackTally)[];
  byModel: ({ model: string } & FeedbackTally)[];
  daily: ({ date: string } & FeedbackTally)[];
}
export interface FeedbackReport {
  generatedAt: number; total: number; offset: number; limit: number; items: FeedbackItem[]; stats: FeedbackStats;
  tenants: { user: string; displayName: string; recorded: boolean; entries: number; invalidLines: number; error?: string }[];
  tags: string[]; models: string[];
}

export interface TemplateNameRow { workflowId: string; original: string; name: string | null }
export interface ShelfNameRow {
  key: string; brandId: string; categoryId: string; original: string; name: string | null; templates: TemplateNameRow[];
}
export interface ProductTemplateNamesReport { catalogError?: string; shelves: ShelfNameRow[] }

/** `[category id, feature, count, errors]` from the tenant usage scanner. */
export type UsageFeatureRow = [string, string, number, number];
export interface UsageCounters {
  sessions: number; forks: number; subagentSessions: number; userMessages: number; turns: number;
  toolCalls: number; toolErrors: number; image2Jobs: number; image2Images: number; image2Failed: number;
  productOk: number; productFailed: number; productOther: number; scriptCutTasks: number;
}
export interface UsageDay extends UsageCounters { date: string; active: boolean; features: UsageFeatureRow[] }
export interface UsageTenant {
  user: string;
  totals: UsageCounters & { activeDays: number; firstActive: number | null; lastActive: number | null };
  features: UsageFeatureRow[]; days: UsageDay[]; sessionLogVersions: Record<string, number>;
}
export interface UsageReportData {
  version: 1; generatedAt: number; durationMs: number; timeZone: string; scanned: string;
  since: number | null; until: number | null; categories: Record<string, string>;
  tenants: UsageTenant[]; warningCount: number; warnings: string[];
}
export interface UsageStatus {
  configured: boolean; running: boolean; generatedAt: number | null; lastAttemptAt: number | null;
  error: string; intervalMinutes: number; days: number;
}
export interface UsageResponse { status: UsageStatus; report: UsageReportData | null }

export type GrsaiTokenState = 'valid' | 'expiring' | 'expired' | 'missing' | 'unknown' | 'unconfigured';
export interface GrsaiTokenStatus {
  state: GrsaiTokenState; expiresAt: number | null; daysLeft: number | null; isAuth: boolean | null;
  email: string; probedAt: number | null; error: string;
}
export interface GrsaiStatus {
  configured: boolean; enabled: boolean; running: boolean; error: string;
  nextRunAt: number; creditsPerYuan: number; dailyRunTime: string;
  rows?: number; aggregateRows?: number; oldestCreateTs?: number | null; newestCreateTs?: number | null;
  lastRunAt?: number | null; lastSuccessAt?: number | null; lastAggregateAt?: number | null;
  lastError?: string; lastPages?: number | null; lastFetched?: number | null;
  lastResult: { pages?: number; fetched?: number; written?: number; aggregateRows?: number; warning?: string; aggregateWarning?: string } | null;
  token: GrsaiTokenStatus;
}
export interface GrsaiDayRow { date: string; credits: number; consumedCredits: number; tasks: number; yuan: number }
export interface GrsaiModelRow { model: string; name: string; category: string; credits: number; consumedCredits: number; tasks: number; yuan: number; sharePct: number }
export interface GrsaiKeyRow { apikey: string; tenant: string | null; label: string; consumedCredits: number; yuan: number; videoTasks?: number }
export interface GrsaiTenantRow { group: string; tenant: string | null; label: string; consumedCredits: number; yuan: number; keys: string[]; videoTasks?: number }
export interface GrsaiStats {
  since: number; until: number; source: 'aggregate' | 'logs'; creditsPerYuan: number;
  totals: { consumedCredits: number; yuan: number; credits: number; tasks: number; keys: number; days: number; videoTasks?: number };
  byDay: GrsaiDayRow[]; byModel: GrsaiModelRow[]; byKey: GrsaiKeyRow[]; byTenant: GrsaiTenantRow[];
  aggregateRows: number;
}
export interface GrsaiBinding { apikey: string; tenant: string | null; label: string; note: string; updatedAt: number; updatedBy: string }
export interface GrsaiBindingsResponse { bindings: GrsaiBinding[]; knownKeys: string[]; providerHints: Record<string, string> }
export interface GrsaiLogRow {
  logKey: string; taskId: string | null; createTime: string | null; createTs: number | null;
  service: string | null; model: string | null; credits: number | null; useSecond: number | null;
  resultType: number | null; remark: string | null;
}
export interface GrsaiLogsSummary {
  totals: { consumedCredits: number; credits: number; yuan: number; tasks: number; models: number };
  byDay: GrsaiDayRow[];
  byModel: GrsaiModelRow[];
}
export interface GrsaiLogsResponse {
  since: number; until: number; page: number; pageSize: number; total: number;
  rows: GrsaiLogRow[]; summary: GrsaiLogsSummary; creditsPerYuan: number; models: string[];
}
