<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { Message } from '@arco-design/web-vue';
import PageHead from '../components/PageHead.vue';
import { api, send, ApiError } from '../api';
import type { FeedbackItem, FeedbackReport, FeedbackStatus, FeedbackTally } from '../types';
import { FEEDBACK_CATEGORIES, FEEDBACK_STATUSES, categoryLabel, download, feedbackImageSource, statusOf, toCsv, toJsonl, verdictLabel } from '../feedback';

const report = ref<FeedbackReport | null>(null);
const loading = ref(false);
const error = ref('');
const filters = reactive({ q: '', tenant: '', kind: '', rating: '', category: '', status: '', tag: '', model: '' });
const range = ref<string[]>([]);
const advancedFiltersOpen = ref(false);
const page = ref(1);
const pageSize = ref(20);
const exporting = ref(false);
let pending: AbortController | undefined;

function query(): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value.trim()) params.set(key, value.trim());
  if (range.value.length === 2) {
    params.set('from', String(new Date(`${range.value[0]}T00:00:00+08:00`).getTime()));
    params.set('to', String(new Date(`${range.value[1]}T23:59:59.999+08:00`).getTime()));
  }
  return params;
}

async function refresh() {
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  loading.value = true;
  error.value = '';
  const params = query();
  params.set('offset', String((page.value - 1) * pageSize.value));
  params.set('limit', String(pageSize.value));
  try {
    const value = await api<FeedbackReport>('/api/baoluo/feedback?' + params, { signal: controller.signal });
    if (!controller.signal.aborted) report.value = value;
  } catch (cause) {
    if (!controller.signal.aborted) {
      report.value = null;
      error.value = cause instanceof Error ? cause.message : '反馈数据读取失败';
    }
  } finally {
    if (pending === controller) loading.value = false;
  }
}
let typing: ReturnType<typeof setTimeout> | undefined;
watch([() => ({ ...filters }), range], () => {
  clearTimeout(typing);
  typing = setTimeout(() => { page.value = 1; void refresh(); }, 250);
}, { deep: true });
onMounted(refresh);
onBeforeUnmount(() => { pending?.abort(); detailPending?.abort(); clearTimeout(typing); });
function changePage(value: number) { page.value = value; void refresh(); }
function changePageSize(value: number) { pageSize.value = value; page.value = 1; void refresh(); }

const stats = computed(() => report.value?.stats);
const rate = computed(() => stats.value?.positiveRate == null ? null : Math.round(stats.value.positiveRate * 100));
const issues = computed(() => (report.value?.tenants || []).filter(item => item.error || item.invalidLines > 0));
const unrecorded = computed(() => (report.value?.tenants || []).filter(item => !item.recorded && !item.error).length);
const advancedFilterCount = computed(() => [filters.kind, filters.category, filters.status, filters.tag, filters.model].filter(Boolean).length);
const dailyMax = computed(() => Math.max(1, ...(stats.value?.daily || []).map(total)));
const total = (row: FeedbackTally) => row.positive + row.negative + row.session + (row.product || 0);
const rowRate = (row: FeedbackTally) => row.positive + row.negative === 0 ? '—' : `${Math.round(row.positive / (row.positive + row.negative) * 100)}%`;
const time = (value?: number) => value === undefined ? '—' : new Date(value).toLocaleString('zh-CN', { hour12: false });
const tenantLabel = (item: { tenant: string; tenantName: string }) => item.tenantName ? `${item.tenantName} · ${item.tenant}` : item.tenant;

