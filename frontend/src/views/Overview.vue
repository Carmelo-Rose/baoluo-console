<script setup lang="ts">
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import { IconUserGroup, IconDesktop, IconThunderbolt, IconStorage, IconArrowRight, IconExclamationCircle } from '@arco-design/web-vue/es/icon';
import PageHead from '../components/PageHead.vue';
import { useConsole } from '../store';
import { activityRows, projectStatus, formatTime } from '../domain';
const store = useConsole();
const router = useRouter();
const running = computed(() => store.projects.filter(p => p.host_online && p.status === 'running').length);
const keyProjects = computed(() => [...store.projects].sort((a, b) => Number(b.id === 'dsh-gateway') - Number(a.id === 'dsh-gateway') || Number(b.host_online) - Number(a.host_online) || a.name.localeCompare(b.name)).slice(0, 5));
const recent = computed(() => activityRows(store.audit, store.operations).slice(0, 5));
const conflicts = computed(() => store.projects.filter(p => p.host_online && ['conflict', 'crashlooped'].includes(p.status)));
const offline = computed(() => store.hosts.filter(h => !h.online));
const stats = computed(() => [
  { label: '成员总数', value: store.roles ? String(store.roles.users.length) : '—', hint: store.roles ? '已配置的业务成员' : '等待网关数据', icon: IconUserGroup, path: '/baoluo/users' },
  { label: '在线租户', value: store.gateway ? String(store.gateway.tenants.length) : '—', hint: store.stale.length ? store.stale.length + ' 个待重启' : '正在运行的个人后端', icon: IconThunderbolt, path: '/baoluo/status' },
  { label: '运行项目', value: store.errors.projects ? '—' : running.value + ' / ' + store.projects.length, hint: '所有主机上的项目服务', icon: IconDesktop, path: '/projects' },
  { label: '在线主机', value: store.errors.hosts ? '—' : store.hosts.filter(h => h.online).length + ' / ' + store.hosts.length, hint: '本机与服务机连接状态', icon: IconStorage, path: '/projects' },
]);
</script>
<template>
  <PageHead title="综合概览" description="成员、租户与项目服务，一处掌握。"><a-button type="primary" @click="router.push('/baoluo/users')"><template #icon><IconUserGroup /></template>管理成员</a-button></PageHead>
  <a-alert v-if="store.errors.roles || store.errors.gateway" type="warning" title="Baoluo 网关暂时不可用" class="section-alert">项目运维仍可使用，可进入项目服务查看日志或启动网关。<template #action><a-button size="small" @click="router.push('/projects')">查看项目服务</a-button></template></a-alert>
  <a-alert v-if="store.errors.hosts || store.errors.projects" type="error" :title="store.errors.hosts || store.errors.projects" class="section-alert" />
  <div class="stats-grid">
    <a-card v-for="stat in stats" :key="stat.label" :bordered="false" class="stat-card" role="button" tabindex="0" :aria-label="stat.label + '，进入管理页'" @click="router.push(stat.path)" @keydown.enter="router.push(stat.path)" @keydown.space.prevent="router.push(stat.path)">
      <div class="stat-top"><span>{{ stat.label }}</span><component :is="stat.icon" /></div><div class="stat-value">{{ stat.value }}</div><div class="stat-hint">{{ stat.hint }}</div>
    </a-card>
  </div>
  <div class="overview-grid">
    <a-card title="关键服务" :bordered="false">
      <template #extra><a-link @click="router.push('/projects')">全部项目 <IconArrowRight /></a-link></template>
      <a-table :data="keyProjects" :pagination="false" :bordered="false" :scroll="{ x: 580 }" row-key="id"><template #columns>
        <a-table-column title="服务" :width="200"><template #cell="{record}"><div class="table-name">{{ record.name }}</div><div class="secondary small">{{ record.port ? ':' + record.port : '未配置端口' }}</div></template></a-table-column>
        <a-table-column title="所在主机"><template #cell="{record}">{{ store.hosts.find(h => h.id === record.host)?.name.split(' ')[0] || record.host }}</template></a-table-column>
        <a-table-column title="状态" :width="150"><template #cell="{record}"><a-badge :status="projectStatus(record).status" :text="projectStatus(record).text" /></template></a-table-column>
        <a-table-column title="操作" :width="100"><template #cell="{record}"><a-button type="text" size="small" :disabled="!record.host_online" @click="store.log = {kind:'project',id:record.id,title:record.name + ' · 日志'}">查看日志</a-button></template></a-table-column>
      </template></a-table>
      <div class="host-summary"><div v-for="host in store.hosts" :key="host.id"><IconDesktop /><span>{{ host.name }}</span><a-badge :status="host.online ? 'success' : 'normal'" :text="host.online ? '在线' : '离线'" /></div></div>
    </a-card>
    <a-card title="待处理" :bordered="false">
      <div v-if="store.stale.length" class="attention"><IconExclamationCircle /><div><strong>{{ store.stale.length }} 个租户待重启</strong><p>成员角色或权限已更新，重启后端后生效。</p><a-link @click="router.push('/baoluo/status')">查看租户 <IconArrowRight /></a-link></div></div>
      <div v-for="host in offline" :key="host.id" class="attention"><IconExclamationCircle /><div><strong>{{ host.name }} 离线</strong><p>该主机上的项目暂时无法操作。</p><a-link @click="router.push('/projects')">查看主机 <IconArrowRight /></a-link></div></div>
      <div v-if="conflicts.length" class="attention"><IconExclamationCircle /><div><strong>{{ conflicts.length }} 个项目需要处理</strong><p>{{ conflicts.map(p => p.name).join('、') }}</p><a-link @click="router.push('/projects')">查看项目 <IconArrowRight /></a-link></div></div>
      <a-empty v-if="!store.stale.length && !conflicts.length && !offline.length && !store.errors.roles" description="当前没有待处理事项" />
      <a-alert v-if="store.errors.roles" type="info" title="网关恢复后更新租户待处理事项" />
      <div class="attention-footer"><a-link @click="router.push('/baoluo/audit')">查看操作记录 <IconArrowRight /></a-link></div>
    </a-card>
  </div>
  <a-card title="最近操作" :bordered="false" class="section-card">
    <template #extra><a-link @click="router.push('/baoluo/audit')">查看全部 <IconArrowRight /></a-link></template>
    <a-table :data="recent" :pagination="false" :bordered="false" row-key="id" :scroll="{x:650}"><template #columns>
      <a-table-column title="动作"><template #cell="{record}"><span class="table-name">{{ record.action }}</span><span class="activity-target secondary">{{ record.target }}</span></template></a-table-column>
      <a-table-column title="操作者" data-index="actor" :width="160" ellipsis tooltip />
      <a-table-column title="时间" :width="185"><template #cell="{record}">{{ formatTime(record.time) }}</template></a-table-column>
      <a-table-column title="来源" data-index="source" :width="100" />
      <a-table-column title="结果" :width="90"><template #cell="{record}"><a-tag :color="record.result === '失败' ? 'red' : record.result === '成功' ? 'green' : 'gray'">{{ record.result }}</a-tag></template></a-table-column>
    </template></a-table>
    <a-alert v-if="store.errors.audit || store.errors.operations" type="info" :title="'部分操作记录未加载：' + (store.errors.audit || store.errors.operations)" />
  </a-card>
</template>
