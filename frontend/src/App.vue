<script setup lang="ts">
import { watch } from 'vue';
import { useRoute } from 'vue-router';
import { useConsole } from './store';
import DefaultLayout from './layout/DefaultLayout.vue';
import zhCN from '@arco-design/web-vue/es/locale/lang/zh-cn';
const route = useRoute();
const store = useConsole();
watch(() => store.username, name => { if (name) { void store.refresh(); store.connect(); } });
</script>
<template>
  <a-config-provider :locale="zhCN">
    <router-view v-if="route.path === '/login'" />
    <DefaultLayout v-else-if="store.username"><router-view /></DefaultLayout>
    <div v-else class="boot"><a-spin tip="正在加载管理台…" /></div>
  </a-config-provider>
</template>
