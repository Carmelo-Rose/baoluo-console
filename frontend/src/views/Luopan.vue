<script setup lang="ts">
import { reactive, ref, watch, computed, onMounted, onUnmounted } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { Message, Modal } from '@arco-design/web-vue';
import { IconPlus, IconDelete } from '@arco-design/web-vue/es/icon';
import PageHead from '../components/PageHead.vue';
import GatewayGuard from '../components/GatewayGuard.vue';
import { useConsole } from '../store';
import { ApiError, send } from '../api';
import type { Lane, Recipient } from '../types';
interface BackfillResult {
  id: string; user: string; lane: string; startDate: string; endDate: string; status: 'running' | 'completed';
  counts: { delivered: number; duplicate: number; failed: number };
  results: { batchId: string; beijingTime: string; status: 'delivered' | 'duplicate' | 'failed'; error?: string }[];
}
interface BackfillPreview { user:string; lane:string; startDate:string; endDate:string; total:number; fingerprint:string }
const store = useConsole();
const drafts = reactive<Record<string,Recipient[]>>({});
const bases = reactive<Record<string,string>>({});
const busy = ref<Record<string,boolean>>({});
const backfillUser = reactive<Record<string,string>>({});
const backfillBusy = reactive<Record<string,boolean>>({});
const backfillResults = reactive<Record<string,BackfillResult | undefined>>({});
const backfillErrors = reactive<Record<string,string>>({});
const backfillLost = reactive<Record<string,boolean>>({});
const backfillPreviews = reactive<Record<string,BackfillPreview | undefined>>({});
const previewBusy = reactive<Record<string,boolean>>({});
const pollBusy = reactive<Record<string,boolean>>({});
const pollTimers = new Map<string,ReturnType<typeof setTimeout>>();
let mounted = true;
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
function eligibleRecipients(lane:Lane) {
  return lane.recipients.filter(recipient => store.settings?.users.some(user => user.name === recipient.user));
}
async function preview(lane:Lane) {
  const user=backfillUser[lane.name];
  if (!user || dirtyLane(lane.name) || !eligibleRecipients(lane).some(recipient=>recipient.user===user)) return;
  previewBusy[lane.name]=true;
  backfillPreviews[lane.name]=undefined;
  backfillResults[lane.name]=undefined;
  backfillLost[lane.name]=false;
  backfillErrors[lane.name]='';
  try {
    const result=await send<BackfillPreview>('GET','/api/baoluo/settings/luopan/' + encodeURIComponent(lane.name) + '/backfill-preview?user=' + encodeURIComponent(user));
    if (mounted && backfillUser[lane.name]===user) backfillPreviews[lane.name]=result;
  } catch(e) {if (mounted) backfillErrors[lane.name]='无法查询历史批次：' + (e as Error).message;}
  finally {previewBusy[lane.name]=false;}
}
async function backfill(lane:Lane) {
  const user=backfillUser[lane.name];
  if (!user || dirtyLane(lane.name) || !backfillPreviews[lane.name] || backfillPreviews[lane.name]?.user!==user || !eligibleRecipients(lane).some(recipient=>recipient.user===user)) return;
  backfillBusy[lane.name]=true;
  backfillResults[lane.name]=undefined;
  backfillErrors[lane.name]='';
  backfillLost[lane.name]=false;
  const fingerprint=backfillPreviews[lane.name]!.fingerprint;
  backfillPreviews[lane.name]=undefined;
  try {
    const result=await send<{job:BackfillResult}>('POST','/api/baoluo/settings/luopan/' + encodeURIComponent(lane.name) + '/backfill',{user,fingerprint});
    if (!mounted) return;
    backfillResults[lane.name]=result.job;
    if (result.job.status==='running') schedulePoll(lane.name);
    else backfillBusy[lane.name]=false;
  } catch(e) {
    backfillBusy[lane.name]=false;
    backfillErrors[lane.name]=e instanceof ApiError && e.status>=400 && e.status<500
      ? (e as Error).message
      : '启动请求失败，任务可能仍在运行。请稍后重试或核对用户报告：' + (e as Error).message;
  }
}
function schedulePoll(lane:string) {
  if (!mounted) return;
  pollTimers.set(lane,setTimeout(()=>{pollTimers.delete(lane);void poll(lane);},2000));
}
async function poll(lane:string) {
  const job=backfillResults[lane];
  if (!job || !mounted || pollBusy[lane]) return;
  pollBusy[lane]=true;
  backfillErrors[lane]='';
  try {
    const result=await send<{job:BackfillResult}>('GET','/api/baoluo/settings/luopan/backfill/' + encodeURIComponent(job.id));
    if (!mounted) return;
    backfillResults[lane]=result.job;
    if (result.job.status==='running') schedulePoll(lane);
    else backfillBusy[lane]=false;
  } catch(e) {
    if (mounted) {
      if (e instanceof ApiError && e.status===404) {
        backfillLost[lane]=true;
        backfillBusy[lane]=false;
        backfillErrors[lane]='任务已失效，可能是网关重启。请核对用户报告后再次补发；已有报告不会重复添加。';
      } else backfillErrors[lane]='无法查询补发进度：' + (e as Error).message + '。任务状态未知，请重新查询。';
    }
  } finally {pollBusy[lane]=false;}
}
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
onUnmounted(()=>{mounted=false;for(const timer of pollTimers.values()) clearTimeout(timer);pollTimers.clear();window.removeEventListener('beforeunload',beforeUnload);});
</script>
<template>
  <PageHead title="罗盘报告" description="按线路设置收件人及工作区；保存后下一次投递生效。" />
  <GatewayGuard section="settings"><template v-if="store.settings">
    <a-empty v-if="!store.settings.luopan.enabled" description="网关未启用罗盘报告" />
    <div v-else class="split-panels">
    <a-card v-for="lane in store.settings.luopan.lanes" :key="lane.name" :title="lane.name" :bordered="false" class="lane-card">
      <template #extra><a-tag>{{ lane.source==='console' ? '管理台设置' : '配置文件' }}</a-tag></template>
      <p class="secondary small">报告范围：{{ lane.scopePrefixes.join('、') || '全部' }}。未注册的成员会在投递时跳过；工作区留空时使用默认工作区。</p>
      <div class="recipient-head secondary small"><span>收件人</span><span>工作区名称</span><span /></div>
      <div v-for="(recipient,index) in drafts[lane.name]" :key="index" class="recipient-row">
        <div><a-select v-model="recipient.user" allow-search placeholder="搜索姓名或登录名" :aria-label="lane.name + ' 收件人 ' + (index+1)"><a-option v-for="user in store.settings.users" :key="user.name" :value="user.name" :disabled="duplicate(lane.name,index,user.name)">{{ label(user.name) }}</a-option></a-select><a-tag v-if="recipient.user && !store.settings.users.some(u=>u.name===recipient.user)" color="orange" size="small">未注册 · 投递时跳过</a-tag></div>
        <a-input v-model="recipient.workspaceName" placeholder="留空使用默认工作区" :input-attrs="{'aria-label':lane.name + ' 工作区 ' + (index+1)}" /><a-button type="text" status="danger" :aria-label="'删除第 ' + (index+1) + ' 位收件人'" @click="drafts[lane.name].splice(index,1)"><IconDelete /></a-button>
      </div>
      <a-empty v-if="!drafts[lane.name]?.length" description="尚无收件人，这条线路的报告不会投递" />
      <div class="save-bar"><a-button @click="drafts[lane.name].push({user:'',workspaceName:'罗盘报告'})"><template #icon><IconPlus /></template>添加收件人</a-button><a-space><span v-if="dirtyLane(lane.name)" class="secondary small">有未保存的修改</span><a-button :disabled="!dirtyLane(lane.name) || busy[lane.name]" @click="reset(lane.name)">撤销</a-button><a-button type="primary" :disabled="!dirtyLane(lane.name)" :loading="busy[lane.name]" @click="save(lane.name)">保存收件人</a-button></a-space></div>
      <section v-if="lane.name !== 'picks'" class="backfill" :aria-label="lane.name + ' 历史报告补发'">
        <h3>补发历史报告</h3>
        <p class="secondary small">将今天和昨天（北京时间）已有的报告补发给本线路的收件人。已有报告不会重复添加。</p>
        <div class="backfill-controls">
          <a-select v-model="backfillUser[lane.name]" allow-search placeholder="选择收件人" :aria-label="lane.name + ' 补发收件人'" :disabled="backfillBusy[lane.name] || previewBusy[lane.name] || dirtyLane(lane.name)" @update:model-value="backfillPreviews[lane.name]=undefined">
            <a-option v-for="recipient in eligibleRecipients(lane)" :key="recipient.user" :value="recipient.user">{{ label(recipient.user) }}</a-option>
          </a-select>
          <a-button :disabled="backfillBusy[lane.name] || previewBusy[lane.name] || !backfillUser[lane.name] || dirtyLane(lane.name) || !eligibleRecipients(lane).some(r=>r.user===backfillUser[lane.name])" :loading="previewBusy[lane.name]" @click="preview(lane)">查询近两天报告</a-button>
        </div>
        <p v-if="dirtyLane(lane.name)" class="secondary small">请先保存或撤销收件人修改，再补发报告。</p>
        <p v-else-if="!eligibleRecipients(lane).length" class="secondary small">请先添加并保存已注册的收件人。</p>
        <div v-if="backfillPreviews[lane.name]" class="backfill-result">
          <p>{{ label(backfillPreviews[lane.name]!.user) }} · {{ backfillPreviews[lane.name]!.startDate }} 至 {{ backfillPreviews[lane.name]!.endDate }}：找到 {{ backfillPreviews[lane.name]!.total }} 个批次。如批次发生变化，请重新查询。</p>
          <a-button type="primary" :disabled="backfillBusy[lane.name] || dirtyLane(lane.name) || backfillPreviews[lane.name]!.total===0" :loading="backfillBusy[lane.name]" @click="backfill(lane)">确认补发</a-button>
        </div>
        <p v-if="backfillErrors[lane.name] && !backfillResults[lane.name]" class="secondary small">{{ backfillErrors[lane.name] }}</p>
        <div v-if="backfillResults[lane.name]" role="status" class="backfill-result">
          <p v-if="backfillResults[lane.name]!.status==='running' && !backfillErrors[lane.name]">正在补发，请稍候。可以查看当前进度。</p>
          <p>{{ label(backfillResults[lane.name]!.user) }} · {{ backfillResults[lane.name]!.startDate }} 至 {{ backfillResults[lane.name]!.endDate }}：补发 {{ backfillResults[lane.name]!.counts.delivered }} 条，已有 {{ backfillResults[lane.name]!.counts.duplicate }} 条，失败 {{ backfillResults[lane.name]!.counts.failed }} 条。</p>
          <p v-if="backfillErrors[lane.name]" class="secondary small">{{ backfillErrors[lane.name] }} <a-button v-if="!backfillLost[lane.name]" size="small" :loading="pollBusy[lane.name]" @click="poll(lane.name)">重新查询</a-button></p>
          <p v-if="backfillResults[lane.name]!.status==='completed' && !backfillResults[lane.name]!.results.length" class="secondary small">该时间范围没有可补发的批次。</p>
          <details v-if="backfillResults[lane.name]!.results.length"><summary>查看批次结果</summary><ul><li v-for="item in backfillResults[lane.name]!.results" :key="item.batchId">{{ item.beijingTime }} · {{ item.batchId }}：{{ item.status==='delivered' ? '补发成功' : item.status==='duplicate' ? '已有' : '失败' }}<span v-if="item.error">（{{ item.error }}）</span></li></ul></details>
          <p v-if="backfillResults[lane.name]!.status==='completed' && backfillResults[lane.name]!.counts.failed" class="secondary small">可再次补发以重试失败批次；已成功的批次不会重复添加。</p>
        </div>
      </section>
    </a-card>
    </div>
  </template></GatewayGuard>
</template>
<style scoped>
.backfill { border-top: 1px solid var(--color-border-1); margin-top: 18px; padding-top: 12px; }
.backfill h3 { margin: 0; font-size: 15px; }
.backfill-controls { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.backfill-controls .arco-select { width: 260px; max-width: 100%; }
.backfill-result { overflow-wrap: anywhere; }
</style>
