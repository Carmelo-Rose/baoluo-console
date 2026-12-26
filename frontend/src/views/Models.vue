<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { Message, Modal } from '@arco-design/web-vue';
import PageHead from '../components/PageHead.vue';
import { api, ApiError } from '../api';

type Slot = 'conversation' | 'imageToPrompt' | 'videoToPrompt' | 'dewuJudge' | 'complianceVision' | 'productAngle';
type ProdTab = 'selection' | 'usage' | 'routing';
interface Model { id: string; capabilities: string[] }
interface Provider { id: string; label: string; models: Model[]; credentialConfigured: boolean }
interface Route { provider: string; model: string }
interface Baseline {
  observations: { source: 'tenant-profile' | 'deployment-overlay'; model: string; provider: string | null; count: number }[];
  unknownCount: number;
}
interface ModelConfig {
  models: Model[];
  providers?: Provider[];
  routes: Record<Slot, Route | null>;
  credentialConfigured: boolean;
  baseline?: Record<Slot, Baseline>;
}
type SelectionProvider = 'qianwen' | 'qianwen-plan';
type ReasoningMode = 'inherit' | 'locked' | 'configurable';
const EFFORT_OPTIONS: readonly { value: string; label: string; short: string }[] = [
  { value: 'off', label: '关闭 (off)', short: '关闭' },
  { value: 'minimal', label: '极低 (minimal)', short: '极低' },
  { value: 'low', label: '低 (low)', short: '低' },
  { value: 'medium', label: '中 (medium)', short: '中' },
  { value: 'high', label: '高 (high)', short: '高' },
  { value: 'xhigh', label: '极高 (xhigh)', short: '极高' },
  { value: 'max', label: '最大 (max)', short: '最大' },
];
function effortShort(level: string | undefined): string {
  if (!level) return '默认';
  return EFFORT_OPTIONS.find(item => item.value === level)?.short ?? level;
}
interface SelectionRoute { provider: SelectionProvider; model: string }
interface ModelReasoningPolicy { defaultEffort?: string; allowedEfforts?: string[] }
interface ReasoningPolicy extends ModelReasoningPolicy { mode: 'locked' | 'configurable'; perModel?: Record<string, ModelReasoningPolicy> }
interface QuotaDefaults { visible: boolean; weeklyCredits: number | null; fallbackModel: SelectionRoute | null }
interface TenantQuota { visible?: boolean; weeklyCredits?: number | null; fallbackModel?: SelectionRoute | null }
interface TenantModelSelection {
  models: SelectionRoute[] | null;
  defaultModel: SelectionRoute | null;
  reasoning?: ReasoningPolicy | null;
  fallbackModel?: SelectionRoute | null;
  quota?: TenantQuota | null;
}
interface ModelSelectionResponse {
  version: 1 | 2;
  global: SelectionRoute[];
  reasoning?: ReasoningPolicy | null;
  fallbackModel?: SelectionRoute | null;
  quotaDefaults?: QuotaDefaults | null;
  tenants: Record<string, TenantModelSelection>;
  users: { name: string; displayName: string }[];
  publishedDefault: SelectionRoute | null;
}
interface ModelSelectionDraft {
  global: SelectionRoute[];
  reasoningMode: ReasoningMode;
  reasoningDefault: string;
  reasoningAllowed: string[];
  reasoningPerModel?: Record<string, ModelReasoningPolicy>;
  quotaVisible: boolean;
  quotaWeeklyCredits: string;
  quotaFallback: string;
  tenants: Record<string, TenantModelSelection>;
}
interface ModelCreditRate { inputPerM: number; cacheReadPerM: number; cacheWritePerM: number; outputPerM: number; reasoningIncludedInOutput: boolean }
interface ModelCreditRates { version: 1; calibrationFactor: number; models: Record<string, ModelCreditRate> }
interface TenantUsageSnapshot {
  weekStart: string; resetAt: string; usedCredits: number; weeklyCredits: number | null;
  usedPercent: number | null; remainingPercent: number | null; exceeded: boolean; visible: boolean;
  fallbackModel: SelectionRoute | null;
  byModel: { model: string; estimatedCredits: number; sharePercent: number; inputTokens: number; outputTokens: number; reasoningTokens: number }[];
  scanError?: string;
}
interface UsageAdminPayload {
  version: 1; weekStart: string; resetAt: string; updatedAt: string; calibrationFactor: number;
  poolEstimatedCredits: number; unpricedModels: string[];
  scanErrors: { tenant: string; message: string }[];
  tenants: Record<string, TenantUsageSnapshot>;
}

const slots: { id: Slot; title: string; capability: string; note?: string }[] = [
  { id: 'conversation', title: '全局对话', capability: 'text' },
  { id: 'imageToPrompt', title: '图片反推', capability: 'image' },
  { id: 'videoToPrompt', title: '视频反推', capability: 'video' },
  { id: 'dewuJudge', title: '得物筛款', capability: 'image' },
  { id: 'complianceVision', title: '商品合规检测', capability: 'image' },
  { id: 'productAngle', title: '商品套图角度识别', capability: 'image', note: '仅影响角度识别' },
];

const INHERIT = '__inherit__';
const environment = ref<'production' | 'test'>('production');
const activeTab = ref<ProdTab>('selection');
const ratesExpanded = ref(false);
let testRevision = '';
const modelRevision = ref('');
const switchingDisabled = computed(() => loading.value || keyBusy.value || publishBusy.value || selectionLoading.value || selectionSaving.value || Object.values(busy).some(Boolean));
const editingDisabled = computed(() => switchingDisabled.value || (environment.value === 'production' && !modelRevision.value));
const config = ref<ModelConfig | null>(null);
const error = ref('');
const loading = ref(false);
const keyBusy = ref(false);
const publishBusy = ref(false);
const apiKeys = reactive<Record<string, string>>({});
const keyBusyProvider = ref('');
const drafts = reactive<Record<Slot, string>>({ conversation: '', imageToPrompt: '', videoToPrompt: '', dewuJudge: '', complianceVision: '', productAngle: '' });
const busy = reactive<Record<Slot, boolean>>({ conversation: false, imageToPrompt: false, videoToPrompt: false, dewuJudge: false, complianceVision: false, productAngle: false });
const selectionData = ref<ModelSelectionResponse | null>(null);
const selectionDraft = ref<ModelSelectionDraft | null>(null);
const selectionOriginal = ref('');
const selectionRevision = ref('');
const selectionLoading = ref(false);
const selectionSaving = ref(false);
const selectionError = ref('');
const tenantQuery = ref('');
const showAuthorizedOnly = ref(false);
const selectedTenant = ref('');
const usageData = ref<UsageAdminPayload | null>(null);
const usageLoading = ref(false);
const usageError = ref('');
const ratesDraft = ref<ModelCreditRates | null>(null);
const ratesSaving = ref(false);
const ratesRevision = ref('');
const newRateModel = ref('');

const DEFAULT_PROVIDER = 'qianwen-plan';
const LEGACY_PROVIDER_LABELS: Record<string, string> = { qianwen: '千问 AI 平台' };
const encodeRoute = (route: Route | null | undefined): string => route ? `${route.provider}::${route.model}` : INHERIT;
function decodeRoute(value: string): Route {
  const at = value.indexOf('::');
  return at < 0 ? { provider: DEFAULT_PROVIDER, model: value } : { provider: value.slice(0, at), model: value.slice(at + 2) };
}
const providers = computed<Provider[]>(() => {
  const saved = config.value;
  if (saved === null) return [];
  return saved.providers ?? [{ id: DEFAULT_PROVIDER, label: '千问 Plan', models: saved.models, credentialConfigured: saved.credentialConfigured }];
});
const modelsFor = (provider: Provider, slot: { id: Slot; capability: string }) =>
  provider.models.filter(m => m.capabilities.includes(slot.capability) && (slot.id !== 'conversation' || m.capabilities.includes('tools')));
const selectionModels = computed<SelectionRoute[]>(() => providers.value
  .filter(provider => provider.credentialConfigured)
  .flatMap(provider => modelsFor(provider, { id: 'conversation', capability: 'text' })
    .map(model => ({ provider: provider.id as SelectionProvider, model: model.id }))));
const providerLabel = (id: string) => providers.value.find(provider => provider.id === id)?.label ?? LEGACY_PROVIDER_LABELS[id] ?? id;
function routeText(route: Route): string {
  const only = providers.value.length === 1 ? providers.value[0] : undefined;
  return only && route.provider === only.id ? route.model : `${providerLabel(route.provider)} / ${route.model}`;
}
const selectedModel = (value: string) => {
  const route = decodeRoute(value);
  return providers.value.find(provider => provider.id === route.provider)?.models.find(model => model.id === route.model);
};
const canUse = (value: string) => !!providers.value.find(provider => provider.id === decodeRoute(value).provider)?.credentialConfigured;
const anyKeyConfigured = computed(() => providers.value.some(provider => provider.credentialConfigured));

const hasUnsavedChanges = computed(() => {
  const saved = config.value;
  return Object.values(apiKeys).some(value => !!value.trim()) || (saved !== null && slots.some(slot => drafts[slot.id] !== encodeRoute(saved.routes[slot.id])));
});
const publishDisabled = computed(() => editingDisabled.value || hasUnsavedChanges.value);

