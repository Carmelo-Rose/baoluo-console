<script setup lang="ts">
import { ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import PageHead from '../components/PageHead.vue';
import GrsaiPanel from './usage/GrsaiPanel.vue';
import GrsaiLogs from './usage/GrsaiLogs.vue';
import TenantPanel from './usage/TenantPanel.vue';

const route = useRoute();
const router = useRouter();
const tab = ref<'grsai' | 'tenant'>(route.query.tab === 'tenant' ? 'tenant' : 'grsai');
const grsaiView = ref<'stats' | 'logs'>(route.query.view === 'logs' ? 'logs' : 'stats');
watch(() => route.query.tab, value => { tab.value = value === 'tenant' ? 'tenant' : 'grsai'; });
watch(() => route.query.view, value => { grsaiView.value = value === 'logs' ? 'logs' : 'stats'; });
function switchTab(value: string | number | boolean) {
  tab.value = value === 'tenant' ? 'tenant' : 'grsai';
  void router.replace({ query: { ...route.query, tab: tab.value } });
}
function switchView(value: string | number | boolean) {
  grsaiView.value = value === 'logs' ? 'logs' : 'stats';
  void router.replace({ query: { ...route.query, view: grsaiView.value } });
}
</script>

<template>
  <PageHead title="使用统计" :description="tab === 'tenant' ? '这段时间谁在用、发了多少消息、出了多少图。' : '这段时间 grsai 花了多少钱，以及归到谁。'">
    <a-radio-group :model-value="tab" type="button" @change="switchTab">
      <a-radio value="tenant">租户用量</a-radio>
      <a-radio value="grsai">平台消费</a-radio>
    </a-radio-group>
  </PageHead>
  <template v-if="tab === 'grsai'">
    <a-radio-group :model-value="grsaiView" type="button" size="small" class="grsai-subtab" @change="switchView">
      <a-radio value="stats">消费统计</a-radio>
      <a-radio value="logs">日志明细</a-radio>
    </a-radio-group>
    <GrsaiPanel v-if="grsaiView === 'stats'" />
    <GrsaiLogs v-else />
  </template>
  <TenantPanel v-else />
</template>

<style scoped>
.grsai-subtab { margin-bottom: 12px; }
</style>