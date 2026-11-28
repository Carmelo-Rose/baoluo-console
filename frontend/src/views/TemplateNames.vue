<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Message } from '@arco-design/web-vue';
import PageHead from '../components/PageHead.vue';
import { api, ApiError, send } from '../api';
import type { ProductTemplateNamesReport, ProductTemplateUsageReport, ShelfNameRow, TemplateNameRow } from '../types';

const MAX_LENGTH = 40;
const route = useRoute();
const router = useRouter();
const report = ref<ProductTemplateNamesReport | null>(null);
const usage = ref<ProductTemplateUsageReport | null>(null);
const loading = ref(false);
const error = ref('');
const usageError = ref('');
const editing = ref<{ kind: 'shelf' | 'template'; path: string; original: string } | null>(null);
const draft = ref('');
const saving = ref(false);
const creatorOpen = ref(false);
const creatorTarget = ref<{ workflowId: string; label: string } | null>(null);
const creatorDraft = ref('');
const creatorError = ref('');
let pending: AbortController | undefined;

function settled<T>(promise: Promise<T>) {
  return promise.then(
    value => ({ ok: true as const, value }),
    (cause: unknown) => ({ ok: false as const, cause }),
  );
}
function failureText(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback;
}

async function refresh() {
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  loading.value = true;
  error.value = '';
  const signal = controller.signal;
  const namesPromise = settled(api<ProductTemplateNamesReport>('/api/baoluo/product-template-names', { signal }));
  const usagePromise = settled(api<ProductTemplateUsageReport>('/api/baoluo/product-template-usage', { signal }));
  try {
    const namesResult = await namesPromise;
    if (!signal.aborted) {
      if (namesResult.ok) report.value = namesResult.value;
      else {
        report.value = null;
        error.value = failureText(namesResult.cause, '模板名称读取失败');
      }
    }
    const usageResult = await usagePromise;
    if (!signal.aborted) {
      if (usageResult.ok) {
        usage.value = usageResult.value;
        usageError.value = '';
      } else {
        usage.value = null;
        usageError.value = failureText(usageResult.cause, '模板创建者读取失败');
      }
    }
  } finally {
    if (pending === controller) loading.value = false;
  }
}
onMounted(refresh);
onBeforeUnmount(() => pending?.abort());

const focusId = computed(() => typeof route.query.workflow === 'string' ? route.query.workflow : '');
const visibleShelves = computed(() => {
  const shelves = report.value?.shelves ?? [];
  if (!focusId.value) return shelves;
  return shelves.flatMap(shelf => {
    const templates = shelf.templates.filter(row => row.workflowId === focusId.value);
    return templates.length ? [{ ...shelf, templates }] : [];
  });
});
const located = computed(() => focusId.value !== '' && visibleShelves.value.length > 0);
const focusedUsage = computed(() => usage.value?.templates?.find(row => row.workflowId === focusId.value) ?? null);
const focusMissing = computed(() => focusId.value !== '' && report.value !== null && !report.value.catalogError && visibleShelves.value.length === 0);
const creatorBlocked = computed(() => usage.value === null || usage.value.metadataError !== undefined || usageError.value !== '');
const creatorBlockReason = computed(() => usage.value?.metadataError || usageError.value || '');

const shelfPath = (shelf: ShelfNameRow) =>
  `/api/baoluo/product-template-names/shelves/${encodeURIComponent(shelf.brandId)}/${encodeURIComponent(shelf.categoryId)}`;
const templatePath = (row: TemplateNameRow) => `/api/baoluo/product-template-names/templates/${encodeURIComponent(row.workflowId)}`;
function creatorOf(workflowId: string) {
  return usage.value?.templates?.find(row => row.workflowId === workflowId)?.creator ?? '';
}
function showAll() {
  const query = { ...route.query };
  delete query.workflow;
  void router.replace({ path: route.path, query });
}