function routeKey(route: SelectionRoute): string { return `${route.provider}::${route.model}`; }
function selectionRouteText(route: SelectionRoute): string { return routeText(route); }
function sameRoute(left: SelectionRoute | null | undefined, right: SelectionRoute | null | undefined): boolean {
  return !!left && !!right && left.provider === right.provider && left.model === right.model;
}
function containsRoute(routes: SelectionRoute[], route: SelectionRoute | null): boolean {
  return !!route && routes.some(item => sameRoute(item, route));
}
function cloneReasoningPolicy(policy: ReasoningPolicy | null | undefined): ReasoningPolicy | null | undefined {
  if (policy === undefined) return undefined;
  if (policy === null) return null;
  return {
    mode: policy.mode,
    ...(policy.defaultEffort ? { defaultEffort: policy.defaultEffort } : {}),
    ...(policy.allowedEfforts?.length ? { allowedEfforts: [...policy.allowedEfforts] } : {}),
    ...(policy.perModel === undefined ? {} : { perModel: clonePerModel(policy.perModel) }),
  };
}
function clonePerModel(policies: Record<string, ModelReasoningPolicy>): Record<string, ModelReasoningPolicy> {
  return Object.fromEntries(Object.entries(policies).map(([model, policy]) => [model, {
    ...(policy.defaultEffort === undefined ? {} : { defaultEffort: policy.defaultEffort }),
    ...(policy.allowedEfforts === undefined ? {} : { allowedEfforts: [...policy.allowedEfforts] }),
  }]));
}
function cloneQuota(quota: TenantQuota | null | undefined): TenantQuota | null | undefined {
  if (quota === undefined) return undefined;
  if (quota === null) return null;
  return {
    ...(quota.visible === undefined ? {} : { visible: quota.visible }),
    ...(quota.weeklyCredits === undefined ? {} : { weeklyCredits: quota.weeklyCredits }),
    ...(quota.fallbackModel === undefined ? {} : { fallbackModel: quota.fallbackModel ? { ...quota.fallbackModel } : null }),
  };
}
function parsePositiveCredits(raw: string): number | null | 'invalid' {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 'invalid';
}
function cloneSelectionDraft(value: ModelSelectionResponse): ModelSelectionDraft {
  const tenants = Object.create(null) as Record<string, TenantModelSelection>;
  for (const [name, entry] of Object.entries(value.tenants)) tenants[name] = {
    models: entry.models === null ? null : entry.models.map(route => ({ ...route })),
    defaultModel: entry.defaultModel ? { ...entry.defaultModel } : null,
    ...(entry.reasoning === undefined ? {} : { reasoning: cloneReasoningPolicy(entry.reasoning) }),
    ...(entry.fallbackModel === undefined ? {} : { fallbackModel: entry.fallbackModel ? { ...entry.fallbackModel } : null }),
    ...(entry.quota === undefined ? {} : { quota: cloneQuota(entry.quota) }),
  };
  const q = value.quotaDefaults;
  return {
    global: value.global.map(route => ({ ...route })),
    reasoningMode: value.reasoning ? value.reasoning.mode : 'inherit',
    reasoningDefault: value.reasoning?.defaultEffort ?? '',
    reasoningAllowed: value.reasoning?.allowedEfforts ? [...value.reasoning.allowedEfforts] : [],
    ...(value.reasoning?.perModel === undefined ? {} : { reasoningPerModel: clonePerModel(value.reasoning.perModel) }),
    quotaVisible: q?.visible ?? false,
    quotaWeeklyCredits: q?.weeklyCredits != null ? String(q.weeklyCredits) : '',
    quotaFallback: q?.fallbackModel ? routeKey(q.fallbackModel) : (value.fallbackModel ? routeKey(value.fallbackModel) : INHERIT),
    tenants,
  };
}
function selectionPayload(value: ModelSelectionDraft): {
  version: 1 | 2;
  global: SelectionRoute[];
  reasoning?: ReasoningPolicy;
  quotaDefaults?: QuotaDefaults;
  tenants: Record<string, TenantModelSelection>;
} {
  const tenants = Object.create(null) as Record<string, TenantModelSelection>;
  let needsV2 = false;
  for (const [name, entry] of Object.entries(value.tenants)) {
    const row: TenantModelSelection = {
      models: entry.models === null ? null : entry.models.map(route => ({ ...route })),
      defaultModel: entry.defaultModel ? { ...entry.defaultModel } : null,
    };
    if (entry.reasoning) {
      row.reasoning = cloneReasoningPolicy(entry.reasoning);
      needsV2 = true;
    }
    if (entry.fallbackModel) {
      row.fallbackModel = { ...entry.fallbackModel };
      needsV2 = true;
    }
    if (entry.quota && (entry.quota.visible !== undefined || entry.quota.weeklyCredits !== undefined || entry.quota.fallbackModel !== undefined)) {
      row.quota = cloneQuota(entry.quota);
      needsV2 = true;
    }
    tenants[name] = row;
  }
  const credits = parsePositiveCredits(value.quotaWeeklyCredits);
  const fallbackRoute = value.quotaFallback && value.quotaFallback !== INHERIT ? decodeRoute(value.quotaFallback) as SelectionRoute : null;
  const hasGlobalReasoning = value.reasoningMode !== 'inherit';
  const hasGlobalQuota = value.quotaVisible || credits !== null || fallbackRoute !== null;
  if (hasGlobalReasoning || hasGlobalQuota) needsV2 = true;
  const payload: {
    version: 1 | 2;
    global: SelectionRoute[];
    reasoning?: ReasoningPolicy;
    quotaDefaults?: QuotaDefaults;
    tenants: Record<string, TenantModelSelection>;
  } = {
    version: needsV2 ? 2 : 1,
    global: value.global.map(route => ({ ...route })),
    tenants,
  };
  if (hasGlobalReasoning) {
    payload.reasoning = {
      mode: value.reasoningMode === 'locked' ? 'locked' : 'configurable',
      ...(value.reasoningDefault ? { defaultEffort: value.reasoningDefault } : {}),
      ...(value.reasoningMode === 'configurable' && value.reasoningAllowed.length ? { allowedEfforts: [...value.reasoningAllowed] } : {}),
      ...(value.reasoningPerModel === undefined ? {} : { perModel: clonePerModel(value.reasoningPerModel) }),
    };
  }
  if (hasGlobalQuota) {
    payload.quotaDefaults = {
      visible: value.quotaVisible,
      weeklyCredits: credits === 'invalid' ? null : credits,
      fallbackModel: fallbackRoute,
    };
  }
  return payload;
}
function tenantReasoningMode(entry: TenantModelSelection): ReasoningMode {
  return entry.reasoning ? entry.reasoning.mode : 'inherit';
}
function setTenantReasoningMode(name: string, mode: unknown) {
  const entry = selectionDraft.value?.tenants[name];
  if (!entry || selectionEditingDisabled.value) return;
  if (mode === 'inherit') delete entry.reasoning;
  else entry.reasoning = {
    mode: mode === 'locked' ? 'locked' : 'configurable',
    ...(entry.reasoning?.defaultEffort ? { defaultEffort: entry.reasoning.defaultEffort } : {}),
    ...(mode === 'configurable' && entry.reasoning?.allowedEfforts?.length ? { allowedEfforts: [...entry.reasoning.allowedEfforts] } : {}),
    ...(entry.reasoning?.perModel === undefined ? {} : { perModel: clonePerModel(entry.reasoning.perModel) }),
  };
}
function setTenantReasoningDefault(name: string, effort: unknown) {
  const entry = selectionDraft.value?.tenants[name];
  if (!entry?.reasoning || selectionEditingDisabled.value) return;
  const value = String(effort ?? '');
  if (value) entry.reasoning.defaultEffort = value;
  else delete entry.reasoning.defaultEffort;
}
function setTenantReasoningAllowed(name: string, levels: unknown) {
  const entry = selectionDraft.value?.tenants[name];
  if (!entry?.reasoning || selectionEditingDisabled.value) return;
  const list = Array.isArray(levels) ? levels.map(String).filter(Boolean) : [];
  if (list.length) entry.reasoning.allowedEfforts = list;
  else delete entry.reasoning.allowedEfforts;
}
function ensureTenantQuota(entry: TenantModelSelection): TenantQuota {
  if (!entry.quota) entry.quota = {};
  return entry.quota;
}
function tenantQuotaVisibility(entry: TenantModelSelection): 'inherit' | 'show' | 'hide' {
  if (entry.quota?.visible === true) return 'show';
  if (entry.quota?.visible === false) return 'hide';
  return 'inherit';
}
function setTenantQuotaVisibility(name: string, value: unknown) {
  const entry = selectionDraft.value?.tenants[name];
  if (!entry || selectionEditingDisabled.value) return;
  if (value === 'inherit') {
    if (entry.quota) {
      delete entry.quota.visible;
      if (entry.quota.weeklyCredits === undefined && entry.quota.fallbackModel === undefined) delete entry.quota;
    }
  } else {
    ensureTenantQuota(entry).visible = value === 'show';
  }
}
function setTenantWeeklyCredits(name: string, value: string) {
  const entry = selectionDraft.value?.tenants[name];
  if (!entry || selectionEditingDisabled.value) return;
  const trimmed = value.trim();
  if (!trimmed) {
    if (entry.quota) {
      delete entry.quota.weeklyCredits;
      if (entry.quota.visible === undefined && entry.quota.fallbackModel === undefined) delete entry.quota;
    }
  } else {
    const parsed = Number(trimmed);
    ensureTenantQuota(entry).weeklyCredits = Number.isFinite(parsed) && parsed > 0 ? parsed : -1;
  }
}
function setTenantFallback(name: string, value: unknown) {
  const entry = selectionDraft.value?.tenants[name];
  if (!entry || selectionEditingDisabled.value) return;
  const key = String(value ?? INHERIT);
  if (key === INHERIT) {
    if (entry.quota) {
      delete entry.quota.fallbackModel;
      if (entry.quota.visible === undefined && entry.quota.weeklyCredits === undefined) delete entry.quota;
    }
  } else {
    ensureTenantQuota(entry).fallbackModel = decodeRoute(key) as SelectionRoute;
  }
}
function formatShanghaiTime(iso: string, withYear = false): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    ...(withYear ? { year: 'numeric' } : {}),
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}
function formatCredits(value: number): string {
  return value.toLocaleString('zh-CN', { maximumFractionDigits: 1 });
}

const globalReasoningSummary = computed(() => {
  const draft = selectionDraft.value;
  if (!draft) return '';
  if (draft.reasoningMode === 'inherit') return '按模型自身默认行为运行，客户端不显示思考强度开关。';
  if (draft.reasoningMode === 'locked') {
    return `锁定为「${effortShort(draft.reasoningDefault)}」，客户端不显示思考强度。`;
  }
  const levels = draft.reasoningAllowed.length ? draft.reasoningAllowed.map(effortShort).join(' / ') : '全部已声明档位';
  return `允许租户通过滑动条在「${levels}」间切换，默认「${effortShort(draft.reasoningDefault)}」（默认档不在按钮上显示）。`;
});

function tenantReasoningBadge(entry: TenantModelSelection): string {
  const draft = selectionDraft.value;
  const effective = entry.reasoning ?? (draft && draft.reasoningMode !== 'inherit'
    ? { mode: draft.reasoningMode, defaultEffort: draft.reasoningDefault || undefined }
    : undefined);
  if (!effective) return '思考：模型默认';
  return effective.mode === 'locked'
    ? `思考：锁定 ${effortShort(effective.defaultEffort)}`
    : `思考：滑动自选（默认 ${effortShort(effective.defaultEffort)}）`;
}

