<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Message, type TableColumnData, type TableData } from '@arco-design/web-vue';
import { IconRefresh, IconDownload, IconExclamationCircle } from '@arco-design/web-vue/es/icon';
import { api, send } from '../../api';
import { useConsole } from '../../store';
import type { UsageResponse } from '../../types';
import { attention, compareText, dayOf, formatMs, formatYuan, imageModelUsage, modelShare, periodTotals, presetDays, presetLabel, previousAvailable, previousDays, rangeLastActiveText, rankFeatures, rankUiActions, rowsCsv, tenantRows, trend, type AttentionKind, type RankTab, type TenantRow } from '../../usage';

const store = useConsole();
const data = ref<UsageResponse | null>(null);
const loading = ref(false);
const error = ref('');
const range = ref(30);
const rankTab = ref<RankTab>('biz');
const rankOpen = ref(false);
const keyword = ref('');
const showUnopened = ref(false);
const focus = ref<AttentionKind | null>(null);
const showAttention = ref(localStorage.getItem('baoluo-usage-attention') !== '0');
watch(showAttention, value => {
  localStorage.setItem('baoluo-usage-attention', value ? '1' : '0');
  if (!value) focus.value = null;
});
const sortKey = ref('userMessages');
const sortDir = ref<'ascend' | 'descend'>('descend');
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
    Message.info(result.started ? '已开始扫描' : '正在扫描中');
  } catch (cause) {
    Message.error(cause instanceof Error ? cause.message : '刷新失败');
  }
  await load();
}
onMounted(load);
onBeforeUnmount(() => { disposed = true; clearTimeout(poll); });
watch(rankTab, () => { rankOpen.value = false; });

const status = computed(() => data.value?.status);
const report = computed(() => data.value?.report ?? null);
const now = computed(() => report.value?.generatedAt ?? Date.now());
const windowDays = computed(() => status.value?.days ?? 90);
const mainSpans = computed(() => [1, -1, 7, 30].filter(span => (span === -1 ? 2 : span) <= windowDays.value));
const extraSpans = computed(() => [14, 90].filter(span => span <= windowDays.value));
const presetValue = computed(() => mainSpans.value.includes(range.value) ? range.value : 0);
const moreLabel = computed(() => mainSpans.value.includes(range.value) ? '更多' : `${range.value} 天`);
const days = computed(() => presetDays(now.value, range.value));
const dateSet = computed(() => new Set(days.value.map(day => day.date)));
const members = computed(() => store.roles?.users ?? []);
const rows = computed(() => report.value ? tenantRows(report.value, dateSet.value, members.value) : []);
const prevRows = computed(() => {
  const span = range.value === -1 ? 1 : range.value;
  if (!report.value || !previousAvailable(span, windowDays.value)) return null;
  const prev = previousDays(days.value);
  if (report.value.since && prev[0] && prev[0].date < dayOf(report.value.since)) return null;
  return tenantRows(report.value, new Set(prev.map(day => day.date)), members.value);
});
const attentionItems = computed(() => attention(rows.value, now.value));
const focusUsers = computed(() => focus.value ? attentionItems.value.find(item => item.kind === focus.value)?.users ?? null : null);
const filtered = computed(() => {
  const search = keyword.value.trim().toLocaleLowerCase();
  const users = focusUsers.value;
  return rows.value.filter(row => {
    if (!showUnopened.value && !row.hasData) return false;
    if (users && !users.includes(row.user)) return false;
    return !search || [row.name, row.user, row.role].some(value => value.toLocaleLowerCase().includes(search));
  });
});
function pickSpan(span: number) {
  focus.value = null;
  range.value = span;
}
function toggleFocus(kind: AttentionKind) {
  if (focus.value === kind) { focus.value = null; return; }
  focus.value = kind;
  if (kind === 'idle') range.value = windowDays.value;
}
const fmt = (value: number) => value.toLocaleString('zh-CN');
const hint = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(' · ');
const totals = computed(() => periodTotals(rows.value));
const prior = computed(() => prevRows.value ? periodTotals(prevRows.value) : null);
const statsCards = computed(() => {
  const cur = totals.value;
  const prevTotals = prior.value;
  const product = cur.productOk || cur.productFailed ? `套图成功 ${fmt(cur.productOk)} / 失败 ${fmt(cur.productFailed)}` : null;
  return [
    { label: '活跃成员', value: fmt(cur.active), hint: hint(`已开通 ${fmt(cur.opened)} 人`, compareText(cur.active, prevTotals ? prevTotals.active : null)) },
    { label: '用户消息', value: fmt(cur.messages), hint: compareText(cur.messages, prevTotals ? prevTotals.messages : null) ?? '' },
    { label: '出图张数', value: fmt(cur.images), hint: hint(compareText(cur.images, prevTotals ? prevTotals.images : null), product) },
  ];
});
const trendData = computed(() => report.value ? trend(report.value, days.value, 'userMessages') : []);
const trendMax = computed(() => Math.max(1, ...trendData.value.map(day => day.value)));
const axisEvery = computed(() => { const n = days.value.length; return n > 30 ? 15 : n > 14 ? 5 : n > 7 ? 2 : 1; });
const rankAll = computed(() => rankFeatures(rows.value, rankTab.value, 1000));
const rank = computed(() => rankOpen.value ? rankAll.value : rankAll.value.slice(0, 5));
const uiRank = computed(() => rankUiActions(rows.value));
const refreshTip = computed(() => `只读扫描，不含消息内容 · 每 ${status.value?.intervalMinutes ?? 60} 分钟`);

