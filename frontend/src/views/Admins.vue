<script setup lang="ts">
import { ref, reactive, computed, onMounted } from 'vue';
import { Modal, Message } from '@arco-design/web-vue';
import PageHead from '../components/PageHead.vue';
import { api,send } from '../api';
import { menuCatalog } from '../menu-layout';
import type {Admin} from '../types';
const rows=ref<Admin[]>([]);
const loading=ref(false);
const error=ref('');
const visible=ref(false);
const resetUser=ref('');
const menuUser=ref('');
const allFutureMenus=ref(false);
const form=reactive<{username:string;password:string;visibleMenus:string[]}>({username:'',password:'',visibleMenus:[]});
const modalError=ref('');
const enabled=computed(()=>rows.value.filter(row=>row.enabled).length);
async function load(){
  loading.value=true;
  try{rows.value=await api<Admin[]>('/api/admins');error.value='';}catch(e){error.value=(e as Error).message;}finally{loading.value=false;}
}
onMounted(load);
function create(){resetUser.value='';menuUser.value='';allFutureMenus.value=false;form.username='';form.password='';form.visibleMenus=[];modalError.value='';visible.value=true;}
function reset(row:Admin){resetUser.value=row.username;menuUser.value='';form.password='';modalError.value='';visible.value=true;}
function editMenus(row:Admin){
  resetUser.value='';menuUser.value=row.username;allFutureMenus.value=row.visibleMenus == null;
  form.visibleMenus=row.visibleMenus == null ? menuCatalog.flatMap(group=>group.items.map(item=>item.key)) : [...row.visibleMenus];
  modalError.value='';visible.value=true;
}
async function save(){
  try{
    if(menuUser.value){
      await send('PUT','/api/admins/' + encodeURIComponent(menuUser.value),{visibleMenus:allFutureMenus.value ? null : form.visibleMenus});
    } else {
      if(form.password.length<12)throw new Error('管理员密码至少 12 位。');
      if(resetUser.value)await send('PUT','/api/admins/' + encodeURIComponent(resetUser.value),{password:form.password});
      else{if(!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(form.username))throw new Error('账号需使用小写字母、数字及 . _ -，最长 64 位。');await send('POST','/api/admins',{username:form.username,password:form.password,visibleMenus:form.visibleMenus});}
    }
    form.password='';Message.success('已保存');await load();return true;
  }catch(e){modalError.value=(e as Error).message;return false;}
}
function toggle(row:Admin){
  Modal.confirm({title:(row.enabled ? '停用 ' : '启用 ') + row.username,content:row.enabled ? '该账号的所有管理会话会立即失效。' : '此账号将能登录管理台。',okText:row.enabled ? '停用' : '启用',cancelText:'取消',onOk:async()=>{
    try{await send('PUT','/api/admins/' + encodeURIComponent(row.username),{enabled:!row.enabled});await load();Message.success('管理员状态已更新');}catch(e){Message.error((e as Error).message);return false;}
  }});
}
</script>
<template>
  <PageHead title="管理员" description="管理账号独立于 Baoluo 业务成员；停用或改密后管理会话立即失效。"><a-button type="primary" @click="create">新增管理员</a-button></PageHead>
  <a-alert v-if="error" type="error" :title="error" class="section-alert" />
  <a-card :bordered="false"><a-table :data="rows" row-key="username" :bordered="false" :loading="loading" :pagination="false" :scroll="{x:500}"><template #columns>
    <a-table-column title="账号"><template #cell="{record}"><div class="member-cell"><a-avatar :size="32">{{ record.username.slice(0,1).toUpperCase() }}</a-avatar><strong>{{ record.username }}</strong></div></template></a-table-column>
    <a-table-column title="状态" :width="150"><template #cell="{record}"><a-badge :status="record.enabled ? 'success' : 'normal'" :text="record.enabled ? '启用' : '停用'" /></template></a-table-column>
    <a-table-column title="操作" :width="320"><template #cell="{record}"><a-space><a-button type="text" size="small" @click="editMenus(record)">菜单设置</a-button><a-button type="text" size="small" @click="reset(record)">重置密码</a-button><a-tooltip :content="record.enabled && enabled===1 ? '最后一个启用管理员不能停用' : ''"><a-button type="text" size="small" :status="record.enabled ? 'danger' : 'normal'" :disabled="record.enabled && enabled===1" @click="toggle(record)">{{ record.enabled ? '停用' : '启用' }}</a-button></a-tooltip></a-space></template></a-table-column>
  </template></a-table></a-card>
  <a-modal v-model:visible="visible" :title="menuUser ? '设置 ' + menuUser + ' 的菜单' : resetUser ? '重置 ' + resetUser + ' 的密码' : '新增管理员'" :on-before-ok="save" ok-text="保存" @cancel="form.password=''">
    <a-alert v-if="modalError" type="error" :title="modalError" class="section-alert" />
    <a-alert v-if="resetUser" type="warning" class="section-alert">保存后该账号的所有已有管理会话失效。</a-alert>
    <a-form :model="form" layout="vertical">
      <a-form-item v-if="!resetUser && !menuUser" label="账号"><a-input v-model="form.username" autocomplete="off" :input-attrs="{'aria-label':'新管理员账号'}" /></a-form-item>
      <a-form-item v-if="!menuUser" label="密码（至少 12 位）"><a-input-password v-model="form.password" autocomplete="new-password" :input-attrs="{'aria-label':'管理员新密码'}" /></a-form-item>
      <template v-if="!resetUser">
        <a-alert type="info" class="section-alert">仅控制侧栏显示，不限制直接访问页面或接口。</a-alert>
        <a-form-item label="可见菜单">
          <a-checkbox-group v-model="form.visibleMenus" @change="allFutureMenus=false">
            <div v-for="group in menuCatalog" :key="group.id" style="margin-bottom: 12px">
              <div><strong>{{ group.title || '首页' }}</strong></div>
              <a-checkbox v-for="item in group.items" :key="item.key" :value="item.key">{{ item.title }}</a-checkbox>
            </div>
          </a-checkbox-group>
        </a-form-item>
        <div v-if="allFutureMenus" class="secondary small">当前账号可见全部菜单，也会看到日后新增的菜单；更改勾选后将按所选菜单显示。</div>
      </template>
    </a-form>
  </a-modal>
</template>