const authorizedTenantCount = computed(() => Object.keys(selectionDraft.value?.tenants ?? {}).length);
const totalTenantCount = computed(() => selectionData.value?.users.length ?? 0);
const usageSummary = computed(() => {
  const tenants = Object.values(usageData.value?.tenants ?? {});
  const degradedCount = tenants.filter(item => item.exceeded).length;
  const activeCount = tenants.filter(item => item.usedCredits > 0).length;
  const rateCount = Object.keys(ratesDraft.value?.models ?? {}).length;
  return { total: tenants.length, degradedCount, activeCount, rateCount };
});

const selectionDirty = computed(() => !!selectionDraft.value && JSON.stringify(selectionPayload(selectionDraft.value)) !== selectionOriginal.value);
const selectionCandidates = computed(() => {
  const routes = new Map<string, SelectionRoute>();
  for (const route of selectionModels.value) routes.set(routeKey(route), route);
  const draft = selectionDraft.value;
  if (draft) {
    const existing = [...draft.global, ...Object.values(draft.tenants).flatMap(entry => [...(entry.models ?? []), ...(entry.defaultModel ? [entry.defaultModel] : [])])];
    for (const route of existing) if (!routes.has(routeKey(route))) routes.set(routeKey(route), route);
  }
  return [...routes.values()];
});
function routeIsConfigured(route: SelectionRoute): boolean { return selectionModels.value.some(item => sameRoute(item, route)); }
function routeOptionsFor(routes: SelectionRoute[]): SelectionRoute[] {
  const options = new Map(selectionCandidates.value.map(route => [routeKey(route), route]));
  for (const route of routes) options.set(routeKey(route), route);
  return [...options.values()];
}
function routesFromSelection(previous: SelectionRoute[], value: unknown): SelectionRoute[] {
  const keys = Array.isArray(value) ? value.map(String) : [];
  const old = new Map(previous.map(route => [routeKey(route), route]));
  const requested = new Set(keys);
  const ordered = previous.filter(route => requested.has(routeKey(route))).map(routeKey);
  for (const key of keys) if (!ordered.includes(key)) ordered.push(key);
  return ordered.flatMap(key => {
    const existing = old.get(key) ?? selectionCandidates.value.find(route => routeKey(route) === key);
    if (existing) return [{ ...existing }];
    const decoded = decodeRoute(key);
    if (decoded.provider === 'qianwen' || decoded.provider === 'qianwen-plan') return [{ provider: decoded.provider, model: decoded.model }];
    return [];
  });
}
function reorderRoute(routes: SelectionRoute[], index: number, offset: -1 | 1): SelectionRoute[] {
  const next = [...routes];
  const target = index + offset;
  if (index < 0 || target < 0 || target >= next.length) return next;
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}
function changeGlobalModels(value: unknown) {
  if (!selectionDraft.value || selectionEditingDisabled.value) return;
  selectionDraft.value.global = routesFromSelection(selectionDraft.value.global, value);
  for (const entry of Object.values(selectionDraft.value.tenants)) {
    if (entry.models === null && entry.defaultModel && !containsRoute(selectionDraft.value.global, entry.defaultModel)) entry.defaultModel = null;
  }
}
function changeTenantModels(name: string, value: unknown) {
  const entry = selectionDraft.value?.tenants[name];
  if (selectionDraft.value && !selectionEditingDisabled.value && entry?.models !== null && entry) {
    entry.models = routesFromSelection(entry.models ?? [], value);
    if (entry.defaultModel && !containsRoute(entry.models, entry.defaultModel)) entry.defaultModel = null;
  }
}
function changeTenantMode(name: string, value: string | number | boolean) {
  const draft = selectionDraft.value;
  const entry = draft?.tenants[name];
  if (!draft || !entry || selectionEditingDisabled.value) return;
  if (value === 'custom') entry.models = (entry.models ?? draft.global).map(route => ({ ...route }));
  else {
    entry.models = null;
    if (entry.defaultModel && !containsRoute(draft.global, entry.defaultModel)) entry.defaultModel = null;
  }
}
function changeTenantDefault(name: string, value: unknown) {
  const entry = selectionDraft.value?.tenants[name];
  if (!entry || selectionEditingDisabled.value) return;
  const key = String(value ?? INHERIT);
  const route = key === INHERIT ? null : effectiveTenantModels(name).find(item => routeKey(item) === key) ?? null;
  entry.defaultModel = route ? { ...route } : null;
}
function toggleTenant(name: string, enabled: boolean) {
  const draft = selectionDraft.value;
  if (!draft || selectionEditingDisabled.value) return;
  if (enabled) {
    if (!draft.tenants[name]) draft.tenants[name] = { models: null, defaultModel: null };
    selectedTenant.value = name;
  } else {
    delete draft.tenants[name];
    if (selectedTenant.value === name) selectedTenant.value = '';
  }
}
function effectiveTenantModels(name: string): SelectionRoute[] {
  const draft = selectionDraft.value;
  const entry = draft?.tenants[name];
  return !entry || entry.models === null ? (draft?.global ?? []) : entry.models;
}
function automaticDefault(models: SelectionRoute[]): SelectionRoute | null {
  const published = selectionData.value?.publishedDefault;
  return published && containsRoute(models, published) ? published : models[0] ?? null;
}
function effectiveTenantDefault(name: string): SelectionRoute | null {
  const entry = selectionDraft.value?.tenants[name];
  const models = effectiveTenantModels(name);
  if (!entry || !models.length) return null;
  if (entry.defaultModel && containsRoute(models, entry.defaultModel)) return entry.defaultModel;
  return automaticDefault(models);
}
const globalEffectiveDefault = computed(() => automaticDefault(selectionDraft.value?.global ?? []));
const filteredSelectionUsers = computed(() => {
  const query = tenantQuery.value.trim().toLocaleLowerCase();
  return (selectionData.value?.users ?? []).filter(user => {
    if (showAuthorizedOnly.value && !selectionDraft.value?.tenants[user.name]) return false;
    return !query || user.name.toLocaleLowerCase().includes(query) || user.displayName.toLocaleLowerCase().includes(query);
  });
});
const selectionValidation = computed(() => {
  const draft = selectionDraft.value;
  if (!draft) return '';
  for (const [name, entry] of Object.entries(draft.tenants)) {
    const effective = entry.models === null ? draft.global : entry.models;
    if (effective.length === 0) return `${selectionData.value?.users.find(user => user.name === name)?.displayName || name} 已获授权，但没有可用的对话模型`;
    if (entry.defaultModel && !containsRoute(effective, entry.defaultModel)) return `${selectionData.value?.users.find(user => user.name === name)?.displayName || name} 的默认模型不在可用列表中`;
    if (effective.some(route => !routeIsConfigured(route))) return `${selectionData.value?.users.find(user => user.name === name)?.displayName || name} 的列表包含尚未配置的对话模型`;
  }
  if (draft.global.some(route => !routeIsConfigured(route))) return '全局列表包含尚未配置的对话模型';
  if (parsePositiveCredits(draft.quotaWeeklyCredits) === 'invalid') return '全局每周 Credits 上限必须是正数，或留空表示不限';
  if (draft.reasoningMode === 'configurable' && draft.reasoningDefault && draft.reasoningAllowed.length && !draft.reasoningAllowed.includes(draft.reasoningDefault)) {
    return '全局默认思考档位必须包含在允许档位中';
  }
  for (const [name, entry] of Object.entries(draft.tenants)) {
    if (entry.quota?.weeklyCredits !== undefined && entry.quota.weeklyCredits !== null && entry.quota.weeklyCredits <= 0) {
      return `${selectionData.value?.users.find(user => user.name === name)?.displayName || name} 的每周 Credits 上限必须是正数`;
    }
    if (entry.reasoning?.mode === 'configurable' && entry.reasoning.defaultEffort && entry.reasoning.allowedEfforts?.length && !entry.reasoning.allowedEfforts.includes(entry.reasoning.defaultEffort)) {
      return `${selectionData.value?.users.find(user => user.name === name)?.displayName || name} 的默认思考档位必须包含在允许档位中`;
    }
  }
  return '';
});
const selectionEditingDisabled = computed(() => selectionLoading.value || selectionSaving.value || !selectionRevision.value);
const selectionSaveDisabled = computed(() => !selectionDirty.value || !!selectionValidation.value || !selectionRevision.value || selectionLoading.value || selectionSaving.value);

async function loadSelection(force = false) {
  if (environment.value !== 'production') return;
  const preserveDraft = !force && !!selectionRevision.value && selectionDirty.value;
  selectionLoading.value = true;
  selectionError.value = '';
  try {
    let nextRevision = '';
    const next = await api<ModelSelectionResponse>('/api/baoluo/models/selection', { onRevision: revision => { nextRevision = revision ?? ''; } });
    if ((next?.version !== 1 && next?.version !== 2) || !Array.isArray(next.global) || !next.tenants || !Array.isArray(next.users) || !('publishedDefault' in next)) throw new Error('模型权限配置格式不正确');
    selectionData.value = next;
    if (!preserveDraft) selectionRevision.value = nextRevision;
    if (!preserveDraft || !selectionDraft.value) {
      selectionDraft.value = cloneSelectionDraft(next);
      selectionOriginal.value = JSON.stringify(selectionPayload(selectionDraft.value));
    }
    if (selectedTenant.value && !selectionDraft.value.tenants[selectedTenant.value]) selectedTenant.value = '';
  } catch (e) {
    selectionError.value = (e as Error).message;
    if (!preserveDraft) {
      selectionData.value = null;
      selectionDraft.value = null;
      selectionRevision.value = '';
    }
  } finally { selectionLoading.value = false; }
}

async function saveSelection() {
  const draft = selectionDraft.value;
  if (!draft || selectionSaveDisabled.value) return;
  const revision = selectionRevision.value;
  selectionSaving.value = true;
  selectionError.value = '';
  try {
    let nextRevision = '';
    const saved = await api<ModelSelectionResponse>('/api/baoluo/models/selection', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'if-match': revision },
      body: JSON.stringify(selectionPayload(draft)),
      onRevision: value => { nextRevision = value ?? ''; },
    });
    selectionData.value = saved;
    selectionDraft.value = cloneSelectionDraft(saved);
    selectionOriginal.value = JSON.stringify(selectionPayload(selectionDraft.value));
    selectionRevision.value = nextRevision;
    Message.success('对话模型权限已保存并立即生效');
    await load();
  } catch (e) {
    if (e instanceof ApiError && (e.status === 409 || e.status === 428)) selectionRevision.value = '';
    selectionError.value = (e as Error).message;
    Message.error((e as Error).message);
  } finally { selectionSaving.value = false; }
}

function observedModels(slot: Slot): string {
  const observations = config.value?.baseline?.[slot]?.observations ?? [];
  const models = [...new Set(observations.map(item => item.model))];
  return models.length ? models.join('、') : '未发现模型配置';
}

