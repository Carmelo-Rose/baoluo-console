<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Message, type TableColumnData, type TableData } from '@arco-design/web-vue';
import { IconRefresh, IconDownload, IconLink, IconDelete, IconEdit, IconSettings } from '@arco-design/web-vue/es/icon';
import { api, send } from '../../api';
import { useConsole } from '../../store';
import type { GrsaiBindingsResponse, GrsaiStats, GrsaiStatus } from '../../types';
import { formatMs, rangeDays } from '../../usage';
import { bindingLabel, categoryLabel, fillTrend, formatCredits, formatYuanRef, statsCsv, tokenBanner, type CsvView } from '../../grsai-usage';

const store = useConsole();
const status = ref<GrsaiStatus | null>(null);
const stats = ref<GrsaiStats | null>(null);
const bindings = ref<GrsaiBindingsResponse | null>(null);
const loading = ref(false);
const error = ref('');
const range = ref(30);
const customRange = ref<[string, string] | undefined>(undefined);
const trendMetric = ref<'consumedCredits' | 'yuan'>('consumedCredits');
const tokenInput = ref('');
const tokenSaving = ref(false);
const bindModal = ref(false);
const bindDrawer = ref(false);
const bindForm = ref({ apikey: '', tenant: undefined as string | undefined, label: '', note: '' });
let poll: ReturnType<typeof setTimeout> | undefined;
let disposed = false;

const members = computed(() => store.roles?.users ?? []);
const rate = computed(() => stats.value?.creditsPerYuan ?? status.value?.creditsPerYuan ?? 20000);
const rangeInfo = computed(() => {
  if (customRange.value) {
    const [since, until] = customRange.value;
    const span = Math.round((Date.parse(until + 'T00:00:00+08:00') - Date.parse(since + 'T00:00:00+08:00')) / 86_400_000) + 1;
    return { since, until, days: rangeDays(Date.parse(until + 'T12:00:00+08:00'), Math.max(1, span)) };
  }
  const days = rangeDays(Date.now(), range.value);
  return { since: days[0].date, until: days[days.length - 1].date, days };
});

