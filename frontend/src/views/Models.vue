<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { Message, Modal } from '@arco-design/web-vue';
import PageHead from '../components/PageHead.vue';
import { api, ApiError } from '../api';

type Slot = 'conversation' | 'imageToPrompt' | 'videoToPrompt' | 'dewuJudge' | 'complianceVision' | 'productAngle';
interface Model { id: string; capabilities: string[] }
interface Provider { id: string; label: string; models: Model[]; credentialConfigured: boolean }
interface Route { provider: string; model: string }
interface Baseline {
  observations: { source: 'tenant-profile' | 'deployment-overlay'; model: string; provider: string | null; count: number }[];
  unknownCount: number;
}
interface ModelConfig {
  /** Default provider's catalog; kept so a gateway without `providers` still renders. */
  models: Model[];
  providers?: Provider[];
  routes: Record<Slot, Route | null>;
  credentialConfigured: boolean;
  baseline?: Record<Slot, Baseline>;
}
type SelectionProvider = 'qianwen' | 'qianwen-plan';
interface SelectionRoute { provider: SelectionProvider; model: string }
interface TenantModelSelection { models: SelectionRoute[] | null; defaultModel: SelectionRoute | null }
interface ModelSelectionResponse {
  version: 1;
  global: SelectionRoute[];
  tenants: Record<string, TenantModelSelection>;
  users: { name: string; displayName: string }[];
  publishedDefault: SelectionRoute | null;
}
interface ModelSelectionDraft { global: SelectionRoute[]; tenants: Record<string, TenantModelSelection> }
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

