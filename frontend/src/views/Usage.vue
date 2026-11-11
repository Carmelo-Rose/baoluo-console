<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { Message, type TableColumnData, type TableData } from '@arco-design/web-vue';
import { IconUserGroup, IconMessage, IconThunderbolt, IconImage, IconRefresh, IconDownload, IconExclamationCircle } from '@arco-design/web-vue/es/icon';
import PageHead from '../components/PageHead.vue';
import { api, send } from '../api';
import { useConsole } from '../store';
import type { UsageResponse } from '../types';
import { attention, dayOf, formatMs, formatYuan, imageModelUsage, lastActiveText, modelShare, rangeDays, rankFeatures, rowsCsv, tenantRows, trend, type RankTab, type TenantRow, type TrendMetric } from '../usage';

const store = useConsole();
const data = ref<UsageResponse | null>(null);
const loading = ref(false);
const error = ref('');
const range = ref(30);
const trendMetric = ref<TrendMetric>('userMessages');
const rankTab = ref<RankTab>('all');
const keyword = ref('');
const detailUser = ref<string | null>(null);
let poll: ReturnType<typeof setTimeout> | undefined;
let disposed = false;

async function load() {
  loading.value = true;
  try {
    data.value = await api<UsageResponse>('/api/usage');
    error.value = '';
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '使用统计读取失败';
  } finally {
    loading.value = false;
  }
  clearTimeout(poll);
  if (!disposed && data.value?.status.running) poll = setTimeout(load, 2000);
}
async function refresh() {
  try {
    const result = await send<{ started: boolean }>('POST', '/api/usage/refresh');
    Message.info(result.started ? '已开始重新扫描，完成后自动更新' : '正在扫描中，请稍候');
  } catch (cause) {
    Message.error(cause instanceof Error ? cause.message : '刷新失败');
  }
  await load();
}
onMounted(load);
onBeforeUnmount(() => { disposed = true; clearTimeout(poll); });

const status = computed(() => data.value?.status);
const report = computed(() => data.value?.report ?? null);
const now = computed(() => report.value?.generatedAt ?? Date.now());
const spans = computed(() => [1, 7, 14, 30, 90].filter(span => span <= (status.value?.days ?? 90)));
const days = computed(() => rangeDays(now.value, range.value));
const dateSet = computed(() => new Set(days.value.map(day => day.date)));
const rows = computed(() => report.value ? tenantRows(report.value, dateSet.value, store.roles?.users ?? []) : []);
const filtered = computed(() => {
  const search = keyword.value.trim().toLocaleLowerCase();
  return rows.value.filter(row => !search || [row.name, row.user, row.role].some(value => value.toLocaleLowerCase().includes(search)));
});
type StatKey = 'userMessages' | 'toolCalls' | 'toolErrors' | 'image2Images' | 'productOk';
const sumOf = (list: TenantRow[], key: StatKey) => list.reduce((total, row) => total + row[key], 0);
const sum = (key: StatKey) => sumOf(rows.value, key);
const fmt = (value: number) => value.toLocaleString('zh-CN');
const stats = computed(() => {
  const calls = sum('toolCalls');
  return [
    { label: '活跃租户', value: rows.value.filter(row => row.activeDays > 0).length + ' / ' + rows.value.length, hint: '所选时间内有过消息或任务', icon: IconUserGroup },
    { label: '用户消息', value: fmt(sum('userMessages')), hint: '日均 ' + fmt(Math.round(sum('userMessages') / range.value)) + ' 条', icon: IconMessage },
    { label: '功能调用', value: fmt(calls), hint: '出错 ' + fmt(sum('toolErrors')) + ' 次' + (calls ? ' · ' + (sum('toolErrors') / calls * 100).toFixed(1) + '%' : ''), icon: IconThunderbolt },
    { label: '产出', value: fmt(sum('image2Images') + sum('productOk')), hint: 'Image2 出图 ' + fmt(sum('image2Images')) + ' · 套图成功 ' + fmt(sum('productOk')), icon: IconImage },
  ];
});
const todayDate = computed(() => dayOf(now.value));
const todayRows = computed(() => report.value ? tenantRows(report.value, new Set([todayDate.value]), store.roles?.users ?? []) : []);
const todayLabel = computed(() => todayDate.value.slice(5).replace('-', '/'));
const todayScanTime = computed(() => formatMs(now.value).slice(6));
const todayStats = computed(() => {
  const list = todayRows.value;
  const calls = sumOf(list, 'toolCalls');
  const errors = sumOf(list, 'toolErrors');
  return [
    { label: '活跃租户', value: list.filter(row => row.activeDays > 0).length + ' / ' + list.length, hint: '有消息或任务' },
    { label: '用户消息', value: fmt(sumOf(list, 'userMessages')), hint: '今天累计' },
    { label: '功能调用', value: fmt(calls), hint: '出错 ' + fmt(errors) + ' 次' + (calls ? ' · ' + (errors / calls * 100).toFixed(1) + '%' : '') },
    { label: '产出', value: fmt(sumOf(list, 'image2Images') + sumOf(list, 'productOk')), hint: 'Image2 出图 ' + fmt(sumOf(list, 'image2Images')) + ' · 套图成功 ' + fmt(sumOf(list, 'productOk')) },
  ];
});
const trendData = computed(() => report.value ? trend(report.value, days.value, trendMetric.value) : []);
const trendMax = computed(() => Math.max(1, ...trendData.value.map(day => day.value)));
const trendUnit = computed(() => ({ userMessages: '条消息', tenants: '个活跃租户', toolCalls: '次调用' })[trendMetric.value]);
const axisEvery = computed(() => range.value > 30 ? 15 : range.value > 14 ? 5 : range.value > 7 ? 2 : 1);
const rank = computed(() => rankFeatures(rows.value, rankTab.value));
const share = computed(() => modelShare(rows.value));
const attentionItems = computed(() => attention(rows.value, now.value));
const SHARE_COLORS = ['rgb(var(--arcoblue-6))', 'rgb(var(--cyan-5))', 'rgb(var(--orange-5))', 'rgb(var(--purple-5))', 'rgb(var(--green-5))', 'rgb(var(--gray-5))'];

