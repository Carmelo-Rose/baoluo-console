<script setup lang="ts">
import { reactive, ref, watch, computed, onMounted, onUnmounted } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { Message, Modal } from '@arco-design/web-vue';
import { IconPlus, IconDelete } from '@arco-design/web-vue/es/icon';
import PageHead from '../components/PageHead.vue';
import GatewayGuard from '../components/GatewayGuard.vue';
import { useConsole } from '../store';
import { send } from '../api';
import type { Recipient } from '../types';
const store = useConsole();
const drafts = reactive<Record<string,Recipient[]>>({});
const bases = reactive<Record<string,string>>({});
const busy = ref<Record<string,boolean>>({});
function dirtyLane(name:string) {return JSON.stringify(drafts[name] || [])!==(bases[name] || '[]');}
const dirty = computed(()=>Object.keys(drafts).some(dirtyLane));
watch(()=>store.settings,data=>{
  if (!data) return;
  for (const lane of data.luopan.lanes) {
    if (drafts[lane.name] && dirtyLane(lane.name)) continue;
    drafts[lane.name]=lane.recipients.map(r=>({user:r.user,workspaceName:r.workspaceName}));
    bases[lane.name]=JSON.stringify(drafts[lane.name]);
  }
},{immediate:true});
function reset(name:string) {drafts[name]=JSON.parse(bases[name] || '[]');}
function label(name:string) {const user=store.settings?.users.find(u=>u.name===name);return user?.displayName ? user.displayName + '（' + name + '）' : name;}
function duplicate(lane:string,index:number,user:string) {return drafts[lane].some((r,i)=>i!==index && r.user===user);}
async function save(name:string) {
  busy.value[name]=true;
  try {
    if (drafts[name].some(r=>!r.user)) throw new Error('请选择每位收件人。');
    const result=await send<{restart:string[]}>('PUT','/api/baoluo/settings/luopan/' + encodeURIComponent(name),{recipients:drafts[name]});
    bases[name]=JSON.stringify(drafts[name]);await store.refreshBaoluo();Message.success('收件人已保存，下一次投递起生效');
    if (result.restart.length) Message.info(result.restart.join('、') + ' 的报告范围需要重启后端后更新');
  } catch(e) {Message.error((e as Error).message);}finally{delete busy.value[name];}
}
onBeforeRouteLeave(()=>{
  if (!dirty.value) return true;
  return new Promise<boolean>(resolve=>Modal.confirm({title:'收件人修改尚未保存',content:'离开后会丢弃当前修改。',okText:'丢弃并离开',cancelText:'继续编辑',onOk:()=>resolve(true),onCancel:()=>resolve(false)}));
});
function beforeUnload(event:BeforeUnloadEvent){if(dirty.value){event.preventDefault();event.returnValue='';}}
onMounted(()=>window.addEventListener('beforeunload',beforeUnload));
onUnmounted(()=>window.removeEventListener('beforeunload',beforeUnload));
</script>
<template>
  <PageHead title="罗盘报告" description="按线路设置收件人及工作区；保存后下一次投递生效。" />
  <GatewayGuard section="settings"><template v-if="store.settings">
    <a-empty v-if="!store.settings.luopan.enabled" description="网关未启用罗盘报告" />
    <a-card v-for="lane in store.settings.luopan.enabled ? store.settings.luopan.lanes : []" :key="lane.name" :title="lane.name" :bordered="false" class="lane-card">
      <template #extra><a-tag>{{ lane.source==='console' ? '管理台设置' : '配置文件' }}</a-tag></template>
      <p class="secondary small">报告范围：{{ lane.scopePrefixes.join('、') || '全部' }}。未注册的成员会在投递时跳过；工作区留空时使用默认工作区。</p>
      <div class="recipient-head secondary small"><span>收件人</span><span>工作区名称</span><span /></div>
      <div v-for="(recipient,index) in drafts[lane.name]" :key="index" class="recipient-row">
        <div><a-select v-model="recipient.user" allow-search placeholder="搜索姓名或登录名" :aria-label="lane.name + ' 收件人 ' + (index+1)"><a-option v-for="user in store.settings.users" :key="user.name" :value="user.name" :disabled="duplicate(lane.name,index,user.name)">{{ label(user.name) }}</a-option></a-select><a-tag v-if="recipient.user && !store.settings.users.some(u=>u.name===recipient.user)" color="orange" size="small">未注册 · 投递时跳过</a-tag></div>
        <a-input v-model="recipient.workspaceName" placeholder="留空使用默认工作区" :input-attrs="{'aria-label':lane.name + ' 工作区 ' + (index+1)}" /><a-button type="text" status="danger" :aria-label="'删除第 ' + (index+1) + ' 位收件人'" @click="drafts[lane.name].splice(index,1)"><IconDelete /></a-button>
      </div>
      <a-empty v-if="!drafts[lane.name]?.length" description="尚无收件人，这条线路的报告不会投递" />
      <div class="save-bar"><a-button @click="drafts[lane.name].push({user:'',workspaceName:'罗盘报告'})"><template #icon><IconPlus /></template>添加收件人</a-button><a-space><span v-if="dirtyLane(lane.name)" class="secondary small">有未保存的修改</span><a-button :disabled="!dirtyLane(lane.name) || busy[lane.name]" @click="reset(lane.name)">撤销</a-button><a-button type="primary" :disabled="!dirtyLane(lane.name)" :loading="busy[lane.name]" @click="save(lane.name)">保存收件人</a-button></a-space></div>
    </a-card>
  </template></GatewayGuard>
</template>
