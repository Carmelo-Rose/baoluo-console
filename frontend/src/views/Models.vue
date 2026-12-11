<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { Message, Modal } from '@arco-design/web-vue';
import PageHead from '../components/PageHead.vue';
import { api } from '../api';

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
const switchingDisabled = computed(() => loading.value || keyBusy.value || publishBusy.value || Object.values(busy).some(Boolean));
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
const modelsFor = (provider: Provider, slot: { id: Slot; capability: string }) =>
  provider.models.filter(m => m.capabilities.includes(slot.capability) && (slot.id !== 'conversation' || m.capabilities.includes('tools')));

const hasUnsavedChanges = computed(() => {
  const saved = config.value;
  return Object.values(apiKeys).some(value => !!value.trim()) || (saved !== null && slots.some(slot => drafts[slot.id] !== encodeRoute(saved.routes[slot.id])));
});
const publishDisabled = computed(() => editingDisabled.value || hasUnsavedChanges.value);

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
@media (max-width: 850px) { .route-row { grid-template-columns: 1fr; } .route-actions { flex-wrap: wrap; } }
@media (max-width: 520px) { .credential-panel, .routes-heading { padding: 20px; } .route-row { padding: 18px 20px; } .routes-heading { align-items: flex-start; flex-direction: column; gap: 8px; } .credential-form { align-items: stretch; flex-direction: column; } .credential-form button { align-self: flex-start; } .route-actions :deep(.arco-select) { width: 100%; min-width: 0; } .apply-controls { align-items: stretch; padding: 18px 20px; flex-direction: column; } }
</style>