async function testRequest<T>(path = '', body?: unknown): Promise<T> {
  const headers = new Headers();
  if (body !== undefined) {
    if (!testRevision) throw new Error('请先刷新测试环境配置');
    headers.set('content-type', 'application/json');
    headers.set('if-match', testRevision);
  }
  const response = await fetch('/api/test-models' + path, { method: body === undefined ? 'GET' : 'PUT', headers, credentials: 'same-origin', ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.detail || data.error || `HTTP ${response.status}`);
  const revision = response.headers.get('etag');
  if (revision) testRevision = revision;
  return data as T;
}

async function switchEnvironment(target: 'production' | 'test') {
  if (target === environment.value || switchingDisabled.value) return;
  environment.value = target;
  config.value = null;
  for (const id of Object.keys(apiKeys)) apiKeys[id] = '';
  testRevision = '';
  modelRevision.value = '';
  await load();
}

async function loadUsageAndRates() {
  if (environment.value !== 'production') return;
  usageLoading.value = true;
  usageError.value = '';
  try {
    let nextRatesRevision = '';
    const [usage, rates] = await Promise.all([
      api<UsageAdminPayload>('/api/baoluo/models/usage'),
      api<ModelCreditRates>('/api/baoluo/models/credit-rates', { onRevision: value => { nextRatesRevision = value ?? ''; } }),
    ]);
    usageData.value = usage;
    if (usage.unpricedModels.length > 0) ratesExpanded.value = true;
    ratesDraft.value = { version: 1, calibrationFactor: rates.calibrationFactor, models: Object.fromEntries(Object.entries(rates.models).map(([k, v]) => [k, { ...v }])) };
    ratesRevision.value = nextRatesRevision;
  } catch (e) {
    usageError.value = (e as Error).message;
  } finally { usageLoading.value = false; }
}

async function refreshUsage() {
  if (environment.value !== 'production') return;
  usageLoading.value = true;
  usageError.value = '';
  try {
    usageData.value = await api<UsageAdminPayload>('/api/baoluo/models/usage/refresh', { method: 'POST', headers: { 'if-match': ratesRevision.value || modelRevision.value } });
    Message.success('本周对话用量已重新统计');
  } catch (e) {
    usageError.value = (e as Error).message;
    Message.error((e as Error).message);
  } finally { usageLoading.value = false; }
}

function addRateRow() {
  const id = newRateModel.value.trim();
  if (!id || !ratesDraft.value || Object.hasOwn(ratesDraft.value.models, id)) return;
  ratesDraft.value.models[id] = { inputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0, outputPerM: 0, reasoningIncludedInOutput: true };
  newRateModel.value = '';
}

async function saveRates() {
  if (!ratesDraft.value || !ratesRevision.value || ratesSaving.value) return;
  ratesSaving.value = true;
  usageError.value = '';
  try {
    let nextRevision = '';
    const saved = await api<ModelCreditRates>('/api/baoluo/models/credit-rates', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'if-match': ratesRevision.value },
      body: JSON.stringify(ratesDraft.value),
      onRevision: value => { nextRevision = value ?? ''; },
    });
    ratesDraft.value = saved;
    ratesRevision.value = nextRevision;
    Message.success('Credits 折算表已保存并重算用量');
    await loadUsageAndRates();
  } catch (e) {
    if (e instanceof ApiError && (e.status === 409 || e.status === 428)) ratesRevision.value = '';
    usageError.value = (e as Error).message;
    Message.error((e as Error).message);
  } finally { ratesSaving.value = false; }
}

async function load(savedSlot?: Slot) {
  const edited = new Map(slots.filter(slot => config.value !== null && slot.id !== savedSlot && drafts[slot.id] !== encodeRoute(config.value.routes[slot.id])).map(slot => [slot.id, drafts[slot.id]]));
  loading.value = true;
  error.value = '';
  modelRevision.value = '';
  try {
    let draftRevision: string | null = null;
    const next = environment.value === 'test'
      ? await testRequest<ModelConfig>()
      : await api<ModelConfig>('/api/baoluo/models', { onRevision: revision => { draftRevision = revision; } });
    if (environment.value === 'production') {
      if (!draftRevision) throw new Error('模型配置缺少版本信息，请刷新后重试');
      modelRevision.value = draftRevision;
    }
    config.value = next;
    for (const slot of slots) drafts[slot.id] = edited.get(slot.id) ?? encodeRoute(next.routes[slot.id]);
    if (environment.value === 'production') await Promise.all([loadSelection(), loadUsageAndRates()]);
  } catch (e) { error.value = (e as Error).message; }
  finally { loading.value = false; }
}

async function productionWrite(method: string, path: string, body: unknown) {
  const revision = modelRevision.value;
  if (!revision) throw new Error('请先刷新并核对模型配置');
  modelRevision.value = '';
  try {
    await api(path, { method, headers: { 'content-type': 'application/json', 'if-match': revision }, body: JSON.stringify(body) });
  } catch (e) {
    error.value = '请刷新后重新核对模型配置';
    throw e;
  }
}

async function saveKey(provider: string) {
  if (editingDisabled.value) return;
  const key = (apiKeys[provider] ?? '').trim();
  if (!key) { Message.error(`请输入${providerLabel(provider)} API Key`); return; }
  keyBusy.value = true;
  keyBusyProvider.value = provider;
  try {
    if (environment.value === 'test') await testRequest('/credential', { apiKey: key, provider });
    else await productionWrite('PUT', '/api/baoluo/models/credential', { apiKey: key, provider });
    Message.success(environment.value === 'production' ? '密钥草稿已保存' : '密钥已保存');
    await load();
  } catch (e) { Message.error((e as Error).message); }
  finally { apiKeys[provider] = ''; keyBusy.value = false; keyBusyProvider.value = ''; }
}

async function saveRoute(slot: Slot, value: string | null) {
  if (editingDisabled.value) return;
  const model = value === null ? null : decodeRoute(value).model;
  const provider = value === null ? DEFAULT_PROVIDER : decodeRoute(value).provider;
  busy[slot] = true;
  try {
    if (environment.value === 'test') await testRequest('/route', { slot, model, provider });
    else await productionWrite('PUT', '/api/baoluo/models/route', { slot, model, provider });
    Message.success(environment.value === 'production' ? (model ? '模型草稿已保存' : '草稿已恢复为原有配置') : (model ? '模型分配已保存' : '已恢复为原有配置'));
    await load(slot);
  } catch (e) { Message.error((e as Error).message); }
  finally { busy[slot] = false; }
}

function confirmPublishAll() {
  if (environment.value !== 'production' || publishDisabled.value) return;
  Modal.confirm({
    title: '应用到正式环境',
    content: '将已保存的全部模型配置应用到所有现有及新租户；正在运行的租户需重启后生效。',
    okText: '应用到正式环境',
    cancelText: '取消',
    onOk: () => publish(),
  });
}

async function publish() {
  if (environment.value !== 'production' || publishDisabled.value) return;
  publishBusy.value = true;
  try {
    await productionWrite('POST', '/api/baoluo/models/publish-all', {});
    Message.success('已应用到正式环境，正在运行的租户需重启后生效');
    await load();
  } catch (e) { Message.error((e as Error).message); }
  finally { publishBusy.value = false; }
}

onMounted(load);
</script>

