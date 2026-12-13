<!-- Adapted from Arco Design Pro's MIT-licensed default-layout.vue.
     Upstream attribution and license: ../../THIRD_PARTY_NOTICES.md. -->
<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { IconMenuFold, IconMenuUnfold, IconMoon, IconSun, IconRefresh, IconUser, IconExport } from '@arco-design/web-vue/es/icon';
import AppMenu from './Menu.vue';
import LogDrawer from '../components/LogDrawer.vue';
import { useConsole } from '../store';
const store = useConsole();
const route = useRoute();
const router = useRouter();
const collapsed = ref(false);
const mobile = ref(window.innerWidth < 860);
const drawerVisible = ref(false);
const dark = ref(localStorage.getItem('baoluo-theme') === 'dark');
const width = computed(() => collapsed.value ? 64 : 240);
function resize() { mobile.value = window.innerWidth < 860; }
function applyTheme() {
  document.body.setAttribute('arco-theme', dark.value ? 'dark' : 'light');
  // Arco's dark fills are translucent, so the page canvas must follow the toggle, not the OS.
  document.documentElement.style.colorScheme = dark.value ? 'dark' : 'light';
  localStorage.setItem('baoluo-theme', dark.value ? 'dark' : 'light');
}
function toggleTheme() { dark.value = !dark.value; applyTheme(); }
function toggleMenu() { if (mobile.value) drawerVisible.value = !drawerVisible.value; else collapsed.value = !collapsed.value; }
async function logout() { await store.logout(); await router.replace('/login'); }
onMounted(() => { applyTheme(); window.addEventListener('resize', resize); });
onUnmounted(() => window.removeEventListener('resize', resize));
</script>
<template>
  <a-layout class="layout">
    <header class="layout-navbar">
      <div class="brand"><span class="brand-mark" aria-hidden="true">B</span><strong>Baoluo <span>管理台</span></strong></div>
      <a-button type="text" class="nav-toggle" aria-label="展开或收起导航" @click="toggleMenu"><IconMenuUnfold v-if="collapsed || mobile" /><IconMenuFold v-else /></a-button>
      <div class="header-spacer" />
      <div class="nav-actions">
        <a-badge :status="store.connected ? 'success' : 'warning'" :text="store.connected ? '实时连接' : '连接中'" class="connection" />
        <a-tooltip content="刷新数据"><a-button type="text" aria-label="刷新数据" :loading="store.loading" @click="store.refresh"><IconRefresh /></a-button></a-tooltip>
        <a-tooltip :content="dark ? '切换浅色' : '切换深色'"><a-button type="text" aria-label="切换外观" @click="toggleTheme"><IconSun v-if="dark" /><IconMoon v-else /></a-button></a-tooltip>
        <a-dropdown @select="logout"><a-button type="text" class="account" :aria-label="'账号 ' + store.username"><a-avatar :size="28"><IconUser /></a-avatar><span>{{ store.username }}</span></a-button><template #content><a-doption value="logout"><template #icon><IconExport /></template>退出登录</a-doption></template></a-dropdown>
      </div>
    </header>
    <a-layout-sider v-if="!mobile" class="layout-sider" :width="240" :collapsed-width="64" :collapsed="collapsed" :hide-trigger="true">
      <div class="menu-wrapper" :class="{ 'menu-wrapper-full': collapsed }"><AppMenu :collapsed="collapsed" /></div>
      <div v-if="!collapsed" class="sidebar-foot">统一管理工作台</div>
    </a-layout-sider>
    <a-drawer v-model:visible="drawerVisible" placement="left" :width="240" :footer="false" title="Baoluo 管理台"><AppMenu @navigate="drawerVisible = false" /></a-drawer>
    <a-layout class="layout-content" :style="{ paddingLeft: mobile ? '0px' : width + 'px' }">
      <a-layout-content>
        <div class="page-frame">
          <a-breadcrumb class="breadcrumb"><a-breadcrumb-item>管理台</a-breadcrumb-item><a-breadcrumb-item v-if="route.meta.group">{{ route.meta.group }}</a-breadcrumb-item><a-breadcrumb-item>{{ route.meta.title }}</a-breadcrumb-item></a-breadcrumb>
          <div class="page-content"><slot /></div>
        </div>
        <div class="page-footer">Baoluo 管理台</div>
      </a-layout-content>
    </a-layout>
    <LogDrawer />
  </a-layout>
</template>
