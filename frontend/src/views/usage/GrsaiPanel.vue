<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Message, type TableColumnData } from '@arco-design/web-vue';
import { IconRefresh, IconDownload, IconLink, IconDelete, IconEdit, IconSettings } from '@arco-design/web-vue/es/icon';
import { api, send } from '../../api';
import { useConsole } from '../../store';
import type { GrsaiBindingsResponse, GrsaiStats, GrsaiStatus } from '../../types';
import { compareText, formatMs, presetDays, previousDays, rangeDays } from '../../usage';
import { GRSAI_MAX_SPAN_DAYS, beforeDataFloor, bindingLabel, categoryLabel, fillTrend, formatCredits, rangeCovered, statsCsv, sumDays, tokenBanner, type CsvView, type DayTotals } from '../../grsai-usage';

const store = useConsole();
const status = ref<GrsaiStatus | null>(null);
const stats = ref<GrsaiStats | null>(null);
const prior = ref<DayTotals | null>(null);
const bindings = ref<GrsaiBindingsResponse | null>(null);
const loading = ref(false);
const error = ref('');
const range = ref(30);
const customRange = ref<[string, string] | undefined>(undefined);
const tokenInput = ref('');
const tokenSaving = ref(false);
const bindModal = ref(false);
const bindDrawer = ref(false);
const bindForm = ref({ apikey: '', tenant: undefined as string | undefined, label: '', note: '' });
let poll: ReturnType<typeof setTimeout> | undefined;
let disposed = false;
let loadTicket = 0;

const members = computed(() => store.roles?.users ?? []);
const rate = computed(() => stats.value?.creditsPerYuan ?? status.value?.creditsPerYuan ?? 20000);
const rangeInfo = computed(() => {
  const custom = customRange.value;
  if (custom?.length === 2) {
    const [since, until] = custom;
    const span = Math.round((Date.parse(until + 'T00:00:00+08:00') - Date.parse(since + 'T00:00:00+08:00')) / 86_400_000) + 1;
    return { since, until, days: rangeDays(Date.parse(until + 'T12:00:00+08:00'), Math.max(1, span)) };
  }
  const days = presetDays(Date.now(), range.value);
  return { since: days[0].date, until: days[days.length - 1].date, days };
});
const mainSpans = [1, -1, 7, 30];
const presetValue = computed(() => customRange.value?.length === 2 || !mainSpans.includes(range.value) ? 0 : range.value);
const moreLabel = computed(() => {
  if (customRange.value?.length === 2) return `${customRange.value[0]} ~ ${customRange.value[1]}`;
  return mainSpans.includes(range.value) ? '更多' : `${range.value} 天`;
});
function pickSpan(span: number) {
  customRange.value = undefined;
  range.value = span;
}
function statsUrl(since: string, until: string) {
  return `/api/grsai/stats?since=${since}&until=${until}`;
}

