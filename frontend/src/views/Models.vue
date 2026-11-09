<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { Message, Modal } from '@arco-design/web-vue';
import PageHead from '../components/PageHead.vue';
import { api } from '../api';

type Slot = 'conversation' | 'imageToPrompt' | 'videoToPrompt' | 'dewuJudge' | 'complianceVision' | 'productAngle';
interface Model { id: string; capabilities: string[] }
interface Route { provider: 'qianwen'; model: string }
interface Baseline {
  observations: { source: 'tenant-profile' | 'deployment-overlay'; model: string; provider: string | null; count: number }[];
  unknownCount: number;
}
interface ModelConfig {
  endpoint?: string;
  models: Model[];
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
const switchingDisabled = computed(() => loading.value || keyBusy.value || endpointBusy.value || catalogBusy.value || discoverBusy.value || publishBusy.value || Object.values(busy).some(Boolean));
const editingDisabled = computed(() => switchingDisabled.value || (environment.value === 'production' && !modelRevision.value));
const config = ref<ModelConfig | null>(null);
const error = ref('');
const loading = ref(false);
const keyBusy = ref(false);
const endpointBusy = ref(false);
const catalogBusy = ref(false);
const discoverBusy = ref(false);
const publishBusy = ref(false);
const apiKey = ref('');
const endpointDraft = ref('');
const catalogDraft = ref('');
const drafts = reactive<Record<Slot, string>>({ conversation: '', imageToPrompt: '', videoToPrompt: '', dewuJudge: '', complianceVision: '', productAngle: '' });
const busy = reactive<Record<Slot, boolean>>({ conversation: false, imageToPrompt: false, videoToPrompt: false, dewuJudge: false, complianceVision: false, productAngle: false });

function savedCatalog(saved: ModelConfig): string { return saved.models.map(model => model.id).join('\n'); }
const hasUnsavedChanges = computed(() => {
  const saved = config.value;
  return !!apiKey.value.trim() || (saved !== null && (endpointDraft.value.trim() !== (saved.endpoint ?? '') || catalogDraft.value.trim() !== savedCatalog(saved) || slots.some(slot => drafts[slot.id] !== (saved.routes[slot.id]?.model ?? INHERIT))));
});
const publishDisabled = computed(() => editingDisabled.value || hasUnsavedChanges.value);

function observedModels(slot: Slot): string {
  const observations = config.value?.baseline?.[slot]?.observations ?? [];
  const models = [...new Set(observations.map(item => item.model))];
  return models.length ? models.join('、') : '未发现模型配置';
}

async function testRequest<T>(path = '', body?: unknown, method = 'PUT'): Promise<T> {
  const headers = new Headers();
  if (body !== undefined) {
    if (!testRevision) throw new Error('请先刷新测试环境配置');
    headers.set('content-type', 'application/json');
    headers.set('if-match', testRevision);
  }
  const response = await fetch('/api/test-models' + path, { method: body === undefined ? 'GET' : method, headers, credentials: 'same-origin', ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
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
  apiKey.value = '';
  testRevision = '';
  modelRevision.value = '';
  await load();
}

async function load(savedSlot?: Slot) {
  const saved = config.value;
  const keepEndpoint = saved !== null && endpointDraft.value.trim() !== (saved.endpoint ?? '');
  const keepCatalog = saved !== null && catalogDraft.value.trim() !== savedCatalog(saved);
  const edited = new Map(slots.filter(slot => saved !== null && slot.id !== savedSlot && drafts[slot.id] !== (saved.routes[slot.id]?.model ?? INHERIT)).map(slot => [slot.id, drafts[slot.id]]));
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
    if (!keepEndpoint) endpointDraft.value = next.endpoint ?? '';
    if (!keepCatalog) catalogDraft.value = next.models.map(model => model.id).join('\n');
    for (const slot of slots) drafts[slot.id] = edited.get(slot.id) ?? next.routes[slot.id]?.model ?? INHERIT;
  } catch (e) { error.value = (e as Error).message; }
  finally { loading.value = false; }
}

async function productionWrite<T>(method: string, path: string, body: unknown): Promise<T> {
  const revision = modelRevision.value;
  if (!revision) throw new Error('请先刷新并核对模型配置');
  modelRevision.value = '';
  try {
    return await api<T>(path, { method, headers: { 'content-type': 'application/json', 'if-match': revision }, body: JSON.stringify(body) });
  } catch (e) {
    error.value = '请刷新后重新核对模型配置';
    throw e;
  }
}

async function saveEndpoint() {
  if (editingDisabled.value) return;
  const endpoint = endpointDraft.value.trim();
  if (!endpoint) { Message.error('请输入接口地址'); return; }
  endpointBusy.value = true;
  try {
    if (environment.value === 'test') await testRequest('/endpoint', { endpoint });
    else await productionWrite('PUT', '/api/baoluo/models/endpoint', { endpoint });
    Message.success(environment.value === 'production' ? '地址草稿已保存' : '地址已保存');
    endpointDraft.value = endpoint;
    await load();
  } catch (e) { Message.error((e as Error).message); }
  finally { endpointBusy.value = false; }
}

function catalogIds(): string[] {
  return catalogDraft.value.split('\n').map(line => line.trim()).filter(Boolean);
}

async function saveCatalog() {
  if (editingDisabled.value) return;
  const models = catalogIds();
  if (!models.length) { Message.error('请填写模型 ID'); return; }
  catalogBusy.value = true;
  try {
    if (environment.value === 'test') await testRequest('/catalog', { models });
    else await productionWrite('PUT', '/api/baoluo/models/catalog', { models });
    Message.success(environment.value === 'production' ? '模型列表草稿已保存' : '模型列表已保存');
    catalogDraft.value = models.join('\n');
    await load();
  } catch (e) { Message.error((e as Error).message); }
  finally { catalogBusy.value = false; }
}

async function discoverCatalog() {
  if (editingDisabled.value || !config.value?.credentialConfigured) return;
  discoverBusy.value = true;
  try {
    const found = environment.value === 'test'
      ? await testRequest<{ models: string[] }>('/discover', {}, 'POST')
      : await productionWrite<{ models: string[] }>('POST', '/api/baoluo/models/discover', {});
    catalogDraft.value = found.models.join('\n');
    await load();
    Message.success('已拉取模型列表，保存后才会写入');
  } catch (e) { Message.error((e as Error).message); }
  finally { discoverBusy.value = false; }
}

async function saveKey() {
  if (editingDisabled.value) return;
  const key = apiKey.value.trim();
  if (!key) { Message.error('请输入千问 AI 平台通用 API Key'); return; }
  keyBusy.value = true;
  try {
    if (environment.value === 'test') await testRequest('/credential', { apiKey: key });
    else await productionWrite('PUT', '/api/baoluo/models/credential', { apiKey: key });
    Message.success(environment.value === 'production' ? '密钥草稿已保存' : '密钥已保存');
    await load();
  } catch (e) { Message.error((e as Error).message); }
  finally { apiKey.value = ''; keyBusy.value = false; }
}

async function saveRoute(slot: Slot, model: string | null) {
  if (editingDisabled.value) return;
  busy[slot] = true;
  try {
    if (environment.value === 'test') await testRequest('/route', { slot, model });
    else await productionWrite('PUT', '/api/baoluo/models/route', { slot, model });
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
    <section class="model-panel credential-panel" aria-labelledby="credential-title">
      <div class="panel-heading">
        <div>
          <div class="eyebrow">模型供应商</div>
          <h2 id="credential-title">千问 AI 平台</h2>
        </div>
        <span class="status" :class="config.credentialConfigured ? 'status-ready' : 'status-pending'">
          <span class="status-dot"></span>{{ config.credentialConfigured ? '密钥已配置' : '未配置密钥' }}
        </span>
      </div>
      <form class="credential-form" @submit.prevent="saveEndpoint">
        <label class="key-field">
          <span>接口地址</span>
          <a-input v-model="endpointDraft" placeholder="https://…" :disabled="editingDisabled" :input-attrs="{'aria-label':'千问接口地址'}" />
        </label>
        <a-button html-type="submit" type="primary" :loading="endpointBusy" :disabled="editingDisabled || !endpointDraft.trim() || endpointDraft.trim() === (config.endpoint ?? '')">保存地址{{ environment === 'production' ? '草稿' : '' }}</a-button>
      </form>
      <form class="credential-form" @submit.prevent="saveCatalog">
        <label class="key-field catalog-field">
          <span>模型列表</span>
          <textarea v-model="catalogDraft" aria-label="模型列表" class="catalog-input" :disabled="editingDisabled" spellcheck="false" />
        </label>
        <a-button html-type="submit" type="primary" :loading="catalogBusy" :disabled="editingDisabled || !catalogDraft.trim() || catalogDraft.trim() === config.models.map(model => model.id).join('\n')">保存模型列表{{ environment === 'production' ? '草稿' : '' }}</a-button>
        <a-button html-type="button" :loading="discoverBusy" :disabled="editingDisabled || !config.credentialConfigured" @click="discoverCatalog">拉取模型列表</a-button>
      </form>
      <form class="credential-form" @submit.prevent="saveKey">
        <label class="key-field">
          <span>API Key</span>
          <a-input-password v-model="apiKey" autocomplete="new-password" placeholder="输入新密钥以保存或替换" :disabled="editingDisabled" :input-attrs="{'aria-label':'千问平台 API Key'}" />
        </label>
        <a-button html-type="submit" type="primary" :loading="keyBusy" :disabled="!apiKey.trim() || editingDisabled">保存密钥{{ environment === 'production' ? '草稿' : '' }}</a-button>
      </form>
      <div class="credential-foot">密钥保存后不会再次显示 <a href="https://platform.qianwenai.com/docs/resources/free-quota" target="_blank" rel="noopener noreferrer">查看额度规则 ↗</a></div>
    </section>

    <section class="model-panel routes-panel" aria-labelledby="routes-title">
      <div class="panel-heading routes-heading">
        <div><div class="eyebrow">{{ environment === 'production' ? '正式环境 · 草稿' : '测试环境 · 3080' }}</div><h2 id="routes-title">模型分配</h2></div>
        <span class="route-hint">{{ environment === 'test' ? '未分配时沿用测试环境原有配置' : '保存草稿后，点击下方按钮统一应用' }}</span>
      </div>
      <div v-if="!config.credentialConfigured" class="key-notice">请先配置 API Key，再分配模型。</div>
      <div class="route-list">
        <div v-for="slot in slots" :key="slot.id" class="route-row">
          <div class="route-info">
            <div class="route-title">{{ slot.title }} <span v-if="slot.note" class="route-note">{{ slot.note }}</span></div>
            <div class="route-current"><span class="route-indicator" :class="{ active: config.routes[slot.id] }"></span>{{ config.routes[slot.id] ? '草稿：' + config.routes[slot.id]?.model : '草稿：沿用原有配置' }}</div>
            <div v-if="!config.routes[slot.id] && config.baseline?.[slot.id]?.unknownCount" class="route-observed">部分配置未知</div>
          </div>
          <div class="route-actions">
            <a-select v-model="drafts[slot.id]" :aria-label="slot.title + '模型'" placeholder="选择模型" :disabled="editingDisabled" allow-search>
              <a-option v-if="!config.routes[slot.id]" :value="INHERIT" disabled>{{ environment === 'test' ? '沿用测试原配置' : '原配置线索：' + observedModels(slot.id) }}</a-option>
              <a-option v-for="model in config.models" :key="model.id" :value="model.id">{{ model.id }}{{ slot.id === 'videoToPrompt' && model.capabilities.includes('audio') ? ' · 支持音频' : '' }}</a-option>
            </a-select>
            <a-button type="primary" :loading="busy[slot.id]" :disabled="editingDisabled || !drafts[slot.id] || drafts[slot.id] === INHERIT || !config.credentialConfigured || drafts[slot.id] === config.routes[slot.id]?.model" @click="saveRoute(slot.id, drafts[slot.id])">{{ environment === 'production' ? '保存草稿' : '应用' }}</a-button>
            <a-button v-if="config.routes[slot.id] || (drafts[slot.id] && drafts[slot.id] !== INHERIT)" type="text" :disabled="editingDisabled" @click="saveRoute(slot.id, null)">{{ environment === 'production' ? '草稿恢复原配置' : '恢复原有配置' }}</a-button>
          </div>
          <a-alert v-if="slot.id === 'conversation' && drafts.conversation && drafts.conversation !== INHERIT && !config.models.find(m => m.id === drafts.conversation)?.capabilities.includes('image')" type="warning" class="route-warning">该模型未声明图片输入能力，依赖看图的工具可能无法工作。</a-alert>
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
.environment-note { color: #8693a5; font-size: 12px; margin-left: 8px; }
.model-panel { background: #fff; border: 1px solid #e9edf3; border-radius: 12px; box-shadow: 0 2px 12px rgba(29, 41, 57, .035); }
.apply-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; padding: 20px 28px; border-top: 1px solid #f0f2f5; }
.apply-note { color: #8693a5; font-size: 12px; }
.unsaved-notice { flex-basis: 100%; }
.credential-panel { padding: 24px 28px; }
.panel-heading { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.eyebrow { color: #8693a5; font-size: 12px; font-weight: 500; margin-bottom: 5px; }
h2 { margin: 0; color: #1d2939; font-size: 17px; line-height: 1.4; font-weight: 600; }
.status { display: inline-flex; align-items: center; gap: 7px; padding: 5px 10px; border-radius: 6px; font-size: 12px; white-space: nowrap; }
.status-ready { color: #15865d; background: #eaf8f1; }
.status-pending { color: #ad6a13; background: #fff6e7; }
.status-dot, .route-indicator { width: 7px; height: 7px; flex: 0 0 7px; border-radius: 50%; background: currentColor; }
.credential-form { display: flex; align-items: end; flex-wrap: wrap; gap: 12px; margin-top: 22px; }
.catalog-field { width: min(100%, 440px); }
.catalog-input { width: 100%; min-height: 96px; box-sizing: border-box; padding: 8px 10px; border: 1px solid #e5e6eb; border-radius: 4px; color: #1d2939; font: inherit; resize: vertical; }
.key-field { display: grid; gap: 8px; width: min(100%, 440px); color: #475467; font-size: 13px; font-weight: 500; }
.credential-foot { display: flex; gap: 18px; flex-wrap: wrap; margin-top: 12px; color: #98a2b3; font-size: 12px; }
.credential-foot a { color: #4d78c8; text-decoration: none; }
.routes-panel { margin-top: 20px; overflow: hidden; }
.routes-heading { padding: 23px 28px; }
.route-hint { font-size: 12px; color: #98a2b3; }
.key-notice { margin: 0 28px 16px; padding: 10px 12px; border-radius: 6px; background: #fff8eb; color: #a9630a; font-size: 13px; }
.route-row { display: grid; grid-template-columns: minmax(220px, 1fr) minmax(360px, auto); align-items: center; gap: 12px 24px; padding: 19px 28px; border-top: 1px solid #f0f2f5; }
.route-title { color: #273444; font-weight: 600; font-size: 14px; }
.route-note { color: #98a2b3; font-size: 12px; font-weight: 400; margin-left: 6px; }
.route-current { display: flex; align-items: center; gap: 7px; color: #8592a3; font-size: 12px; margin-top: 7px; overflow-wrap: anywhere; }
.route-observed { color: #66758a; font-size: 12px; margin-top: 6px; overflow-wrap: anywhere; }
.route-indicator { color: #c5cfda; }
.route-indicator.active { color: #37b581; }
.route-actions { display: flex; align-items: center; gap: 8px; }
.route-actions :deep(.arco-select) { width: 300px; }
.route-warning { grid-column: 1 / -1; }
@media (max-width: 850px) { .route-row { grid-template-columns: 1fr; } .route-actions { flex-wrap: wrap; } }
@media (max-width: 520px) { .credential-panel, .routes-heading { padding: 20px; } .route-row { padding: 18px 20px; } .routes-heading { align-items: flex-start; flex-direction: column; gap: 8px; } .credential-form { align-items: stretch; flex-direction: column; } .credential-form button { align-self: flex-start; } .route-actions :deep(.arco-select) { width: 100%; min-width: 0; } .apply-controls { align-items: stretch; padding: 18px 20px; flex-direction: column; } }
</style>