// ── detail drawer ────────────────────────────────────────────────────────────
const selected = ref<FeedbackItem | null>(null);
const detailLoading = ref(false);
const detailReady = ref(false);
const detailError = ref('');
let detailPending: AbortController | undefined;
const saving = ref(false);
const form = reactive<{ status: FeedbackStatus; tags: string[]; remark: string }>({ status: 'new', tags: [], remark: '' });
function fill(item: FeedbackItem) {
  selected.value = item;
  Object.assign(form, { status: item.triage.status, tags: [...item.triage.tags], remark: item.triage.remark });
}
async function open(row: FeedbackItem) {
  detailPending?.abort();
  const controller = new AbortController();
  detailPending = controller;
  fill(row);
  detailReady.value = false;
  detailError.value = '';
  detailLoading.value = true;
  try {
    const item = await api<FeedbackItem>('/api/baoluo/feedback/item?key=' + encodeURIComponent(row.key), { signal: controller.signal });
    if (!controller.signal.aborted) { fill(item); detailReady.value = true; }
  } catch (cause) {
    if (!controller.signal.aborted) detailError.value = cause instanceof Error ? cause.message : '反馈详情读取失败';
  } finally {
    if (detailPending === controller) detailLoading.value = false;
  }
}
function closeDetail() {
  detailPending?.abort();
  detailPending = undefined;
  selected.value = null;
  detailLoading.value = false;
}
async function save() {
  const item = selected.value;
  if (!item || !detailReady.value) return;
  saving.value = true;
  try {
    const result = await send<{ triage: FeedbackItem['triage'] }>('PUT', '/api/baoluo/feedback/triage', {
      key: item.key, status: form.status, tags: form.tags, remark: form.remark, expected: item.triage.revision,
    });
    fill({ ...item, triage: result.triage });
    Message.success('处理状态已保存');
    void refresh();
  } catch (cause) {
    Message.error(cause instanceof Error ? cause.message : '保存失败');
    if (cause instanceof ApiError && (cause.status === 409 || cause.status === 428)) await open(item);
  } finally {
    saving.value = false;
  }
}

// ── export ───────────────────────────────────────────────────────────────────
async function exportAs(format: 'jsonl' | 'csv') {
  exporting.value = true;
  try {
    const { items } = await api<{ items: FeedbackItem[] }>('/api/baoluo/feedback/export?' + query());
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === 'jsonl') download(`feedback-${stamp}.jsonl`, toJsonl(items), 'application/x-ndjson;charset=utf-8');
    else download(`feedback-${stamp}.csv`, toCsv(items), 'text/csv;charset=utf-8');
    Message.success(`已导出 ${items.length} 条`);
  } catch (cause) {
    Message.error(cause instanceof Error ? cause.message : '导出失败');
  } finally {
    exporting.value = false;
  }
}
</script>

