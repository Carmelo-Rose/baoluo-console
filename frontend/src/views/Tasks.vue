<script setup lang="ts">
import { ref, computed } from 'vue';
import PageHead from '../components/PageHead.vue';
import { useConsole } from '../store';
import { formatTime } from '../domain';
const store = useConsole();
const query = ref('');
const host = ref('');
const states: Record<string,string> = {Ready:'就绪',Disabled:'已禁用',Running:'运行中',Queued:'已排队'};
const results: Record<number,string> = {0:'成功',1:'失败',267009:'正在运行',267011:'从未运行',267014:'已终止 / 未运行',3221225786:'Ctrl-C 终止',4294967295:'失败'};
const rows = computed(() => store.tasks.filter(t => (!host.value || t.host === host.value) && (!query.value || [t.Name,t.display_name,t.Path].join(' ').toLowerCase().includes(query.value.toLowerCase()))));
</script>
<template>
  <PageHead title="计划任务" description="查看代理采集的 Windows 计划任务；本页只读。"><a-button @click="store.refreshConsole">刷新</a-button></PageHead>
  <a-alert v-if="store.errors.tasks" type="error" :title="store.errors.tasks" class="section-alert" />
  <a-card :bordered="false"><div class="toolbar"><a-input-search v-model="query" placeholder="搜索任务名称" class="search-input" :input-attrs="{'aria-label':'搜索任务'}" allow-clear /><a-select v-model="host" placeholder="全部主机" allow-clear class="filter-input" aria-label="按主机筛选任务"><a-option v-for="h in store.hosts" :key="h.id" :value="h.id">{{ h.name }}</a-option></a-select><span class="toolbar-count">{{ rows.length }} 个任务</span></div>
    <a-table :data="rows" :bordered="false" :pagination="{pageSize:20,showTotal:true}" :scroll="{x:1050}" row-key="Name"><template #columns>
      <a-table-column title="任务" :width="250"><template #cell="{record}"><div class="table-name">{{ record.display_name || record.Name }}</div><div class="secondary small mono">{{ record.Path }}</div></template></a-table-column>
      <a-table-column title="主机" :width="160"><template #cell="{record}">{{ store.hosts.find(h => h.id === record.host)?.name || record.host }}</template></a-table-column>
      <a-table-column title="状态" :width="110"><template #cell="{record}"><a-tag>{{ states[record.State] || record.State }}</a-tag></template></a-table-column>
      <a-table-column title="上次结果" :width="160"><template #cell="{record}"><a-badge :status="[1,4294967295].includes(record.LastTaskResult) ? 'danger' : record.LastTaskResult===0 ? 'success' : 'normal'" :text="!record.host_online ? '主机离线 · 缓存记录' : results[record.LastTaskResult] || (record.LastTaskResult == null ? '—' : '代码 ' + record.LastTaskResult)" /></template></a-table-column>
      <a-table-column title="上次运行" :width="185"><template #cell="{record}">{{ record.LastTaskResult === 267011 ? '—' : formatTime(record.LastRunTime) }}</template></a-table-column>
      <a-table-column title="下次运行" :width="185"><template #cell="{record}">{{ formatTime(record.NextRunTime) }}</template></a-table-column>
    </template></a-table>
  </a-card>
</template>
