<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { type TableColumnData } from '@arco-design/web-vue';
import { IconInfoCircle } from '@arco-design/web-vue/es/icon';
import { api } from '../../api';
import type { GrsaiLogRow, GrsaiLogsResponse, GrsaiLogsSummary } from '../../types';
import { categoryLabel, formatCredits, formatYuanRef } from '../../grsai-usage';
import { rangeDays } from '../../usage';

const defaultDays = rangeDays(Date.now(), 30);
const defaultRange: [string, string] = [defaultDays[0].date, defaultDays[defaultDays.length - 1].date];

const loading = ref(false);
const error = ref('');
const rows = ref<GrsaiLogRow[]>([]);
const summary = ref<GrsaiLogsSummary | null>(null);
const total = ref(0);
const models = ref<string[]>([]);
const rate = ref(20000);
const page = ref(1);
const pageSize = ref(20);
const sort = ref('time');
const order = ref<'asc' | 'desc'>('desc');
const view = ref<'detail' | 'day' | 'model'>('detail');
const range = ref<[string, string]>([...defaultRange]);
const model = ref<string | undefined>(undefined);
const resultType = ref('');
const keyword = ref('');
const drawerVisible = ref(false);
const selected = ref<GrsaiLogRow | null>(null);

const resultOptions = [
  { label: '全部结果', value: '' }, { label: '成功', value: '0' },
  { label: '失败', value: '1' }, { label: '退款', value: '2' },
];
const modelOptions = computed(() => models.value.map(m => ({ label: m, value: m })));
const fmt = (value: number) => formatCredits(value);
const yuanText = (value: number) => formatYuanRef(value, rate.value);
const resultLabel = (value: number | null) => value === 2 ? '退款' : value === 1 ? '失败' : '成功';
const resultColor = (value: number | null) => value === 2 ? 'orangered' : value === 1 ? 'red' : 'green';

async function load() {
  loading.value = true;
  try {
    const [since, until] = range.value;
    const query = new URLSearchParams({ since, until, page: String(page.value), pageSize: String(pageSize.value), sort: sort.value, order: order.value });
    if (model.value) query.set('model', model.value);
    if (resultType.value !== '') query.set('resultType', resultType.value);
    if (keyword.value.trim()) query.set('keyword', keyword.value.trim());
    const result = await api<GrsaiLogsResponse>('/api/grsai/logs?' + query.toString());
    rows.value = result.rows; summary.value = result.summary; total.value = result.total;
    models.value = result.models; rate.value = result.creditsPerYuan; error.value = '';
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '日志读取失败';
  } finally {
    loading.value = false;
  }
}
function search() { page.value = 1; void load(); }
function reset() {
  model.value = undefined; resultType.value = ''; keyword.value = '';
  range.value = [...defaultRange]; page.value = 1; void load();
}
function onPage(value: number) { page.value = value; void load(); }
function onPageSize(value: number) { pageSize.value = value; page.value = 1; void load(); }
function onSorter(dataIndex: string, direction: string) {
  const map: Record<string, string> = { createTime: 'time', credits: 'credits', model: 'model' };
  if (!map[dataIndex] || !direction) return;
  sort.value = map[dataIndex]; order.value = direction === 'ascend' ? 'asc' : 'desc';
  page.value = 1; void load();
}
function openDrawer(record: GrsaiLogRow) { selected.value = record; drawerVisible.value = true; }

const sortable: TableColumnData['sortable'] = { sortDirections: ['descend', 'ascend'] };
const columns: TableColumnData[] = [
  { title: '时间', dataIndex: 'createTime', slotName: 'time', width: 170, sortable: { ...sortable, defaultSortOrder: 'descend' } },
  { title: 'taskId', dataIndex: 'taskId', slotName: 'taskId', width: 210 },
  { title: '模型', dataIndex: 'model', slotName: 'model', width: 160, sortable },
  { title: 'service', dataIndex: 'service', width: 90 },
  { title: '积分', dataIndex: 'credits', slotName: 'credits', align: 'right', width: 100, sortable },
  { title: '耗时(s)', dataIndex: 'useSecond', align: 'right', width: 90 },
  { title: '结果', dataIndex: 'resultType', slotName: 'result', width: 80 },
  { title: '备注', dataIndex: 'remark', slotName: 'remark', width: 70 },
];
const dayColumns: TableColumnData[] = [
  { title: '日期', dataIndex: 'date' },
  { title: '任务数', dataIndex: 'tasks', align: 'right', width: 100 },
  { title: '消耗积分', dataIndex: 'consumedCredits', slotName: 'credits', align: 'right', width: 130 },
  { title: '¥', dataIndex: 'yuan', slotName: 'yuan', align: 'right', width: 100 },
];
const modelColumns: TableColumnData[] = [
  { title: '模型', slotName: 'model' },
  { title: '任务数', dataIndex: 'tasks', align: 'right', width: 100 },
  { title: '消耗积分', dataIndex: 'consumedCredits', slotName: 'credits', align: 'right', width: 130 },
  { title: '占比', slotName: 'share', width: 140 },
];
const detailData = computed(() => {
  const row = selected.value;
  if (!row) return [];
  return [
    { label: '时间', value: row.createTime ?? '—' },
    { label: 'taskId', value: row.taskId ?? '—' },
    { label: '模型', value: row.model ?? '—' },
    { label: 'service', value: row.service ?? '—' },
    { label: '积分', value: String(row.credits ?? '—') },
    { label: '耗时', value: (row.useSecond ?? 0) + ' s' },
    { label: '结果', value: resultLabel(row.resultType) },
    { label: '备注', value: row.remark ?? '—' },
  ];
});