const detail = computed(() => rows.value.find(row => row.user === detailUser.value) || null);
const detailTrend = computed(() => report.value && detail.value ? trend(report.value, days.value, 'userMessages', detail.value.user) : []);
const detailTrendMax = computed(() => Math.max(1, ...detailTrend.value.map(day => day.value)));
const detailRank = computed(() => detail.value ? rankFeatures([detail.value], 'all', 50) : []);
const detailUi = computed(() => detail.value ? rankUiActions([detail.value], 50) : []);
const detailShare = computed(() => detail.value ? modelShare([detail.value]) : []);
const detailImageModels = computed(() => detail.value ? imageModelUsage(detail.value) : []);
const imageAmountMissing = computed(() => detailImageModels.value.filter(item => item.amount === null).length);
const imageAmountTotal = computed(() => {
  const priced = detailImageModels.value.filter(item => item.amount !== null);
  return priced.length ? priced.reduce((total, item) => total + (item.amount ?? 0), 0) : null;
});
const imageModelColumns: TableColumnData[] = [
  { title: '模型', dataIndex: 'model' },
  { title: '任务', dataIndex: 'jobs', align: 'right', width: 80 },
  { title: '出图', slotName: 'images', align: 'right', width: 80 },
  { title: '金额', slotName: 'amount', align: 'right', width: 90 },
];
const SHARE_COLORS = ['rgb(var(--arcoblue-6))', 'rgb(var(--cyan-5))', 'rgb(var(--orange-5))', 'rgb(var(--purple-5))', 'rgb(var(--green-5))', 'rgb(var(--gray-5))'];

