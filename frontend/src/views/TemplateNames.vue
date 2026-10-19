<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { Message } from '@arco-design/web-vue';
import PageHead from '../components/PageHead.vue';
import { api, send } from '../api';
import type { ProductTemplateNamesReport, ShelfNameRow, TemplateNameRow } from '../types';

const MAX_LENGTH = 40;
const report = ref<ProductTemplateNamesReport | null>(null);
const loading = ref(false);
const error = ref('');
const editing = ref<{ kind: 'shelf' | 'template'; path: string; original: string } | null>(null);
const draft = ref('');
const saving = ref(false);
let pending: AbortController | undefined;

async function refresh() {
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  loading.value = true;
  error.value = '';
  try {
    const value = await api<ProductTemplateNamesReport>('/api/baoluo/product-template-names', { signal: controller.signal });
    if (!controller.signal.aborted) report.value = value;
  } catch (cause) {
    if (!controller.signal.aborted) {
      report.value = null;
      error.value = cause instanceof Error ? cause.message : '模板名称读取失败';
    }
  } finally {
    if (pending === controller) loading.value = false;
  }
}
onMounted(refresh);
onBeforeUnmount(() => pending?.abort());

const shelfPath = (shelf: ShelfNameRow) =>
  `/api/baoluo/product-template-names/shelves/${encodeURIComponent(shelf.brandId)}/${encodeURIComponent(shelf.categoryId)}`;
const templatePath = (row: TemplateNameRow) => `/api/baoluo/product-template-names/templates/${encodeURIComponent(row.workflowId)}`;

function editShelf(shelf: ShelfNameRow) {
  editing.value = { kind: 'shelf', path: shelfPath(shelf), original: shelf.original };
  draft.value = shelf.name ?? shelf.original;
}
function editTemplate(row: TemplateNameRow) {
  editing.value = { kind: 'template', path: templatePath(row), original: row.original };
  draft.value = row.name ?? row.original;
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
</script>

<template>
  <PageHead title="模板名称" description="修改工作台「商品套图」中模板组和模板显示的中文名称。">
    <a-button :loading="loading" @click="refresh">刷新</a-button>
  </PageHead>
  <a-alert v-if="error" type="warning" class="section-alert" title="模板名称暂时不可用">
    {{ error }}
    <template #action><a-space><a-button size="small" @click="refresh">重试</a-button><router-link to="/projects">查看项目服务</router-link></a-space></template>
  </a-alert>
  <a-spin v-else-if="loading && !report" tip="正在读取模板目录…" style="display:block;padding:60px;text-align:center" />
  <template v-else-if="report">
    <a-alert type="info" class="section-alert" title="生效方式">
      只改显示名称，不改模板内容，也不影响已生成的图片。保存后，工作台在商品套图里点刷新或重新打开即可看到新名称。英文界面仍显示原名。
    </a-alert>
    <a-alert v-if="report.catalogError" type="warning" class="section-alert" title="模板目录暂时不可用">{{ report.catalogError }}</a-alert>
    <a-empty v-else-if="!report.shelves.length" description="当前没有可选的模板" />
    <a-card v-for="shelf in report.shelves" :key="shelf.key" :bordered="false" class="section-card">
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
  <a-modal :visible="editing !== null" :title="editing?.kind === 'shelf' ? '修改模板组名称' : '修改模板名称'" :ok-loading="saving"
    ok-text="保存" @ok="confirm" @cancel="editing = null">
    <template v-if="editing">
      <p class="secondary small">原名：{{ editing.original }}</p>
      <a-input v-model="draft" :max-length="MAX_LENGTH" show-word-limit allow-clear :placeholder="editing.original" aria-label="新名称" @press-enter="confirm" />
    </template>
  </a-modal>
</template>