function editShelf(shelf: ShelfNameRow) {
  creatorOpen.value = false;
  editing.value = { kind: 'shelf', path: shelfPath(shelf), original: shelf.original };
  draft.value = shelf.name ?? shelf.original;
}
function editTemplate(row: TemplateNameRow) {
  creatorOpen.value = false;
  editing.value = { kind: 'template', path: templatePath(row), original: row.original };
  draft.value = row.name ?? row.original;
}
function openCreator(workflowId: string, label: string) {
  if (creatorBlocked.value) return;
  editing.value = null;
  creatorTarget.value = { workflowId, label };
  creatorDraft.value = creatorOf(workflowId);
  creatorError.value = '';
  creatorOpen.value = true;
}

async function save(path: string, name: string | null, done: string) {
  saving.value = true;
  try {
    await send('PUT', path, { name });
    Message.success(done);
    editing.value = null;
    await refresh();
  } catch (cause) {
    Message.error(cause instanceof Error ? cause.message : '保存失败');
    await refresh();
  } finally {
    saving.value = false;
  }
}
async function confirm() {
  if (editing.value === null) return;
  const name = draft.value.trim();
  if (name === '') { Message.warning('名称不能为空；要用回原名请点“恢复默认”'); return; }
  await save(editing.value.path, name, '已保存，工作台刷新模板列表后生效');
}
const restoreShelf = (shelf: ShelfNameRow) => save(shelfPath(shelf), null, '已恢复为原名');
const restoreTemplate = (row: TemplateNameRow) => save(templatePath(row), null, '已恢复为原名');

async function saveCreator(): Promise<boolean> {
  if (!creatorTarget.value || creatorBlocked.value) return false;
  try {
    await send('PUT', '/api/baoluo/product-template-usage/' + encodeURIComponent(creatorTarget.value.workflowId) + '/creator',
      { creator: creatorDraft.value.trim() });
    await refresh();
    Message.success('已保存创建者');
    return true;
  } catch (cause) {
    creatorError.value = cause instanceof Error ? cause.message : '创建者保存失败';
    if (cause instanceof ApiError && cause.status === 409) await refresh();
    return false;
  }
}
</script>

