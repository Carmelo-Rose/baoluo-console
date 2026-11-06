<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import PageHead from '../components/PageHead.vue';
import { api, ApiError, send } from '../api';
import type { ProductTemplateUsage, ProductTemplateUsageReport } from '../types';

const report = ref<ProductTemplateUsageReport | null>(null);
const loading = ref(false);
const error = ref('');
const keyword = ref('');
const tenant = ref('');
const useStatus = ref('all');
const release = ref('all');
const selectedId = ref<string | null>(null);
const creatorOpen = ref(false);
const creatorTarget = ref<ProductTemplateUsage | null>(null);
const creatorDraft = ref('');
const creatorError = ref('');
let pending: AbortController | undefined;

async function refresh() {
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  loading.value = true;
  error.value = '';
  try {
    const value = await api<ProductTemplateUsageReport>('/api/baoluo/product-template-usage', { signal: controller.signal });
    if (!controller.signal.aborted) {
      report.value = value;
      if (tenant.value && !value.tenants.some(item => item.user === tenant.value)) tenant.value = '';
    }
  } catch (cause) {
    if (!controller.signal.aborted) {
      report.value = null;
      error.value = cause instanceof Error ? cause.message : '统计数据读取失败';
    }
  } finally {
    if (pending === controller) loading.value = false;
  }
}
onMounted(refresh);
onBeforeUnmount(() => pending?.abort());

const scoped = computed(() => (report.value?.templates || []).filter(row => release.value === 'all' || row.release === release.value).map(row => {
  if (!tenant.value) return row;
  const usage = row.tenants.find(item => item.user === tenant.value);
  return { ...row, useCount: usage?.useCount || 0, tenantCount: usage ? 1 : 0,
    firstUsedAt: usage?.firstUsedAt ?? null, lastUsedAt: usage?.lastUsedAt ?? null, tenants: usage ? [usage] : [] };
}).sort((a, b) => b.useCount - a.useCount || a.workflowId.localeCompare(b.workflowId)));
const selected = computed(() => scoped.value.find(row => row.workflowId === selectedId.value) || null);
const filtered = computed(() => scoped.value.filter(row => {
  const search = keyword.value.trim().toLocaleLowerCase();
  return (!search || [row.name, row.workflowId, row.brand, row.category].some(value => value.toLocaleLowerCase().includes(search)))
    && (useStatus.value === 'all' || (useStatus.value === 'unused' ? row.useCount === 0 && row.available === true : row.useCount > 0));
}));
const totals = computed(() => ({
  uses: scoped.value.reduce((sum, row) => sum + row.useCount, 0),
  used: scoped.value.filter(row => row.useCount > 0).length,
  unused: scoped.value.filter(row => row.available === true && row.useCount === 0).length,
  tenants: new Set(scoped.value.flatMap(row => row.tenants.map(item => item.user))).size,
}));
const issues = computed(() => (report.value?.tenants || []).filter(item => (!tenant.value || item.user === tenant.value) && item.error));
const inspirationRows = computed(() => (report.value?.imageInspirations ?? []).flatMap(item => {
  if (tenant.value && item.user !== tenant.value) return [];
  return item.entries.map((entry, index) => ({
    key: `${item.user}:${entry.origin}:${entry.id}:${index}`,
    user: item.user, displayName: item.displayName, label: entry.name.trim() || entry.id, id: entry.id,
    origin: entry.origin, count: entry.count, updatedAt: entry.updatedAt,
  }));
}).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'zh') || a.user.localeCompare(b.user)));
const inspirationIssues = computed(() => (report.value?.imageInspirations ?? []).filter(item =>
  (!tenant.value || item.user === tenant.value) && item.error));
const inspirationTime = (value: string) => {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? value : new Date(parsed).toLocaleString('zh-CN', { hour12: false });
};
const originLabel = (origin: 'builtin' | 'saved') => origin === 'builtin' ? '内置' : '自存';
const unrecorded = computed(() => (report.value?.tenants || []).filter(item =>
  (!tenant.value || item.user === tenant.value) && !item.recorded && !item.error).length);
const time = (value: number | null) => value === null ? '—' : new Date(value).toLocaleString('zh-CN', { hour12: false });
const releaseLabel = (value: ProductTemplateUsage['release']) => value === 'stable' ? '正式' : value === 'beta' ? 'Beta 实验' : '—';

function editCreator(row: ProductTemplateUsage) {
  creatorTarget.value = row;
  creatorDraft.value = row.creator || '';
  creatorError.value = '';
  creatorOpen.value = true;
}
async function saveCreator(): Promise<boolean> {
  if (!creatorTarget.value) return false;
  try {
    await send('PUT', '/api/baoluo/product-template-usage/' + encodeURIComponent(creatorTarget.value.workflowId) + '/creator',
      { creator: creatorDraft.value.trim() });
    await refresh();
    return true;
  } catch (cause) {
    creatorError.value = cause instanceof Error ? cause.message : '创建者保存失败';
    if (cause instanceof ApiError && cause.status === 409) await refresh();
    return false;
  }
}
</script>