<template>
  <PageHead title="反馈与评价" description="查看并处理成员反馈，数据仅保存在本机。">
    <a-space>
      <a-dropdown @select="(value: any) => exportAs(value)">
        <a-button :loading="exporting">导出当前筛选</a-button>
        <template #content><a-doption value="jsonl">JSONL（含完整问答）</a-doption><a-doption value="csv">CSV（表格）</a-doption></template>
      </a-dropdown>
      <a-button :loading="loading" @click="refresh">刷新</a-button>
    </a-space>
  </PageHead>
  <a-alert v-if="error" type="warning" class="section-alert" title="反馈数据暂时不可用">
    {{ error }}
    <template #action><a-space><a-button size="small" @click="refresh">重试</a-button><router-link to="/projects">查看项目服务</router-link></a-space></template>
  </a-alert>
  <a-spin v-else-if="loading && !report" tip="正在读取反馈台账…" style="display:block;padding:60px;text-align:center" />
  <template v-if="report && stats">
    <a-alert v-if="issues.length" type="warning" class="section-alert" :title="issues.length + ' 个租户的台账读取不完整'">
      {{ issues.map(item => (item.displayName || item.user) + '：' + (item.error || item.invalidLines + ' 行无法解析，已跳过')).join('；') }}
    </a-alert>
    <div class="stats-grid">
      <a-card :bordered="false"><a-statistic title="反馈总数" :value="stats.total" /></a-card>
      <a-card :bordered="false"><a-statistic title="好评 / 差评" :value="stats.positive"><template #suffix> / {{ stats.negative }}</template></a-statistic></a-card>
      <a-card :bordered="false"><a-statistic v-if="rate !== null" title="好评率" :value="rate" suffix="%" /><div v-else class="arco-statistic"><div class="arco-statistic-title">好评率</div><div class="arco-statistic-content"><span class="arco-statistic-value">—</span></div></div></a-card>
      <a-card :bordered="false"><a-statistic title="会话反馈" :value="stats.session" /></a-card>
      <a-card :bordered="false"><a-statistic title="产品反馈" :value="stats.product || 0" /></a-card>
      <a-card :bordered="false"><a-statistic title="待处理" :value="stats.byStatus.new" /></a-card>
    </div>
    <a-card :bordered="false" class="section-card">
      <a-tabs default-active-key="category" size="small">
        <a-tab-pane key="category" title="按分类">
          <a-table :data="stats.byCategory" row-key="category" :pagination="false" :bordered="false" size="small">
            <template #columns>
              <a-table-column title="分类"><template #cell="{record}">{{ categoryLabel(record.category) }}</template></a-table-column>
              <a-table-column title="好评" data-index="positive" :width="90" /><a-table-column title="差评" data-index="negative" :width="90" />
              <a-table-column title="会话反馈" data-index="session" :width="100" />
              <a-table-column title="产品反馈" :width="100"><template #cell="{record}">{{ record.product || 0 }}</template></a-table-column>
              <a-table-column title="好评率" :width="90"><template #cell="{record}">{{ rowRate(record) }}</template></a-table-column>
            </template>
          </a-table>
        </a-tab-pane>
        <a-tab-pane key="tenant" title="按租户">
          <a-table :data="stats.byTenant" row-key="user" :pagination="false" :bordered="false" size="small">
            <template #columns>
              <a-table-column title="租户"><template #cell="{record}">{{ record.displayName ? record.displayName + ' · ' + record.user : record.user }}</template></a-table-column>
              <a-table-column title="好评" data-index="positive" :width="90" /><a-table-column title="差评" data-index="negative" :width="90" />
              <a-table-column title="会话反馈" data-index="session" :width="100" />
              <a-table-column title="产品反馈" :width="100"><template #cell="{record}">{{ record.product || 0 }}</template></a-table-column>
              <a-table-column title="好评率" :width="90"><template #cell="{record}">{{ rowRate(record) }}</template></a-table-column>
            </template>
          </a-table>
        </a-tab-pane>
        <a-tab-pane key="model" title="按模型">
          <a-table :data="stats.byModel" row-key="model" :pagination="false" :bordered="false" size="small">
            <template #columns>
              <a-table-column title="模型" data-index="model" />
              <a-table-column title="好评" data-index="positive" :width="90" /><a-table-column title="差评" data-index="negative" :width="90" />
              <a-table-column title="好评率" :width="90"><template #cell="{record}">{{ rowRate(record) }}</template></a-table-column>
            </template>
            <template #empty><a-empty description="暂无带模型信息的评价" /></template>
          </a-table>
        </a-tab-pane>
        <a-tab-pane key="daily" title="每日趋势">
          <div v-if="stats.daily.length" class="feedback-daily">
            <div v-for="day in stats.daily" :key="day.date" class="feedback-day">
              <span class="secondary small feedback-day-date">{{ day.date }}</span>
              <div class="feedback-day-bar">
                <span class="feedback-seg positive" :style="{width: day.positive / dailyMax * 100 + '%'}" />
                <span class="feedback-seg negative" :style="{width: day.negative / dailyMax * 100 + '%'}" />
                <span class="feedback-seg session" :style="{width: day.session / dailyMax * 100 + '%'}" />
                <span class="feedback-seg product" :style="{width: (day.product || 0) / dailyMax * 100 + '%'}" />
              </div>
              <span class="small">{{ total(day) }}（好 {{ day.positive }} / 差 {{ day.negative }} / 会话 {{ day.session }} / 产品 {{ day.product || 0 }}）</span>
            </div>
          </div>
          <a-empty v-else description="暂无数据" />
        </a-tab-pane>
      </a-tabs>
    </a-card>
  </template>
  <a-card v-if="report" :bordered="false" class="section-card">
    <div class="toolbar">
      <a-input v-model="filters.q" allow-clear class="search-input" placeholder="搜索备注、提问、回答、会话标题或处理说明" aria-label="搜索反馈" />
      <a-select v-model="filters.tenant" allow-search class="filter-input" aria-label="筛选租户">
        <a-option value="">全部租户</a-option>
        <a-option v-for="item in report.tenants" :key="item.user" :value="item.user">{{ item.displayName ? item.displayName + ' · ' + item.user : item.user }}</a-option>
      </a-select>
      <a-select v-model="filters.rating" class="filter-input" aria-label="筛选评价">
        <a-option value="">全部评价</a-option><a-option value="positive">好评</a-option><a-option value="negative">差评</a-option>
      </a-select>
      <a-range-picker v-model="range" value-format="YYYY-MM-DD" class="filter-input" aria-label="筛选提交日期" />
      <a-button type="outline" :aria-expanded="advancedFiltersOpen" aria-controls="feedback-advanced-filters" @click="advancedFiltersOpen = !advancedFiltersOpen">
        {{ advancedFiltersOpen ? '收起筛选' : '更多筛选' }}<span v-if="advancedFilterCount" class="active-filter-count">已选 {{ advancedFilterCount }}</span>
      </a-button>
      <div v-if="advancedFiltersOpen" id="feedback-advanced-filters" class="feedback-advanced-filters">
      <a-select v-model="filters.kind" class="filter-input" aria-label="筛选类型">
        <a-option value="">全部类型</a-option><a-option value="message">消息评价</a-option><a-option value="session">会话反馈</a-option><a-option value="product">产品反馈</a-option>
      </a-select>
      <a-select v-model="filters.category" class="filter-input" aria-label="筛选分类">
        <a-option value="">全部分类</a-option><a-option value="none">未分类</a-option>
        <a-option v-for="(label, id) in FEEDBACK_CATEGORIES" :key="id" :value="id">{{ label }}</a-option>
      </a-select>
      <a-select v-model="filters.status" class="filter-input" aria-label="筛选处理状态">
        <a-option value="">全部处理状态</a-option>
        <a-option v-for="item in FEEDBACK_STATUSES" :key="item.value" :value="item.value">{{ item.label }}</a-option>
      </a-select>
      <a-select v-model="filters.tag" allow-search class="filter-input" aria-label="筛选标签">
        <a-option value="">全部标签</a-option><a-option v-for="tag in report.tags" :key="tag" :value="tag">{{ tag }}</a-option>
      </a-select>
      <a-select v-model="filters.model" allow-search class="filter-input" aria-label="筛选模型">
        <a-option value="">全部模型</a-option><a-option v-for="model in report.models" :key="model" :value="model">{{ model }}</a-option>
      </a-select>
      </div>
      <span class="toolbar-count">{{ report.total }} 条</span>
    </div>
    <a-table :data="report.items" row-key="key" :loading="loading" :bordered="false" :scroll="{x:1200}"
      :pagination="{ total: report.total, current: page, pageSize, showPageSize: true, pageSizeOptions: [20, 50, 100] }"
      @page-change="changePage" @page-size-change="changePageSize">
      <template #columns>
        <a-table-column title="时间" :width="170"><template #cell="{record}">{{ time(record.updatedAt) }}</template></a-table-column>
        <a-table-column title="租户" :width="150"><template #cell="{record}">{{ tenantLabel(record) }}</template></a-table-column>
        <a-table-column title="类型 / 评价" :width="110"><template #cell="{record}">
          <a-tag :color="record.kind === 'product' ? 'purple' : record.kind === 'session' ? 'arcoblue' : record.rating === 'positive' ? 'green' : 'red'">{{ verdictLabel(record) }}</a-tag>
        </template></a-table-column>
        <a-table-column title="分类" :width="130"><template #cell="{record}">{{ categoryLabel(record.category) }}</template></a-table-column>
        <a-table-column title="内容" :width="380"><template #cell="{record}">
          <div v-if="record.note" class="table-name">{{ record.note }}</div>
          <div v-if="record.kind === 'product' && record.hasScreenshot" class="secondary small">附截图</div>
          <div v-if="record.prompt" class="secondary small">问：{{ record.prompt }}</div>
          <div v-if="record.response" class="secondary small">答：{{ record.response }}</div>
        </template></a-table-column>
        <a-table-column title="模型" data-index="model" :width="150" />
        <a-table-column title="处理" :width="160"><template #cell="{record}">
          <a-tag :color="statusOf(record.triage.status).color">{{ statusOf(record.triage.status).label }}</a-tag>
          <a-tag v-for="tag in record.triage.tags" :key="tag" size="small">{{ tag }}</a-tag>
        </template></a-table-column>
        <a-table-column title="详情" :width="80" fixed="right"><template #cell="{record}"><a-button size="small" type="text" @click="open(record)">查看</a-button></template></a-table-column>
      </template>
      <template #empty><a-empty description="没有符合条件的反馈" /></template>
    </a-table>
    <div class="secondary small">更新于 {{ time(report.generatedAt) }}<template v-if="unrecorded"> · {{ unrecorded }} 个租户暂无反馈记录</template></div>
  </a-card>
  <a-drawer :visible="selected !== null" :width="720" title="反馈详情" :footer="false" @cancel="closeDetail">
    <a-spin v-if="selected" :loading="detailLoading" style="display:block">
      <a-alert v-if="detailError" type="warning" :title="detailError">
        <template #action><a-button size="small" @click="open(selected!)">重试</a-button></template>
      </a-alert>
      <a-descriptions :column="2" size="small" :data="[
        {label:'类型 / 评价',value:verdictLabel(selected)},
        {label:'分类',value:categoryLabel(selected.category)},
        {label:'租户',value:tenantLabel(selected)},
        {label:'提交时间',value:time(selected.createdAt)},
        ...(selected.kind === 'product' ? [] : [
          {label:'会话标题',value:selected.sessionTitle || '—'},
          {label:'模型',value:selected.model ? (selected.provider ? selected.provider + ' / ' : '') + selected.model : '—'},
          {label:'用到的工具',value:selected.tools?.join('、') || '—'},
          {label:'会话 ID',value:selected.sessionId || '—'},
        ]),
      ]" />
      <h4>用户备注</h4>
      <div class="feedback-text">{{ selected.note || '（未填写）' }}</div>
      <template v-if="selected.kind === 'product'">
        <template v-if="feedbackImageSource(selected.screenshot)">
          <h4>附带截图</h4>
          <img :src="feedbackImageSource(selected.screenshot)" alt="产品反馈截图" class="feedback-screenshot" />
        </template>
      </template>
      <template v-else>
      <h4>提问<span v-if="selected.promptTruncated" class="secondary small">（已截断）</span></h4>
      <div class="feedback-text">{{ selected.prompt || '（台账中没有这轮提问）' }}</div>
      <h4>回答<span v-if="selected.responseTruncated" class="secondary small">（已截断）</span></h4>
      <div class="feedback-text">{{ selected.response || '（台账中没有这轮回答）' }}</div>
      </template>
      <a-divider />
      <h4>处理</h4>
      <a-form :model="form" layout="vertical">
        <a-form-item label="处理状态">
          <a-radio-group v-model="form.status" type="button">
            <a-radio v-for="item in FEEDBACK_STATUSES" :key="item.value" :value="item.value">{{ item.label }}</a-radio>
          </a-radio-group>
        </a-form-item>
        <a-form-item label="标签（最多 10 个，回车新建）">
          <a-select v-model="form.tags" multiple allow-create allow-clear :limit="10" placeholder="例如：商品套图、得物、出图质量">
            <a-option v-for="tag in report?.tags || []" :key="tag" :value="tag">{{ tag }}</a-option>
          </a-select>
        </a-form-item>
        <a-form-item label="处理说明">
          <a-textarea v-model="form.remark" :max-length="2000" show-word-limit :auto-size="{minRows:3,maxRows:8}" placeholder="记录判断、对应的需求或改进措施" />
        </a-form-item>
        <a-space>
          <a-button type="primary" :loading="saving" :disabled="!detailReady" @click="save">保存处理</a-button>
          <span v-if="selected.triage.updatedBy" class="secondary small">上次由 {{ selected.triage.updatedBy }} 于 {{ time(selected.triage.updatedAt) }} 处理</span>
        </a-space>
      </a-form>
    </a-spin>
  </a-drawer>
</template>

<style scoped>
.feedback-advanced-filters { display: flex; align-items: center; flex-wrap: wrap; flex-basis: 100%; gap: 12px; }
.active-filter-count { margin-left: 6px; color: var(--color-text-3); font-size: 12px; }
.feedback-text { white-space: pre-wrap; word-break: break-word; background: var(--color-fill-2); border-radius: 4px; padding: 8px 12px; max-height: 320px; overflow: auto; margin-bottom: 12px; }
.feedback-daily { display: grid; gap: 6px; }
.feedback-day { display: grid; grid-template-columns: 96px 1fr auto; align-items: center; gap: 12px; }
.feedback-day-bar { display: flex; height: 10px; background: var(--color-fill-2); border-radius: 5px; overflow: hidden; }
.feedback-seg.positive { background: rgb(var(--green-6)); }
.feedback-seg.negative { background: rgb(var(--red-6)); }
.feedback-seg.session { background: rgb(var(--arcoblue-6)); }
.feedback-seg.product { background: rgb(var(--purple-6)); }
.feedback-screenshot { display: block; max-width: 100%; max-height: 420px; object-fit: contain; margin-bottom: 12px; }
</style>
