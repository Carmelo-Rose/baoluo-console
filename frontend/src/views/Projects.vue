<script setup lang="ts">
import { ref, computed } from 'vue';
import { Message, Modal } from '@arco-design/web-vue';
import { IconRefresh, IconPlayArrow, IconPause, IconCloud, IconDesktop, IconImage, IconLink, IconRobot, IconStorage, IconApps } from '@arco-design/web-vue/es/icon';
import PageHead from '../components/PageHead.vue';
import { useConsole } from '../store';
import { send } from '../api';
import { projectStatus, canProjectAction } from '../domain';
import type { Project } from '../types';
import { groupProjects, servicePresentation } from '../project-presentation';
const store = useConsole();
const query = ref('');
const filterHost = ref('');
const filterStatus = ref('');
const busy = ref<Record<string, boolean>>({});
const detailsVisible = ref(false);
const detailId = ref('');
const detailFooter = ref<HTMLDivElement | null>(null);
let detailTrigger: HTMLElement | null = null;
const icons = { gateway:IconCloud, desktop:IconDesktop, image:IconImage, link:IconLink, robot:IconRobot, storage:IconStorage, apps:IconApps };
const iconFor = (key:string) => icons[key as keyof typeof icons] || IconApps;
const hostLabel = (id:string) => (store.hosts.find(h => h.id === id)?.name || id).split(/\s+/)[0];
const displayName = (p:Project) => p.name_zh || p.name;
const rows = computed(() => store.projects.filter(p => (!filterHost.value || p.host === filterHost.value) && (!filterStatus.value || p.status === filterStatus.value) && (!query.value || [p.name,p.name_zh,p.id,...p.tags,servicePresentation(p).purpose].join(' ').toLowerCase().includes(query.value.toLowerCase()))));
const groups = computed(() => groupProjects(rows.value));
const runningCount = computed(() => rows.value.filter(p => p.host_online && p.status === 'running').length);
const isRunning = (p:Project) => ['running','conflict'].includes(p.status);
const detailProject = computed(() => store.projects.find(p => p.id === detailId.value));
const detailData = computed(() => {
  const p = detailProject.value;
  if (!p) return [];
  return [
    {label:'技术名称',value:p.name}, {label:'服务 ID',value:p.id},
    {label:'用途',value:servicePresentation(p).purpose},
    {label:'主机',value:store.hosts.find(h=>h.id===p.host)?.name || p.host},
    {label:'状态',value:projectStatus(p).text},
    {label:'管理方式',value:p.manage==='own' ? '可管理' : '仅观察'},
    {label:'端口',value:p.port ? ':'+p.port : '—'}, {label:'PID',value:p.pid?.toString() || '—'},
    {label:'程序路径',value:p.cwd || '—'}, {label:'数据路径',value:p.data_dir || '—'},
    {label:'日志路径',value:p.log_dir || '—'}, {label:'运行路径',value:p.runtime_dir || '—'},
    {label:'标签',value:p.tags.join('、') || '—'}, {label:'状态说明',value:p.message || '—'},
  ];
});
function showDetails(p:Project, event:MouseEvent) { detailTrigger=event.currentTarget as HTMLElement; detailId.value=p.id; detailsVisible.value=true; }
function focusDetails() { detailFooter.value?.querySelector('button')?.focus(); }
function restoreDetailsFocus() { if (detailTrigger?.isConnected) detailTrigger.focus(); }
async function execute(p:Project, action:string) {
  busy.value[p.id] = true;
  try { await send('POST', '/api/projects/' + encodeURIComponent(p.id) + '/' + action); Message.success(displayName(p) + ' 操作成功'); await store.refreshConsole(); }
  catch (e) { Message.error((e as Error).message); } finally { delete busy.value[p.id]; }
}
function action(p:Project, type:string) {
  if (type === 'start') { void execute(p, type); return; }
  Modal.confirm({ title:(type==='stop' ? '停止 ' : '重启 ')+displayName(p), content:'该操作会中断此服务的当前任务。', okText:type==='stop' ? '停止' : '重启', cancelText:'取消', onOk:()=>execute(p,type) });
}
</script>
<template>
  <PageHead title="项目服务" description="先找用途，再查看状态与操作；部署路径和进程信息可在详情中查看。"><a-button :loading="store.loading" @click="store.refreshConsole"><template #icon><IconRefresh /></template>刷新</a-button></PageHead>
  <a-alert v-if="store.errors.projects || store.errors.hosts" type="error" :title="store.errors.projects || store.errors.hosts" class="section-alert" />
  <a-space wrap class="host-tags"><a-tag v-for="h in store.hosts" :key="h.id" :color="h.online ? 'green' : 'gray'" :title="h.name">{{ hostLabel(h.id) }} · {{ h.online ? '在线' : '离线' }}</a-tag></a-space>
  <a-card :bordered="false" class="service-panel">
    <div class="toolbar">
      <a-input-search v-model="query" placeholder="搜索服务名、用途或标签" allow-clear class="search-input" :input-attrs="{'aria-label':'搜索项目'}" />
      <a-select v-model="filterHost" placeholder="全部主机" allow-clear class="filter-input" aria-label="主机筛选"><a-option v-for="h in store.hosts" :key="h.id" :value="h.id">{{ hostLabel(h.id) }}</a-option></a-select>
      <a-select v-model="filterStatus" placeholder="全部状态" allow-clear class="filter-input" aria-label="项目状态筛选"><a-option value="running">运行中</a-option><a-option value="stopped">已停止</a-option><a-option value="starting">启动中</a-option><a-option value="conflict">端口冲突</a-option><a-option value="crashlooped">反复崩溃</a-option><a-option value="unknown">未知</a-option></a-select>
      <span class="toolbar-count" aria-live="polite">{{ rows.length }} 个服务 · {{ runningCount }} 运行中</span>
    </div>
    <div v-if="groups.length" class="service-columns" aria-hidden="true"><span>服务 / 用途</span><span>主机</span><span>状态</span><span>操作</span></div>
    <section v-for="group in groups" :key="group.id" class="service-group" :class="{'service-group-common':group.id==='dsh'}" :aria-labelledby="'service-group-'+group.id">
      <h2 :id="'service-group-'+group.id" class="service-group-heading"><component :is="iconFor(group.icon)" aria-hidden="true" /><span>{{ group.title }}</span><span class="service-group-count">{{ group.projects.length }} 项</span><span v-if="group.id==='dsh'" class="service-group-note">优先展示</span></h2>
      <ul class="service-list">
        <li v-for="record in group.projects" :key="record.id" class="service-row" :data-service-id="record.id">
          <div class="service-identity"><span class="service-icon" aria-hidden="true"><component :is="iconFor(servicePresentation(record).icon || group.icon)" /></span><div class="service-copy"><div class="table-name service-name">{{ displayName(record) }}</div><div class="service-meta"><span class="service-purpose">{{ servicePresentation(record).purpose }}</span><span class="service-port">端口 {{ record.port ? ':'+record.port : '—' }}</span></div></div></div>
          <div class="service-host" :title="store.hosts.find(h=>h.id===record.host)?.name"><span class="mobile-label">主机</span>{{ hostLabel(record.host) }}</div>
          <div class="service-state"><a-badge :status="projectStatus(record).status" :text="projectStatus(record).text" /><span v-if="record.manage!=='own'" class="observe-label">仅观察</span></div>
          <div class="service-actions">
            <template v-if="record.manage==='own'">
              <template v-if="isRunning(record)">
                <a-button size="small" :loading="busy[record.id]" :disabled="!canProjectAction(record,'stop') || busy[record.id]" :aria-label="displayName(record)+' · 停止'" @click="action(record,'stop')"><template #icon><IconPause /></template>停止</a-button>
                <a-button size="small" :disabled="!canProjectAction(record,'restart') || busy[record.id]" :aria-label="displayName(record)+' · 重启'" @click="action(record,'restart')">重启</a-button>
              </template>
              <a-button v-else size="small" :loading="busy[record.id]" :disabled="!canProjectAction(record,'start') || busy[record.id]" :aria-label="displayName(record)+' · 启动'" @click="action(record,'start')"><template #icon><IconPlayArrow /></template>启动</a-button>
            </template>
            <a-button size="small" type="text" :disabled="!canProjectAction(record,'logs')" :aria-label="displayName(record)+' · 日志'" @click="store.log={kind:'project',id:record.id,title:displayName(record)+' · 日志'}">日志</a-button>
            <a-button size="small" type="text" :aria-label="displayName(record)+' · 详情'" @click="showDetails(record,$event)">详情</a-button>
          </div>
        </li>
      </ul>
    </section>
    <a-empty v-if="!groups.length" description="没有匹配的服务，请调整搜索或筛选条件" />
  </a-card>
  <a-modal v-model:visible="detailsVisible" :title="detailProject ? displayName(detailProject)+' · 服务详情' : '服务详情'" :footer="false" :width="560" :modal-style="{maxWidth:'calc(100vw - 32px)'}" unmount-on-close @open="focusDetails" @close="restoreDetailsFocus">
    <a-descriptions v-if="detailProject" :data="detailData" :column="1" :label-style="{width:'88px'}" :value-style="{overflowWrap:'anywhere',whiteSpace:'pre-wrap'}" />
    <a-empty v-else description="此服务已不在当前列表中" />
    <div ref="detailFooter" class="service-detail-footer"><a-button @click="detailsVisible=false">关闭详情</a-button></div>
  </a-modal>
