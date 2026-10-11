<script setup lang="ts">
import { Message, Modal } from '@arco-design/web-vue';
import PageHead from '../components/PageHead.vue';
import GatewayGuard from '../components/GatewayGuard.vue';
import { useConsole } from '../store';
import { send } from '../api';
const store = useConsole();
function restart(names: string[]) {
  Modal.confirm({ title:'重启租户后端', content:'将中断 ' + names.length + ' 位成员正在进行的对话；下次操作时按最新配置启动。', okText:'重启',cancelText:'取消', onOk: async () => {
    try { const r = await send<{stopped:string[]}>('POST','/api/baoluo/restart',{names}); Message.success('已停止 ' + r.stopped.length + ' 个后端'); await store.refreshBaoluo(); }
    catch(e) { Message.error((e as Error).message); return false; }
  }});
}
</script>
<template>
  <PageHead title="租户状态" description="查看成员后端的连接、进程与配置状态。"><a-button @click="store.refreshBaoluo">刷新</a-button></PageHead>
  <GatewayGuard section="gateway"><template v-if="store.gateway">
    <a-alert v-if="store.stale.length" type="warning" class="section-alert" :title="store.stale.length + ' 位成员的配置待生效'">重启后端后应用最新角色与权限。<template #action><a-button size="small" @click="restart(store.stale.map(u => u.name))">全部重启</a-button></template></a-alert>
    <div class="stats-grid"><a-card :bordered="false"><a-statistic title="在线后端" :value="store.gateway.tenants.length" :suffix="' / ' + store.gateway.gateway.maxActive" /></a-card><a-card :bordered="false"><a-statistic title="待重启" :value="store.stale.length" /></a-card><a-card :bordered="false"><div class="secondary">网关已运行</div><div class="stat-text">{{ store.gateway.gateway.uptime }}</div></a-card><a-card :bordered="false"><div class="secondary">空闲回收</div><div class="stat-text">{{ store.gateway.gateway.idleTimeout }}</div></a-card></div>
    <a-card :bordered="false"><a-table :data="store.gateway.tenants" row-key="user" :bordered="false" :pagination="{pageSize:20}" :scroll="{x:950}"><template #columns>
      <a-table-column title="成员" :width="160"><template #cell="{record}"><div class="table-name">{{ record.displayName || record.user }}</div><div class="secondary small">{{ record.user }}</div></template></a-table-column>
      <a-table-column title="角色" data-index="role" :width="110" />
      <a-table-column title="状态" :width="125"><template #cell="{record}"><a-badge :status="!record.ready ? 'processing' : record.stale ? 'warning' : 'success'" :text="!record.ready ? '启动中' : record.stale ? '待重启' : '就绪'" /></template></a-table-column>
      <a-table-column title="连接" data-index="activeSockets" :width="80" />
      <a-table-column title="空闲" data-index="idleFor" :width="110" />
      <a-table-column title="端口 · PID" :width="155"><template #cell="{record}"><span class="mono">:{{ record.port }} · {{ record.pid || '—' }}</span></template></a-table-column>
      <a-table-column title="操作" :width="160"><template #cell="{record}"><a-space><a-button size="small" type="text" @click="store.log={kind:'tenant',id:record.user,title:(record.displayName || record.user) + ' · 后端日志'}">日志</a-button><a-button size="small" type="text" @click="restart([record.user])">重启</a-button></a-space></template></a-table-column>
    </template></a-table><div class="secondary small">监听 {{ store.gateway.gateway.listen }} · 租户目录 {{ store.gateway.gateway.tenantRoot }}</div></a-card>
  </template></GatewayGuard>
</template>