function lastStatus(row: TenantRow) {
  if (row.rangeLastActive === null) return 'normal';
  const age = now.value - row.rangeLastActive;
  return age >= 7 * 86_400_000 ? 'normal' : age <= 2 * 86_400_000 ? 'success' : 'warning';
}
function exportCsv() {
  const search = keyword.value.trim().toLocaleLowerCase();
  const exported = rows.value.filter(row => !search || [row.name, row.user, row.role].some(value => value.toLocaleLowerCase().includes(search)));
  const blob = new Blob([rowsCsv(exported, now.value)], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  const spanName = range.value === -1 ? '昨天' : `近${range.value}天`;
  link.download = `使用统计-${spanName}-${formatMs(now.value).slice(0, 5).replace('-', '')}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
}
const roleKey = computed(() => [...new Set(rows.value.map(row => row.role))].sort().join('\0'));
function columnSort(dataIndex: string): TableColumnData['sortable'] {
  return { sortDirections: ['descend', 'ascend'], sortOrder: sortKey.value === dataIndex ? sortDir.value : '' };
}
function onSorter(dataIndex: string, direction: string) {
  if (direction !== 'ascend' && direction !== 'descend') return;
  sortKey.value = dataIndex;
  sortDir.value = direction;
}
const columns = computed((): TableColumnData[] => {
  const filters = roleKey.value ? roleKey.value.split('\0').map(role => ({ text: role, value: role })) : [];
  return [
  { title: '成员', slotName: 'member', width: 220, fixed: 'left', filterable: { filters, filter: (value: string[], row: TableData) => value.includes(String(row.role)) } },
  { title: '消息', dataIndex: 'userMessages', width: 90, align: 'right', sortable: columnSort('userMessages') },
  { title: '调用', dataIndex: 'toolCalls', slotName: 'calls', width: 100, align: 'right', sortable: columnSort('toolCalls') },
  { title: '出图', dataIndex: 'image2Images', width: 90, align: 'right', sortable: columnSort('image2Images') },
  { title: '活跃天数', dataIndex: 'activeDays', width: 100, align: 'right', sortable: columnSort('activeDays') },
  { title: '最后活跃', dataIndex: 'rangeLastActive', slotName: 'last', width: 150, sortable: columnSort('rangeLastActive') },
  { title: '产出', slotName: 'output', width: 140, align: 'right' },
  { title: '', slotName: 'op', width: 70, fixed: 'right' },
];
});
</script>

<template>
  <div class="toolbar">
    <a-radio-group :model-value="presetValue" type="button" size="small" @change="(value: string | number | boolean) => pickSpan(Number(value))">
      <a-radio v-for="span in mainSpans" :key="span" :value="span">{{ presetLabel(span) }}</a-radio>
    </a-radio-group>
    <a-popover v-if="extraSpans.length" trigger="click" position="bl">
      <a-button size="small" :type="moreLabel === '更多' ? 'secondary' : 'outline'">{{ moreLabel }}</a-button>
      <template #content>
        <div class="usage-more">
          <a-space>
            <a-button v-for="span in extraSpans" :key="span" size="small" :type="range === span ? 'primary' : 'outline'" @click="pickSpan(span)">{{ span }}天</a-button>
          </a-space>
        </div>
      </template>
    </a-popover>
    <span class="toolbar-count">
      <a-space>
        <a-tooltip :content="refreshTip">
          <a-button size="small" :loading="status?.running" :disabled="!status?.configured" @click="refresh"><template #icon><IconRefresh /></template>{{ status?.running ? '扫描中' : '刷新' }}</a-button>
        </a-tooltip>
        <a-button size="small" :disabled="!report" @click="exportCsv"><template #icon><IconDownload /></template>导出</a-button>
      </a-space>
    </span>
  </div>

  <a-alert v-if="error" type="error" class="section-alert" :title="error" />
  <a-alert v-if="status && !status.configured" type="warning" class="section-alert" title="还没有配置租户目录">config.yaml 填写 <span class="mono">usage.tenant_root</span> 后重启。</a-alert>
  <a-alert v-if="status?.error" type="error" class="section-alert" :title="'扫描失败：' + status.error" />
  <a-spin v-if="status?.configured && !report" :loading="status.running" class="usage-empty" tip="首次扫描中">
    <a-empty v-if="!status.running" description="还没有扫描结果，点“刷新”开始" />
  </a-spin>

  <template v-if="report">
    <a-alert v-if="report.warnings.length" type="warning" class="section-alert" :title="report.warnings.length + ' 条扫描警告'">
      <div v-for="(line, index) in report.warnings" :key="index">{{ line }}</div>
    </a-alert>
    <div class="stats-grid cols-3">
      <a-card v-for="stat in statsCards" :key="stat.label" :bordered="false">
        <div class="stat-top"><span>{{ stat.label }}</span></div>
        <div class="stat-value">{{ stat.value }}</div><div class="stat-hint">{{ stat.hint }}</div>
      </a-card>
    </div>

    <a-card title="每日消息" :bordered="false" class="usage-card">
      <div class="usage-trend">
        <div v-for="day in trendData" :key="day.date" class="usage-trend-col" :class="{ weekend: day.weekend }" :data-tip="day.label + '：' + fmt(day.value) + ' 条消息'">
          <div class="usage-trend-bar" :style="{ height: day.value / trendMax * 100 + '%' }" />
        </div>
      </div>
      <div class="usage-trend-axis"><span v-for="(day, i) in trendData" :key="day.date">{{ (trendData.length - 1 - i) % axisEvery === 0 ? day.label : '' }}</span></div>
    </a-card>

    <a-card v-if="attentionItems.length" title="待关注" :bordered="false" class="section-card">
      <template #extra><a-space size="small"><span class="secondary small">显示</span><a-switch v-model="showAttention" size="small" /></a-space></template>
      <template v-if="showAttention">
        <button v-for="item in attentionItems" :key="item.kind" type="button" class="attention" :class="{ 'is-on': focus === item.kind }" @click="toggleFocus(item.kind)">
          <IconExclamationCircle /><div><strong>{{ item.title }}</strong><p>{{ item.text }}</p></div>
        </button>
      </template>
    </a-card>

    <a-card title="租户明细" :bordered="false" class="section-card">
      <div class="toolbar">
        <a-input-search v-model="keyword" class="search-input" placeholder="搜索成员 / 登录名 / 角色" allow-clear />
        <a-space size="small" class="secondary small"><a-switch v-model="showUnopened" size="small" />显示未开通</a-space>
        <span class="toolbar-count">{{ filtered.length }} 位成员</span>
      </div>
      <a-table :data="filtered" :columns="columns" row-key="user" :bordered="false" :pagination="{ pageSize: 20 }" :scroll="{ x: 980 }" size="small" @sorter-change="onSorter">
        <template #member="{ record }"><div class="member-cell"><a-avatar :size="30">{{ record.name.slice(-1) }}</a-avatar><div class="usage-member"><div class="table-name">{{ record.name }} <a-tag size="small">{{ record.role }}</a-tag></div><div class="secondary small mono">{{ record.user }}</div></div></div></template>
        <template #calls="{ record }">{{ fmt(record.toolCalls) }}<div v-if="record.toolErrors" class="danger-text small">错 {{ record.toolErrors }}</div></template>
        <template #last="{ record }"><a-badge :status="lastStatus(record)" :text="rangeLastActiveText(record.rangeLastActive, record.hasData, now)" /></template>
        <template #output="{ record }">{{ record.image2Images }} 图<div class="secondary small">套图 {{ record.productOk }}<span :class="{ 'danger-text': record.productFailed }"> / {{ record.productFailed }}</span> · 剪辑 {{ record.scriptCutTasks }}</div></template>
        <template #op="{ record }"><a-button type="text" size="small" @click="detailUser = record.user">详情</a-button></template>
      </a-table>
    </a-card>

    <a-card title="功能排行" :bordered="false" class="section-card usage-card">
      <template #extra>
        <a-radio-group v-model="rankTab" type="button" size="small">
          <a-radio value="biz">业务</a-radio><a-radio value="all">全部</a-radio><a-radio value="tool">工具</a-radio><a-radio value="skill">技能</a-radio>
        </a-radio-group>
      </template>
      <div class="usage-rank head"><span /><span>功能</span><span class="usage-rank-track-head" /><span class="num">次数</span><span class="num">出错率</span><span class="num usage-rank-tenants">租户</span></div>
      <div v-for="(item, i) in rank" :key="item.id" class="usage-rank">
        <span class="usage-rank-no">{{ i + 1 }}</span>
        <a-tooltip :content="item.id"><span class="usage-rank-name">{{ item.label }}</span></a-tooltip>
        <div class="usage-rank-track"><div :style="{ width: item.pct + '%' }" /></div>
        <span class="num">{{ fmt(item.count) }}<small class="secondary"> {{ Math.round(item.pct) }}%</small></span>
        <span class="num" :class="{ 'danger-text': item.rate >= 0.08 }">{{ (item.rate * 100).toFixed(1) }}%</span>
        <span class="num secondary usage-rank-tenants">{{ item.tenants }} / {{ totals.opened }}</span>
      </div>
      <a-button v-if="rankAll.length > 5" type="text" size="small" @click="rankOpen = !rankOpen">{{ rankOpen ? '收起' : `其余 ${rankAll.length - 5} 条` }}</a-button>
      <a-empty v-if="!rankAll.length" description="无调用记录" />
    </a-card>

    <a-card title="界面操作" :bordered="false" class="usage-card section-card">
      <template #extra><span class="secondary small">按钮点击，不含新建任务</span></template>
      <div class="usage-rank usage-rank-ui head"><span /><span>操作</span><span class="usage-rank-track-head" /><span class="num">次数</span><span class="num usage-rank-tenants">租户</span></div>
      <div v-for="(item, i) in uiRank" :key="item.id" class="usage-rank usage-rank-ui">
        <span class="usage-rank-no">{{ i + 1 }}</span>
        <a-tooltip :content="item.id"><span class="usage-rank-name">{{ item.label }}</span></a-tooltip>
        <div class="usage-rank-track"><div :style="{ width: item.pct + '%' }" /></div>
        <span class="num">{{ fmt(item.count) }}</span>
        <span class="num secondary usage-rank-tenants">{{ item.tenants }} / {{ totals.opened }}</span>
      </div>
      <a-empty v-if="!uiRank.length" description="无界面操作记录" />
    </a-card>
  </template>

  <a-drawer :visible="!!detail" :width="640" :footer="false" unmount-on-close @cancel="detailUser = null">
    <template #title><span v-if="detail">{{ detail.name }} <span class="secondary small mono">{{ detail.user }} · {{ detail.role }}</span></span></template>
    <template v-if="detail">
      <div class="usage-drawer-stats">
        <div><span class="secondary small">消息</span><strong>{{ fmt(detail.userMessages) }}</strong></div>
        <div><span class="secondary small">调用</span><strong>{{ fmt(detail.toolCalls) }}</strong></div>
        <div><span class="secondary small">活跃天数</span><strong>{{ detail.activeDays }}</strong></div>
        <div><span class="secondary small">最后活跃</span><strong class="usage-drawer-text">{{ rangeLastActiveText(detail.rangeLastActive, detail.hasData, now) }}</strong></div>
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
      <a-empty v-if="!detailRank.length" description="无使用记录" />
      <div class="usage-drawer-section">界面操作</div>
      <div v-for="item in detailUi" :key="item.id" class="usage-rank usage-rank-compact">
        <span class="usage-rank-name">{{ item.label }}</span>
        <div class="usage-rank-track"><div :style="{ width: item.pct + '%' }" /></div>
        <span class="num">{{ item.count }}</span>
      </div>
      <a-empty v-if="!detailUi.length" description="无界面操作记录" />
      <div class="usage-drawer-section">图片生成模型</div>
      <p v-if="detailImageModels.length && !detail.imageCountsVerified" class="secondary small">旧报告无法确认成功张数，请重新扫描。</p>
      <a-table v-if="detailImageModels.length" :data="detailImageModels" :columns="imageModelColumns" row-key="model" :pagination="false" :bordered="false" size="small">
        <template #images="{ record }">{{ record.images === null ? '待确认' : fmt(record.images) }}</template>
        <template #amount="{ record }">{{ record.amount === null ? '—' : formatYuan(record.amount) }}</template>
      </a-table>
      <div v-if="detailImageModels.length" class="secondary small usage-image-total">{{ imageAmountMissing ? '已知费用' : '合计' }} {{ imageAmountTotal === null ? '—' : formatYuan(imageAmountTotal) }}<template v-if="imageAmountMissing"> · {{ imageAmountMissing }} 个模型单价或张数未知</template></div>
      <a-empty v-else description="所选时间内没有图片生成任务" />
      <template v-if="detailShare.length">
        <div class="usage-drawer-section">对话模型占比</div>
        <div class="usage-share"><span v-for="(item, i) in detailShare" :key="item.id" :style="{ width: item.pct + '%', background: SHARE_COLORS[i % SHARE_COLORS.length] }" /></div>
        <div class="usage-legend"><div v-for="(item, i) in detailShare" :key="item.id"><i :style="{ background: SHARE_COLORS[i % SHARE_COLORS.length] }" /><b class="mono">{{ item.id }}</b><em>{{ item.pct.toFixed(0) }}%</em></div></div>
      </template>
    </template>
  </a-drawer>
</template>

<style scoped>
.usage-empty { display: block; padding: 60px 0; }
.toolbar-count { margin-left: auto; }
</style>