</template>
<style scoped>
.service-columns,.service-row { display:grid; grid-template-columns:minmax(220px,1fr) 100px 155px 230px; gap:16px; align-items:center; }
.service-columns { padding:0 16px 12px; color:var(--color-text-3); font-size:12px; border-bottom:1px solid var(--color-border-1); }
.service-group { margin-top:20px; }
.service-group-common { padding:14px 16px 0; border:1px solid var(--color-border-2); border-left:3px solid rgb(var(--primary-6)); border-radius:6px; background:var(--color-fill-1); }
.service-group-heading { display:flex; gap:10px; align-items:center; font-size:15px; font-weight:650; margin:0 0 8px; }
.service-group-heading>.arco-icon { font-size:18px; }
.service-group-count,.service-group-note { color:var(--color-text-3); font-size:12px; font-weight:400; }
.service-group-note { margin-left:auto; }
.service-list { list-style:none; padding:0; margin:0; }
.service-row { padding:11px 16px; border-bottom:1px solid var(--color-border-1); }
.service-row:last-child { border-bottom:0; }
.service-group-common .service-row { padding-left:0; padding-right:0; }
.service-identity { display:flex; align-items:center; gap:12px; min-width:0; }
.service-icon { display:flex; align-items:center; justify-content:center; width:34px; height:34px; border-radius:6px; background:var(--color-fill-2); color:var(--color-text-2); font-size:19px; flex-shrink:0; }
.service-group-common .service-icon { background:rgb(var(--primary-1)); color:rgb(var(--primary-6)); }
.service-copy { min-width:0; }
.service-name { font-weight:650; white-space:normal; overflow-wrap:anywhere; line-height:1.5; }
.service-meta { display:flex; flex-wrap:wrap; gap:4px 10px; align-items:center; margin-top:2px; }
.service-purpose { color:var(--color-text-2); font-size:12px; line-height:1.6; }
.service-port { font-size:12px; line-height:1.6; color:var(--color-text-2); font-variant-numeric:tabular-nums; white-space:nowrap; }
.service-host { font-size:12px; color:var(--color-text-2); overflow-wrap:anywhere; }
.service-state { display:flex; flex-wrap:wrap; gap:5px 8px; align-items:center; }
.observe-label { font-size:11px; padding:1px 5px; border:1px solid var(--color-border-2); border-radius:3px; color:var(--color-text-3); }
.service-actions { display:flex; flex-wrap:wrap; gap:4px; justify-content:flex-end; }
.service-actions :deep(.arco-btn) { padding:0 8px; font-size:12px; }
.service-actions :deep(.arco-btn-text) { padding:0 6px; }
.service-actions :deep(.arco-btn-text) { color:var(--color-text-2); }
.service-actions :deep(.arco-btn-text:disabled) { color:var(--color-text-4); }
.service-detail-footer { display:flex; justify-content:flex-end; margin-top:16px; }
.mobile-label { display:none; }
@media(max-width:1150px) { .service-columns,.service-row { grid-template-columns:minmax(180px,1fr) 70px 125px 205px; gap:10px; } }
@media(max-width:1000px) { .service-columns { display:none; } .service-row { grid-template-columns:minmax(0,1fr) auto; gap:9px 12px; padding:14px 0; } .service-identity { grid-column:1/-1; } .service-host { grid-column:1; grid-row:2; } .service-state { grid-column:2; grid-row:2; justify-content:flex-end; } .service-actions { grid-column:1/-1; grid-row:3; justify-content:flex-start; padding-left:46px; } .mobile-label { display:inline; margin-right:6px; color:var(--color-text-3); } .service-group-common { padding-left:12px; padding-right:12px; } }
</style>
