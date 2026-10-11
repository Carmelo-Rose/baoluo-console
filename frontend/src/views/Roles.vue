<script setup lang="ts">
import { reactive, ref, computed, onMounted, onUnmounted } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { Message, Modal } from '@arco-design/web-vue';
import PageHead from '../components/PageHead.vue';
import GatewayGuard from '../components/GatewayGuard.vue';
import { useConsole } from '../store';
import { send } from '../api';
import { LAYERS } from '../domain';
import type { Role, Entitlements } from '../types';
const store = useConsole();
const drafts = reactive<Record<string, Record<string, boolean>>>({});
const saving = ref(false);
const newVisible = ref(false);
const newRole = reactive({ name:'',copyFrom:'' });
const newError = ref('');
const quotaRole = ref<Role | null>(null);
const quotaVisible = ref(false);
const quotaError = ref('');
const quota = reactive<Record<string, { unrestricted:boolean; allowed:string[]; limits:Record<string,number|undefined> }>>({});
const timezone = ref('');
const modalWidth = Math.min(840,window.innerWidth-32);
const quotaWritable = computed(() => !!store.roles?.writable && !!store.roles?.catalogReady);
const dirty = computed(() => Object.entries(drafts).reduce((count,[name,changes]) => count + Object.entries(changes).filter(([id,value]) => value !== saved(name,id)).length,0));
function saved(name:string,id:string) { return store.roles?.roles.find(r => r.name===name)?.featureStates[id]?.enabled ?? true; }
function value(name:string,id:string) { return drafts[name]?.[id] ?? saved(name,id); }
function change(name:string,id:string,enabled:boolean) { (drafts[name] ||= {})[id]=enabled; }
function discard() { Object.keys(drafts).forEach(key => delete drafts[key]); }
function leave() {
  if (!dirty.value) return true;
  return new Promise<boolean>(resolve => Modal.confirm({title:'权限修改尚未保存',content:'离开后会丢弃当前功能权限修改。',okText:'丢弃并离开',cancelText:'继续编辑',onOk:()=>resolve(true),onCancel:()=>resolve(false)}));
}
onBeforeRouteLeave(leave);
function beforeUnload(event:BeforeUnloadEvent) { if (dirty.value) {event.preventDefault();event.returnValue='';} }
onMounted(()=>window.addEventListener('beforeunload',beforeUnload));
onUnmounted(()=>window.removeEventListener('beforeunload',beforeUnload));
async function saveFeatures() {
  if (!store.roles) return;
  saving.value=true;
  try {
    for (const role of store.roles.roles) {
      if (!Object.entries(drafts[role.name] || {}).some(([id,v]) => v!==saved(role.name,id))) continue;
      const features=Object.fromEntries(store.roles.features.map(f=>[f.id,value(role.name,f.id)]));
      await send('PUT','/api/baoluo/roles/' + encodeURIComponent(role.name) + '/features',{features});
      delete drafts[role.name];
    }
    await store.refreshBaoluo(); Message.success('功能权限已保存，在线成员重启后端后生效');
  } catch(e) {Message.error((e as Error).message);await store.refreshBaoluo();} finally {saving.value=false;}
}
function create() {newRole.name='';newRole.copyFrom=store.roles?.defaultRole || '';newError.value='';newVisible.value=true;}
async function createRole() {
  try {
    if (!newRole.name.trim()) throw new Error('请输入角色名。');
    await send('POST','/api/baoluo/roles',{name:newRole.name.trim(),copyFrom:newRole.copyFrom});await store.refreshBaoluo();Message.success('角色已创建');return true;
  } catch(e) {newError.value=(e as Error).message;return false;}
}
function deleteRole(role:Role) {
  Modal.confirm({title:'删除角色 ' + role.name,content:'仍有成员使用、或作为默认 / 管理员角色时，服务器会拒绝删除。',okText:'删除',cancelText:'取消',onOk:async()=>{
    try {await send('DELETE','/api/baoluo/roles/' + encodeURIComponent(role.name));delete drafts[role.name];await store.refreshBaoluo();Message.success('角色已删除');}catch(e){Message.error((e as Error).message);return false;}
  }});
}
function summary(role:Role) {
  const effective=role.entitlementSources.effective;
  return (store.roles?.catalog.keys || []).map(entry=>{
    const allowed=effective.allow[entry.key];
    const limits=Object.entries(effective.dailyLimits[entry.key] || {}).map(([v,n])=>v + ' ' + n + '/天').join('，');
    return entry.axisNameZh + '：' + (allowed===undefined ? '不限' : allowed.length ? allowed.join(' / ') : '无') + (limits ? '（' + limits + '）' : '');
  });
}
function editQuota(role:Role) {
  quotaRole.value=role;quotaError.value='';timezone.value=role.entitlementSources.effective.resetTimezone || '';
  Object.keys(quota).forEach(key=>delete quota[key]);
  for (const entry of store.roles?.catalog.keys || []) {
    const allowed=role.entitlementSources.effective.allow[entry.key];
    quota[entry.key]={unrestricted:allowed===undefined,allowed:allowed?.map(String) || entry.values.map(String),limits:{...(role.entitlementSources.effective.dailyLimits[entry.key] || {})}};
  }
  quotaVisible.value=true;
}
async function saveQuota() {
  if (!quotaRole.value) return false;
  const draft:Entitlements={allow:{},dailyLimits:{}};
  try {
    for (const [key,axis] of Object.entries(quota)) {
      if (!axis.unrestricted) draft.allow[key]=axis.allowed;
      const entries=Object.entries(axis.limits).filter(([,n])=>n!==undefined && n!==null);
      if (entries.some(([,n])=>!Number.isInteger(n) || n!<0)) throw new Error('每日上限必须是非负整数。');
      if (entries.length) draft.dailyLimits[key]=Object.fromEntries(entries) as Record<string,number>;
    }
    if (timezone.value.trim()) draft.resetTimezone=timezone.value.trim();
    await send('PUT','/api/baoluo/roles/' + encodeURIComponent(quotaRole.value.name),draft);await store.refreshBaoluo();Message.success('配额已保存');return true;
  } catch(e) {quotaError.value=(e as Error).message;return false;}
}
function source(role:string,id:string) {
  const feature=store.roles?.roles.find(r=>r.name===role)?.featureStates[id];
  return (feature?.partial ? '部分组件已关闭；' : '') + (feature?.source ? '当前值来自' + (LAYERS[feature.source.layer] || feature.source.layer) : '默认开启');
}
</script>
<template>
  <PageHead title="角色与权限" description="使用功能开关管理角色授权，单独调整各角色的使用配额。"><a-button type="primary" :disabled="!store.roles?.writable" @click="create">新建角色</a-button></PageHead>
  <GatewayGuard><template v-if="store.roles">
    <a-alert v-if="!store.roles.writable" type="info" class="section-alert" title="当前配置只读">网关未配置管理台生成目录，暂时不能修改角色与权限。</a-alert>
    <a-card title="功能权限" :bordered="false">
      <template #extra><span class="secondary small">开关即授权；保存后生效</span></template>
      <a-table :data="store.roles.features" row-key="id" :pagination="false" :bordered="false" :scroll="{x:260+store.roles.roles.length*160}"><template #columns>
        <a-table-column title="功能" :width="260" fixed="left"><template #cell="{record}"><div class="table-name">{{ record.name }}</div><div class="secondary small">{{ record.description }}</div><a-tag size="small">{{ record.kind==='chip' ? '对话框工具' : '后台工具' }}</a-tag></template></a-table-column>
        <a-table-column v-for="role in store.roles.roles" :key="role.name" :title="role.name + ' · ' + role.holders + ' 人'" :width="160" align="center"><template #cell="{record}"><a-tooltip :content="source(role.name,record.id)"><a-switch :model-value="value(role.name,record.id)" :disabled="!store.roles.writable || saving" :aria-label="role.name + ' · ' + record.name" @change="v=>change(role.name,record.id,Boolean(v))" /></a-tooltip><div v-if="value(role.name,record.id)!==saved(role.name,record.id)" class="small primary-text">未保存</div><div v-else-if="role.featureStates[record.id]?.partial" class="small secondary">部分</div></template></a-table-column>
      </template></a-table>
      <div v-if="dirty" class="save-bar"><span>{{ dirty }} 处修改未保存</span><a-space><a-button :disabled="saving" @click="discard">撤销</a-button><a-button type="primary" :loading="saving" @click="saveFeatures">保存权限</a-button></a-space></div>
    </a-card>
    <a-card title="角色与配额" :bordered="false" class="section-card"><a-table :data="store.roles.roles" row-key="name" :pagination="false" :bordered="false" :scroll="{x:900}"><template #columns>
      <a-table-column title="角色" :width="170"><template #cell="{record}"><div class="table-name">{{ record.name }}</div><a-space size="mini"><a-tag v-if="record.name===store.roles.defaultRole" size="small">默认</a-tag><a-tag v-if="record.isAdmin" color="arcoblue" size="small">管理员</a-tag></a-space></template></a-table-column>
      <a-table-column title="来源" :width="150"><template #cell="{record}">{{ record.isProtected ? '内置' : '复制自 ' + (record.base || '—') }}</template></a-table-column>
      <a-table-column title="人数" data-index="holders" :width="80" />
      <a-table-column title="当前配额" :width="340"><template #cell="{record}"><a-space size="mini" wrap><a-tag v-for="text in summary(record)" :key="text" size="small">{{ text }}</a-tag><span v-if="!summary(record).length" class="secondary">未配置配额目录</span></a-space></template></a-table-column>
      <a-table-column title="操作" :width="160"><template #cell="{record}"><a-space><a-button type="text" size="small" @click="editQuota(record)">配额</a-button><a-button v-if="!record.isProtected" type="text" status="danger" size="small" :disabled="!store.roles.writable" @click="deleteRole(record)">删除</a-button></a-space></template></a-table-column>
    </template></a-table></a-card>
  </template></GatewayGuard>
  <a-modal v-model:visible="newVisible" title="新建角色" :on-before-ok="createRole" ok-text="创建"><a-alert v-if="newError" type="error" :title="newError" class="section-alert" /><a-form :model="newRole" layout="vertical"><a-form-item label="角色名"><a-input v-model="newRole.name" placeholder="例如 designer" :input-attrs="{'aria-label':'新角色名'}" /></a-form-item><a-form-item label="复制自"><a-select v-model="newRole.copyFrom" aria-label="复制角色来源"><a-option v-for="role in store.roles?.roles || []" :key="role.name" :value="role.name">{{ role.name }}</a-option></a-select></a-form-item></a-form></a-modal>
  <a-modal v-if="quotaRole" v-model:visible="quotaVisible" :title="'配额 · ' + quotaRole.name" :width="modalWidth" :body-style="{maxHeight:'65vh',overflow:'auto'}" :on-before-ok="saveQuota" :hide-ok="!quotaWritable" ok-text="保存">
    <a-alert v-if="quotaError" type="error" :title="quotaError" class="section-alert" />
    <a-alert v-if="!store.roles?.catalogReady" type="warning" title="权益目录未配置，暂时不能编辑配额。" class="section-alert" />
    <a-alert v-else-if="!store.roles?.writable" type="info" title="当前配置只读" class="section-alert" />
    <div v-for="entry in store.roles?.catalog.keys || []" :key="entry.key" class="quota-axis">
      <div class="quota-head"><div><strong>{{ entry.moduleNameZh }} · {{ entry.axisNameZh }}</strong><div class="secondary small">{{ entry.key }}</div><div class="secondary small">当前值来自 {{ LAYERS[(quotaRole.entitlementSources.allowSources[entry.key] || quotaRole.entitlementSources.dailyLimitSources[entry.key])?.layer] || '默认配置' }}</div></div><a-checkbox v-model="quota[entry.key].unrestricted" :disabled="!quotaWritable">全部可用</a-checkbox></div>
      <div v-for="option in entry.values" :key="String(option)" class="quota-value"><a-checkbox :model-value="quota[entry.key].unrestricted || quota[entry.key].allowed.includes(String(option))" :disabled="quota[entry.key].unrestricted || !quotaWritable" @change="on=>quota[entry.key].allowed=on ? [...quota[entry.key].allowed,String(option)] : quota[entry.key].allowed.filter(v=>v!==String(option))">{{ option }}</a-checkbox><span class="secondary small">每日上限</span><a-input-number v-model="quota[entry.key].limits[String(option)]" :min="0" :precision="0" placeholder="不限" :disabled="!quotaWritable" :input-attrs="{'aria-label':entry.axisNameZh + ' ' + option + ' 每日上限'}" style="width:130px" /></div>
    </div>
    <a-form :model="{timezone}" layout="vertical"><a-form-item label="每日配额重置时区"><a-input v-model="timezone" placeholder="Asia/Shanghai" :disabled="!quotaWritable" :input-attrs="{'aria-label':'配额重置时区'}" /></a-form-item></a-form>
  </a-modal>
</template>