/** A route is one select value: `<provider>::<model>`. A bare id means Qianwen Plan. */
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
function cloneSelectionDraft(value: ModelSelectionResponse): ModelSelectionDraft {
  const tenants = Object.create(null) as Record<string, TenantModelSelection>;
  for (const [name, entry] of Object.entries(value.tenants)) tenants[name] = {
    models: entry.models === null ? null : entry.models.map(route => ({ ...route })),
    defaultModel: entry.defaultModel ? { ...entry.defaultModel } : null,
  };
  return { global: value.global.map(route => ({ ...route })), tenants };
}
function selectionPayload(value: ModelSelectionDraft): { version: 1; global: SelectionRoute[]; tenants: Record<string, TenantModelSelection> } {
  const tenants = Object.create(null) as Record<string, TenantModelSelection>;
  for (const [name, entry] of Object.entries(value.tenants)) tenants[name] = {
    models: entry.models === null ? null : entry.models.map(route => ({ ...route })),
    defaultModel: entry.defaultModel ? { ...entry.defaultModel } : null,
  };
  return { version: 1, global: value.global.map(route => ({ ...route })), tenants };
}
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
    if (next?.version !== 1 || !Array.isArray(next.global) || !next.tenants || !Array.isArray(next.users) || !('publishedDefault' in next)) throw new Error('模型权限配置格式不正确');
    selectionData.value = next;
    if (!preserveDraft) selectionRevision.value = nextRevision;
    if (!preserveDraft || !selectionDraft.value) {
      selectionDraft.value = cloneSelectionDraft(next);
      selectionOriginal.value = JSON.stringify(selectionPayload(selectionDraft.value));
    }
    if (!selectedTenant.value || !selectionDraft.value.tenants[selectedTenant.value]) selectedTenant.value = Object.keys(selectionDraft.value.tenants)[0] ?? '';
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
    // Refresh the model route revision too; the admin ETag is shared by model configuration writes.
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
    if (environment.value === 'production') await loadSelection();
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
  <PageHead title="模型管理">
    <a-button :loading="loading" :disabled="switchingDisabled" @click="load()">刷新</a-button>
  </PageHead>
  <div class="environment-switch" role="group" aria-label="模型配置环境">
    <a-button :type="environment === 'production' ? 'primary' : 'outline'" :disabled="switchingDisabled" @click="switchEnvironment('production')">正式环境</a-button>
    <a-button :type="environment === 'test' ? 'primary' : 'outline'" :disabled="switchingDisabled" @click="switchEnvironment('test')">测试环境 · 3080</a-button>
    <span class="environment-note">{{ environment === 'test' ? '独立测试配置，不影响正式环境' : '正式环境配置，保存草稿后统一应用' }}</span>
  </div>
  <a-alert v-if="error" type="error" :title="error" class="section-alert" />
  <template v-if="config">
    <section v-for="(provider, index) in providers" :key="provider.id" class="model-panel credential-panel" :class="{ 'credential-next': index > 0 }" :aria-labelledby="'credential-title-' + provider.id">
      <div class="panel-heading">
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
        密钥保存后不会再次显示
        <span>使用千问 Plan 的 Key 与额度</span>
      </div>
    </section>

    <section class="model-panel routes-panel" aria-labelledby="routes-title">
      <div class="panel-heading routes-heading">
        <div><div class="eyebrow">{{ environment === 'production' ? '正式环境 · 草稿' : '测试环境 · 3080' }}</div><h2 id="routes-title">模型分配</h2></div>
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
            <a-button v-if="config.routes[slot.id] || (drafts[slot.id] && drafts[slot.id] !== INHERIT)" type="text" :disabled="editingDisabled" @click="saveRoute(slot.id, null)">{{ environment === 'production' ? '草稿恢复原配置' : '恢复原有配置' }}</a-button>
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

    <section v-if="environment === 'production'" class="model-panel selection-panel" aria-labelledby="selection-title">
      <div class="panel-heading selection-heading">
        <div>
          <div class="eyebrow">正式环境 · 立即生效</div>
          <h2 id="selection-title">对话模型权限</h2>
        </div>
        <span class="selection-hint">保存后立即应用，无需发布或重启</span>
      </div>
      <a-alert v-if="selectionError" type="error" :title="selectionError" class="selection-alert" />
      <a-spin v-if="selectionLoading && !selectionDraft" class="selection-loading" />
      <template v-else-if="selectionData && selectionDraft">
        <div class="selection-global">
          <div class="selection-section-head">
            <div>
              <div class="selection-section-title">全局可用列表</div>
              <div class="selection-section-note">列表顺序就是模型回退顺序；未指定默认时优先使用已发布的全局对话模型（若在列表内），否则使用首个模型。</div>
            </div>
          </div>
          <a-select
            :model-value="selectionDraft.global.map(routeKey)"
            multiple
            allow-search
            allow-clear
            :disabled="selectionEditingDisabled"
            placeholder="搜索并选择已配置的对话模型"
            aria-label="全局对话模型权限列表"
            @change="changeGlobalModels"
          >
            <a-option v-for="route in routeOptionsFor(selectionDraft.global)" :key="routeKey(route)" :value="routeKey(route)" :disabled="!routeIsConfigured(route)">{{ selectionRouteText(route) }}{{ routeIsConfigured(route) ? '' : ' · 尚未配置' }}</a-option>
          </a-select>
          <div v-if="selectionDraft.global.length" class="selection-order-list" aria-label="全局模型顺序">
            <div v-for="(route, index) in selectionDraft.global" :key="routeKey(route)" class="selection-order-row">
              <span class="selection-order-index">{{ index + 1 }}</span>
              <span class="selection-order-name">{{ selectionRouteText(route) }}</span>
              <div class="selection-order-actions">
                <a-button size="mini" type="text" :disabled="selectionEditingDisabled || index === 0" :aria-label="`将 ${selectionRouteText(route)} 上移`" @click="selectionDraft.global = reorderRoute(selectionDraft.global, index, -1)">上移</a-button>
                <a-button size="mini" type="text" :disabled="selectionEditingDisabled || index === selectionDraft.global.length - 1" :aria-label="`将 ${selectionRouteText(route)} 下移`" @click="selectionDraft.global = reorderRoute(selectionDraft.global, index, 1)">下移</a-button>
              </div>
            </div>
          </div>
          <div class="selection-result">
            <span class="selection-result-label">最终默认模型</span>
            <strong>{{ globalEffectiveDefault ? selectionRouteText(globalEffectiveDefault) : '无可用模型' }}</strong>
            <span v-if="selectionData.publishedDefault" class="selection-result-note">已发布全局对话：{{ selectionRouteText(selectionData.publishedDefault) }}</span>
          </div>
        </div>

        <div class="selection-tenants">
          <div class="selection-section-head tenant-toolbar">
            <div>
              <div class="selection-section-title">租户权限</div>
              <div class="selection-section-note">未开通自选的租户继续使用原有全局对话配置；开通后可继承全局列表，或单独设置可用模型和回退顺序。</div>
            </div>
            <div class="tenant-filters">
              <a-input-search v-model="tenantQuery" allow-clear placeholder="搜索租户名称" aria-label="搜索租户" />
              <label class="authorized-filter"><span>只看已授权</span><a-switch v-model="showAuthorizedOnly" size="small" aria-label="只看已授权租户" /></label>
            </div>
          </div>
          <div v-if="!filteredSelectionUsers.length" class="selection-empty">没有匹配的租户。</div>
          <div v-for="user in filteredSelectionUsers" :key="user.name" class="selection-user">
            <div class="selection-user-row">
              <div class="selection-user-name">
                <strong>{{ user.displayName || user.name }}</strong>
                <span>{{ user.name }}</span>
              </div>
              <div v-if="selectionDraft.tenants[user.name]" class="selection-user-result">
                <span v-if="effectiveTenantModels(user.name).length" class="selection-user-models">{{ effectiveTenantModels(user.name).map(selectionRouteText).join('、') }}</span>
                <span v-else class="selection-user-empty">无可用模型</span>
                <span class="selection-user-default">默认：{{ effectiveTenantDefault(user.name) ? selectionRouteText(effectiveTenantDefault(user.name)!) : '无' }}</span>
                <a-button size="small" type="text" @click="selectedTenant = selectedTenant === user.name ? '' : user.name">{{ selectedTenant === user.name ? '收起配置' : '配置' }}</a-button>
              </div>
              <div v-else class="selection-user-denied">未开通自选</div>
              <label class="tenant-toggle"><span>{{ selectionDraft.tenants[user.name] ? '自选已开通' : '未开通自选' }}</span><a-switch :model-value="!!selectionDraft.tenants[user.name]" :disabled="selectionEditingDisabled" :aria-label="user.name + ' 对话模型权限'" @change="enabled => toggleTenant(user.name, Boolean(enabled))" /></label>
            </div>
            <div v-if="selectedTenant === user.name && selectionDraft.tenants[user.name]" class="tenant-editor">
              <div class="tenant-mode">
                <span class="tenant-field-label">模型列表</span>
                <a-radio-group :model-value="selectionDraft.tenants[user.name]!.models === null ? 'inherit' : 'custom'" type="button" size="small" :disabled="selectionEditingDisabled" :aria-label="user.displayName + ' 模型列表来源'" @change="value => changeTenantMode(user.name, value)">
                  <a-radio value="inherit">继承全局</a-radio>
                  <a-radio value="custom">单独配置</a-radio>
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
                  <a-option v-for="route in routeOptionsFor(selectionDraft.tenants[user.name]!.models!)" :key="routeKey(route)" :value="routeKey(route)" :disabled="!routeIsConfigured(route)">{{ selectionRouteText(route) }}{{ routeIsConfigured(route) ? '' : ' · 尚未配置' }}</a-option>
                </a-select>
                <div v-if="selectionDraft.tenants[user.name]!.models!.length" class="selection-order-list tenant-order-list" :aria-label="user.displayName + ' 模型回退顺序'">
                  <div v-for="(route, index) in selectionDraft.tenants[user.name]!.models!" :key="routeKey(route)" class="selection-order-row">
                    <span class="selection-order-index">{{ index + 1 }}</span>
                    <span class="selection-order-name">{{ selectionRouteText(route) }}</span>
                    <div class="selection-order-actions">
                      <a-button size="mini" type="text" :disabled="selectionEditingDisabled || index === 0" :aria-label="`将 ${selectionRouteText(route)} 上移`" @click="selectionDraft.tenants[user.name]!.models = reorderRoute(selectionDraft.tenants[user.name]!.models!, index, -1)">上移</a-button>
                      <a-button size="mini" type="text" :disabled="selectionEditingDisabled || index === selectionDraft.tenants[user.name]!.models!.length - 1" :aria-label="`将 ${selectionRouteText(route)} 下移`" @click="selectionDraft.tenants[user.name]!.models = reorderRoute(selectionDraft.tenants[user.name]!.models!, index, 1)">下移</a-button>
                    </div>
                  </div>
                </div>
              </template>
              <label class="tenant-default-field">
                <span class="tenant-field-label">默认模型</span>
                <a-select :model-value="selectionDraft.tenants[user.name]!.defaultModel ? routeKey(selectionDraft.tenants[user.name]!.defaultModel!) : INHERIT" :disabled="selectionEditingDisabled" :aria-label="user.displayName + ' 默认对话模型'" @change="value => changeTenantDefault(user.name, value)">
                  <a-option :value="INHERIT">自动选择：{{ automaticDefault(effectiveTenantModels(user.name))?.model ?? '无可用模型' }}</a-option>
                  <a-option v-for="route in effectiveTenantModels(user.name)" :key="routeKey(route)" :value="routeKey(route)">{{ selectionRouteText(route) }}</a-option>
                </a-select>
              </label>
              <div class="selection-result tenant-effective-result">
                <span class="selection-result-label">最终效果</span>
                <strong>{{ effectiveTenantModels(user.name).length ? effectiveTenantModels(user.name).map(selectionRouteText).join('、') : '无可用模型' }}</strong>
                <span class="selection-result-note">默认：{{ effectiveTenantDefault(user.name) ? selectionRouteText(effectiveTenantDefault(user.name)!) : '无' }}</span>
              </div>
            </div>
          </div>
        </div>
        <div class="selection-footer">
          <a-alert v-if="selectionValidation" type="warning" :title="selectionValidation" class="selection-validation" />
          <span v-else class="selection-save-note">保存后该权限立即生效，不需要应用发布配置。</span>
          <a-button type="primary" :loading="selectionSaving" :disabled="selectionSaveDisabled" @click="saveSelection">保存并立即生效</a-button>
        </div>
      </template>
      <div v-else-if="!selectionLoading && !selectionError" class="selection-empty selection-unavailable">无法读取对话模型权限配置。</div>
    </section>
  </template>
