<script setup lang="ts">
import { computed } from 'vue';
import { useConsole } from '../store';
const props = defineProps<{ section?: string }>();
const store = useConsole();
const error = computed(() => store.errors[props.section || 'roles']);
const pending = computed(() => store.loading && !(props.section === 'settings' ? store.settings : props.section === 'gateway' ? store.gateway : store.roles));
</script>
<template>
  <a-alert v-if="error" type="warning" class="section-alert" title="Baoluo 数据暂时不可用">
    {{ error }}
    <template #action><a-space><a-button size="small" @click="store.refreshBaoluo">重新连接</a-button><router-link to="/projects"><a-button size="small" type="primary">查看项目服务</a-button></router-link></a-space></template>
  </a-alert>
  <a-spin v-else-if="pending" tip="正在加载网关数据…" style="display:block;padding:60px;text-align:center" />
  <slot v-else />
</template>