<template>
  <PageHead title="商品模板统计" description="比较模板使用频率，查看哪些租户使用过、哪些模板尚未使用。">
    <a-button :loading="loading" @click="refresh">刷新统计</a-button>
  </PageHead>
  <a-alert v-if="error" type="warning" class="section-alert" title="模板统计暂时不可用">
    {{ error }}
    <template #action><a-space><a-button size="small" @click="refresh">重试</a-button><router-link to="/projects">查看项目服务</router-link></a-space></template>
  </a-alert>
  <a-spin v-else-if="loading && !report" tip="正在读取模板使用记录…" style="display:block;padding:60px;text-align:center" />
  <template v-else-if="report">
    <a-alert type="info" class="section-alert" title="统计口径">
      实际启动详情图生成计 1 次，生成失败也计入；预览、仅主图/SKU、自动重试不计数。历史使用量未回填，零次使用不能单独作为下线依据。
    </a-alert>
    <a-alert v-if="report.catalogError" type="warning" class="section-alert" title="模板目录暂时不可用">{{ report.catalogError }}</a-alert>
    <a-alert v-if="report.metadataError" type="warning" class="section-alert" title="模板创建者信息暂时不可用">{{ report.metadataError }}</a-alert>
    <a-alert v-if="issues.length" type="warning" class="section-alert" :title="issues.length + ' 个租户的统计读取失败'">
      {{ issues.map(item => (item.displayName || item.user) + '：' + item.error).join('；') }}。当前合计未包含这些租户。
    </a-alert>
    <div class="stats-grid">
      <a-card :bordered="false"><a-statistic title="累计使用次数" :value="totals.uses" /></a-card>
      <a-card :bordered="false"><a-statistic title="使用过的模板" :value="totals.used" /></a-card>
      <a-card :bordered="false"><a-statistic title="当前零次使用模板" :value="totals.unused" /></a-card>
      <a-card :bordered="false"><a-statistic title="使用租户数" :value="totals.tenants" /></a-card>
    </div>
    <a-card :bordered="false">
      <div class="toolbar">
        <a-input v-model="keyword" allow-clear class="search-input" placeholder="搜索模板名称、ID、品牌或品类" aria-label="搜索模板" />
        <a-select v-model="tenant" allow-search class="filter-input" aria-label="筛选租户">
          <a-option value="">全部租户</a-option>
          <a-option v-for="item in report.tenants" :key="item.user" :value="item.user">{{ item.displayName ? item.displayName + ' · ' + item.user : item.user }}</a-option>
        </a-select>
        <a-select v-model="useStatus" class="filter-input" aria-label="筛选使用状态">
          <a-option value="all">全部使用状态</a-option><a-option value="used">使用过</a-option><a-option value="unused">零次使用</a-option>
        </a-select>
        <a-select v-model="release" class="filter-input" aria-label="筛选模板版本">
          <a-option value="all">全部模板版本</a-option><a-option value="stable">正式</a-option><a-option value="beta">Beta 实验</a-option>
        </a-select>
        <span class="toolbar-count">{{ filtered.length }} 个模板</span>
      </div>
      <a-table :data="filtered" row-key="workflowId" :loading="loading" :bordered="false" :pagination="{pageSize:20}" :scroll="{x:1300}">
        <template #columns>
          <a-table-column title="模板" :width="260"><template #cell="{record}">
            <div class="table-name">{{ record.name }}</div><div class="secondary small">{{ record.workflowId }}</div>
          </template></a-table-column>
          <a-table-column title="品牌 / 品类" :width="160"><template #cell="{record}">{{ [record.brand,record.category].filter(Boolean).join(' / ') || '—' }}</template></a-table-column>
          <a-table-column title="版本" :width="110"><template #cell="{record}">
            <a-tag v-if="record.release" :color="record.release === 'stable' ? 'green' : 'orange'">{{ releaseLabel(record.release) }}</a-tag><span v-else>—</span>
          </template></a-table-column>
          <a-table-column title="模板创建者" :width="170"><template #cell="{record}">
            <div>{{ record.creator || '—' }}</div>
            <a-button type="text" size="small" :disabled="!!report.metadataError" @click="editCreator(record)">{{ record.creator ? '修改创建者' : '填写创建者' }}</a-button>
          </template></a-table-column>
          <a-table-column title="使用次数" data-index="useCount" :width="110" :sortable="{sortDirections:['descend','ascend']}" />
          <a-table-column title="使用租户" data-index="tenantCount" :width="110" :sortable="{sortDirections:['descend','ascend']}" />
          <a-table-column title="最近使用" :width="190"><template #cell="{record}">{{ time(record.lastUsedAt) }}</template></a-table-column>
          <a-table-column title="目录状态" :width="100"><template #cell="{record}">
            <a-tag :color="record.available === true ? 'green' : record.available === false ? 'gray' : 'orange'">{{ record.available === true ? '可选' : record.available === false ? '未上架' : '待确认' }}</a-tag>
          </template></a-table-column>
          <a-table-column title="明细" :width="90" fixed="right"><template #cell="{record}"><a-button size="small" type="text" @click="selectedId = record.workflowId">查看</a-button></template></a-table-column>
        </template>
        <template #empty><a-empty description="没有符合条件的模板" /></template>
      </a-table>
      <div class="secondary small">更新于 {{ time(report.generatedAt) }}<template v-if="unrecorded"> · {{ unrecorded }} 个租户暂无采集记录</template></div>
    </a-card>
    <a-card :bordered="false" class="section-card" title="图片灵感模板">
      <a-alert type="info" class="section-alert" title="统计口径">
        实际发出图片生成且带了该模板计 1 次，生成失败也计入；预览不计。次数来自各租户已有记录，本页只读汇总。
      </a-alert>
      <a-alert v-if="inspirationIssues.length" type="warning" class="section-alert" :title="inspirationIssues.length + ' 个租户的灵感模板统计读取失败'">
        {{ inspirationIssues.map(item => (item.displayName || item.user) + '：' + item.error).join('；') }}。当前列表未包含这些租户。
      </a-alert>
      <div class="secondary small">跟随上方的租户筛选。内置与租户自存模板都列在这里。</div>
      <a-table :data="inspirationRows" row-key="key" :bordered="false" :pagination="{pageSize:20}" :scroll="{x:860}">
        <template #columns>
          <a-table-column title="租户" :width="180"><template #cell="{record}">
            <div>{{ record.displayName || record.user }}</div><div class="secondary small">{{ record.user }}</div>
          </template></a-table-column>
          <a-table-column title="模板" :width="260"><template #cell="{record}">
            <div class="table-name">{{ record.label }}</div><div v-if="record.label !== record.id" class="secondary small">{{ record.id }}</div>
          </template></a-table-column>
          <a-table-column title="来源" :width="100"><template #cell="{record}">
            <a-tag :color="record.origin === 'builtin' ? 'green' : 'arcoblue'">{{ originLabel(record.origin) }}</a-tag>
          </template></a-table-column>
          <a-table-column title="使用次数" data-index="count" :width="110" :sortable="{sortDirections:['descend','ascend']}" />
          <a-table-column title="最近记录" :width="190"><template #cell="{record}">{{ inspirationTime(record.updatedAt) }}</template></a-table-column>
        </template>
        <template #empty><a-empty description="暂无图片灵感模板使用记录" /></template>
      </a-table>
    </a-card>
  </template>
  <a-drawer :visible="selected !== null" :width="640" title="模板使用明细" :footer="false" @cancel="selectedId = null">
    <template v-if="selected">
      <h3>{{ selected.name }}</h3><p class="secondary small">{{ selected.workflowId }}</p>
      <a-descriptions :column="1" :data="[
        {label:'版本',value:releaseLabel(selected.release)},
        {label:'模板创建者',value:selected.creator || '—'},
        {label:'累计使用',value:String(selected.useCount) + ' 次'},
        {label:'首次使用',value:time(selected.firstUsedAt)},
        {label:'最近使用',value:time(selected.lastUsedAt)},
      ]" />
      <a-table :data="selected.tenants" row-key="user" :pagination="false" :bordered="false" class="section-card">
        <template #columns>
          <a-table-column title="租户"><template #cell="{record}"><div>{{ record.displayName || record.user }}</div><div class="secondary small">{{ record.user }}</div></template></a-table-column>
          <a-table-column title="使用次数" data-index="useCount" :width="100" />
          <a-table-column title="最近使用" :width="180"><template #cell="{record}">{{ time(record.lastUsedAt) }}</template></a-table-column>
        </template>
        <template #empty><a-empty description="暂无使用记录" /></template>
      </a-table>
    </template>
  </a-drawer>
  <a-modal v-model:visible="creatorOpen" title="编辑模板创建者" :on-before-ok="saveCreator" ok-text="保存">
    <template v-if="creatorTarget">
      <p>{{ creatorTarget.name }} · {{ creatorTarget.workflowId }}</p>
      <a-alert v-if="creatorError" type="error" :title="creatorError" class="section-alert" />
      <a-form :model="{ creatorDraft }" layout="vertical">
        <a-form-item label="模板创建者" help="自由填写姓名，不需要绑定账号；留空可清除。">
          <a-input v-model="creatorDraft" :max-length="100" allow-clear :input-attrs="{ 'aria-label': '模板创建者姓名' }" />
        </a-form-item>
      </a-form>
    </template>
  </a-modal>
</template>