// Breakdowns follow the queried window, so the visible window is one request.
// Slice byDay when that payload already includes the previous window; otherwise request that window once.
async function previousTotals(current: GrsaiStats, currentStatus: GrsaiStatus, prevDays: { date: string }[]): Promise<DayTotals | null> {
  if (!prevDays.length || prevDays.length > GRSAI_MAX_SPAN_DAYS) return null;
  if (beforeDataFloor(prevDays[0].date, currentStatus.oldestCreateTs)) return null;
  if (rangeCovered(current.since, current.until, prevDays)) return sumDays(current.byDay, prevDays);
  try {
    const prev = await api<GrsaiStats>(statsUrl(prevDays[0].date, prevDays[prevDays.length - 1].date));
    return { consumedCredits: prev.totals.consumedCredits, yuan: prev.totals.yuan, tasks: prev.totals.tasks };
  } catch {
    return null;
  }
}
async function load() {
  const ticket = ++loadTicket;
  loading.value = true;
  const cur = rangeInfo.value;
  const prevDays = previousDays(cur.days);
  try {
    const [s, st, b] = await Promise.all([
      api<GrsaiStatus>('/api/grsai/status'),
      api<GrsaiStats>(statsUrl(cur.since, cur.until)),
      api<GrsaiBindingsResponse>('/api/grsai/bindings'),
    ]);
    if (ticket !== loadTicket) return;
    status.value = s; stats.value = st; bindings.value = b; error.value = '';
    prior.value = st ? await previousTotals(st, s, prevDays) : null;
  } catch (cause) {
    if (ticket !== loadTicket) return;
    error.value = cause instanceof Error ? cause.message : 'grsai 统计读取失败';
  } finally {
    if (ticket === loadTicket) loading.value = false;
  }
  clearTimeout(poll);
  if (!disposed && ticket === loadTicket && status.value?.running) poll = setTimeout(load, 2000);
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
const metrics = computed(() => {
  const current = stats.value;
  if (!current) return { consumedCredits: 0, yuan: 0, tasks: 0 };
  const prevDays = previousDays(rangeInfo.value.days);
  return rangeCovered(current.since, current.until, prevDays) ? sumDays(current.byDay, rangeInfo.value.days) : {
    consumedCredits: current.totals.consumedCredits, yuan: current.totals.yuan, tasks: current.totals.tasks,
  };
});
const trendData = computed(() => fillTrend(stats.value?.byDay ?? [], rangeInfo.value.days, 'yuan'));
const trendMax = computed(() => Math.max(1, ...trendData.value.map(day => day.value)));
const axisEvery = computed(() => { const n = rangeInfo.value.days.length; return n > 30 ? 15 : n > 14 ? 5 : n > 7 ? 2 : 1; });
const fmt = (value: number) => formatCredits(value);
const yuanText = (value: number) => '¥' + value.toFixed(2);
const hint = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(' · ');
const cards = computed(() => {
  const cur = metrics.value;
  const prev = prior.value;
  return [
    { label: '参考金额', value: yuanText(cur.yuan), hint: hint(stats.value?.source === 'logs' ? '金额为估算' : null, compareText(cur.yuan, prev ? prev.yuan : null), `¥1 = ${fmt(rate.value)} 积分`) },
    { label: '消耗积分', value: fmt(cur.consumedCredits), hint: compareText(cur.consumedCredits, prev ? prev.consumedCredits : null) ?? '' },
    { label: '任务数', value: fmt(cur.tasks), hint: hint('日志条数，含失败', compareText(cur.tasks, prev ? prev.tasks : null)) },
  ];
});
const refreshTip = computed(() => {
  const daily = `每日 ${status.value?.dailyRunTime || '00:00'} 采集`;
  const updated = status.value?.lastSuccessAt ? `更新于 ${formatMs(status.value.lastSuccessAt * 1000)}（北京时间）` : '';
  return [daily, updated].filter(Boolean).join(' · ');
});
const sortable: TableColumnData['sortable'] = { sortDirections: ['descend', 'ascend'] };
const tenantTable = computed(() => (stats.value?.byTenant ?? []).map(row => ({ ...row, keyCount: row.keys.length })));
const tenantColumns: TableColumnData[] = [
  { title: '归属', dataIndex: 'group' },
  { title: '金额', dataIndex: 'yuan', slotName: 'yuan', align: 'right', width: 120, sortable: { ...sortable, defaultSortOrder: 'descend' } },
  { title: 'Key 数', dataIndex: 'keyCount', align: 'right', width: 90, sortable },
];
const modelColumns: TableColumnData[] = [
  { title: '模型', slotName: 'model' },
  { title: '金额', dataIndex: 'yuan', slotName: 'yuan', align: 'right', width: 110, sortable: { ...sortable, defaultSortOrder: 'descend' } },
  { title: '占比', slotName: 'share', width: 150 },
];
const keyColumns: TableColumnData[] = [
  { title: 'API Key', dataIndex: 'apikey', slotName: 'key', width: 220 },
  { title: '归属', slotName: 'binding', width: 160 },
  { title: '积分', dataIndex: 'consumedCredits', slotName: 'credits', align: 'right', width: 120, sortable: { ...sortable, defaultSortOrder: 'descend' } },
  { title: '绑定', slotName: 'op', width: 70 },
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
    <a-radio-group :model-value="presetValue" type="button" size="small" @change="(value: string | number | boolean) => pickSpan(Number(value))">
      <a-radio :value="1">今日</a-radio>
      <a-radio :value="-1">昨天</a-radio>
      <a-radio :value="7">7天</a-radio>
      <a-radio :value="30">30天</a-radio>
    </a-radio-group>
    <a-popover trigger="click" position="bl">
      <a-button size="small" :type="moreLabel === '更多' ? 'secondary' : 'outline'">{{ moreLabel }}</a-button>
      <template #content>
        <div class="usage-more">
          <a-space>
            <a-button v-for="span in [14, 90]" :key="span" size="small" :type="!customRange?.length && range === span ? 'primary' : 'outline'" @click="pickSpan(span)">{{ span }}天</a-button>
          </a-space>
          <a-range-picker v-model="customRange" size="small" />
        </div>
      </template>
    </a-popover>
    <span class="toolbar-count">
      <a-space>
        <a-tooltip :content="refreshTip">
          <a-button size="small" :loading="status?.running" :disabled="!status?.configured" @click="refresh"><template #icon><IconRefresh /></template>{{ status?.running ? '采集中' : '刷新' }}</a-button>
        </a-tooltip>
        <a-dropdown trigger="click" @select="(value: string | number | Record<string, unknown> | undefined) => exportCsv(String(value) as CsvView)">
          <a-button size="small" :disabled="!stats"><template #icon><IconDownload /></template>导出</a-button>
          <template #content>
            <a-doption value="day">按日</a-doption><a-doption value="model">按模型</a-doption>
            <a-doption value="key">按 Key</a-doption><a-doption value="tenant">按租户</a-doption>
          </template>
        </a-dropdown>
        <a-badge :count="unboundKeys.length" :offset="[-2, 2]">
          <a-button type="text" size="small" @click="bindDrawer = true"><template #icon><IconSettings /></template>绑定</a-button>
        </a-badge>
      </a-space>
    </span>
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
    <div class="stats-grid cols-3">
      <a-card v-for="card in cards" :key="card.label" :bordered="false">
        <div class="stat-top"><span>{{ card.label }}</span></div>
        <div class="stat-value">{{ card.value }}</div><div class="stat-hint">{{ card.hint }}</div>
      </a-card>
    </div>

    <a-card title="每日金额" :bordered="false" class="usage-card">
      <div class="usage-trend">
        <div v-for="day in trendData" :key="day.date" class="usage-trend-col" :class="{ weekend: day.weekend }" :data-tip="day.label + '：' + yuanText(day.value)">
          <div class="usage-trend-bar" :style="{ height: day.value / trendMax * 100 + '%' }" />
        </div>
      </div>
      <div class="usage-trend-axis"><span v-for="(day, i) in trendData" :key="day.date">{{ (trendData.length - 1 - i) % axisEvery === 0 ? day.label : '' }}</span></div>
    </a-card>

    <a-card title="租户 / 标签" :bordered="false" class="section-card usage-card">
      <a-table :data="tenantTable" :columns="tenantColumns" row-key="group" :bordered="false" :pagination="false" size="small">
        <template #yuan="{ record }">{{ yuanText(record.yuan) }}</template>
      </a-table>
      <a-empty v-if="!tenantTable.length" description="无消费记录" />
    </a-card>

    <details class="usage-fold section-card">
      <summary>按模型查看</summary>
      <div class="usage-fold-body">
        <a-table v-if="stats.byModel.length" :data="stats.byModel" :columns="modelColumns" row-key="model" :bordered="false" :pagination="{ pageSize: 10 }" size="small">
          <template #model="{ record }">
            <div class="table-name">{{ record.name }} <a-tag size="small">{{ categoryLabel(record.category) }}</a-tag></div>
            <div class="secondary small mono">{{ record.model }} · {{ record.tasks }} 任务</div>
          </template>
          <template #yuan="{ record }">{{ yuanText(record.yuan) }}</template>
          <template #share="{ record }"><span class="secondary small">{{ Math.round(record.sharePct) }}%</span><div class="usage-rank-track"><div :style="{ width: record.sharePct + '%' }" /></div></template>
        </a-table>
        <a-empty v-else description="无消费记录" />
      </div>
    </details>

    <details class="usage-fold section-card">
      <summary>按 Key 查看 · {{ stats.byKey.length }} 把 Key，{{ unboundKeys.length }} 把未绑定</summary>
      <div class="usage-fold-body">
        <a-table v-if="stats.byKey.length" :data="stats.byKey" :columns="keyColumns" row-key="apikey" :bordered="false" :pagination="false" size="small">
          <template #key="{ record }"><span class="mono">{{ record.apikey }}</span><div v-if="bindings?.providerHints[record.apikey]" class="secondary small">{{ bindings.providerHints[record.apikey] }}</div></template>
          <template #binding="{ record }"><a-tag v-if="record.tenant || record.label" size="small" :color="record.tenant ? 'arcoblue' : 'gray'">{{ keyLabel(record) }}</a-tag><span v-else class="secondary">未绑定</span></template>
          <template #credits="{ record }">{{ fmt(record.consumedCredits) }}</template>
          <template #op="{ record }"><a-button type="text" size="small" @click="openBind(record.apikey)"><template #icon><IconLink /></template></a-button></template>
        </a-table>
        <a-empty v-else description="无 Key 消费记录" />
      </div>
    </details>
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