<template>
  <PageHead title="模型管理" description="管理租户对话模型权限、思考强度策略、每周额度，以及各功能槽位默认模型。">
    <a-button :loading="loading" :disabled="switchingDisabled" @click="load()">刷新</a-button>
  </PageHead>

  <div class="models-topbar">
    <div class="env-pill-group" role="group" aria-label="模型配置环境">
      <button type="button" class="env-pill" :class="{ active: environment === 'production' }" :disabled="switchingDisabled" @click="switchEnvironment('production')">正式环境</button>
      <button type="button" class="env-pill" :class="{ active: environment === 'test' }" :disabled="switchingDisabled" @click="switchEnvironment('test')">测试环境 · 3080</button>
    </div>

    <div v-if="environment === 'production'" class="section-tabs" role="tablist" aria-label="模型管理分区">
      <button type="button" role="tab" :aria-selected="activeTab === 'selection'" class="section-tab" :class="{ active: activeTab === 'selection' }" @click="activeTab = 'selection'">
        <span>权限与策略</span>
        <span v-if="selectionDirty" class="tab-dot" title="有未保存更改" />
      </button>
      <button type="button" role="tab" :aria-selected="activeTab === 'usage'" class="section-tab" :class="{ active: activeTab === 'usage' }" @click="activeTab = 'usage'">
        <span>本周用量</span>
        <span v-if="usageSummary.degradedCount > 0" class="tab-badge tab-badge-warn">{{ usageSummary.degradedCount }} 降级</span>
      </button>
      <button type="button" role="tab" :aria-selected="activeTab === 'routing'" class="section-tab" :class="{ active: activeTab === 'routing' }" @click="activeTab = 'routing'">
        <span>密钥与默认路由</span>
        <span v-if="hasUnsavedChanges" class="tab-dot" title="有未保存草稿" />
      </button>
    </div>

    <span v-else class="environment-note">独立测试配置，保存后立即生效，不影响正式环境</span>
  </div>

  <a-alert v-if="error" type="error" :title="error" class="section-alert" />

  <template v-if="config">
    <!-- TAB 1: Production Permissions & Policies -->
    <template v-if="environment === 'production' && activeTab === 'selection'">
      <a-alert v-if="selectionError" type="error" :title="selectionError" class="section-alert" />
      <a-spin v-if="selectionLoading && !selectionDraft" class="panel-loading" />
      <template v-else-if="selectionData && selectionDraft">
        <section class="model-panel" aria-labelledby="global-models-title">
          <div class="panel-heading">
            <div>
              <div class="eyebrow">立即生效 · 无需发布或重启</div>
              <h2 id="global-models-title">全局对话模型列表</h2>
            </div>
            <div class="default-pill">
              <span>当前默认</span>
              <strong>{{ globalEffectiveDefault ? selectionRouteText(globalEffectiveDefault) : '未配置' }}</strong>
            </div>
          </div>

          <div class="panel-body">
            <p class="panel-desc">勾选允许租户使用的对话模型；列表顺序同时作为回退优先级，未单独指定默认模型时优先使用已发布的全局对话模型。</p>
            <a-select
              :model-value="selectionDraft.global.map(routeKey)"
              multiple
              allow-search
              allow-clear
              :disabled="selectionEditingDisabled"
              placeholder="搜索并选择已配置的对话模型"
              aria-label="全局对话模型权限列表"
              class="wide-select"
              @change="changeGlobalModels"
            >
              <a-option v-for="route in routeOptionsFor(selectionDraft.global)" :key="routeKey(route)" :value="routeKey(route)" :disabled="!routeIsConfigured(route)">
                {{ selectionRouteText(route) }}{{ routeIsConfigured(route) ? '' : ' · 尚未配置' }}
              </a-option>
            </a-select>

            <div v-if="selectionDraft.global.length" class="order-grid" aria-label="全局模型顺序">
              <div v-for="(route, index) in selectionDraft.global" :key="routeKey(route)" class="order-chip">
                <span class="order-index">{{ index + 1 }}</span>
                <span class="order-name">{{ selectionRouteText(route) }}</span>
                <span v-if="globalEffectiveDefault && sameRoute(route, globalEffectiveDefault)" class="mini-tag">默认</span>
                <div class="order-actions">
                  <a-button size="mini" type="text" :disabled="selectionEditingDisabled || index === 0" :aria-label="`将 ${selectionRouteText(route)} 上移`" @click="selectionDraft.global = reorderRoute(selectionDraft.global, index, -1)">↑</a-button>
                  <a-button size="mini" type="text" :disabled="selectionEditingDisabled || index === selectionDraft.global.length - 1" :aria-label="`将 ${selectionRouteText(route)} 下移`" @click="selectionDraft.global = reorderRoute(selectionDraft.global, index, 1)">↓</a-button>
                </div>
              </div>
            </div>
          </div>
        </section>

        <div class="split-panels section-gap">
          <section class="model-panel policy-card" aria-labelledby="reasoning-policy-title">
            <div class="panel-heading compact-heading">
              <div>
                <div class="eyebrow">思考控制</div>
                <h2 id="reasoning-policy-title">全局思考强度策略</h2>
              </div>
            </div>
            <div class="panel-body form-stack">
              <div class="field-group">
                <span class="field-label">策略模式</span>
                <a-radio-group v-model="selectionDraft.reasoningMode" type="button" :disabled="selectionEditingDisabled" aria-label="全局思考档位策略">
                  <a-radio value="inherit">按模型默认</a-radio>
                  <a-radio value="locked">锁定档位</a-radio>
                  <a-radio value="configurable">允许滑动自选</a-radio>
                </a-radio-group>
              </div>

              <div v-if="selectionDraft.reasoningMode !== 'inherit'" class="field-row-2">
                <label class="field-group">
                  <span class="field-label">默认档位</span>
                  <a-select v-model="selectionDraft.reasoningDefault" allow-clear placeholder="留空按模型默认" :disabled="selectionEditingDisabled" aria-label="全局默认思考档位">
                    <a-option v-for="opt in EFFORT_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</a-option>
                  </a-select>
                </label>
                <label v-if="selectionDraft.reasoningMode === 'configurable'" class="field-group">
                  <span class="field-label">开放档位（留空 = 全部）</span>
                  <a-select v-model="selectionDraft.reasoningAllowed" multiple allow-clear placeholder="选择滑动条档位" :disabled="selectionEditingDisabled" aria-label="允许的思考档位">
                    <a-option v-for="opt in EFFORT_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</a-option>
                  </a-select>
                </label>
              </div>

              <div class="effect-banner">{{ globalReasoningSummary }}</div>
            </div>
          </section>

          <section class="model-panel policy-card" aria-labelledby="quota-policy-title">
            <div class="panel-heading compact-heading">
              <div>
                <div class="eyebrow">额度管控 · 所有已选模型共用 · 周一 00:00 重置</div>
                <h2 id="quota-policy-title">每周统一额度与降级</h2>
              </div>
            </div>
            <div class="panel-body form-stack">
              <div class="switch-row">
                <div>
                  <div class="field-label">客户端「设置」展示本周总额度</div>
                  <div class="field-hint">仅对已开通自选的租户显示；关闭自选后自动隐藏，不暴露 Credits 与单价</div>
                </div>
                <a-switch v-model="selectionDraft.quotaVisible" :disabled="selectionEditingDisabled" aria-label="客户端周用量可见" />
              </div>

              <div class="field-row-2">
                <label class="field-group">
                  <span class="field-label">全局每周统一上限（Credits）</span>
                  <a-input v-model="selectionDraft.quotaWeeklyCredits" placeholder="留空不限，所有已选模型共用" :disabled="selectionEditingDisabled" aria-label="全局每周 Credits 上限" />
                </label>
                <label class="field-group">
                  <span class="field-label">超额自动降级模型</span>
                  <a-select v-model="selectionDraft.quotaFallback" :disabled="selectionEditingDisabled" aria-label="全局超额降级模型">
                    <a-option :value="INHERIT">自动（全局已发布对话模型）</a-option>
                    <a-option v-for="route in selectionCandidates" :key="routeKey(route)" :value="routeKey(route)">{{ selectionRouteText(route) }}</a-option>
                  </a-select>
                </label>
              </div>
            </div>
          </section>
        </div>

        <section class="model-panel section-gap" aria-labelledby="tenant-policy-title">
          <div class="panel-heading">
            <div>
              <div class="eyebrow">按人精细覆盖</div>
              <h2 id="tenant-policy-title">租户权限与配额</h2>
            </div>
            <span class="count-chip">已授权 {{ authorizedTenantCount }} / {{ totalTenantCount }}</span>
          </div>

          <div class="panel-body">
            <div class="toolbar tenant-toolbar-bar">
              <a-input-search v-model="tenantQuery" allow-clear placeholder="搜索租户名称或账号" aria-label="搜索租户" class="search-input" />
              <label class="authorized-filter">
                <span>只看已授权</span>
                <a-switch v-model="showAuthorizedOnly" size="small" aria-label="只看已授权租户" />
              </label>
              <span class="toolbar-count">未开通自选的租户沿用全局默认对话模型</span>
            </div>

            <div v-if="!filteredSelectionUsers.length" class="empty-block">没有匹配的租户。</div>

            <div class="tenant-list">
              <div v-for="user in filteredSelectionUsers" :key="user.name" class="tenant-card" :class="{ expanded: selectedTenant === user.name && selectionDraft.tenants[user.name] }">
                <div class="tenant-row">
                  <div class="tenant-id">
                    <span class="tenant-avatar">{{ Array.from(user.displayName || user.name)[0]?.toUpperCase() }}</span>
                    <div class="tenant-name-copy">
                      <strong>{{ user.displayName || user.name }}</strong>
                      <span>{{ user.name }}</span>
                    </div>
                  </div>

                  <div class="tenant-summary">
                    <template v-if="selectionDraft.tenants[user.name]">
                      <div class="tenant-models-line">
                        <span class="tenant-model-text">{{ effectiveTenantModels(user.name).length ? effectiveTenantModels(user.name).map(selectionRouteText).join('、') : '无可用模型' }}</span>
                      </div>
                      <div class="tenant-badges">
                        <span class="meta-pill">默认：{{ effectiveTenantDefault(user.name) ? selectionRouteText(effectiveTenantDefault(user.name)!) : '无' }}</span>
                        <span class="meta-pill">{{ tenantReasoningBadge(selectionDraft.tenants[user.name]!) }}</span>
                        <template v-if="usageData?.tenants[user.name]">
                          <span
                            class="meta-pill"
                            :class="usageData.tenants[user.name]!.exceeded ? 'meta-pill-danger' : (usageData.tenants[user.name]!.usedPercent ?? 0) >= 80 ? 'meta-pill-warn' : ''"
                          >
                            本周 {{ usageData.tenants[user.name]!.usedPercent !== null ? usageData.tenants[user.name]!.usedPercent + '%' : formatCredits(usageData.tenants[user.name]!.usedCredits) + ' Cr' }}{{ usageData.tenants[user.name]!.exceeded ? ' · 已降级' : '' }}
                          </span>
                        </template>
                      </div>
                    </template>
                    <span v-else class="tenant-muted">未开通自选</span>
                  </div>

                  <div class="tenant-controls">
                    <a-button
                      v-if="selectionDraft.tenants[user.name]"
                      size="small"
                      :type="selectedTenant === user.name ? 'secondary' : 'text'"
                      @click="selectedTenant = selectedTenant === user.name ? '' : user.name"
                    >
                      {{ selectedTenant === user.name ? '收起' : '配置' }}
                    </a-button>
                    <a-switch
                      :model-value="!!selectionDraft.tenants[user.name]"
                      :disabled="selectionEditingDisabled"
                      :aria-label="user.name + ' 对话模型权限'"
                      @change="enabled => toggleTenant(user.name, Boolean(enabled))"
                    />
                  </div>
                </div>

                <div v-if="selectedTenant === user.name && selectionDraft.tenants[user.name]" class="tenant-editor-box">
                  <div class="editor-section">
                    <div class="editor-section-head">
                      <span class="field-label">可用模型与默认选择</span>
                      <a-radio-group :model-value="selectionDraft.tenants[user.name]!.models === null ? 'inherit' : 'custom'" type="button" size="small" :disabled="selectionEditingDisabled" :aria-label="user.displayName + ' 模型列表来源'" @change="value => changeTenantMode(user.name, value)">
                        <a-radio value="inherit">继承全局列表</a-radio>
                        <a-radio value="custom">单独指定列表</a-radio>
                      </a-radio-group>
                    </div>

                    <template v-if="selectionDraft.tenants[user.name]!.models !== null">
                      <a-select
                        :model-value="selectionDraft.tenants[user.name]!.models!.map(routeKey)"
                        multiple
                        allow-search
                        allow-clear
                        :disabled="selectionEditingDisabled"
                        placeholder="从已配置的对话模型中选择"
                        :aria-label="user.displayName + ' 单独模型列表'"
                        @change="value => changeTenantModels(user.name, value)"
                      >
                        <a-option v-for="route in routeOptionsFor(selectionDraft.tenants[user.name]!.models!)" :key="routeKey(route)" :value="routeKey(route)" :disabled="!routeIsConfigured(route)">
                          {{ selectionRouteText(route) }}{{ routeIsConfigured(route) ? '' : ' · 尚未配置' }}
                        </a-option>
                      </a-select>
                      <div v-if="selectionDraft.tenants[user.name]!.models!.length" class="order-grid compact-order-grid" :aria-label="user.displayName + ' 模型回退顺序'">
                        <div v-for="(route, index) in selectionDraft.tenants[user.name]!.models!" :key="routeKey(route)" class="order-chip">
                          <span class="order-index">{{ index + 1 }}</span>
                          <span class="order-name">{{ selectionRouteText(route) }}</span>
                          <div class="order-actions">
                            <a-button size="mini" type="text" :disabled="selectionEditingDisabled || index === 0" @click="selectionDraft.tenants[user.name]!.models = reorderRoute(selectionDraft.tenants[user.name]!.models!, index, -1)">↑</a-button>
                            <a-button size="mini" type="text" :disabled="selectionEditingDisabled || index === selectionDraft.tenants[user.name]!.models!.length - 1" @click="selectionDraft.tenants[user.name]!.models = reorderRoute(selectionDraft.tenants[user.name]!.models!, index, 1)">↓</a-button>
                          </div>
                        </div>
                      </div>
                    </template>

                    <label class="field-group half-field">
                      <span class="field-sub">默认模型</span>
                      <a-select :model-value="selectionDraft.tenants[user.name]!.defaultModel ? routeKey(selectionDraft.tenants[user.name]!.defaultModel!) : INHERIT" :disabled="selectionEditingDisabled" :aria-label="user.displayName + ' 默认对话模型'" @change="value => changeTenantDefault(user.name, value)">
                        <a-option :value="INHERIT">自动选择：{{ automaticDefault(effectiveTenantModels(user.name))?.model ?? '无可用模型' }}</a-option>
                        <a-option v-for="route in effectiveTenantModels(user.name)" :key="routeKey(route)" :value="routeKey(route)">{{ selectionRouteText(route) }}</a-option>
                      </a-select>
                    </label>
                  </div>

                  <div class="editor-divider" />

                  <div class="editor-section">
                    <span class="field-label">思考强度覆盖</span>
                    <div class="field-row-3">
                      <label class="field-group">
                        <span class="field-sub">模式</span>
                        <a-select :model-value="tenantReasoningMode(selectionDraft.tenants[user.name]!)" :disabled="selectionEditingDisabled" @change="v => setTenantReasoningMode(user.name, v)">
                          <a-option value="inherit">继承全局</a-option>
                          <a-option value="locked">锁定档位</a-option>
                          <a-option value="configurable">允许滑动自选</a-option>
                        </a-select>
                      </label>
                      <label v-if="selectionDraft.tenants[user.name]!.reasoning" class="field-group">
                        <span class="field-sub">默认档位</span>
                        <a-select :model-value="selectionDraft.tenants[user.name]!.reasoning?.defaultEffort ?? ''" allow-clear placeholder="按模型默认" :disabled="selectionEditingDisabled" @change="v => setTenantReasoningDefault(user.name, v)">
                          <a-option v-for="opt in EFFORT_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</a-option>
                        </a-select>
                      </label>
                      <label v-if="selectionDraft.tenants[user.name]!.reasoning?.mode === 'configurable'" class="field-group">
                        <span class="field-sub">允许档位</span>
                        <a-select :model-value="selectionDraft.tenants[user.name]!.reasoning?.allowedEfforts ?? []" multiple allow-clear placeholder="留空 = 全部" :disabled="selectionEditingDisabled" @change="v => setTenantReasoningAllowed(user.name, v)">
                          <a-option v-for="opt in EFFORT_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</a-option>
                        </a-select>
                      </label>
                    </div>
                  </div>

                  <div class="editor-divider" />

                  <div class="editor-section">
                    <span class="field-label">每周统一额度覆盖（所有已选模型共用，客户端仅展示百分比）</span>
                    <div class="field-row-3">
                      <label class="field-group">
                        <span class="field-sub">客户端可见性</span>
                        <a-select :model-value="tenantQuotaVisibility(selectionDraft.tenants[user.name]!)" :disabled="selectionEditingDisabled" @change="v => setTenantQuotaVisibility(user.name, v)">
                          <a-option value="inherit">继承全局</a-option>
                          <a-option value="show">显示总额度 %</a-option>
                          <a-option value="hide">隐藏</a-option>
                        </a-select>
                      </label>
                      <label class="field-group">
                        <span class="field-sub">每周统一 Credits 上限</span>
                        <a-input :model-value="selectionDraft.tenants[user.name]!.quota?.weeklyCredits != null && selectionDraft.tenants[user.name]!.quota!.weeklyCredits! > 0 ? String(selectionDraft.tenants[user.name]!.quota!.weeklyCredits) : ''" placeholder="留空继承全局" :disabled="selectionEditingDisabled" @update:model-value="v => setTenantWeeklyCredits(user.name, v)" />
                      </label>
                      <label class="field-group">
                        <span class="field-sub">超额降级模型</span>
                        <a-select :model-value="selectionDraft.tenants[user.name]!.quota?.fallbackModel ? routeKey(selectionDraft.tenants[user.name]!.quota!.fallbackModel!) : INHERIT" :disabled="selectionEditingDisabled" @change="v => setTenantFallback(user.name, v)">
                          <a-option :value="INHERIT">继承全局</a-option>
                          <a-option v-for="route in selectionCandidates" :key="routeKey(route)" :value="routeKey(route)">{{ selectionRouteText(route) }}</a-option>
                        </a-select>
                      </label>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="panel-footer">
            <a-alert v-if="selectionValidation" type="warning" :title="selectionValidation" class="footer-alert" />
            <div v-else class="footer-status">
              <span v-if="selectionDirty" class="dirty-dot" />
              <span>{{ selectionDirty ? '有未保存的权限或策略修改' : '所有对话模型权限已与线上同步' }}</span>
            </div>
            <a-button type="primary" :loading="selectionSaving" :disabled="selectionSaveDisabled" @click="saveSelection">保存并立即生效</a-button>
          </div>
        </section>
      </template>
      <div v-else-if="!selectionLoading && !selectionError" class="model-panel empty-block">无法读取对话模型权限配置。</div>
    </template>

    <!-- TAB 2: Weekly Usage & Credits Calibration -->
    <template v-else-if="environment === 'production' && activeTab === 'usage'">
      <a-alert v-if="usageError" type="error" :title="usageError" class="section-alert" />
      <a-spin v-if="usageLoading && !usageData" class="panel-loading" />
      <template v-else-if="usageData">
        <div class="stats-grid">
          <div class="kpi-card">
            <div class="kpi-label">本周对话总估算</div>
            <div class="kpi-value">{{ formatCredits(usageData.poolEstimatedCredits) }} <small>Credits</small></div>
            <div class="kpi-hint">当前校准系数 ×{{ usageData.calibrationFactor }}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">超额降级租户</div>
            <div class="kpi-value" :class="{ 'kpi-warn': usageSummary.degradedCount > 0 }">{{ usageSummary.degradedCount }} <small>/ {{ usageSummary.total }} 人</small></div>
            <div class="kpi-hint">{{ usageSummary.activeCount }} 人本周有对话消耗</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">下次自然周重置</div>
            <div class="kpi-value kpi-time">{{ formatShanghaiTime(usageData.resetAt) }}</div>
            <div class="kpi-hint">每周一 00:00（北京时间）自动恢复</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">最近统计时间</div>
            <div class="kpi-value kpi-time">{{ formatShanghaiTime(usageData.updatedAt) }}</div>
            <div class="kpi-hint">
              <a-button size="mini" type="text" class="kpi-action" :loading="usageLoading" @click="refreshUsage">立即重新统计</a-button>
            </div>
          </div>
        </div>

        <a-alert v-if="usageData.unpricedModels.length" type="warning" class="section-alert" :title="`以下模型尚未配置折算单价，暂按 0 计算：${usageData.unpricedModels.join('、')}`" />
        <a-alert v-if="usageData.scanErrors.length" type="warning" class="section-alert" :title="`部分租户数据库读取失败：${usageData.scanErrors.map(e => `${e.tenant} (${e.message})`).join('；')}`" />

        <section class="model-panel" aria-labelledby="usage-table-title">
          <div class="panel-heading">
            <div>
              <div class="eyebrow">统计周期：{{ formatShanghaiTime(usageData.weekStart) }} → {{ formatShanghaiTime(usageData.resetAt) }} · 仅对话模型</div>
              <h2 id="usage-table-title">租户本周用量明细</h2>
            </div>
            <a-button :loading="usageLoading" @click="refreshUsage">刷新用量</a-button>
          </div>

          <div class="usage-table-wrap">
            <table class="usage-table">
              <thead>
                <tr>
                  <th>租户</th>
                  <th>已用 / 上限</th>
                  <th style="min-width: 145px">额度进度</th>
                  <th>状态</th>
                  <th>客户端</th>
                  <th>主要模型占比</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(snap, name) in usageData.tenants" :key="name">
                  <td>
                    <div class="table-user">
                      <strong>{{ selectionData?.users.find(u => u.name === name)?.displayName || name }}</strong>
                      <span>{{ name }}</span>
                    </div>
                  </td>
                  <td class="num-cell">
                    <strong>{{ formatCredits(snap.usedCredits) }}</strong>
                    <span class="cell-muted"> / {{ snap.weeklyCredits != null ? formatCredits(snap.weeklyCredits) : '不限' }}</span>
                  </td>
                  <td>
                    <div v-if="snap.usedPercent !== null" class="progress-cell">
                      <div class="bar-track">
                        <div
                          class="bar-fill"
                          :class="snap.exceeded ? 'bar-danger' : snap.usedPercent >= 80 ? 'bar-warn' : ''"
                          :style="{ width: Math.min(100, Math.max(0, snap.usedPercent)) + '%' }"
                        />
                      </div>
                      <span class="pct-text">{{ snap.usedPercent }}%</span>
                    </div>
                    <span v-else class="cell-muted">—</span>
                  </td>
                  <td>
                    <a-tag v-if="snap.scanError" color="red" size="small">读取失败</a-tag>
                    <a-tag v-else-if="snap.exceeded" color="orangered" size="small">已降级</a-tag>
                    <a-tag v-else-if="(snap.usedPercent ?? 0) >= 80" color="orange" size="small">即将用尽</a-tag>
                    <a-tag v-else color="green" size="small">正常</a-tag>
                  </td>
                  <td>
                    <span class="client-vis" :class="{ on: snap.visible && snap.weeklyCredits }">
                      {{ snap.visible && snap.weeklyCredits ? '展示总额度 %' : '隐藏' }}
                    </span>
                  </td>
                  <td class="share-cell">
                    <div v-if="snap.byModel.length" class="model-share-pills">
                      <span v-for="m in snap.byModel.slice(0, 3)" :key="m.model" class="share-pill">
                        {{ m.model }} <b>{{ m.sharePercent }}%</b>
                      </span>
                    </div>
                    <span v-else class="cell-muted">本周暂无调用</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section v-if="ratesDraft" class="model-panel section-gap" aria-labelledby="rates-title">
          <div class="panel-heading clickable-heading" @click="ratesExpanded = !ratesExpanded">
            <div>
              <div class="eyebrow">对账与单价校准 · 已配置 {{ usageSummary.rateCount }} 个模型</div>
              <h2 id="rates-title">模型 Credits 折算表</h2>
            </div>
            <div class="heading-right">
              <span class="meta-pill">校准系数 ×{{ ratesDraft.calibrationFactor }}</span>
              <a-button size="small" type="text">{{ ratesExpanded ? '收起' : '展开调整' }}</a-button>
            </div>
          </div>

          <div v-if="ratesExpanded" class="panel-body rates-body">
            <div class="rates-toolbar">
              <p class="panel-desc" style="margin: 0">按每百万 Token 折算 Credits；若与百炼控制台实际账单有偏差，可直接微调全局校准系数。</p>
              <label class="calibration-input">
                <span class="field-label">全局校准系数</span>
                <a-input-number v-model="ratesDraft.calibrationFactor" :min="0.01" :step="0.05" :precision="2" size="small" style="width: 110px" />
              </label>
            </div>

            <div class="usage-table-wrap">
              <table class="usage-table rates-table">
                <thead>
                  <tr>
                    <th>模型 ID</th>
                    <th>输入 / M</th>
                    <th>缓存读 / M</th>
                    <th>缓存写 / M</th>
                    <th>输出 / M</th>
                    <th>输出含思考</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(rate, modelId) in ratesDraft.models" :key="modelId">
                    <td class="mono">{{ modelId }}</td>
                    <td><a-input-number v-model="rate.inputPerM" :min="0" :step="10" size="small" /></td>
                    <td><a-input-number v-model="rate.cacheReadPerM" :min="0" :step="5" size="small" /></td>
                    <td><a-input-number v-model="rate.cacheWritePerM" :min="0" :step="10" size="small" /></td>
                    <td><a-input-number v-model="rate.outputPerM" :min="0" :step="20" size="small" /></td>
                    <td><a-switch v-model="rate.reasoningIncludedInOutput" size="small" /></td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div class="rate-actions">
              <a-input v-model="newRateModel" placeholder="新增模型 ID（如 qwen4-max）" size="small" style="width: 240px" />
              <a-button size="small" :disabled="!newRateModel.trim()" @click="addRateRow">添加模型</a-button>
              <div class="spacer" />
              <a-button type="primary" :loading="ratesSaving" :disabled="!ratesRevision" @click="saveRates">保存折算表并重算</a-button>
            </div>
          </div>
        </section>
      </template>
    </template>

    <!-- TAB 3 (Production) OR Test Environment: Keys & Slot Routing -->
    <template v-else>
      <div class="provider-grid">
        <section v-for="provider in providers" :key="provider.id" class="model-panel credential-panel" :aria-labelledby="'credential-title-' + provider.id">
          <div class="panel-heading compact-heading">
            <div>
              <div class="eyebrow">模型供应商</div>
              <h2 :id="'credential-title-' + provider.id">{{ provider.label }}</h2>
            </div>
            <span class="status" :class="provider.credentialConfigured ? 'status-ready' : 'status-pending'">
              <span class="status-dot"></span>{{ provider.credentialConfigured ? '密钥已配置' : '未配置密钥' }}
            </span>
          </div>
          <form class="credential-form" @submit.prevent="saveKey(provider.id)">
            <label class="key-field">
              <span>API Key</span>
              <a-input-password v-model="apiKeys[provider.id]" autocomplete="new-password" placeholder="输入新密钥以保存或替换" :disabled="editingDisabled" :input-attrs="{'aria-label': provider.label + ' API Key'}" />
            </label>
            <a-button html-type="submit" type="primary" :loading="keyBusy && keyBusyProvider === provider.id" :disabled="!(apiKeys[provider.id] ?? '').trim() || editingDisabled">保存密钥{{ environment === 'production' ? '草稿' : '' }}</a-button>
          </form>
          <div class="credential-foot">
            <span>密钥保存后不会再次显示</span>
            <span>使用 {{ provider.label }} 的 Key 与额度</span>
          </div>
        </section>
      </div>

      <section class="model-panel section-gap" aria-labelledby="routes-title">
        <div class="panel-heading">
          <div>
            <div class="eyebrow">{{ environment === 'production' ? '正式环境 · 草稿' : '测试环境 · 3080' }}</div>
            <h2 id="routes-title">功能槽位模型分配</h2>
          </div>
          <span class="route-hint">{{ environment === 'test' ? '未分配时沿用测试环境原有配置' : '保存草稿后，点击下方按钮统一应用' }}</span>
        </div>
        <div v-if="!anyKeyConfigured" class="key-notice">请先配置 API Key，再分配模型。</div>
        <div class="route-list">
          <div v-for="slot in slots" :key="slot.id" class="route-row">
            <div class="route-info">
              <div class="route-title">{{ slot.title }} <span v-if="slot.note" class="route-note">{{ slot.note }}</span></div>
              <div class="route-current"><span class="route-indicator" :class="{ active: config.routes[slot.id] }"></span>{{ config.routes[slot.id] ? '草稿：' + routeText(config.routes[slot.id]!) : '草稿：沿用原有配置' }}</div>
              <div v-if="!config.routes[slot.id] && config.baseline?.[slot.id]?.unknownCount" class="route-observed">部分配置未知</div>
            </div>
            <div class="route-actions">
              <a-select v-model="drafts[slot.id]" :aria-label="slot.title + '模型'" placeholder="选择模型" :disabled="editingDisabled" allow-search>
                <a-option v-if="!config.routes[slot.id]" :value="INHERIT" disabled>{{ environment === 'test' ? '沿用测试原配置' : '原配置线索：' + observedModels(slot.id) }}</a-option>
                <a-optgroup v-for="provider in providers" :key="provider.id" :label="provider.label">
                  <a-option v-for="model in modelsFor(provider, slot)" :key="provider.id + '::' + model.id" :value="provider.id + '::' + model.id">{{ model.id }}{{ slot.id === 'videoToPrompt' && model.capabilities.includes('audio') ? ' · 支持音频' : '' }}</a-option>
                </a-optgroup>
              </a-select>
              <a-button type="primary" :loading="busy[slot.id]" :disabled="editingDisabled || !drafts[slot.id] || drafts[slot.id] === INHERIT || !canUse(drafts[slot.id]) || drafts[slot.id] === encodeRoute(config.routes[slot.id])" @click="saveRoute(slot.id, drafts[slot.id])">{{ environment === 'production' ? '保存草稿' : '应用' }}</a-button>
              <a-button v-if="config.routes[slot.id] || (drafts[slot.id] && drafts[slot.id] !== INHERIT)" type="text" :disabled="editingDisabled" @click="saveRoute(slot.id, null)">{{ environment === 'production' ? '恢复原配置' : '恢复原有配置' }}</a-button>
            </div>
            <a-alert v-if="slot.id === 'conversation' && drafts.conversation && drafts.conversation !== INHERIT && !selectedModel(drafts.conversation)?.capabilities.includes('image')" type="warning" class="route-warning">该模型未声明图片输入能力，依赖看图的工具可能无法工作。</a-alert>
          </div>
        </div>
        <div v-if="environment === 'production'" class="apply-controls">
          <a-button type="primary" :loading="publishBusy" :disabled="publishDisabled" @click="confirmPublishAll">应用到正式环境</a-button>
          <span class="apply-note">将已保存配置应用到所有现有及新租户，正在运行的租户需重启后生效。</span>
          <a-alert v-if="hasUnsavedChanges" type="warning" class="unsaved-notice">有未保存的模型选择或密钥，请先保存后应用。</a-alert>
        </div>
      </section>
    </template>
  </template>