<template>
  <PageHead title="模板名称" description="修改工作台「商品套图」中模板组和模板显示的中文名称，并填写模板创建者。">
    <a-button :loading="loading" @click="refresh">刷新</a-button>
  </PageHead>
  <a-alert v-if="error" type="warning" class="section-alert" title="模板名称暂时不可用">
    {{ error }}
    <template #action><a-space><a-button size="small" @click="refresh">重试</a-button><router-link to="/projects">查看项目服务</router-link></a-space></template>
  </a-alert>
  <a-spin v-else-if="loading && !report" tip="正在读取模板目录…" style="display:block;padding:60px;text-align:center" />
  <template v-else-if="report">
    <a-alert type="info" class="section-alert" title="生效方式">
      只改显示名称，不改模板内容，也不影响已生成的图片。保存后，工作台在商品套图里点刷新或重新打开即可看到新名称。英文界面仍显示原名。创建者只记在管理台，不显示在工作台。
    </a-alert>
    <a-alert v-if="usage?.metadataError" type="warning" class="section-alert" title="模板创建者信息暂时不可用">{{ usage.metadataError }}</a-alert>
    <a-alert v-else-if="usageError" type="warning" class="section-alert" title="模板创建者信息暂时不可用">{{ usageError }}。暂时不能编辑创建者。</a-alert>
    <a-alert v-if="report.catalogError" type="warning" class="section-alert" title="模板目录暂时不可用">{{ report.catalogError }}</a-alert>
    <a-alert v-if="located" type="info" class="section-alert" title="已定位到该模板">
      从商品模板统计跳转过来的是 {{ focusId }}。可以改下面的显示名，也可以改创建者。
      <template #action><a-button size="small" @click="showAll">查看全部模板</a-button></template>
    </a-alert>
    <a-alert v-if="focusMissing && !focusedUsage" type="warning" class="section-alert" title="没有找到该模板">
      目录和统计里都没有 {{ focusId }}。
      <template #action><a-button size="small" @click="showAll">查看全部模板</a-button></template>
    </a-alert>
    <a-card v-else-if="focusMissing && focusedUsage" :bordered="false" class="section-card" title="不在名称目录中的模板">
      <p>{{ focusedUsage.name || focusedUsage.workflowId }} · {{ focusedUsage.workflowId }}</p>
      <p class="secondary small">这个模板不在当前可选目录里，不能改显示名。创建者仍可以改。</p>
      <div>{{ focusedUsage.creator || '—' }}</div>
      <a-button type="text" size="small" :disabled="creatorBlocked" :title="creatorBlockReason || undefined"
        @click="openCreator(focusedUsage.workflowId, focusedUsage.name || focusedUsage.workflowId)">
        {{ focusedUsage.creator ? '修改创建者' : '填写创建者' }}
      </a-button>
    </a-card>
    <a-empty v-else-if="!report.catalogError && !visibleShelves.length" description="当前没有可选的模板" />
    <a-card v-for="shelf in visibleShelves" :key="shelf.key" :bordered="false" class="section-card">
      <div class="toolbar">
        <div>
          <div class="table-name">{{ shelf.name ?? shelf.original }} <a-tag v-if="shelf.name" size="small" color="arcoblue">已改名</a-tag></div>
          <div class="secondary small">模板组<template v-if="shelf.name"> · 原名：{{ shelf.original }}</template> · {{ shelf.key }}</div>
        </div>
        <a-space>
          <a-button size="small" @click="editShelf(shelf)">改名</a-button>
          <a-button v-if="shelf.name" size="small" type="text" :loading="saving" @click="restoreShelf(shelf)">恢复默认</a-button>
        </a-space>
      </div>
      <a-table :data="shelf.templates" row-key="workflowId" :pagination="false" :bordered="false">
        <template #columns>
          <a-table-column title="模板"><template #cell="{record}">
            <div class="table-name">{{ record.name ?? record.original }} <a-tag v-if="record.name" size="small" color="arcoblue">已改名</a-tag></div>
            <div class="secondary small">{{ record.workflowId }}</div>
          </template></a-table-column>
          <a-table-column title="原名" :width="220"><template #cell="{record}">{{ record.original }}</template></a-table-column>
          <a-table-column title="模板创建者" :width="180"><template #cell="{record}">
            <div>{{ creatorOf(record.workflowId) || '—' }}</div>
            <a-button size="small" type="text" :disabled="creatorBlocked" :title="creatorBlockReason || undefined"
              @click="openCreator(record.workflowId, record.name ?? record.original)">
              {{ creatorOf(record.workflowId) ? '修改创建者' : '填写创建者' }}
            </a-button>
          </template></a-table-column>
          <a-table-column title="操作" :width="170"><template #cell="{record}">
            <a-space>
              <a-button size="small" type="text" @click="editTemplate(record)">改名</a-button>
              <a-button v-if="record.name" size="small" type="text" :loading="saving" @click="restoreTemplate(record)">恢复默认</a-button>
            </a-space>
          </template></a-table-column>
        </template>
      </a-table>
    </a-card>
  </template>
  <a-modal v-if="editing" :visible="true" :title="editing.kind === 'shelf' ? '修改模板组名称' : '修改模板名称'" :ok-loading="saving"
    ok-text="保存" @ok="confirm" @cancel="editing = null">
    <p class="secondary small">原名：{{ editing.original }}</p>
    <a-input v-model="draft" :max-length="MAX_LENGTH" show-word-limit allow-clear :placeholder="editing.original" aria-label="新名称" @press-enter="confirm" />
  </a-modal>
  <a-modal v-model:visible="creatorOpen" unmount-on-close title="编辑模板创建者" :on-before-ok="saveCreator" ok-text="保存">
    <template v-if="creatorTarget">
      <p>{{ creatorTarget.label }} · {{ creatorTarget.workflowId }}</p>
      <a-alert v-if="creatorError" type="error" :title="creatorError" class="section-alert" />
      <a-form :model="{ creatorDraft }" layout="vertical">
        <a-form-item label="模板创建者" help="自由填写姓名，不需要绑定账号；留空可清除。">
          <a-input v-model="creatorDraft" :max-length="100" allow-clear :input-attrs="{ 'aria-label': '模板创建者姓名' }" />
        </a-form-item>
      </a-form>
    </template>
  </a-modal>
</template>
