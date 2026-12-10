<script setup lang="ts">
import { ref, computed, reactive, watch } from 'vue';
import { useRoute } from 'vue-router';
import { Message, Modal } from '@arco-design/web-vue';
import { IconUpload, IconMore, IconUserGroup } from '@arco-design/web-vue/es/icon';
import PageHead from '../components/PageHead.vue';
import GatewayGuard from '../components/GatewayGuard.vue';
import { useConsole } from '../store';
import { send } from '../api';
import { parseRoster, memberStatus, copyText, formatTime } from '../domain';
import type { Member } from '../types';
import { loginCredentialsMessage, type LoginCredentials } from '../login-credentials';
const store = useConsole();
const route = useRoute();
function roleFromQuery(value: unknown) { return typeof value === 'string' ? value : ''; }
const query = ref('');
const role = ref(roleFromQuery(route.query.role));
watch(() => route.query.role, value => { role.value = roleFromQuery(value); });
const status = ref('');
const selected = ref<string[]>([]);
const busy = ref<Record<string, boolean>>({});
const modal = ref('');
const error = ref('');
const target = ref<Member | null>(null);
const form = reactive({ roster: '', displayName: '', password: '', confirmName: '' });
const batchRole = ref('');
const links = ref<LoginCredentials[]>([]);
const linksVisible = ref(false);
const linksWidth = Math.min(860,window.innerWidth-32);
const titles: Record<string,string> = {import:'导入成员',rename:'修改姓名',password:'设置密码',delete:'删除成员'};
const rows = computed(() => (store.roles?.users || []).filter(u => (!query.value || [u.name,u.displayName].join(' ').toLowerCase().includes(query.value.toLowerCase())) && (!role.value || u.role===role.value) && (!status.value || (status.value==='online' ? u.running : status.value==='stale' ? u.stale : !u.running))).sort((a,b) => a.name.localeCompare(b.name)));
function open(kind: string, user?: Member) { target.value=user || null; modal.value=kind; error.value=''; form.displayName=user?.displayName || ''; form.password=''; form.confirmName=''; form.roster=''; }
async function submit() {
  error.value='';
  try {
    if (modal.value==='import') {
      const users = parseRoster(form.roster);
      if (!users.length) throw new Error('请填写成员名单。');
      const {results} = await send<{results:{name:string;ok:boolean;error?:string}[]}>('POST','/api/baoluo/users',{users});
      await store.refreshBaoluo();
      const failed = results.filter(row => !row.ok);
      if (failed.length) {
        form.roster = failed.map(result => {const row=users.find(u => u.name===result.name);return row ? [row.name,row.displayName,row.role || ''].join(' ').trim() : result.name;}).join('\n');
        throw new Error('已导入 ' + results.filter(row => row.ok).length + ' 人；请修正剩余行：\n' + failed.map(row => row.name + '：' + row.error).join('\n'));
      }
      Message.success('已导入 ' + results.length + ' 人');
    } else if (target.value) {
      const path = '/api/baoluo/users/' + encodeURIComponent(target.value.name);
      if (modal.value==='delete') {
        if (form.confirmName.trim()!==target.value.name) throw new Error('请输入一致的登录名。');
        const result = await send<{done:string[];warnings:string[]}>('DELETE',path);
        selected.value=selected.value.filter(name => name!==target.value!.name);
        Message.success('成员已删除');
        if (result.warnings.length) Message.warning(result.warnings.join('；'));
      } else {
        if (modal.value==='rename' && !form.displayName.trim()) throw new Error('姓名不能为空。');
        if (modal.value==='password' && form.password.length<8) throw new Error('密码至少 8 位。');
        await send('PUT',path,modal.value==='rename' ? {displayName:form.displayName.trim()} : {password:form.password});
        Message.success('已保存');
      }
      await store.refreshBaoluo();
    }
    form.password=''; modal.value=''; return true;
  } catch(e) { error.value=(e as Error).message; return false; }
}
async function changeRole(user: Member, value: unknown) {
  if (typeof value !== 'string') return;
  busy.value[user.name]=true;
  try { await send('PUT','/api/baoluo/users/' + encodeURIComponent(user.name),{role:value}); Message.success('角色已更新' + (user.running ? '，重启后端后生效' : '')); await store.refreshBaoluo(); }
  catch(e) { Message.error((e as Error).message); } finally { delete busy.value[user.name]; }
}
async function resetPassword(user: Member) {
  if (busy.value[user.name]) return;
  busy.value[user.name]=true;
  try {
    await send('PUT','/api/baoluo/users/' + encodeURIComponent(user.name),{resetDefaultPassword:true});
    Message.success('密码已重置为 111111；已有登录会话继续有效');
    await store.refreshBaoluo();
  } catch(e) { Message.error((e as Error).message); } finally { delete busy.value[user.name]; }
}
function selectAction(value: unknown, user: Member) {
  if (value === 'restart') restart(user);
  else if (value === 'password' && user.hasPassword) void resetPassword(user);
  else open(String(value),user);
}
function changeBatch(value: unknown) {
  if (typeof value !== 'string') return;
  batchRole.value='';
  if (!value || !selected.value.length) return;
  const names=[...selected.value];
  Modal.confirm({title:'批量修改角色',content:'将选中的 ' + names.length + ' 位成员改为 ' + value + '？',okText:'修改',cancelText:'取消',onOk:async()=>{
    const failed: string[]=[];
    for (const name of names) {try {await send('PUT','/api/baoluo/users/' + encodeURIComponent(name),{role:value});} catch(e){failed.push(name + '：' + (e as Error).message);}}
    await store.refreshBaoluo();
    if (failed.length) Message.error('部分失败：' + failed.join('；')); else Message.success('已更新 ' + names.length + ' 位成员');
  }});
}
function restart(user: Member) {
  Modal.confirm({title:'重启 ' + (user.displayName || user.name),content:'会中断当前对话，下次操作时按最新配置启动。',okText:'重启',cancelText:'取消',onOk:async()=>{
    try {await send('POST','/api/baoluo/restart',{names:[user.name]});await store.refreshBaoluo();Message.success('后端已停止，下次操作时重新启动');} catch(e){Message.error((e as Error).message);return false;}
  }});
}
const message = loginCredentialsMessage;
async function issue(names: string[]) {
  try { links.value=(await send<{links:typeof links.value}>('POST','/api/baoluo/login-links',{names})).links;linksVisible.value=true;await store.refreshBaoluo(); }
  catch(e) {Message.error((e as Error).message);}
}
function makeLinks(names: string[]) {
  if (!names.length) return;
  if (names.length===1) {void issue(names);return;}
  Modal.confirm({title:'生成登录链接',content:'为 ' + names.length + ' 位成员生成一次性链接，并为无密码账号设置初始密码 111111；已有密码保留，尚未使用的旧链接会作废。',okText:'生成',cancelText:'取消',onOk:()=>issue(names)});
}
async function copy(text: string) { if (await copyText(text)) Message.success('已复制');else Message.warning('请手动选中并复制链接'); }
</script>
<template>
  <PageHead title="成员管理" description="管理登录成员与角色；在线成员的配置更新在重启后端后生效。"><a-button type="primary" :disabled="!store.roles" @click="open('import')"><template #icon><IconUpload /></template>导入成员</a-button></PageHead>
  <GatewayGuard><a-card v-if="store.roles" :bordered="false">
    <div class="toolbar"><a-input-search v-model="query" placeholder="搜索姓名或登录名" class="search-input" allow-clear :input-attrs="{'aria-label':'搜索成员'}" /><a-select v-model="role" placeholder="全部角色" class="filter-input" allow-clear aria-label="按角色筛选"><a-option v-for="r in store.roles.roles" :key="r.name" :value="r.name">{{ r.name }}</a-option></a-select><a-select v-model="status" placeholder="全部状态" class="filter-input" allow-clear aria-label="按成员状态筛选"><a-option value="online">在线</a-option><a-option value="stale">待重启</a-option><a-option value="offline">离线</a-option></a-select><span class="toolbar-count">{{ rows.length }} / {{ store.roles.users.length }} 人</span></div>
    <div v-if="selected.length" class="selection-bar"><span>已选 {{ selected.length }} 人</span><a-button size="small" @click="makeLinks(selected)">生成登录链接</a-button><a-select v-model="batchRole" placeholder="批量修改角色" style="width:170px" size="small" @change="changeBatch"><a-option v-for="r in store.roles.roles" :key="r.name" :value="r.name">{{ r.name }}</a-option></a-select><a-button type="text" size="small" @click="selected=[]">取消选择</a-button></div>
    <a-table v-model:selected-keys="selected" :data="rows" row-key="name" :row-selection="{type:'checkbox',showCheckedAll:true}" :bordered="false" :pagination="{pageSize:20,showTotal:true,showPageSize:true}" :scroll="{x:850}"><template #columns>
      <a-table-column title="成员" :width="240"><template #cell="{record}"><div class="member-cell"><a-avatar :size="36">{{ (record.displayName || record.name).slice(0,1) }}</a-avatar><div><div class="table-name">{{ record.displayName || record.name }}</div><div class="secondary small mono">{{ record.name }}</div></div></div></template></a-table-column>
      <a-table-column title="角色" :width="205"><template #cell="{record}"><a-select :model-value="record.role" :loading="busy[record.name]" :disabled="busy[record.name]" style="width:140px" :aria-label="record.name + ' 的角色'" @change="value => changeRole(record,value)"><a-option v-for="r in store.roles.roles" :key="r.name" :value="r.name">{{ r.name }}</a-option></a-select><span v-if="!record.explicit" class="secondary small role-default">默认</span></template></a-table-column>
      <a-table-column title="状态" :width="150"><template #cell="{record}"><a-badge :status="memberStatus(record).status" :text="memberStatus(record).text" /></template></a-table-column>
      <a-table-column title="操作" :width="200"><template #cell="{record}"><a-space><a-button type="text" size="small" @click="makeLinks([record.name])">登录链接</a-button><a-dropdown @select="value => selectAction(value,record)"><a-button type="text" size="small" :disabled="busy[record.name]" :aria-label="record.name + ' 的更多操作'"><IconMore /></a-button><template #content><a-doption value="rename">修改姓名</a-doption><a-doption value="password">{{ record.hasPassword ? '重置密码' : '设置密码' }}</a-doption><a-doption v-if="record.running" value="restart">重启后端</a-doption><a-doption value="delete" class="danger-text">删除成员</a-doption></template></a-dropdown></a-space></template></a-table-column>
    </template></a-table>
  </a-card></GatewayGuard>
  <a-modal :visible="!!modal" :title="titles[modal]" :on-before-ok="submit" :ok-text="modal==='delete' ? '永久删除' : modal==='import' ? '导入' : '保存'" :ok-button-props="{status:modal==='delete' ? 'danger' : 'normal'}" @cancel="modal='';form.password=''">
    <a-alert v-if="error" type="error" :title="error" class="section-alert pre-wrap" />
    <a-form :model="form" layout="vertical">
      <template v-if="modal==='import'"><a-form-item label="每行一人：登录名 姓名 [角色]"><a-textarea v-model="form.roster" :auto-size="{minRows:8,maxRows:14}" placeholder="zhangsan 张三&#10;lisi 李四 member" :textarea-attrs="{'aria-label':'导入名单'}" /></a-form-item><p class="secondary small">支持空格、逗号或 Tab，可从 Excel 粘贴。不填角色时使用 {{ store.roles?.defaultRole }}；已存在的登录名会跳过。</p></template>
      <a-form-item v-if="modal==='rename'" label="显示姓名"><a-input v-model="form.displayName" :input-attrs="{'aria-label':'显示姓名'}" /></a-form-item>
      <template v-if="modal==='password'"><a-form-item label="新密码（至少 8 位）"><a-input-password v-model="form.password" autocomplete="new-password" :input-attrs="{'aria-label':'成员新密码'}" /></a-form-item><a-alert type="warning">已有的业务登录不会立即失效；重置密码只影响下次登录。</a-alert></template>
      <template v-if="modal==='delete'"><a-alert type="error" title="此操作不可恢复">将停止后端并永久删除整个个人目录，包括工作区、脚本、会话记录和登录凭据。</a-alert><a-form-item :label="'输入登录名 ' + target?.name + ' 确认'" class="section-card"><a-input v-model="form.confirmName" autocomplete="off" :input-attrs="{'aria-label':'确认删除的登录名'}" /></a-form-item></template>
    </a-form>
  </a-modal>
  <a-modal v-model:visible="linksVisible" title="登录链接与账号" :width="linksWidth" :footer="false" @close="links=[]">
    <a-alert type="info" class="section-alert">无密码账号已设置初始密码 111111，已有密码保留。复制内容包含账户信息和首页地址；每条链接只能使用一次。</a-alert>
    <div v-for="link in links" :key="link.name" class="login-link-row"><strong>{{ link.displayName || link.name }}</strong><a-input :model-value="link.url" readonly :input-attrs="{'aria-label':link.name + ' 的登录链接'}" /><a-button @click="copy(message(link))">复制</a-button><span class="secondary small">账户名：{{ link.name }} · {{ link.initialPassword === null ? '已有密码保留' : link.initialPassword === undefined ? '密码未提供' : '初始密码：' + link.initialPassword }} · 有效至 {{ new Date(link.expiresAt).toLocaleString('zh-CN') }}</span></div>
    <a-space><a-button type="primary" @click="copy(links.map(message).join('\n\n'))">复制全部</a-button><a-button @click="linksVisible=false">完成</a-button></a-space>
  </a-modal>
</template>
