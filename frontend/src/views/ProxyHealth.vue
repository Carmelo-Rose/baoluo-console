<script setup lang="ts">
import { computed, ref, onMounted, onUnmounted } from 'vue';
import PageHead from '../components/PageHead.vue';
import { api, send } from '../api';

interface Check { ts: number; ip: string; label: string; api_country: string; info_country: string; guide_country: string; consistent: boolean; proxy_flag: string; hosting_flag: string; carried?: string[] }
interface Probe { ts: number; source: string; egress_ip: string; loc: string; colo: string; claude: string }
interface ChangeEvent { id: string; kind: 'check' | 'probe'; ts: number; until: number | null; label: string; summary: string; detail: string; consistent?: boolean; loc?: string }
interface Changes { check_samples: number; probe_samples: number; since: number | null; events: ChangeEvent[] }
interface Runtime { checks: boolean; checks_configured?: boolean; egress: boolean; checks_interval: number; egress_interval: number; egress_error: string }

const checks = ref<Check[]>([]);
const probes = ref<Probe[]>([]);
const changes = ref<Changes>({ check_samples: 0, probe_samples: 0, since: null, events: [] });
const runtime = ref<Runtime>({ checks: true, egress: false, checks_interval: 300, egress_interval: 1200, egress_error: '' });
const loading = ref(true);
const error = ref('');
const busy = ref('');
let timer: ReturnType<typeof setInterval> | null = null;

async function load() {
  try {
    const data = await api<{ checks: Check[]; probes: Probe[]; changes?: Changes; runtime?: Runtime }>('/api/proxy-health/latest');
    checks.value = data.checks || [];
    probes.value = data.probes || [];
    changes.value = data.changes || { check_samples: 0, probe_samples: 0, since: null, events: [] };
    if (data.runtime) runtime.value = data.runtime;
    error.value = '';
  } catch (e) {
    error.value = e instanceof Error ? e.message : '加载失败';
  } finally {
    loading.value = false;
  }
}

function beijing(ts?: number | null) {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
}

function held(event: ChangeEvent) {
  const end = event.until ?? Date.now() / 1000;
  const mins = Math.max(0, Math.round((end - event.ts) / 60));
  const text = mins < 60 ? `${mins} 分钟` : `${Math.floor(mins / 60)} 小时 ${mins % 60} 分`;
  return event.until ? text : `${text}（至今）`;
}

const deltas = computed(() => changes.value.events.filter(event => event.summary !== '开始记录'));

async function toggle(name: 'checks' | 'egress') {
  busy.value = name;
  error.value = '';
  try {
    await send('POST', '/api/proxy-health/control', { name, enabled: !runtime.value[name] });
    await load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : '切换失败';
  } finally {
    busy.value = '';
  }
}