const detail = computed(() => rows.value.find(row => row.user === detailUser.value) || null);
const detailTrend = computed(() => report.value && detail.value ? trend(report.value, days.value, 'userMessages', detail.value.user) : []);
const detailTrendMax = computed(() => Math.max(1, ...detailTrend.value.map(day => day.value)));
const detailRank = computed(() => detail.value ? rankFeatures([detail.value], 'all', 50) : []);
const detailShare = computed(() => detail.value ? modelShare([detail.value]) : []);
const detailImageModels = computed(() => detail.value ? imageModelUsage(detail.value) : []);
const imageAmountMissing = computed(() => detailImageModels.value.filter(item => item.amount === null).length);
const imageAmountTotal = computed(() => {
  const priced = detailImageModels.value.filter(item => item.amount !== null);
  return priced.length ? priced.reduce((sum, item) => sum + (item.amount ?? 0), 0) : null;
});
const hasImageModelImages = computed(() => Object.hasOwn(report.value?.categories ?? {}, 'image2ModelImages'));
const imageModelColumns: TableColumnData[] = [
  { title: '模型', dataIndex: 'model' },
  { title: '任务数', dataIndex: 'jobs', align: 'right', width: 90 },
  { title: '成功出图张数', slotName: 'images', align: 'right', width: 130 },
  { title: '金额', slotName: 'amount', align: 'right', width: 100 },
];

