<script setup lang="ts">
import { ref, reactive } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { IconUser, IconLock } from '@arco-design/web-vue/es/icon';
import { send } from '../api';
import { useConsole } from '../store';
const form = reactive({ username: '', password: '' });
const loading = ref(false);
const error = ref('');
const route = useRoute();
const router = useRouter();
const store = useConsole();
async function login() {
  if (!form.username || !form.password) { error.value = '请输入账号和密码。'; return; }
  loading.value = true; error.value = '';
  try {
    const result = await send<{ username: string }>('POST', '/api/auth/login', form);
    store.username = result.username; form.password = '';
    const target = typeof route.query.redirect === 'string' && route.query.redirect.startsWith('/') && !route.query.redirect.startsWith('//') && !route.query.redirect.startsWith('/login') ? route.query.redirect : '/overview';
    await router.replace(target);
  } catch (e) { error.value = (e as Error).message; } finally { loading.value = false; }
}
</script>
<template>
  <div class="login-page">
    <aside class="login-aside">
      <div class="login-brand"><span class="brand-mark" aria-hidden="true">B</span><strong>Baoluo 管理台</strong></div>
      <div class="login-aside-copy"><h2>统一管理工作台</h2><p>成员、租户、模型与项目服务。</p></div>
    </aside>
    <div class="login-stage">
      <div class="login-form">
        <h1>登录管理台</h1><p>管理成员、租户与项目服务</p>
        <a-alert v-if="error" type="error" :title="error" class="section-alert" />
        <a-form :model="form" layout="vertical" @submit="login">
          <a-form-item field="username" label="管理员账号" :rules="[{required:true,message:'请输入账号'}]"><a-input v-model="form.username" size="large" :input-attrs="{'aria-label':'管理员账号',autocomplete:'username'}" placeholder="请输入管理员账号"><template #prefix><IconUser /></template></a-input></a-form-item>
          <a-form-item field="password" label="密码" :rules="[{required:true,message:'请输入密码'}]"><a-input-password v-model="form.password" size="large" :input-attrs="{'aria-label':'密码',autocomplete:'current-password'}" placeholder="请输入密码"><template #prefix><IconLock /></template></a-input-password></a-form-item>
          <a-button type="primary" html-type="submit" long size="large" :loading="loading">登录</a-button>
        </a-form>
        <div class="login-hint">使用独立管理员账号登录</div>
      </div>
      <div class="login-footer">Baoluo · 统一管理工作台</div>
    </div>
  </div>
</template>
