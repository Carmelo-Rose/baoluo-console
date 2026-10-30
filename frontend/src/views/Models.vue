<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { Message } from '@arco-design/web-vue';
import PageHead from '../components/PageHead.vue';
import { api, send } from '../api';

type Slot = 'conversation' | 'imageToPrompt' | 'videoToPrompt' | 'dewuJudge' | 'complianceVision' | 'productAngle';
interface Model { id: string; capabilities: string[] }
interface Route { provider: 'qianwen'; model: string }
interface Baseline {
  status: 'observed' | 'unknown';
  observations: { source: 'tenant-profile' | 'deployment-overlay'; model: string; provider: string | null; count: number }[];
  unknownCount: number;
}
interface ModelConfig {
  models: Model[];
  routes: Record<Slot, Route | null>;
  credentialConfigured: boolean;
  endpoint: string;
  baseline?: Record<Slot, Baseline>;
}

const slots: { id: Slot; title: string; capability: string; description: string }[] = [
  { id: 'conversation', title: '全局对话', capability: 'text', description: '新旧会话的下一轮对话使用该选择；进行中的轮次继续使用原模型。' },
  { id: 'imageToPrompt', title: '图片反推', capability: 'image', description: '分析图片并生成提示词。' },
  { id: 'videoToPrompt', title: '视频反推', capability: 'video', description: '分析视频；需要声音时请选择支持音频的模型。' },
  { id: 'dewuJudge', title: '得物筛款', capability: 'image', description: '判断商品图片是否为同款。' },
  { id: 'complianceVision', title: '商品合规检测', capability: 'image', description: '检查商品素材及上下文。' },
  { id: 'productAngle', title: '商品套图角度识别', capability: 'image', description: '仅配置角度识别，整品和局部识别不随之改变。' },
];
const config = ref<ModelConfig | null>(null);
const error = ref('');
const loading = ref(false);
const keyBusy = ref(false);
const apiKey = ref('');
const drafts = reactive<Record<Slot, string>>({ conversation: '', imageToPrompt: '', videoToPrompt: '', dewuJudge: '', complianceVision: '', productAngle: '' });
const busy = reactive<Record<Slot, boolean>>({ conversation: false, imageToPrompt: false, videoToPrompt: false, dewuJudge: false, complianceVision: false, productAngle: false });

function baselineText(slot: Slot): string {
  const value = config.value?.baseline?.[slot];
  if (!value || !value.observations.length) return '原有配置线索：未知';
  const sources = value.observations.map(item => `${item.provider || '供应商未知'} / ${item.model}（${item.source === 'tenant-profile' ? '租户' : '部署'}配置 ${item.count} 处）`).join('；');
  return `原有配置线索：${sources}${value.unknownCount ? `；另有 ${value.unknownCount} 处未知` : ''}`;
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const next = await api<ModelConfig>('/api/baoluo/models');
    config.value = next;
    for (const slot of slots) drafts[slot.id] = next.routes[slot.id]?.model ?? '';
  } catch (e) { error.value = (e as Error).message; }
  finally { loading.value = false; }
}
async function saveKey() {
  const key = apiKey.value.trim();
  if (!key) { Message.error('请输入千问 AI 平台通用 API Key'); return; }
  keyBusy.value = true;
  try {
    await send('PUT', '/api/baoluo/models/credential', { apiKey: key });
    Message.success('密钥已保存');
    await load();
  } catch (e) { Message.error((e as Error).message); }
  finally { apiKey.value = ''; keyBusy.value = false; }
}
async function apply(slot: Slot, model: string | null) {
  busy[slot] = true;
  try {
    await send('PUT', '/api/baoluo/models/route', { slot, model });
    Message.success(model ? '模型分配已保存' : '已恢复为原有配置');
    await load();
  } catch (e) { Message.error((e as Error).message); }
  finally { busy[slot] = false; }
}
onMounted(load);
</script>