function lastStatus(lastActive: number | null) {
  if (lastActive === null) return 'normal';
  const age = now.value - lastActive;
  return age >= 7 * 86_400_000 ? 'normal' : age <= 2 * 86_400_000 ? 'success' : 'warning';
}
function exportCsv() {
  const blob = new Blob([rowsCsv(filtered.value, now.value)], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `使用统计-近${range.value}天-${formatMs(now.value).slice(0, 5).replace('-', '')}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
}
const roleFilters = computed(() => [...new Set(rows.value.map(row => row.role))].map(role => ({ text: role, value: role })));
const sortable: TableColumnData['sortable'] = { sortDirections: ['descend', 'ascend'] };
const columns = computed((): TableColumnData[] => [
  { title: '成员', slotName: 'member', width: 170, fixed: 'left' },
  { title: '角色', dataIndex: 'role', width: 90, filterable: { filters: roleFilters.value, filter: (value: string[], row: TableData) => value.includes(String(row.role)) } },
  { title: '消息', dataIndex: 'userMessages', width: 90, align: 'right', sortable: { ...sortable, defaultSortOrder: 'descend' } },
  { title: '会话', dataIndex: 'sessions', width: 90, align: 'right', sortable },
  { title: '活跃天数', dataIndex: 'activeDays', width: 120, align: 'right', sortable },
  { title: '最后活跃', dataIndex: 'lastActive', slotName: 'last', width: 130, sortable },
  { title: '常用功能', slotName: 'top', width: 260 },
  { title: 'Image2 出图', dataIndex: 'image2Images', width: 110, align: 'right', sortable },
  { title: '套图 成功/失败', slotName: 'product', width: 130, align: 'right' },
  { title: '剪辑', dataIndex: 'scriptCutTasks', width: 70, align: 'right' },
  { title: '操作', slotName: 'op', width: 80, fixed: 'right' },
]);
</script>

<template>
  <PageHead title="使用统计" :description="'按租户统计消息、功能调用与产出；只读扫描各租户目录，不含任何消息内容。' + (report ? '数据更新于 ' + formatMs(report.generatedAt) + '，每 ' + (status?.intervalMinutes ?? 60) + ' 分钟自动刷新。' : '')">
    <a-radio-group v-model="range" type="button">
      <a-radio v-for="span in spans" :key="span" :value="span">{{ span === 1 ? '今日' : '近 ' + span + ' 天' }}</a-radio>
    </a-radio-group>
    <a-button :loading="status?.running" :disabled="!status?.configured" @click="refresh"><template #icon><IconRefresh /></template>{{ status?.running ? '扫描中' : '立即刷新' }}</a-button>
    <a-button :disabled="!report" @click="exportCsv"><template #icon><IconDownload /></template>导出 CSV</a-button>
  </PageHead>

  <a-alert v-if="error" type="error" class="section-alert" :title="error" />
  <a-alert v-if="status && !status.configured" type="warning" class="section-alert" title="还没有配置租户目录">在 Console 的 config.yaml 里填写 <span class="mono">usage.tenant_root</span>（网关租户根目录）后重启 Console。</a-alert>
  <a-alert v-if="status?.error" type="error" class="section-alert" :title="'最近一次扫描失败：' + status.error">{{ report ? '下面显示的是上一次成功的结果。' : '' }}</a-alert>
  <a-spin v-if="status?.configured && !report" :loading="status.running" class="usage-empty" tip="首次扫描中，通常几秒到一分钟">
    <a-empty v-if="!status.running" description="还没有扫描结果，点“立即刷新”开始第一次扫描" />
  </a-spin>

  <template v-if="report">
    <a-card v-if="range !== 1" :bordered="false" class="today-card">
      <div class="today-head">
        <span class="today-title">今日</span>
        <span class="secondary small">{{ todayLabel }} · 数据截至 {{ todayScanTime }} 的扫描，每小时更新</span>
      </div>
      <div class="today-metrics">
        <div v-for="item in todayStats" :key="item.label" class="today-metric">
          <div class="secondary small">{{ item.label }}</div>
          <div class="today-value">{{ item.value }}</div>
          <div class="stat-hint">{{ item.hint }}</div>
        </div>
      </div>
    </a-card>
    <div class="stats-grid">
      <a-card v-for="stat in stats" :key="stat.label" :bordered="false">
        <div class="stat-top"><span>{{ stat.label }}</span><component :is="stat.icon" /></div>
        <div class="stat-value">{{ stat.value }}</div><div class="stat-hint">{{ stat.hint }}</div>
      </a-card>
    </div>

    <a-card title="每日趋势" :bordered="false" class="usage-card">
      <template #extra>
        <a-radio-group v-model="trendMetric" type="button" size="small">
          <a-radio value="userMessages">消息</a-radio><a-radio value="tenants">活跃租户</a-radio><a-radio value="toolCalls">功能调用</a-radio>
        </a-radio-group>
      </template>
      <div class="usage-trend">
        <div v-for="day in trendData" :key="day.date" class="usage-trend-col" :class="{ weekend: day.weekend }" :data-tip="day.label + '：' + fmt(day.value) + ' ' + trendUnit">
          <div class="usage-trend-bar" :style="{ height: day.value / trendMax * 100 + '%' }" />
        </div>
      </div>
      <div class="usage-trend-axis"><span v-for="(day, i) in trendData" :key="day.date">{{ (trendData.length - 1 - i) % axisEvery === 0 ? day.label : '' }}</span></div>
      <div class="secondary small usage-note">浅色柱为周末；日期按北京时间。</div>
    </a-card>

    <div class="overview-grid section-card">
      <a-card title="功能排行" :bordered="false" class="usage-card">
        <template #extra>
          <a-radio-group v-model="rankTab" type="button" size="small">
            <a-radio value="all">全部</a-radio><a-radio value="biz">业务功能</a-radio><a-radio value="tool">工具</a-radio><a-radio value="skill">技能</a-radio>
          </a-radio-group>
        </template>
        <div class="usage-rank head"><span /><span>功能</span><span class="usage-rank-track-head" /><span class="num">次数</span><span class="num">出错率</span><span class="num usage-rank-tenants">租户数</span></div>
        <div v-for="(item, i) in rank" :key="item.id" class="usage-rank">
          <span class="usage-rank-no">{{ i + 1 }}</span>
          <span class="usage-rank-name">{{ item.label }}<small class="mono">{{ item.id }}</small></span>
          <div class="usage-rank-track"><div :style="{ width: item.pct + '%' }" /></div>
          <span class="num">{{ fmt(item.count) }}</span>
          <span class="num" :class="{ 'danger-text': item.rate >= 0.08 }">{{ (item.rate * 100).toFixed(1) }}%</span>
          <span class="num secondary usage-rank-tenants">{{ item.tenants }} / {{ rows.length }}</span>
        </div>
        <a-empty v-if="!rank.length" description="所选时间内没有调用记录" />
      </a-card>

      <div class="usage-side">
        <a-card title="需要关注" :bordered="false">
          <div v-for="item in attentionItems" :key="item.title" class="attention"><IconExclamationCircle /><div><strong>{{ item.title }}</strong><p>{{ item.text }}</p></div></div>
          <a-empty v-if="!attentionItems.length" description="当前没有需要关注的事项" />
        </a-card>
      </div>
    </div>

    <a-card title="模型使用占比" :bordered="false" class="section-card usage-card">
      <template #extra><span class="secondary small">按对话轮次统计</span></template>
      <div class="usage-share"><span v-for="(item, i) in share" :key="item.id" :style="{ width: item.pct + '%', background: SHARE_COLORS[i % SHARE_COLORS.length] }" /></div>
      <div class="usage-legend usage-legend-inline"><div v-for="(item, i) in share" :key="item.id"><i :style="{ background: SHARE_COLORS[i % SHARE_COLORS.length] }" /><b class="mono">{{ item.id }}</b><em>{{ item.pct.toFixed(0) }}%</em></div></div>
      <a-empty v-if="!share.length" description="所选时间内没有对话" />
    </a-card>

    <a-card title="租户明细" :bordered="false" class="section-card">
      <div class="toolbar">
        <a-input-search v-model="keyword" class="search-input" placeholder="搜索成员、登录名或角色" allow-clear />
        <span class="toolbar-count">{{ filtered.length }} 位成员 · 点表头排序<template v-if="report.warningCount"> · 扫描警告 {{ report.warningCount }} 条</template></span>
      </div>
      <a-table :data="filtered" :columns="columns" row-key="user" :bordered="false" :pagination="{ pageSize: 20 }" :scroll="{ x: 1310 }">
        <template #member="{ record }"><div class="member-cell"><a-avatar :size="30">{{ record.name.slice(-1) }}</a-avatar><div class="usage-member"><div class="table-name">{{ record.name }}</div><div class="secondary small mono">{{ record.user }}</div></div></div></template>
        <template #last="{ record }"><a-badge :status="lastStatus(record.lastActive)" :text="record.hasData ? lastActiveText(record.lastActive, now) : '无数据目录'" /></template>
        <template #top="{ record }"><a-space wrap :size="4"><a-tag v-for="label in record.top" :key="label" size="small">{{ label }}</a-tag><span v-if="!record.top.length" class="secondary">—</span></a-space></template>
        <template #product="{ record }">{{ record.productOk }}<span class="secondary"> / </span><span :class="{ 'danger-text': record.productFailed }">{{ record.productFailed }}</span></template>
        <template #op="{ record }"><a-button type="text" size="small" @click="detailUser = record.user">详情</a-button></template>
      </a-table>
    </a-card>
  </template>

  <a-drawer :visible="!!detail" :width="640" :footer="false" unmount-on-close @cancel="detailUser = null">
    <template #title><span v-if="detail">{{ detail.name }} <span class="secondary small mono">{{ detail.user }} · {{ detail.role }}</span></span></template>
    <template v-if="detail">
      <div class="usage-drawer-stats">
        <div><span class="secondary small">消息</span><strong>{{ fmt(detail.userMessages) }}</strong></div>
        <div><span class="secondary small">活跃天数</span><strong>{{ detail.activeDays }}</strong></div>
        <div><span class="secondary small">最后活跃</span><strong class="usage-drawer-text">{{ lastActiveText(detail.lastActive, now) }}</strong></div>
        <div><span class="secondary small">Image2 出图</span><strong>{{ detail.image2Images }}</strong></div>
        <div><span class="secondary small">套图 成功/失败</span><strong>{{ detail.productOk }} / <span :class="{ 'danger-text': detail.productFailed }">{{ detail.productFailed }}</span></strong></div>
        <div><span class="secondary small">剪辑任务</span><strong>{{ detail.scriptCutTasks }}</strong></div>
      </div>
      <div class="usage-drawer-section">每日消息</div>
      <div class="usage-trend usage-trend-small">
        <div v-for="day in detailTrend" :key="day.date" class="usage-trend-col" :class="{ weekend: day.weekend }" :data-tip="day.label + '：' + day.value + ' 条'"><div class="usage-trend-bar" :style="{ height: day.value / detailTrendMax * 100 + '%' }" /></div>
      </div>
      <div class="usage-drawer-section">功能使用</div>
      <div v-for="item in detailRank" :key="item.id" class="usage-rank usage-rank-compact">
        <span class="usage-rank-name">{{ item.label }}</span>
        <div class="usage-rank-track"><div :style="{ width: item.pct + '%' }" /></div>
        <span class="num">{{ item.count }}</span>
        <span class="num" :class="item.errors ? 'danger-text' : 'secondary'">{{ item.errors ? '错 ' + item.errors : '—' }}</span>
      </div>
      <a-empty v-if="!detailRank.length" description="所选时间内没有使用记录" />
      <div class="usage-drawer-section">图片生成模型</div>
      <a-table v-if="detailImageModels.length" :data="detailImageModels" :columns="imageModelColumns" row-key="model" :pagination="false" :bordered="false" size="small">
        <template #images="{ record }">{{ hasImageModelImages ? fmt(record.images) : '待刷新' }}</template>
        <template #amount="{ record }">{{ record.amount === null ? '—' : formatYuan(record.amount) }}</template>
      </a-table>
      <div v-if="detailImageModels.length" class="secondary small usage-image-total">合计 {{ imageAmountTotal === null ? '—' : formatYuan(imageAmountTotal) }}<template v-if="imageAmountMissing"> · {{ imageAmountMissing }} 个模型暂无单价</template></div>
      <a-empty v-else description="所选时间内没有图片生成任务" />
      <template v-if="detailShare.length">
        <div class="usage-drawer-section">对话模型占比</div>
        <div class="usage-share"><span v-for="(item, i) in detailShare" :key="item.id" :style="{ width: item.pct + '%', background: SHARE_COLORS[i % SHARE_COLORS.length] }" /></div>
        <div class="usage-legend"><div v-for="(item, i) in detailShare" :key="item.id"><i :style="{ background: SHARE_COLORS[i % SHARE_COLORS.length] }" /><b class="mono">{{ item.id }}</b><em>{{ item.pct.toFixed(0) }}%</em></div></div>
      </template>
    </template>
  </a-drawer>
</template>