async function load() {
  loading.value = true;
  try {
    const { since, until } = rangeInfo.value;
    const [s, st, b] = await Promise.all([
      api<GrsaiStatus>('/api/grsai/status'),
      api<GrsaiStats>(`/api/grsai/stats?since=${since}&until=${until}`),
      api<GrsaiBindingsResponse>('/api/grsai/bindings'),
    ]);
    status.value = s; stats.value = st; bindings.value = b; error.value = '';
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'grsai 统计读取失败';
  } finally {
    loading.value = false;
  }
  clearTimeout(poll);
  if (!disposed && status.value?.running) poll = setTimeout(load, 2000);
}
async function refresh() {
  try {
    const result = await send<{ started: boolean }>('POST', '/api/grsai/refresh');
    Message.info(result.started ? '已开始采集' : '正在采集中');
  } catch (cause) {
    Message.error(cause instanceof Error ? cause.message : '刷新失败');
  }
  await load();
}
async function saveToken() {
  tokenSaving.value = true;
  try {
    await send('POST', '/api/grsai/token', { token: tokenInput.value });
    Message.success('token 已保存'); tokenInput.value = ''; await load();
  } catch (cause) {
    Message.error(cause instanceof Error ? cause.message : '保存失败');
  } finally {
    tokenSaving.value = false;
  }
}
function openBind(apikey: string) {
  const existing = bindings.value?.bindings.find(item => item.apikey === apikey);
  bindForm.value = { apikey, tenant: existing?.tenant ?? undefined, label: existing?.label ?? '', note: existing?.note ?? '' };
  bindModal.value = true;
}
async function saveBind() {
  try {
    await send('POST', '/api/grsai/bindings', bindForm.value);
    Message.success('绑定已保存'); bindModal.value = false; await load();
  } catch (cause) {
    Message.error(cause instanceof Error ? cause.message : '绑定失败');
  }
}
async function removeBind(apikey: string) {
  try {
    await send('DELETE', `/api/grsai/bindings/${encodeURIComponent(apikey)}`);
    Message.success('已解除绑定'); await load();
  } catch (cause) {
    Message.error(cause instanceof Error ? cause.message : '解除绑定失败');
  }
}
function exportCsv(view: CsvView) {
  if (!stats.value) return;
  const blob = new Blob([statsCsv(stats.value, view, members.value)], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `grsai消费-${view}-${rangeInfo.value.since}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
}
onMounted(() => { if (!store.roles) void store.refreshBaoluo(); void load(); });
onBeforeUnmount(() => { disposed = true; clearTimeout(poll); });
watch([range, customRange], () => { void load(); });

const banner = computed(() => status.value ? tokenBanner(status.value.token) : null);
const trendData = computed(() => fillTrend(stats.value?.byDay ?? [], rangeInfo.value.days, trendMetric.value));
const trendMax = computed(() => Math.max(1, ...trendData.value.map(day => day.value)));
const axisEvery = computed(() => { const n = rangeInfo.value.days.length; return n > 30 ? 15 : n > 14 ? 5 : n > 7 ? 2 : 1; });
const fmt = (value: number) => formatCredits(value);
const yuanText = (value: number) => '¥' + value.toFixed(2);
const cards = computed(() => {
  const total = stats.value?.totals;
  const days = total?.days || rangeInfo.value.days.length;
  return [
    { label: '消耗积分', value: fmt(total?.consumedCredits ?? 0), hint: '≈ ' + formatYuanRef(total?.consumedCredits ?? 0, rate.value) },
    { label: '任务数', value: fmt(total?.tasks ?? 0), hint: '含失败' },
    { label: '日均积分', value: fmt(Math.round((total?.consumedCredits ?? 0) / Math.max(1, days))), hint: days + ' 天' },
    { label: 'Key 数', value: String(total?.keys ?? 0), hint: '覆盖 ' + (total?.days ?? 0) + ' 天' },
  ];
});
const sortable: TableColumnData['sortable'] = { sortDirections: ['descend', 'ascend'] };
const categoryFilters = ['image', 'video', 'text', 'other'].map(value => ({ text: categoryLabel(value), value }));
const modelColumns: TableColumnData[] = [
  { title: '模型', slotName: 'model' },
  { title: '积分', dataIndex: 'consumedCredits', slotName: 'credits', align: 'right', width: 110, sortable: { ...sortable, defaultSortOrder: 'descend' } },
  { title: '¥', dataIndex: 'yuan', slotName: 'yuan', align: 'right', width: 90, sortable },
  { title: '占比', slotName: 'share', width: 120 },
];
const keyColumns: TableColumnData[] = [
  { title: 'API Key', dataIndex: 'apikey', slotName: 'key', width: 200 },
  { title: '归属', slotName: 'binding', width: 150 },
  { title: '积分', dataIndex: 'consumedCredits', slotName: 'credits', align: 'right', width: 120, sortable: { ...sortable, defaultSortOrder: 'descend' } },
  { title: '本地视频', dataIndex: 'videoTasks', slotName: 'video', align: 'right', width: 100, sortable },
  { title: '¥', dataIndex: 'yuan', slotName: 'yuan', align: 'right', width: 100, sortable },
  { title: '', slotName: 'op', width: 70, fixed: 'right' },
];
const tenantColumns: TableColumnData[] = [
  { title: '归属', dataIndex: 'group' },
  { title: '积分', dataIndex: 'consumedCredits', slotName: 'credits', align: 'right', width: 110, sortable: { ...sortable, defaultSortOrder: 'descend' } },
  { title: '¥', dataIndex: 'yuan', slotName: 'yuan', align: 'right', width: 90, sortable },
];
const bindingColumns: TableColumnData[] = [
  { title: 'API Key', dataIndex: 'apikey', slotName: 'key', width: 180 },
  { title: '归属', slotName: 'tenant', width: 150 },
  { title: '备注', dataIndex: 'note' },
  { title: '', slotName: 'op', width: 90 },
];
const unboundKeys = computed(() => {
  const bound = new Set((bindings.value?.bindings ?? []).map(item => item.apikey));
  return (bindings.value?.knownKeys ?? []).filter(key => !bound.has(key));
});
const keyLabel = (row: { tenant: string | null; label: string }) => bindingLabel(row, members.value);
</script>

<template>
  <div class="toolbar">
    <a-radio-group :model-value="range" type="button" size="small" @change="(value: any) => { range = Number(value); customRange = undefined; }">
      <a-radio v-for="span in [1, 7, 14, 30, 90]" :key="span" :value="span">{{ span === 1 ? '今日' : span + '天' }}</a-radio>
    </a-radio-group>
    <a-range-picker v-model="customRange" size="small" style="width: 220px" />
    <span class="toolbar-count">
      <a-tooltip content="grsai key 后台共用，无法自动区分租户；手动绑定后按归属汇总，改绑即重映射历史">
        <span class="secondary small">¥1 = {{ fmt(rate) }} 积分 · 每日 {{ status?.dailyRunTime ?? '00:00' }} 采集</span>
      </a-tooltip>
    </span>
    <a-button size="small" :loading="status?.running" :disabled="!status?.configured" @click="refresh"><template #icon><IconRefresh /></template>{{ status?.running ? '采集中' : '刷新' }}</a-button>
    <a-dropdown trigger="click" @select="(value: any) => exportCsv(value as CsvView)">
      <a-button size="small" :disabled="!stats"><template #icon><IconDownload /></template>导出</a-button>
      <template #content>
        <a-doption value="day">按日</a-doption><a-doption value="model">按模型</a-doption>
        <a-doption value="key">按 Key</a-doption><a-doption value="tenant">按租户</a-doption>
      </template>
    </a-dropdown>
    <a-badge :count="unboundKeys.length" :offset="[-2, 2]">
      <a-button size="small" @click="bindDrawer = true"><template #icon><IconSettings /></template>绑定</a-button>
    </a-badge>
  </div>

  <a-alert v-if="error" type="error" class="section-alert" :title="error" />
  <a-alert v-if="status && !status.configured" type="warning" class="section-alert" title="grsai 采集未启用">config.yaml 打开 <span class="mono">grsai.enabled</span> 并配置 <span class="mono">grsai.token_file</span> 后重启。</a-alert>
  <a-alert v-if="status?.error || status?.lastError" type="error" class="section-alert" :title="'采集失败：' + (status?.error || status?.lastError)" />
  <a-alert v-if="banner && banner.type !== 'success'" :type="banner.type" class="section-alert" :title="banner.title">
    <div v-if="banner.showInput" class="grsai-token-form">
      <a-input-password v-model="tokenInput" placeholder="粘贴 grsai token（三段式 JWT）" allow-clear />
      <a-button type="primary" :loading="tokenSaving" @click="saveToken">保存并验证</a-button>
    </div>
  </a-alert>

  <a-spin v-if="status?.configured && !stats" :loading="loading" class="usage-empty" tip="加载中">
    <a-empty v-if="!loading" description="还没有统计数据" />
  </a-spin>

  <template v-if="stats">
    <div class="stats-grid">
      <a-card v-for="card in cards" :key="card.label" :bordered="false">
        <div class="stat-top"><span>{{ card.label }}</span></div>
        <div class="stat-value">{{ card.value }}</div><div class="stat-hint">{{ card.hint }}</div>
      </a-card>
    </div>

    <a-card title="每日消费" :bordered="false" class="usage-card">
      <template #extra>
        <a-radio-group v-model="trendMetric" type="button" size="small">
          <a-radio value="consumedCredits">积分</a-radio><a-radio value="yuan">¥</a-radio>
        </a-radio-group>
      </template>
      <div class="usage-trend">
        <div v-for="day in trendData" :key="day.date" class="usage-trend-col" :class="{ weekend: day.weekend }" :data-tip="day.label + '：' + (trendMetric === 'yuan' ? yuanText(day.value) : fmt(day.value) + ' 积分')">
          <div class="usage-trend-bar" :style="{ height: day.value / trendMax * 100 + '%' }" />
        </div>
      </div>
      <div class="usage-trend-axis"><span v-for="(day, i) in trendData" :key="day.date">{{ (trendData.length - 1 - i) % axisEvery === 0 ? day.label : '' }}</span></div>
      <div v-if="stats.source === 'logs'" class="secondary small usage-note">仅有明细日志，消费额为估算。</div>
    </a-card>

    <div class="overview-grid section-card">
      <a-card title="模型消耗" :bordered="false" class="usage-card">
        <a-table :data="stats.byModel" :columns="modelColumns" row-key="model" :bordered="false" :pagination="{ pageSize: 10 }" size="small">
          <template #model="{ record }">
            <div class="table-name">{{ record.name }} <a-tag size="small">{{ categoryLabel(record.category) }}</a-tag></div>
            <div class="secondary small mono">{{ record.model }} · {{ record.tasks }} 任务</div>
          </template>
          <template #credits="{ record }">{{ fmt(record.consumedCredits) }}</template>
          <template #yuan="{ record }">{{ yuanText(record.yuan) }}</template>
          <template #share="{ record }"><div class="usage-rank-track"><div :style="{ width: record.sharePct + '%' }" /></div></template>
        </a-table>
        <a-empty v-if="!stats.byModel.length" description="无消费记录" />
      </a-card>
      <a-card title="租户 / 标签" :bordered="false" class="usage-card">
        <a-table :data="stats.byTenant" :columns="tenantColumns" row-key="group" :bordered="false" :pagination="false" size="small">
          <template #credits="{ record }">{{ fmt(record.consumedCredits) }}</template>
          <template #yuan="{ record }">{{ yuanText(record.yuan) }}</template>
        </a-table>
        <a-empty v-if="!stats.byTenant.length" description="无消费记录" />
      </a-card>
    </div>

    <a-card title="Key 明细" :bordered="false" class="section-card usage-card">
      <a-table :data="stats.byKey" :columns="keyColumns" row-key="apikey" :bordered="false" :pagination="false" size="small">
        <template #key="{ record }"><span class="mono">{{ record.apikey }}</span><div v-if="bindings?.providerHints[record.apikey]" class="secondary small">{{ bindings.providerHints[record.apikey] }}</div></template>
        <template #binding="{ record }"><a-tag v-if="record.tenant || record.label" size="small" :color="record.tenant ? 'arcoblue' : 'gray'">{{ keyLabel(record) }}</a-tag><span v-else class="secondary">未绑定</span></template>
        <template #credits="{ record }">{{ fmt(record.consumedCredits) }}</template>
        <template #video="{ record }">{{ fmt(record.videoTasks ?? 0) }}</template>
        <template #yuan="{ record }">{{ yuanText(record.yuan) }}</template>
        <template #op="{ record }"><a-button type="text" size="small" @click="openBind(record.apikey)"><template #icon><IconLink /></template></a-button></template>
      </a-table>
      <a-empty v-if="!stats.byKey.length" description="无 Key 消费记录" />
      <div class="secondary small usage-note">本地视频是该租户的 generate_video 调用次数，记在绑定的 key 上，不是 grsai 扣的积分。同一人绑了多把 key 时不要把次数相加。</div>
    </a-card>

    <div class="secondary small usage-note">更新于 {{ status?.lastSuccessAt ? formatMs(status.lastSuccessAt * 1000) : '—' }} · 下次 {{ status ? formatMs(status.nextRunAt * 1000) : '—' }}（北京时间）</div>
  </template>

  <a-drawer v-model:visible="bindDrawer" title="绑定管理" :width="680" :footer="false" unmount-on-close>
    <p class="secondary small">把脱敏 key 指到租户。视频角色这批人已按人绑好，本地视频次数跟这个租户走；grsai 积分仍要等那个账号的账单。</p>
    <div v-if="unboundKeys.length" class="grsai-unbound">
      <span class="secondary small">未绑定：</span>
      <a-space wrap :size="6">
        <a-button v-for="key in unboundKeys" :key="key" size="mini" @click="openBind(key)"><span class="mono">{{ key }}</span></a-button>
      </a-space>
    </div>
    <a-table :data="bindings?.bindings ?? []" :columns="bindingColumns" row-key="apikey" :bordered="false" :pagination="false" size="small">
      <template #key="{ record }"><span class="mono">{{ record.apikey }}</span></template>
      <template #tenant="{ record }">{{ keyLabel(record) }}<span v-if="record.label && record.tenant" class="secondary small"> · {{ record.label }}</span></template>
      <template #op="{ record }">
        <a-button type="text" size="small" @click="openBind(record.apikey)"><template #icon><IconEdit /></template></a-button>
        <a-popconfirm content="解除该 key 的绑定？" @ok="removeBind(record.apikey)">
          <a-button type="text" size="small" status="danger"><template #icon><IconDelete /></template></a-button>
        </a-popconfirm>
      </template>
    </a-table>
    <a-empty v-if="!(bindings?.bindings ?? []).length" description="还没有绑定记录" />
  </a-drawer>

  <a-modal v-model:visible="bindModal" title="绑定 API Key" :ok-loading="loading" @ok="saveBind" @cancel="bindModal = false">
    <a-form :model="bindForm" layout="vertical">
      <a-form-item label="API Key（脱敏）"><a-input :model-value="bindForm.apikey" disabled /></a-form-item>
      <a-form-item label="租户"><a-select v-model="bindForm.tenant" placeholder="可留空" allow-clear allow-search>
        <a-option v-for="member in members" :key="member.name" :value="member.name">{{ member.displayName || member.name }}（{{ member.name }}）</a-option>
      </a-select></a-form-item>
      <a-form-item label="标签"><a-input v-model="bindForm.label" placeholder="公共 / 图片 / 视频（与租户至少填一个）" allow-clear /></a-form-item>
      <a-form-item label="备注"><a-input v-model="bindForm.note" placeholder="可选" allow-clear /></a-form-item>
    </a-form>
  </a-modal>
</template>

<style scoped>
.grsai-token-form { display: flex; gap: 8px; margin-top: 10px; align-items: center; }
.grsai-token-form .arco-input-password { flex: 1; }
.grsai-unbound { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
.usage-empty { display: block; padding: 60px 0; }
.table-name { font-weight: 600; }
.toolbar-count { margin-left: auto; }
</style>