</template>

<style scoped>
.models-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px 16px;
  margin-bottom: 18px;
}

.env-pill-group {
  display: inline-flex;
  padding: 3px;
  border: 1px solid var(--color-border-2);
  border-radius: 9px;
  background: var(--color-bg-2);
  gap: 2px;
}

.env-pill {
  border: 0;
  background: transparent;
  color: var(--color-text-2);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  padding: 6px 14px;
  border-radius: 7px;
  cursor: pointer;
  transition: background .15s, color .15s;
}

.env-pill.active {
  background: rgb(var(--primary-6));
  color: #fff;
}

.env-pill:disabled {
  opacity: .5;
  cursor: default;
}

.section-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border: 1px solid var(--color-border-2);
  border-radius: 9px;
  background: var(--color-bg-2);
}

.section-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 0;
  background: transparent;
  color: var(--color-text-2);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  padding: 6px 14px;
  border-radius: 7px;
  cursor: pointer;
  transition: background .15s, color .15s;
}

.section-tab:hover:not(.active) {
  background: var(--color-fill-1);
  color: var(--color-text-1);
}

.section-tab.active {
  background: rgb(var(--primary-1));
  color: rgb(var(--primary-6));
}

.tab-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: rgb(var(--orange-6));
}

.tab-badge {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 16px;
}