</template>

<style scoped>
.environment-switch { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 18px; }
.environment-note { color: var(--color-text-3); font-size: 12px; margin-left: 8px; }
.model-panel { background: var(--color-bg-2); border: 1px solid var(--color-border-2); border-radius: var(--app-radius); }
.apply-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; padding: 16px 20px; border-top: 1px solid var(--color-border-1); }
.apply-note { color: var(--color-text-3); font-size: 12px; }
.unsaved-notice { flex-basis: 100%; }
.credential-panel { padding: 18px 20px; }
.credential-next { margin-top: 16px; }
.panel-heading { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.eyebrow { color: var(--color-text-3); font-size: 12px; font-weight: 500; margin-bottom: 5px; }
h2 { margin: 0; color: var(--color-text-1); font-size: 17px; line-height: 1.4; font-weight: 600; }
.status { display: inline-flex; align-items: center; gap: 7px; padding: 5px 10px; border-radius: 6px; font-size: 12px; white-space: nowrap; }
.status-ready { color: rgb(var(--green-6)); background: rgb(var(--green-1)); }
.status-pending { color: rgb(var(--orange-6)); background: rgb(var(--orange-1)); }
.status-dot, .route-indicator { width: 7px; height: 7px; flex: 0 0 7px; border-radius: 50%; background: currentColor; }
.credential-form { display: flex; align-items: end; gap: 12px; margin-top: 22px; }
.key-field { display: grid; gap: 8px; width: min(100%, 440px); color: var(--color-text-2); font-size: 13px; font-weight: 500; }
.credential-foot { display: flex; gap: 18px; flex-wrap: wrap; margin-top: 12px; color: var(--color-text-3); font-size: 12px; }
.credential-foot a { color: rgb(var(--primary-6)); text-decoration: none; }
.routes-panel { margin-top: 20px; overflow: hidden; }
.routes-heading { padding: 16px 20px; }
.route-hint { font-size: 12px; color: var(--color-text-3); }
.key-notice { margin: 0 20px 16px; padding: 10px 12px; border-radius: 6px; background: rgb(var(--orange-1)); color: rgb(var(--orange-6)); font-size: 13px; }
.route-row { display: grid; grid-template-columns: minmax(220px, 1fr) minmax(360px, auto); align-items: center; gap: 12px 24px; padding: 16px 20px; border-top: 1px solid var(--color-border-1); }
.route-title { color: var(--color-text-1); font-weight: 600; font-size: 14px; }
.route-note { color: var(--color-text-3); font-size: 12px; font-weight: 400; margin-left: 6px; }
.route-current { display: flex; align-items: center; gap: 7px; color: var(--color-text-3); font-size: 12px; margin-top: 7px; overflow-wrap: anywhere; }
.route-observed { color: var(--color-text-3); font-size: 12px; margin-top: 6px; overflow-wrap: anywhere; }
.route-indicator { color: var(--color-text-4); }
.route-indicator.active { color: rgb(var(--green-6)); }
.route-actions { display: flex; align-items: center; gap: 8px; }
.route-actions :deep(.arco-select) { width: 300px; }
.route-warning { grid-column: 1 / -1; }
.selection-panel { margin-top: 20px; overflow: hidden; }
.selection-heading { padding: 23px 28px; }
.selection-hint, .selection-section-note { color: #8693a5; font-size: 12px; }
.selection-alert { margin: 0 28px 16px; }
.selection-loading { display: flex; justify-content: center; padding: 36px; }
.selection-global, .selection-tenants { padding: 22px 28px; border-top: 1px solid #f0f2f5; }
.selection-section-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 18px; margin-bottom: 14px; }
.selection-section-title { color: #273444; font-size: 14px; font-weight: 500; }
.selection-section-note { margin-top: 5px; line-height: 1.5; }
.selection-global > :deep(.arco-select) { width: min(100%, 680px); }
.selection-order-list { display: grid; gap: 6px; width: min(100%, 680px); margin-top: 10px; }
.selection-order-row { display: flex; align-items: center; gap: 10px; min-height: 34px; padding: 4px 8px; border: 1px solid #e9edf3; border-radius: 6px; background: #fbfcfe; }
.selection-order-index { width: 22px; height: 22px; display: inline-flex; align-items: center; justify-content: center; flex: 0 0 22px; border-radius: 50%; color: #5477aa; background: #edf3fb; font-size: 12px; }
.selection-order-name { min-width: 0; flex: 1; color: #344054; font-size: 13px; overflow-wrap: anywhere; }
.selection-order-actions { display: inline-flex; align-items: center; gap: 2px; }
.selection-result { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px 12px; margin-top: 14px; font-size: 13px; }
.selection-result-label, .selection-result-note { color: #8693a5; font-size: 12px; }
.selection-result strong { color: #344054; font-weight: 500; overflow-wrap: anywhere; }
.tenant-toolbar { align-items: flex-end; }
.tenant-filters { display: flex; align-items: center; gap: 16px; }
.tenant-filters :deep(.arco-input-wrapper) { width: min(240px, 40vw); }
.authorized-filter, .tenant-toggle { display: inline-flex; align-items: center; gap: 8px; color: #667085; font-size: 12px; white-space: nowrap; }
.selection-user { border-top: 1px solid #f0f2f5; }
.selection-user-row { display: grid; grid-template-columns: minmax(150px, 1fr) minmax(180px, 2fr) auto; align-items: center; gap: 14px; min-height: 64px; padding: 10px 0; }
.selection-user-name { display: grid; gap: 3px; min-width: 0; }
.selection-user-name strong { color: #344054; font-size: 13px; font-weight: 500; overflow-wrap: anywhere; }
.selection-user-name span, .selection-user-denied, .selection-user-default { color: #98a2b3; font-size: 12px; overflow-wrap: anywhere; }
.selection-user-result { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 12px; min-width: 0; }
.selection-user-models { min-width: 0; max-width: 100%; color: #667085; font-size: 12px; overflow-wrap: anywhere; }
.selection-user-empty { color: #b54708; font-size: 12px; }
.selection-user-default { white-space: nowrap; }
.tenant-toggle { justify-content: flex-end; }
.tenant-editor { display: grid; grid-template-columns: minmax(150px, 1fr) minmax(260px, 2fr); align-items: center; gap: 14px 20px; padding: 16px; margin: 0 0 14px; border: 1px solid #e9edf3; border-radius: 8px; background: #fbfcfe; }
.tenant-mode { display: grid; gap: 8px; }
.tenant-field-label { color: #475467; font-size: 12px; font-weight: 500; }
.tenant-editor > :deep(.arco-select), .tenant-default-field :deep(.arco-select) { width: 100%; }
.tenant-order-list { grid-column: 2; width: 100%; margin-top: -4px; }
.tenant-default-field { display: grid; gap: 8px; }
.tenant-effective-result { grid-column: 2; margin: 0; }
.selection-footer { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; padding: 18px 28px; border-top: 1px solid #f0f2f5; }
.selection-save-note { color: #8693a5; font-size: 12px; }
.selection-validation { flex: 1 1 320px; }
.selection-empty { padding: 18px 0; color: #98a2b3; font-size: 13px; }
.selection-unavailable { padding: 20px 28px; }
@media (max-width: 850px) { .route-row { grid-template-columns: 1fr; } .route-actions { flex-wrap: wrap; } }
@media (max-width: 850px) { .selection-user-row { grid-template-columns: 1fr auto; } .selection-user-result { grid-column: 1 / -1; grid-row: 2; padding-bottom: 4px; } .tenant-editor { grid-template-columns: 1fr; } .tenant-order-list, .tenant-effective-result { grid-column: 1; } }
@media (max-width: 520px) { .credential-panel, .routes-heading, .selection-heading { padding: 20px; } .route-row { padding: 18px 20px; } .routes-heading, .selection-heading { align-items: flex-start; flex-direction: column; gap: 8px; } .credential-form { align-items: stretch; flex-direction: column; } .credential-form button { align-self: flex-start; } .route-actions :deep(.arco-select) { width: 100%; min-width: 0; } .apply-controls { align-items: stretch; padding: 18px 20px; flex-direction: column; } .selection-global, .selection-tenants, .selection-footer { padding-right: 20px; padding-left: 20px; } .selection-alert { margin-right: 20px; margin-left: 20px; } .tenant-toolbar, .tenant-filters { align-items: stretch; flex-direction: column; } .tenant-filters :deep(.arco-input-wrapper) { width: 100%; } .selection-user-row { gap: 8px; } .selection-user-result { align-items: flex-start; flex-direction: column; } .selection-order-actions { flex-direction: column; } }
</style>