onMounted(() => { void load(); timer = setInterval(() => void load(), 60000); });
onUnmounted(() => { if (timer) clearInterval(timer); });
</script>
<template>
  <PageHead title="代理健康" description="库登记每 5 分钟查三家库。真实出口只测圣何塞，每 20 分钟走一次节点，看 Cloudflare 和 Claude。两个都可以手动停。时间是北京时间。变更历史只列出变过的结论，保留 7 天。">
    <a-button @click="load">刷新</a-button>
  </PageHead>
  <a-alert v-if="error" type="error" :title="error" class="section-alert" />
  <a-alert v-if="runtime.checks_configured === false" type="warning" title="尚未配置巡检目标，当前无法进行库登记巡检。" class="section-alert" />
  <a-card :bordered="false" title="库登记（当前）" :loading="loading">
    <template #extra>
      <a-button size="small" :status="runtime.checks ? 'danger' : 'normal'" :type="runtime.checks ? 'secondary' : 'primary'" :loading="busy === 'checks'" @click="toggle('checks')">{{ runtime.checks ? '停止采样' : '启动采样' }}</a-button>
    </template>
    <a-table :data="checks" :bordered="false" :pagination="false" row-key="ip">
      <template #columns>
        <a-table-column title="节点" :width="120"><template #cell="{record}">{{ record.label }}<div class="secondary small mono">{{ record.ip }}</div></template></a-table-column>
        <a-table-column title="ip-api" :width="150"><template #cell="{record}"><span :class="{'carried': record.carried?.includes('api_country')}" :title="record.carried?.includes('api_country') ? '本次没查到，沿用上一轮的值' : ''">{{ record.api_country }}</span></template></a-table-column>
        <a-table-column title="ipinfo" :width="120"><template #cell="{record}"><span :class="{'carried': record.carried?.includes('info_country')}" :title="record.carried?.includes('info_country') ? '本次没查到，沿用上一轮的值' : ''">{{ record.info_country }}</span></template></a-table-column>
        <a-table-column title="ip.guide" :width="150"><template #cell="{record}"><span :class="{'carried': record.carried?.includes('guide_country')}" :title="record.carried?.includes('guide_country') ? '本次没查到，沿用上一轮的值' : ''">{{ record.guide_country }}</span></template></a-table-column>
        <a-table-column title="一致" :width="100"><template #cell="{record}"><a-badge :status="record.consistent ? 'success' : 'danger'" :text="record.consistent ? '一致' : '分裂'" /></template></a-table-column>
        <a-table-column title="proxy/hosting" :width="180"><template #cell="{record}"><span class="mono small" :class="{'carried': record.carried?.includes('proxy_flag') || record.carried?.includes('hosting_flag')}" :title="(record.carried?.includes('proxy_flag') || record.carried?.includes('hosting_flag')) ? '本次没查到，沿用上一轮的值' : ''">proxy:{{ record.proxy_flag }} hosting:{{ record.hosting_flag }}</span></template></a-table-column>
        <a-table-column title="最近检查" :width="210"><template #cell="{record}">{{ beijing(record.ts) }}</template></a-table-column>
      </template>
    </a-table>
  </a-card>
  <a-card :bordered="false" title="真实出口（当前，仅圣何塞）" class="section-card">
    <template #extra>
      <a-button size="small" :status="runtime.egress ? 'danger' : 'normal'" :type="runtime.egress ? 'secondary' : 'primary'" :loading="busy === 'egress'" @click="toggle('egress')">{{ runtime.egress ? '停止检测' : '启动检测' }}</a-button>
    </template>
    <a-table :data="probes" :bordered="false" :pagination="false" row-key="source">
      <template #columns>
        <a-table-column title="探针" :width="140"><template #cell="{record}">{{ record.source }}</template></a-table-column>
        <a-table-column title="出口 IP" :width="170"><template #cell="{record}"><span class="mono">{{ record.egress_ip }}</span></template></a-table-column>
        <a-table-column title="loc" :width="100"><template #cell="{record}"><a-tag :color="record.loc === 'US' ? 'green' : 'red'">{{ record.loc }}</a-tag></template></a-table-column>
        <a-table-column title="colo" :width="120"><template #cell="{record}">{{ record.colo }}</template></a-table-column>
        <a-table-column title="Claude" :width="140"><template #cell="{record}"><a-badge :status="record.claude.includes('401') ? 'success' : record.claude.includes('403') ? 'danger' : 'normal'" :text="record.claude || '—'" /></template></a-table-column>
        <a-table-column title="最近上报" :width="210"><template #cell="{record}">{{ beijing(record.ts) }}</template></a-table-column>
      </template>
    </a-table>
    <a-alert v-if="runtime.egress_error" type="error" :title="runtime.egress_error" class="section-alert" />
    <a-empty v-if="!probes.length && !loading" :description="runtime.egress ? '检测已启动，第一次结果马上会出现。之后每 20 分钟一次。' : '检测未启动。点右侧「启动检测」才开始，只测圣何塞，每 20 分钟一次。'" />
  </a-card>
  <a-card :bordered="false" title="变更历史" class="section-card" :loading="loading">
    <template #extra>
      <span class="secondary small">库登记已查 {{ changes.check_samples }} 次<span v-if="changes.since">，自 {{ beijing(changes.since) }}</span> · 真实出口 {{ changes.probe_samples }} 次</span>
    </template>
    <a-table v-if="deltas.length" :data="deltas" :bordered="false" row-key="id" :pagination="deltas.length > 15 ? { pageSize: 15 } : false">
      <template #columns>
        <a-table-column title="变更时间" :width="210"><template #cell="{record}">{{ beijing(record.ts) }}</template></a-table-column>
        <a-table-column title="来源" :width="110"><template #cell="{record}">{{ record.kind === 'check' ? '库登记' : '真实出口' }}</template></a-table-column>
        <a-table-column title="对象" :width="120"><template #cell="{record}">{{ record.label }}</template></a-table-column>
        <a-table-column title="当时结论"><template #cell="{record}"><span class="small">{{ record.detail }}</span></template></a-table-column>
        <a-table-column title="相对上一段" :width="280"><template #cell="{record}">{{ record.summary }}</template></a-table-column>
        <a-table-column title="持续" :width="150"><template #cell="{record}">{{ held(record) }}</template></a-table-column>
      </template>
    </a-table>
    <a-empty v-if="!deltas.length && !loading" :description="changes.check_samples ? '还没有变更。采样在继续，国家或 proxy 标记变了才会出现在这里。' : '还没有采样。最多等 5 分钟。'" />
  </a-card>
</template>
<style scoped>
.section-card { margin-top: 16px; }
/* 回填值：本次没查到、沿用上一轮。弱化成灰色+虚线下划线，避免被当成「判定变了」 */
.carried { color: var(--color-text-3); text-decoration: underline dotted; text-underline-offset: 2px; cursor: help; }
</style>