.tab-badge-warn {
  background: rgb(var(--orange-1));
  color: rgb(var(--orange-6));
}

.environment-note {
  color: var(--color-text-3);
  font-size: 12px;
}

.model-panel {
  background: var(--color-bg-2);
  border: 1px solid var(--color-border-2);
  border-radius: var(--app-radius);
  overflow: hidden;
}

.section-gap {
  margin-top: 16px;
}

.panel-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 18px 22px;
  border-bottom: 1px solid var(--color-border-1);
}

.compact-heading {
  padding: 16px 20px;
}

.clickable-heading {
  cursor: pointer;
  user-select: none;
}

.clickable-heading:hover {
  background: var(--color-fill-1);
}

.heading-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.eyebrow {
  color: var(--color-text-3);
  font-size: 12px;
  font-weight: 500;
  margin-bottom: 3px;
}

h2 {
  margin: 0;
  color: var(--color-text-1);
  font-size: 16px;
  line-height: 1.4;
  font-weight: 600;
}

.panel-body {
  padding: 18px 22px;
}

.panel-desc {
  margin: 0 0 12px;
  color: var(--color-text-3);
  font-size: 13px;
  line-height: 1.55;
}

.panel-loading {
  display: flex;
  justify-content: center;
  padding: 48px;
}

.wide-select {
  width: min(100%, 720px);
}

.default-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  border-radius: 999px;
  background: var(--color-fill-1);
  border: 1px solid var(--color-border-1);
  font-size: 12px;
  color: var(--color-text-3);
}

.default-pill strong {
  color: var(--color-text-1);
  font-weight: 600;
}

.order-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.compact-order-grid {
  margin-top: 8px;
}

