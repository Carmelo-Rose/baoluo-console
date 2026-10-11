<script setup lang="ts">
import { ref, computed } from 'vue';
import { Message, Modal } from '@arco-design/web-vue';
import { IconRefresh, IconPlayArrow, IconPause } from '@arco-design/web-vue/es/icon';
import PageHead from '../components/PageHead.vue';
import { useConsole } from '../store';
import { send } from '../api';
import { projectStatus, canProjectAction } from '../domain';
import type { Project } from '../types';
import { prioritizeProjects } from '../project-order';
const store = useConsole();
const query = ref('');
const filterHost = ref('');
const filterStatus = ref('');
const busy = ref<Record<string, boolean>>({});
// 主机只显示"本机 / 服务机"，完整名称（含机器名、IP）放在 title 里
const hostLabel = (id: string) => (store.hosts.find(h => h.id === id)?.name || id).split(/\s+/)[0];
const rows = computed(() => prioritizeProjects(store.projects.filter(p => (!filterHost.value || p.host === filterHost.value) && (!filterStatus.value || p.status === filterStatus.value) && (!query.value || [p.name,p.name_zh,p.id,...p.tags].join(' ').toLowerCase().includes(query.value.toLowerCase())))));
const runningCount = computed(() => rows.value.filter(p => p.host_online && p.status === 'running').length);
const isRunning = (p: Project) => ['running','conflict'].includes(p.status);
async function execute(p: Project, action: string) {
  busy.value[p.id] = true;
  try { await send('POST', '/api/projects/' + encodeURIComponent(p.id) + '/' + action); Message.success((p.name_zh || p.name) + ' 操作成功'); await store.refreshConsole(); }
  catch (e) { Message.error((e as Error).message); } finally { delete busy.value[p.id]; }
}
function action(p: Project, type: string) {
  if (type === 'start') { void execute(p, type); return; }
  Modal.confirm({ title: (type === 'stop' ? '停止 ' : '重启 ') + (p.name_zh || p.name), content: '该操作会中断此服务的当前任务。', okText: type === 'stop' ? '停止' : '重启', cancelText: '取消', onOk: () => execute(p, type) });
}
</script>
<template>
  <PageHead title="项目服务" description="统一查看本机与服务机上的项目，启停与日志由 ConsoleAgent 执行。"><a-button :loading="store.loading" @click="store.refreshConsole"><template #icon><IconRefresh /></template>刷新</a-button></PageHead>
  <a-alert v-if="store.errors.projects || store.errors.hosts" type="error" :title="store.errors.projects || store.errors.hosts" class="section-alert" />
  <a-space wrap class="host-tags"><a-tag v-for="h in store.hosts" :key="h.id" :color="h.online ? 'green' : 'gray'" :title="h.name">{{ hostLabel(h.id) }} · {{ h.online ? '在线' : '离线' }}</a-tag></a-space>
  <a-card :bordered="false">
    <div class="toolbar"><a-input-search v-model="query" placeholder="搜索项目名或标签" allow-clear class="search-input" :input-attrs="{'aria-label':'搜索项目'}" /><a-select v-model="filterHost" placeholder="全部主机" allow-clear class="filter-input" aria-label="主机筛选"><a-option v-for="h in store.hosts" :key="h.id" :value="h.id">{{ hostLabel(h.id) }}</a-option></a-select><a-select v-model="filterStatus" placeholder="全部状态" allow-clear class="filter-input" aria-label="项目状态筛选"><a-option value="running">运行中</a-option><a-option value="stopped">已停止</a-option><a-option value="conflict">端口冲突</a-option><a-option value="crashlooped">反复崩溃</a-option><a-option value="unknown">未知</a-option></a-select><span class="toolbar-count">{{ rows.length }} 个项目 · {{ runningCount }} 运行中</span></div>
    <a-table :data="rows" row-key="id" :bordered="false" :pagination="{pageSize:20,showTotal:true}" :scroll="{x:980}"><template #columns>
      <a-table-column title="项目" :width="280"><template #cell="{record}"><div class="table-name">{{ record.name_zh || record.name }}</div><div class="project-sub"><span v-if="record.name_zh" class="secondary small">{{ record.name }}</span><a-tag v-for="tag in record.tags" :key="tag" size="small">{{ tag }}</a-tag></div><div v-if="record.message" class="secondary small">{{ record.message }}</div></template></a-table-column>
      <a-table-column title="主机" :width="80"><template #cell="{record}"><span :title="store.hosts.find(h => h.id === record.host)?.name">{{ hostLabel(record.host) }}</span></template></a-table-column>
      <a-table-column title="状态" :width="130"><template #cell="{record}"><a-badge :status="projectStatus(record).status" :text="projectStatus(record).text" /><div v-if="record.manage !== 'own'" class="secondary small">仅观察</div></template></a-table-column>
      <a-table-column title="端口 · PID" :width="130"><template #cell="{record}"><span class="mono">{{ record.port ? ':' + record.port : '—' }}</span><span v-if="record.pid" class="secondary small mono"> · {{ record.pid }}</span></template></a-table-column>
      <a-table-column title="路径"><template #cell="{record}"><a-popover title="部署与数据路径"><div class="path-text mono">{{ record.cwd }}</div><template #content><div class="path-details"><p>程序：{{ record.cwd }}</p><p v-if="record.data_dir">数据：{{ record.data_dir }}</p><p v-if="record.log_dir">日志：{{ record.log_dir }}</p></div></template></a-popover></template></a-table-column>
      <a-table-column title="操作" :width="200" fixed="right"><template #cell="{record}"><a-space size="mini"><template v-if="isRunning(record)"><a-button size="small" :loading="busy[record.id]" :disabled="!canProjectAction(record,'stop') || busy[record.id]" @click="action(record,'stop')"><template #icon><IconPause /></template>停止</a-button><a-button size="small" :disabled="!canProjectAction(record,'restart') || busy[record.id]" @click="action(record,'restart')">重启</a-button></template><a-button v-else size="small" type="primary" :loading="busy[record.id]" :disabled="!canProjectAction(record,'start') || busy[record.id]" @click="action(record,'start')"><template #icon><IconPlayArrow /></template>启动</a-button><a-button size="small" type="text" :disabled="!canProjectAction(record,'logs')" @click="store.log={kind:'project',id:record.id,title:(record.name_zh || record.name) + ' · 日志'}">日志</a-button></a-space></template></a-table-column>
    </template></a-table>
  </a-card>
</template>