onMounted(() => { void load(); });
watch([range, model, resultType], () => { page.value = 1; void load(); });
</script>

<template>
  <div class="toolbar">
    <a-range-picker v-model="range" size="small" style="width: 230px" />
    <a-select v-model="model" :options="modelOptions" placeholder="全部模型" size="small" style="width: 180px" allow-clear allow-search />
    <a-select v-model="resultType" :options="resultOptions" size="small" style="width: 120px" />
    <a-input-search v-model="keyword" placeholder="搜索 taskId / 备注" size="small" style="width: 220px" allow-clear @search="search" @press-enter="search" />
    <a-button type="primary" size="small" :loading="loading" @click="search">查询</a-button>
    <a-button size="small" @click="reset">重置</a-button>
    <span class="toolbar-count secondary small">明细来自每日采集的本地镜像 · 按 taskId 实时查询待实现</span>
  </div>

  <a-alert v-if="error" type="error" class="section-alert" :title="error" />

  <p class="logs-summary secondary small" aria-live="polite">
    共 <b>{{ total }}</b> 条 · 消耗 <b>{{ fmt(summary?.totals.consumedCredits ?? 0) }}</b> 积分 ·
    <b>{{ yuanText(summary?.totals.consumedCredits ?? 0) }}</b> · <b>{{ summary?.totals.models ?? 0 }}</b> 个模型
  </p>

  <a-radio-group v-model="view" type="button" size="small" class="logs-tabs">
    <a-radio value="detail">明细</a-radio>
    <a-radio value="day">按天</a-radio>
    <a-radio value="model">按模型</a-radio>
  </a-radio-group>

  <a-spin :loading="loading" class="logs-body">
    <template v-if="view === 'detail'">
      <a-table :data="rows" :columns="columns" row-key="logKey" :bordered="false" :pagination="false" size="small" @sorter-change="onSorter">
        <template #time="{ record }"><a-button type="text" size="small" class="mono" @click="openDrawer(record)">{{ record.createTime ?? '—' }}</a-button></template>
        <template #taskId="{ record }"><span class="mono secondary small">{{ record.taskId ?? '—' }}</span></template>
        <template #model="{ record }"><span class="mono">{{ record.model ?? '—' }}</span></template>
        <template #credits="{ record }"><span :class="(record.credits ?? 0) < 0 ? 'neg' : 'pos'">{{ record.credits ?? 0 }}</span></template>
        <template #result="{ record }"><a-tag size="small" :color="resultColor(record.resultType)">{{ resultLabel(record.resultType) }}</a-tag></template>
        <template #remark="{ record }"><a-tooltip :content="record.remark || '无备注'"><IconInfoCircle class="remark-icon" /></a-tooltip></template>
      </a-table>
      <a-empty v-if="!rows.length && !loading" description="无匹配日志" />
      <div class="logs-pager">
        <a-pagination :total="total" :current="page" :page-size="pageSize" show-total show-page-size :page-size-options="[20, 50, 100]" size="small" @change="onPage" @page-size-change="onPageSize" />
      </div>
    </template>

    <a-table v-else-if="view === 'day'" :data="summary?.byDay ?? []" :columns="dayColumns" row-key="date" :bordered="false" :pagination="false" size="small">
      <template #credits="{ record }">{{ fmt(record.consumedCredits) }}</template>
      <template #yuan="{ record }">{{ yuanText(record.consumedCredits) }}</template>
    </a-table>

    <a-table v-else :data="summary?.byModel ?? []" :columns="modelColumns" row-key="model" :bordered="false" :pagination="false" size="small">
      <template #model="{ record }"><span class="mono">{{ record.model }}</span> <a-tag size="small">{{ categoryLabel(record.category) }}</a-tag></template>
      <template #credits="{ record }">{{ fmt(record.consumedCredits) }}</template>
      <template #share="{ record }"><div class="usage-rank-track"><div :style="{ width: record.sharePct + '%' }" /></div></template>
    </a-table>
  </a-spin>

  <a-drawer v-model:visible="drawerVisible" title="日志详情" :width="420" :footer="false" unmount-on-close>
    <a-descriptions :data="detailData" :column="1" size="medium" layout="inline-vertical" />
  </a-drawer>
</template>

<style scoped>
.toolbar-count { margin-left: auto; }
.logs-summary { margin: 4px 0 12px; }
.logs-summary b { color: var(--color-text-1); font-weight: 600; font-variant-numeric: tabular-nums; }
.logs-tabs { margin-bottom: 12px; }
.logs-body { display: block; min-height: 120px; }
.logs-pager { display: flex; justify-content: flex-end; padding-top: 12px; }
.remark-icon { color: var(--color-text-3); cursor: help; }
.neg { color: rgb(var(--red-6)); }
.pos { color: rgb(var(--green-6)); }
</style>