.order-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px 4px 6px;
  border: 1px solid var(--color-border-2);
  border-radius: 8px;
  background: var(--color-fill-1);
  font-size: 13px;
}

.order-index {
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  background: rgb(var(--primary-1));
  color: rgb(var(--primary-6));
  font-size: 11px;
  font-weight: 600;
}

.order-name {
  color: var(--color-text-1);
  font-weight: 500;
}

.mini-tag {
  padding: 1px 6px;
  border-radius: 999px;
  background: rgb(var(--primary-1));
  color: rgb(var(--primary-6));
  font-size: 11px;
  font-weight: 500;
}

.order-actions {
  display: inline-flex;
  align-items: center;
  margin-left: 2px;
}

.policy-card {
  height: 100%;
}

.form-stack {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.field-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.field-label {
  color: var(--color-text-1);
  font-size: 13px;
  font-weight: 500;
}

.field-sub {
  color: var(--color-text-3);
  font-size: 12px;
}

.field-hint {
  color: var(--color-text-3);
  font-size: 12px;
  margin-top: 2px;
}

.field-row-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.field-row-3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.half-field {
  max-width: 360px;
}

.switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 14px;
  border: 1px solid var(--color-border-1);
  border-radius: 8px;
  background: var(--color-fill-1);
}

.effect-banner {
  padding: 10px 12px;
  border-radius: 8px;
  background: rgb(var(--primary-1));
  color: rgb(var(--primary-7));
  font-size: 12px;
  line-height: 1.55;
}

.count-chip {
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--color-fill-1);
  color: var(--color-text-2);
  font-size: 12px;
  font-weight: 500;
}

.tenant-toolbar-bar {
  margin-bottom: 14px;
}

.authorized-filter {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--color-text-2);
  font-size: 12px;
  white-space: nowrap;
}

.tenant-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.tenant-card {
  border: 1px solid var(--color-border-2);
  border-radius: 10px;
  background: var(--color-bg-2);
  transition: border-color .15s;
}

.tenant-card.expanded {
  border-color: rgb(var(--primary-4));
}

.tenant-row {
  display: grid;
  grid-template-columns: minmax(160px, 220px) minmax(0, 1fr) auto;
  align-items: center;
  gap: 16px;
  padding: 14px 16px;
}

.tenant-id {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.tenant-avatar {
  width: 32px;
  height: 32px;
  flex: none;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: rgb(var(--primary-1));
  color: rgb(var(--primary-6));
  font-size: 13px;
  font-weight: 600;
}

.tenant-name-copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.tenant-name-copy strong {
  color: var(--color-text-1);
  font-size: 14px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tenant-name-copy span {
  color: var(--color-text-3);
  font-size: 12px;
}

.tenant-summary {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.tenant-models-line {
  font-size: 13px;
  color: var(--color-text-2);
  overflow-wrap: anywhere;
}

.tenant-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.meta-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--color-fill-1);
  border: 1px solid var(--color-border-1);
  color: var(--color-text-2);
  font-size: 11px;
  line-height: 18px;
  white-space: nowrap;
}

.meta-pill-warn {
  background: rgb(var(--orange-1));
  border-color: transparent;
  color: rgb(var(--orange-6));
}

.meta-pill-danger {
  background: rgb(var(--danger-1, 255, 236, 232));
  border-color: transparent;
  color: rgb(var(--danger-6, 245, 63, 63));
}

.tenant-muted {
  color: var(--color-text-3);
  font-size: 13px;
}

.tenant-controls {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

.tenant-editor-box {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 16px 18px;
  border-top: 1px solid var(--color-border-1);
  background: var(--color-fill-1);
}

.editor-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.editor-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.editor-divider {
  border-top: 1px solid var(--color-border-2);
}

.panel-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  padding: 16px 22px;
  border-top: 1px solid var(--color-border-1);
  background: var(--color-fill-1);
}

.footer-alert {
  flex: 1 1 320px;
}

.footer-status {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--color-text-3);
  font-size: 12px;
}

.dirty-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: rgb(var(--orange-6));
}

.empty-block {
  padding: 28px 16px;
  text-align: center;
  color: var(--color-text-3);
  font-size: 13px;
}

/* KPI Cards */
.kpi-card {
  padding: 16px 18px;
  border: 1px solid var(--color-border-2);
  border-radius: var(--app-radius);
  background: var(--color-bg-2);
}

.kpi-label {
  color: var(--color-text-3);
  font-size: 12px;
  font-weight: 500;
}

.kpi-value {
  margin: 8px 0 4px;
  color: var(--color-text-1);
  font-size: 24px;
  line-height: 1.2;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}

.kpi-value small {
  font-size: 13px;
  font-weight: 500;
  color: var(--color-text-3);
}

.kpi-time {
  font-size: 20px;
}

.kpi-warn {
  color: rgb(var(--orange-6));
}

.kpi-hint {
  color: var(--color-text-3);
  font-size: 12px;
}

.kpi-action {
  padding: 0;
  height: auto;
  line-height: 1.4;
}

/* Usage & Rates Tables */
.usage-table-wrap {
  overflow-x: auto;
}

.usage-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  color: var(--color-text-1);
}

.usage-table th,
.usage-table td {
  padding: 11px 12px;
  border-bottom: 1px solid var(--color-border-1);
  text-align: left;
  vertical-align: middle;
  white-space: nowrap;
}

.usage-table td.share-cell {
  white-space: normal;
  min-width: 170px;
}

.usage-table th {
  background: var(--color-fill-1);
  color: var(--color-text-3);
  font-size: 12px;
  font-weight: 600;
}

.usage-table tbody tr:last-child td {
  border-bottom: 0;
}

.usage-table tbody tr:hover td {
  background: var(--color-fill-1);
}

.table-user {
  display: flex;
  flex-direction: column;
}

.table-user strong {
  font-weight: 500;
}

.table-user span {
  color: var(--color-text-3);
  font-size: 12px;
}

.num-cell {
  font-variant-numeric: tabular-nums;
}

.cell-muted {
  color: var(--color-text-3);
  font-size: 12px;
}

.progress-cell {
  display: flex;
  align-items: center;
  gap: 10px;
}

.bar-track {
  flex: 1;
  min-width: 90px;
  height: 7px;
  border-radius: 999px;
  background: var(--color-fill-2);
  overflow: hidden;
}

.bar-fill {
  height: 100%;
  border-radius: inherit;
  background: rgb(var(--primary-5));
  transition: width .2s ease;
}

.bar-warn {
  background: rgb(var(--orange-6));
}

.bar-danger {
  background: rgb(var(--danger-6, 245, 63, 63));
}

.pct-text {
  min-width: 44px;
  text-align: right;
  font-size: 12px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.client-vis {
  font-size: 12px;
  color: var(--color-text-3);
}

.client-vis.on {
  color: rgb(var(--primary-6));
  font-weight: 500;
}

.model-share-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.share-pill {
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--color-fill-1);
  border: 1px solid var(--color-border-1);
  font-size: 12px;
  color: var(--color-text-2);
}

.share-pill b {
  font-weight: 500;
  color: var(--color-text-1);
  font-variant-numeric: tabular-nums;
}

.rates-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.rates-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.calibration-input {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

.rates-table th,
.rates-table td {
  padding: 10px;
}

.rates-table :deep(.arco-input-number) {
  width: 86px;
}

.rate-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.spacer {
  flex: 1;
}

/* Provider Keys & Routing Tab */
.provider-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
  gap: 16px;
}

.credential-panel {
  display: flex;
  flex-direction: column;
}

.status {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 12px;
  white-space: nowrap;
}

.status-ready {
  color: rgb(var(--green-6));
  background: rgb(var(--green-1));
}

.status-pending {
  color: rgb(var(--orange-6));
  background: rgb(var(--orange-1));
}

.status-dot,
.route-indicator {
  width: 7px;
  height: 7px;
  flex: 0 0 7px;
  border-radius: 50%;
  background: currentColor;
}

.credential-form {
  display: flex;
  align-items: end;
  gap: 10px;
  padding: 16px 20px 0;
}

.key-field {
  display: grid;
  gap: 6px;
  flex: 1;
  min-width: 0;
  color: var(--color-text-2);
  font-size: 13px;
  font-weight: 500;
}

.credential-foot {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
  padding: 12px 20px 16px;
  color: var(--color-text-3);
  font-size: 12px;
}

.route-hint {
  font-size: 12px;
  color: var(--color-text-3);
}

.key-notice {
  margin: 16px 22px 0;
  padding: 10px 12px;
  border-radius: 6px;
  background: rgb(var(--orange-1));
  color: rgb(var(--orange-6));
  font-size: 13px;
}

.route-row {
  display: grid;
  grid-template-columns: minmax(220px, 1fr) minmax(360px, auto);
  align-items: center;
  gap: 12px 24px;
  padding: 16px 22px;
  border-bottom: 1px solid var(--color-border-1);
}

.route-row:last-child {
  border-bottom: 0;
}

.route-title {
  color: var(--color-text-1);
  font-weight: 600;
  font-size: 14px;
}

.route-note {
  color: var(--color-text-3);
  font-size: 12px;
  font-weight: 400;
  margin-left: 6px;
}

.route-current {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--color-text-3);
  font-size: 12px;
  margin-top: 6px;
  overflow-wrap: anywhere;
}

.route-observed {
  color: var(--color-text-3);
  font-size: 12px;
  margin-top: 4px;
}

.route-indicator {
  color: var(--color-text-4);
}

.route-indicator.active {
  color: rgb(var(--green-6));
}

.route-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.route-actions :deep(.arco-select) {
  width: 300px;
}

.route-warning {
  grid-column: 1 / -1;
}

.apply-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  padding: 16px 22px;
  border-top: 1px solid var(--color-border-1);
  background: var(--color-fill-1);
}

.apply-note {
  color: var(--color-text-3);
  font-size: 12px;
}

.unsaved-notice {
  flex-basis: 100%;
}

@media (max-width: 960px) {
  .field-row-2,
  .field-row-3 {
    grid-template-columns: 1fr;
  }
  .tenant-row {
    grid-template-columns: 1fr auto;
  }
  .tenant-summary {
    grid-column: 1 / -1;
    grid-row: 2;
  }
  .route-row {
    grid-template-columns: 1fr;
  }
  .route-actions {
    flex-wrap: wrap;
  }
}

@media (max-width: 560px) {
  .panel-heading,
  .panel-body,
  .panel-footer,
  .route-row,
  .apply-controls {
    padding-left: 16px;
    padding-right: 16px;
  }
  .route-actions :deep(.arco-select) {
    width: 100%;
    min-width: 0;
  }
  .credential-form {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