<template>
  <PageHead title="模型管理" description="配置千问 AI 平台模型，按功能单独分配；未设置的功能继续使用原有配置。">
    <a-button :loading="loading" @click="load">刷新</a-button>
  </PageHead>
  <a-alert v-if="error" type="error" :title="error" class="section-alert" />
  <template v-if="config">
    <a-card title="千问 AI 平台" :bordered="false">
      <template #extra><a-tag :color="config.credentialConfigured ? 'green' : 'orange'">{{ config.credentialConfigured ? '密钥已配置' : '未配置密钥' }}</a-tag></template>
      <p>使用通用 API Key。密钥保存后不会再次显示；免费额度及用尽即停由千问平台管理。</p>
      <a-form :model="{apiKey}" layout="vertical" @submit.prevent="saveKey">
        <a-form-item label="通用 API Key"><a-input-password v-model="apiKey" autocomplete="new-password" placeholder="输入新密钥以保存或替换" :input-attrs="{'aria-label':'千问平台通用 API Key'}" /></a-form-item>
        <a-button type="primary" :loading="keyBusy" :disabled="!apiKey.trim()" @click="saveKey">保存密钥</a-button>
      </a-form>
      <p class="secondary small">接口：{{ config.endpoint }} · <a href="https://platform.qianwenai.com/docs/resources/free-quota" target="_blank" rel="noopener noreferrer">查看额度规则</a></p>
    </a-card>
    <a-card title="功能模型分配" :bordered="false" class="section-card">
      <a-alert type="info" class="section-alert">选择并应用某项后才切换该功能。无集中分配时，沿用各租户已有配置。</a-alert>
      <p class="secondary small">原有配置线索来自租户或部署配置文件；实际生效情况可能受租户、会话或运行环境覆盖。</p>
      <div v-for="slot in slots" :key="slot.id" class="section-card">
        <div><strong>{{ slot.title }}</strong> <a-tag size="small">{{ config.routes[slot.id] ? '千问 AI 平台 · ' + config.routes[slot.id]?.model : '沿用现有配置' }}</a-tag></div>
        <p class="secondary small">{{ slot.description }}</p>
        <p class="secondary small">{{ baselineText(slot.id) }}</p>
        <a-space wrap>
          <a-select v-model="drafts[slot.id]" :aria-label="slot.title + '模型'" placeholder="选择千问模型" style="min-width: 240px" allow-search>
            <a-option v-for="model in config.models.filter(m => m.capabilities.includes(slot.capability) && (slot.id !== 'conversation' || m.capabilities.includes('tools')))" :key="model.id" :value="model.id">{{ model.id }}{{ slot.id === 'videoToPrompt' && model.capabilities.includes('audio') ? ' · 支持音频' : '' }}</a-option>
          </a-select>
          <a-button type="primary" :loading="busy[slot.id]" :disabled="!drafts[slot.id] || !config.credentialConfigured || drafts[slot.id] === config.routes[slot.id]?.model" @click="apply(slot.id, drafts[slot.id])">应用</a-button>
          <a-button v-if="config.routes[slot.id]" :disabled="busy[slot.id]" @click="apply(slot.id, null)">恢复原有配置</a-button>
        </a-space>
        <a-alert v-if="slot.id === 'conversation' && drafts.conversation && !config.models.find(m => m.id === drafts.conversation)?.capabilities.includes('image')" type="warning" class="section-card">此模型未声明图片输入能力，依赖看图的口播剪辑和其他图片类工具可能无法工作。</a-alert>
      </div>
    </a-card>
    <a-card title="可选模型" :bordered="false" class="section-card">
      <p class="secondary small">模型清单不代表实时免费额度。额度和到期时间请在千问平台查看。</p>
      <a-space wrap><a-tag v-for="model in config.models" :key="model.id">{{ model.id }}</a-tag></a-space>
    </a-card>
  </template>
</template>
