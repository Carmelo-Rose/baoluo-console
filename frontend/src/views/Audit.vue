<script setup lang="ts">
import { ref, computed } from 'vue';
import PageHead from '../components/PageHead.vue';
import { useConsole } from '../store';
import { activityRows, formatTime } from '../domain';
const store = useConsole();
const query = ref('');
const source = ref('全部');
const rows = computed(() => activityRows(store.audit, store.operations).filter(row => (source.value==='全部' || row.source===source.value) && (!query.value || [row.actor,row.action,row.target,row.summary].join(' ').toLowerCase().includes(query.value.toLowerCase()))));
</script>
<template>
  <PageHead title="操作记录" description="统一查看 Baoluo 管理操作与项目运维历史。"><a-button @click="store.refresh">刷新</a-button></PageHead>
  <a-alert v-if="store.errors.audit || store.errors.operations" type="warning" class="section-alert" :title="'部分记录暂时不可用：' + (store.errors.audit || store.errors.operations)" />
  <a-card :bordered="false"><div class="toolbar"><a-input-search v-model="query" placeholder="搜索操作者、对象或内容" class="search-input" allow-clear :input-attrs="{'aria-label':'搜索操作记录'}" /><a-radio-group v-model="source" type="button"><a-radio value="全部">全部</a-radio><a-radio value="Baoluo">Baoluo</a-radio><a-radio value="项目运维">项目运维</a-radio></a-radio-group></div>
    <a-table :data="rows" :bordered="false" row-key="id" :pagination="{pageSize:20,showTotal:true}" :scroll="{x:1100}"><template #columns>
      <a-table-column title="时间" :width="185"><template #cell="{record}">{{ formatTime(record.time) }}</template></a-table-column>
      <a-table-column title="操作者" data-index="actor" :width="120" /><a-table-column title="动作" data-index="action" :width="160" /><a-table-column title="对象" data-index="target" :width="180" ellipsis tooltip /><a-table-column title="说明" data-index="summary" :width="260" ellipsis tooltip /><a-table-column title="来源" data-index="source" :width="100" /><a-table-column title="结果" :width="90"><template #cell="{record}"><a-tag :color="record.result==='失败' ? 'red' : record.result==='成功' ? 'green' : 'gray'">{{ record.result }}</a-tag></template></a-table-column>
    </template></a-table>
  </a-card>
</template>
