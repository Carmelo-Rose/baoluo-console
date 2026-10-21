<script setup lang="ts">
import { useRouter, useRoute } from 'vue-router';
import { IconDashboard, IconUserGroup, IconSafe, IconCompass, IconThunderbolt, IconSettings, IconDesktop, IconCalendar, IconFile, IconUser, IconMessage, IconEdit, IconBarChart } from '@arco-design/web-vue/es/icon';
import { useConsole } from '../store';
defineProps<{ collapsed?: boolean }>();
const emit = defineEmits<{ navigate: [] }>();
const route = useRoute();
const router = useRouter();
const store = useConsole();
function navigate(path: string) { void router.push(path); emit('navigate'); }
</script>
<template>
  <a-menu :selected-keys="[route.path]" :collapsed="collapsed" auto-open-selected @menu-item-click="navigate">
    <a-menu-item key="/overview"><template #icon><IconDashboard /></template>综合概览</a-menu-item>
    <a-menu-item-group title="Baoluo">
      <a-menu-item key="/baoluo/status"><template #icon><IconThunderbolt /></template>租户状态<a-tag v-if="store.stale.length && !collapsed" size="small" color="orange" class="nav-count">{{ store.stale.length }}</a-tag></a-menu-item>
      <a-menu-item key="/baoluo/usage"><template #icon><IconBarChart /></template>使用统计</a-menu-item>
      <a-menu-item key="/baoluo/users"><template #icon><IconUserGroup /></template>成员管理</a-menu-item>
      <a-menu-item key="/baoluo/roles"><template #icon><IconSafe /></template>角色与权限</a-menu-item>
      <a-menu-item v-if="store.settings?.luopan.enabled" key="/baoluo/luopan"><template #icon><IconCompass /></template>罗盘报告</a-menu-item>
      <a-menu-item key="/baoluo/product-templates"><template #icon><IconFile /></template>商品模板统计</a-menu-item>
      <a-menu-item key="/baoluo/feedback"><template #icon><IconMessage /></template>反馈与评价</a-menu-item>
      <a-menu-item key="/baoluo/settings"><template #icon><IconSettings /></template>系统设置</a-menu-item>
    </a-menu-item-group>
    <a-menu-item-group title="内容管理">
      <a-menu-item key="/content/template-names"><template #icon><IconEdit /></template>模板名称</a-menu-item>
    </a-menu-item-group>
    <a-menu-item-group title="运维">
      <a-menu-item key="/projects"><template #icon><IconDesktop /></template>项目服务</a-menu-item>
      <a-menu-item key="/tasks"><template #icon><IconCalendar /></template>计划任务</a-menu-item>
    </a-menu-item-group>
    <a-menu-item-group title="管理">
      <a-menu-item key="/baoluo/audit"><template #icon><IconFile /></template>操作记录</a-menu-item>
      <a-menu-item key="/admins"><template #icon><IconUser /></template>管理员</a-menu-item>
    </a-menu-item-group>
  </a-menu>
</template>
