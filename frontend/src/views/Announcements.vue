<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { Message, Modal } from '@arco-design/web-vue';
import { IconPlus, IconRefresh, IconDragDotVertical, IconUp, IconDown, IconExport, IconEdit, IconCheck } from '@arco-design/web-vue/es/icon';
import { api, send } from '../api';
import AnnouncementPreview from '../components/AnnouncementPreview.vue';
import { base, mediaUrl, actions, blank, labels, modes, selected, approved, stateOf, payload, isStudio, readyClips, type Receipt,
  type Edition, type Asset, type Feature, type Verdict, type Slot, type Change } from '../announcements';

const route=useRoute();
const versions=ref<Edition[]>([]), library=ref<Asset[]>([]), day=ref(''), focus=ref('');
const tab=ref(route.query.tab==='review'?'演示审核':route.query.tab==='ready'?'待发布':'制作台'), tabs=['制作台','演示审核','待发布','版本管理','素材管理'];
const receipts=ref<Receipt[]>([]),target=ref(''),picks=ref<string[]>([]),showPublished=ref(false);
const releases=computed(()=>versions.value.filter(d=>!isStudio(d)));
const studios=computed(()=>versions.value.filter(isStudio));
const ready=computed(()=>readyClips(versions.value,receipts.value));
const destination=computed(()=>releases.value.find(v=>v.date===target.value&&!v.archived));
const batchName=(d:Edition)=>isStudio(d)?'制作 · '+d.candidate.slice(0,14):d.date;
const loading=ref(false), error=ref(''), query=ref(''), filter=ref('全部'), note=ref('');
const dialog=ref(''), newDate=ref(''), candidate=ref(''), editing=ref<Feature>(blank()), original=ref('');
const steps=ref(''), params=ref('{}'), dragged=ref(-1), pick=ref<Slot|null>(null);
const changes=ref<Change[]>([]), historical=ref<Edition>(), assetView=ref<Asset>(), uploading=ref(false);
const doc=computed(()=>versions.value.find(d=>d.date===day.value));
const active=computed(()=>doc.value?.items.find(i=>i.id===focus.value));
const preview=ref(false);
const clone=<T,>(x:T):T=>JSON.parse(JSON.stringify(x));
const stamp=(s?:string)=>s?new Date(s).toLocaleString('zh-CN',{hour12:false}):'—';
const isVideo=(m:Asset)=>['mp4','webm','gif'].includes(m.ext);
const isGif=(hash:string|null)=>library.value.find(a=>a.hash===hash)?.ext==='gif';
const uses=(hash:string)=>versions.value.flatMap(d=>d.items.filter(i=>[i.video,i.poster,i.sample].includes(hash)).map(i=>d.date+' · '+i.title));
const assets=computed(()=>library.value.filter(a=>a.name.toLowerCase().includes(query.value.toLowerCase()) &&
 (filter.value==='全部'|| (filter.value==='视频'?isVideo(a):!isVideo(a)))));
const counters=computed(()=>doc.value?.items.filter(i=>i.selected&&!i.decision&&i.video&&i.poster).length||0);
const colors:Record<string,string>={已采用:'green',待返工:'orange',待审核:'arcoblue',待制作:'purple'};
const color=(i:Feature)=>colors[stateOf(i)]||'gray';
function chooseDay(value:unknown){const next=versions.value.find(v=>v.date===value);if(next)selectDoc(next)}
function chooseLayout(value:unknown){update(d=>{d.layout=value==='dialog'?'dialog':'card'})}
function includeActive(){if(doc.value&&active.value)changeSelection(doc.value.items.indexOf(active.value),true)}
function progressLabel(d:Edition){
  const list=d.items.filter(i=>i.selected);
  if(!list.length)return '待选题';
  if(list.some(i=>i.decision?.verdict==='rework'))return '待返工';
  if(list.every(i=>i.decision))return approved(d)?'已审核':'全部跳过';
  return list.some(i=>!i.decision&&(!i.video||!i.poster))?'待制作':'审核中';
}
function selectDoc(d:Edition){
  day.value=d.date; focus.value=d.items.find(i=>i.selected&&!i.decision)?.id||d.items[0]?.id||'';note.value='';preview.value=false;
}
async function action(fn:()=>Promise<void>){
  if(loading.value)return;
  loading.value=true;error.value='';
  try{await fn()}catch(e){error.value=e instanceof Error?e.message:String(e);Message.error(error.value)}
  finally{loading.value=false}
}
async function load(){
  const data=await api<{versions:Edition[],media:Asset[],shipped:Receipt[]}>(base);
  versions.value=data.versions;library.value=data.media;receipts.value=data.shipped||[];
  if(!destination.value)target.value=releases.value.find(v=>!v.archived)?.date||'';
  picks.value=[];
  if(!doc.value&&versions.value.length)selectDoc(versions.value[0]);
  if(doc.value&&!active.value)selectDoc(doc.value);
}
onMounted(()=>action(load));
function replace(d:Edition){
  versions.value=[d,...versions.value.filter(v=>v.date!==d.date)].sort((a,b)=>b.date.localeCompare(a.date));
  day.value=d.date;note.value='';
}
async function save(d:Edition){
  const updated=await send<Edition>('PUT',base+'/'+d.date,payload(d));replace(updated);
}
function update(change:(draft:Edition)=>void){
  if(!doc.value)return;
  if(doc.value.archived)return Message.warning('已发布版本只读');
  const draft=clone(doc.value);change(draft);
  return action(async()=>{await save(draft);Message.success('版本已保存')});
}
function createBatch(){
  candidate.value='';dialog.value='新建制作批次';
}
function showReady(d:Edition){
  target.value=d.date;picks.value=[];tab.value='待发布';
}
function removeFromVersion(){
  const d=doc.value,i=active.value;
  if(!d||!i||isStudio(d)||d.archived)return;
  Modal.confirm({title:'从本版移出「'+i.title+'」？',content:'制作批次、素材和审核历史会保留。',okText:'移出本版',
    onOk:()=>action(async()=>{
      await save({...d,items:d.items.filter(row=>row.id!==i.id)});
      selectDoc(doc.value!);
    })});
}
function bind(){
  const d=destination.value;
  if(!d||!picks.value.length)return;
  const rows=picks.value.map(digest=>ready.value.find(r=>r.digest===digest)!);
  if(rows.some(r=>!r))return Message.warning('成片状态已更新，请刷新后重选');
  if(new Set(rows.map(r=>r.item.id)).size!==rows.length)return Message.warning('同一功能只能选择一条演示');
  action(async()=>{
    const saved=await send<Edition>('POST',base+'/'+d.date+'/select',{revision:d.revision,
      picks:rows.map(r=>({origin:r.doc.date,id:r.item.id,digest:r.digest}))});
    replace(saved);selectDoc(saved);picks.value=[];tab.value='演示审核';
    Message.success('已加入版本，可调整顺序和展示方式');
  });
}
function create(){
  newDate.value=new Date().toLocaleDateString('sv-SE');candidate.value='';dialog.value='新建版本';
}
function createVersion(){
  if(dialog.value==='新建制作批次'){
    if(!candidate.value.trim())return Message.warning('请填写批次名称或录制提交');
    return action(async()=>{
      const suffix=Array.from(crypto.getRandomValues(new Uint8Array(12)),x=>x.toString(16).padStart(2,'0')).join('');
      await save({date:'studio-'+suffix,candidate:candidate.value,revision:0,base:'',layout:'card',items:[]});
      selectDoc(doc.value!);tab.value='演示审核';dialog.value='';
    });
  }
  if(!newDate.value||!candidate.value.trim())return Message.warning('请填写版本日期和候选标识');
  action(async()=>{
    if(dialog.value==='编辑版本'){
      await save({...doc.value!,candidate:candidate.value});
    }else{
      if(versions.value.some(d=>d.date===newDate.value))throw Error('该日期已有公告');
      await save({date:newDate.value,candidate:candidate.value,revision:0,base:'',layout:'card',items:[]});
      selectDoc(doc.value!);
      if(tab.value==='待发布')target.value=newDate.value;
      else tab.value='演示审核';
    }
    dialog.value='';
  });
}
function edit(i?:Feature){
  original.value=i?.id||''; editing.value=clone(i||blank());steps.value=editing.value.steps.join('\n');
  params.value=JSON.stringify(editing.value.parameters,null,2);dialog.value=i?'编辑演示':'新增选题';
}
function saveItem(){
  const item=clone(editing.value), draft=clone(doc.value!);
  if(!item.title.trim()||!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(item.id))return Message.warning('请填写标题和有效的功能 ID');
  if(!original.value&&draft.items.some(i=>i.id===item.id))return Message.warning('功能 ID 已存在');
  if(item.action==='example'){
    try{item.parameters=JSON.parse(params.value);if(!item.parameters||Array.isArray(item.parameters)||typeof item.parameters!=='object'||Object.values(item.parameters).some(v=>typeof v!=='string'))throw Error()}
    catch{return Message.warning('示例参数应为键值均为字符串的 JSON 对象')}
    if(!item.sample)return Message.warning('请选取示例图');
  }
  if(['template','example'].includes(item.action)&&!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(item.templateId))return Message.warning('模板 ID 仅支持小写字母、数字和连字符');
  if(['open','none'].includes(item.action))item.templateId='';
  if(item.action!=='example'){item.parameters={};item.sample=null}
  item.steps=steps.value.split('\n').map(v=>v.trim()).filter(Boolean);
  if(original.value)draft.items[draft.items.findIndex(i=>i.id===original.value)]=item;
  else draft.items.push(item);
  action(async()=>{await save(draft);focus.value=item.id;dialog.value='';Message.success('已保存演示')});
}
function move(from:number,to:number){
  dragged.value=-1;
  if(!doc.value||from<0||to<0||to>=doc.value.items.length||from===to)return;
  update(d=>d.items.splice(to,0,d.items.splice(from,1)[0]));
}
function decide(verdict:Verdict){
  const d=doc.value!,i=active.value!;
  if(verdict==='rework'&&!note.value.trim())return Message.warning('请先填写返工意见');
  const body={revision:d.revision,digest:i.digest,verdict,comment:note.value};
  const submit=()=>action(async()=>{
    const result=await send<Edition>('POST',base+'/'+d.date+'/decisions/'+i.id,body);
    replace(result);Message.success(labels[verdict]+' · '+i.title);
  });
  if(verdict==='approve')Modal.confirm({title:'采用「'+i.title+'」？',content:'本次结论仅适用于当前素材、文案和体验入口，不会发布到 DSH。',okText:'确认采用',onOk:submit});
  else submit();
}
async function upload(file:File){
  const data=await api<Asset>(base+'/media?name='+encodeURIComponent(file.name),{method:'POST',body:file,headers:{'content-type':'application/octet-stream'}});
  library.value=[data,...library.value.filter(a=>a.hash!==data.hash)];
  return data;
}
async function uploadFiles(e:Event,slot?:Slot){
  const input=e.target as HTMLInputElement,files=Array.from(input.files||[]);input.value='';
  if(!files.length||uploading.value)return;
  uploading.value=true;
  try{
    for(const file of files){
      const a=await upload(file);
      if(slot){
        if((slot==='video')!==isVideo(a))throw Error('请选择正确类型的文件');
        editing.value[slot]=a.hash;
      }
    }
    Message.success('上传完成');
  }catch(e){Message.error(String(e))}finally{uploading.value=false}
}
function history(){
  action(async()=>{changes.value=await api<Change[]>(base+'/'+day.value+'/history');historical.value=undefined;dialog.value='审核记录'});
}
function showChange(c:Change){action(async()=>{historical.value=await api<Edition>(base+'/'+day.value+'/history/'+c.revision)})}
const fields:Record<Slot,string>={video:'演示视频',poster:'封面',sample:'示例图'};
const slots=computed<Slot[]>(()=>editing.value.action==='example'?['video','poster','sample']:['video','poster']);
function pickAsset(a:Asset){if(pick.value){editing.value[pick.value]=a.hash;pick.value=null}}
function editVersion(){
  newDate.value=day.value;candidate.value=doc.value!.candidate;dialog.value='编辑版本';
}
function changeSelection(index:number,value:boolean){
  update(d=>{d.items[index].selected=value});
}
</script>
<template>
<div class="ann">
  <div class="line heading">
    <div><h1>版本公告</h1><p>管理 DSH Web 新功能演示，确认选题和发布素材。</p></div>
    <div class="row"><a-button :loading="loading" @click="action(load)"><IconRefresh/> 刷新</a-button>
      <a-button v-if="tab==='制作台'" type="primary" @click="createBatch"><IconPlus/> 新建制作批次</a-button>
      <a-button v-else type="primary" @click="create"><IconPlus/> 新建版本</a-button></div>
  </div>
  <nav><button v-for="name in tabs" :key="name" :class="{current:tab===name}" @click="tab=name">{{name}}</button></nav>
  <a-alert v-if="error" type="error" style="margin-bottom:16px">{{error}}</a-alert>
  <div v-if="tab==='制作台'" class="panel">
    <div class="line"><h3>提前制作</h3><a-button @click="tab='待发布'">待发布 · {{ready.filter(r=>!r.dates.length).length}}</a-button></div>
    <p>先选题、录制和审核，发版日期可以以后再定。普通发版无需在这里创建版本。</p>
    <div class="table-wrap" v-if="studios.length"><table><thead><tr><th>制作批次 / 录制提交</th><th>进度</th><th>已选</th><th>已就绪</th><th>更新时间</th><th>操作</th></tr></thead>
    <tbody><tr v-for="v in studios" :key="v.date"><td :title="v.candidate">{{v.candidate.slice(0,24)}}</td><td>{{progressLabel(v)}}</td><td>{{selected(v)}}</td><td>{{approved(v)}}</td><td>{{stamp(v.updated)}}</td>
    <td><a-button type="text" @click="selectDoc(v);tab='演示审核'">选题与审核</a-button></td></tr></tbody></table></div>
    <a-empty v-else description="从新建制作批次开始，或让 Agent 提交选题"/>
  </div>
  <div v-if="tab==='待发布'" class="panel">
    <div class="line"><h3>已审核演示</h3><label><input type="checkbox" v-model="showPublished" @change="picks=[]"/> 包含已发布</label></div>
    <p>选择要随版本发布的成片。加入版本后仍需单独发版，未选的成片会留在这里。</p>
    <div class="row"><a-select v-model="target" placeholder="选择发布版本" style="width:200px" @change="picks=[]">
      <a-option v-for="v in releases.filter(r=>!r.archived)" :key="v.date" :value="v.date">{{v.date}}</a-option></a-select>
      <a-button @click="create">新建版本</a-button>
      <a-button type="primary" :disabled="!destination||!picks.length||loading" @click="bind">加入版本（{{picks.length}}）</a-button></div>
    <div class="grid"><div v-for="r in ready.filter(v=>showPublished||!v.dates.length)" :key="r.digest" class="tile">
      <img :src="mediaUrl(r.item.poster)" alt="演示封面"/>
      <label><input type="checkbox" v-model="picks" :value="r.digest" :disabled="destination?.items.some(i=>i.id===r.item.id)"/> {{r.item.title}}</label>
      <small>{{r.dates.length?'已发布 · '+r.dates.join('、'):'已就绪'}} · {{batchName(r.doc)}}</small>
      <a-button size="small" @click="selectDoc(r.doc);focus=r.item.id;tab='演示审核'">查看成片</a-button>
    </div></div><a-empty v-if="!ready.some(r=>showPublished||!r.dates.length)" description="暂无待发布的演示"/>
  </div>
  <div v-if="tab==='版本管理'" class="panel">
    <div class="line"><h3>公告版本</h3><span class="sub">共 {{releases.length}} 个版本</span></div>
    <div class="table-wrap"><table>
      <thead><tr><th>版本日期</th><th>候选版本</th><th>展示方式</th><th>已选演示</th><th>采用进度</th><th>状态</th><th>最近更新</th><th>操作</th></tr></thead>
      <tbody><tr v-for="v in releases" :key="v.date">
        <td><b>{{v.date}}</b></td><td :title="v.candidate">{{v.candidate.slice(0,18)}}</td>
        <td>{{v.layout==='card'?'左下角卡片':'居中弹窗'}}</td><td>{{selected(v)}} / {{v.items.length}}</td>
        <td><div class="row"><progress :value="approved(v)" :max="selected(v)||1"/>{{approved(v)}} / {{selected(v)}}</div></td>
        <td><a-tag :color="progressLabel(v)==='已审核'?'green':progressLabel(v)==='待返工'?'orange':'arcoblue'">{{progressLabel(v)}}</a-tag></td>
        <td>{{stamp(v.updated)}}</td><td><a-button v-if="!v.archived" type="text" @click="showReady(v)">选成片</a-button><a-button type="text" @click="selectDoc(v);tab='演示审核'">{{v.archived?'已发布 · 查看':'进入审核'}}</a-button></td>
      </tr></tbody>
    </table></div>
    <a-empty v-if="!releases.length&&!loading" description="需要随版本发布演示时再新建版本" />
  </div>
  <template v-if="tab==='演示审核'">
    <a-empty v-if="!doc" description="请先新建版本"/>
    <template v-else>
      <div class="line edition">
        <div class="row"><a-select :model-value="day" style="width:150px" @change="chooseDay">
          <a-option v-for="v in versions" :key="v.date" :value="v.date">{{batchName(v)}}</a-option></a-select>
          <a-button v-if="!isStudio(doc)" :disabled="doc.archived" :title="doc.candidate" @click="editVersion"><IconEdit/> {{doc.candidate.split(' · ')[0].slice(0,14)}}</a-button>
          <a-radio-group v-if="!isStudio(doc)" :disabled="doc.archived" type="button" :model-value="doc.layout" @change="chooseLayout">
            <a-radio value="card">左下角卡片</a-radio><a-radio value="dialog">居中弹窗</a-radio></a-radio-group>
        </div>
        <div class="row"><a-button @click="history">审核记录 #{{doc.revision}}</a-button>
          <a-button @click="preview=!preview">{{preview?'返回审核':'三栏预览'}}</a-button>
          <a v-if="!isStudio(doc)" :href="base+'/'+day+'/export?revision='+doc.revision" class="export"><IconExport/> 导出已采用 ({{approved(doc)}})</a>
          <a-button v-else @click="tab='待发布'">查看待发布</a-button>
        </div>
      </div>
      <p v-if="isStudio(doc)">制作批次 · {{doc.candidate}}　预览使用今天的日期，审核通过后进入待发布列表。</p>
      <p v-else-if="doc.archived">已发布 · 只读归档</p>
      <p v-else-if="active?.decision?.reviewedOn && active.decision.reviewedOn!==doc.candidate">录制基准与本版不同。发版前 Agent 会核对相关代码，必要时请在本版重新确认采用。</p>
      <div v-if="preview" class="panel"><AnnouncementPreview :doc="doc" :library="library"/></div>
      <div v-else class="review">
        <aside class="panel choices">
          <div class="line"><h3>选题与顺序</h3><a-button v-if="!doc.archived" type="text" size="small" @click="edit()"><IconPlus/> 新增</a-button></div>
          <a-button v-if="!isStudio(doc)&&!doc.archived" long @click="showReady(doc)">从待发布列表选择</a-button>
          <p>勾选要制作的功能，拖动调整顺序</p>
          <div class="line counts"><span>已选 {{selected(doc)}} 项 · 待审 {{counters}} 项</span>
            <a-button size="mini" type="text" @click="update(d=>{const all=d.items.every(i=>i.selected);d.items.forEach(i=>i.selected=!all)})">{{selected(doc)===doc.items.length?'取消全选':'全选'}}</a-button></div>
          <div v-for="(i,n) in doc.items" :key="i.id" :class="['choice',{active:i.id===focus}]" draggable="true"
              @dragstart="dragged=n" @dragend="dragged=-1" @dragover.prevent @drop.prevent="move(dragged,n)" @click="focus=i.id;note=''">
            <IconDragDotVertical class="drag"/>
            <input type="checkbox" :disabled="doc.archived" :aria-label="'选中'+i.title" :checked="i.selected" @click.stop @change="changeSelection(n,($event.target as HTMLInputElement).checked)"/>
            <button class="choice-body"><b>{{i.title}}</b><small><a-tag :color="color(i)" size="small">{{stateOf(i)}}</a-tag> {{modes[i.mode]}}</small></button>
            <div class="arrows"><button aria-label="上移" :disabled="!n" @click.stop="move(n,n-1)"><IconUp/></button><button aria-label="下移" :disabled="n===doc.items.length-1" @click.stop="move(n,n+1)"><IconDown/></button></div>
          </div>
          <a-empty v-if="!doc.items.length" description="等待添加演示选题"/>
        </aside>
        <section class="panel detail" v-if="active">
          <div class="line"><div class="row"><h2>{{active.title}}</h2><a-tag :color="color(active)">{{stateOf(active)}}</a-tag></div>
            <div v-if="!doc.archived" class="row"><a-button v-if="!isStudio(doc)" @click="removeFromVersion">移出本版</a-button>
            <a-button @click="edit(active)"><IconEdit/> 编辑演示</a-button></div></div>
          <p>{{active.summary||active.reason}}</p>
          <div class="content">
            <div class="screen">
              <img v-if="isGif(active.video)" :src="mediaUrl(active.video)" alt="演示动图"/>
              <video v-else-if="active.video" :key="active.video" :src="mediaUrl(active.video)" controls playsinline muted loop autoplay :poster="mediaUrl(active.poster)"/>
              <a-empty v-else description="待制作 · 可通过编辑演示上传成片"/>
            </div>
            <div class="facts">
              <small>公告封面</small>
              <img v-if="active.poster" :src="mediaUrl(active.poster)" alt="公告封面"/>
              <div v-else class="missing">尚未选择封面</div>
              <small>体验入口</small><b>{{actions[active.action]}}</b>
              <p v-if="active.templateId">{{active.templateId}}</p>
              <small>制作方式</small><b>{{modes[active.mode]}}</b><p>{{active.estimate}}</p>
            </div>
          </div>
          <details><summary>推荐理由与演示步骤</summary><p>{{active.reason}}</p><p v-if="active.access">适用范围 · {{active.access}}</p>
            <ol><li v-for="(step,n) in active.steps" :key="n">{{step}}</li></ol><p>{{active.entry}} {{active.source}}</p></details>
          <div v-if="active.decision" class="prior">{{labels[active.decision.verdict]}} · {{active.decision.actor}} · {{stamp(active.decision.at)}}　{{active.decision.comment}}</div>
          <div v-if="doc.archived" class="prior">已归档</div>
          <div v-else-if="active.selected" class="decide">
            <a-textarea v-model="note" :max-length="2000" placeholder="审核意见，返工时必填。Agent 将读取这里的修改要求。" :auto-size="{minRows:2,maxRows:5}"/>
            <div class="line"><span class="sub">审核通过后仍需单独发布</span><div class="row">
              <a-button :disabled="loading" @click="decide('skip')">跳过</a-button>
              <a-button status="warning" :disabled="loading" @click="decide('rework')">返工</a-button>
              <a-button type="primary" :disabled="loading||!active.video||!active.poster||!active.summary" @click="decide('approve')"><IconCheck/> 采用</a-button>
            </div></div>
          </div>
          <a-button v-else type="primary" @click="includeActive">{{isStudio(doc)?'选入制作队列':'选入本版'}}</a-button>
        </section>
        <section v-else class="panel"><a-empty description="请添加或选择演示"/></section>
      </div>
    </template>
  </template>
  <div class="panel" v-if="tab==='素材管理'">
    <div class="line"><div class="row"><a-input-search v-model="query" placeholder="搜索文件名" allow-clear style="width:220px"/>
      <a-radio-group type="button" v-model="filter"><a-radio v-for="f in ['全部','视频','图片']" :key="f" :value="f">{{f}}</a-radio></a-radio-group></div>
      <label class="upload primary">{{uploading?'正在上传…':'＋ 上传素材'}}<input type="file" :disabled="uploading" multiple hidden accept="video/mp4,video/webm,image/gif,image/jpeg,image/png,image/webp" @change="uploadFiles($event)"/></label>
    </div>
    <p>视频最大 100 MB，图片最大 12 MB。同一文件可复用，替换后保留历史素材。</p>
    <div class="grid"><button v-for="m in assets" :key="m.hash" class="tile" @click="assetView=m">
      <video v-if="isVideo(m)&&m.ext!=='gif'" :src="mediaUrl(m.hash)+'#t=0.1'" muted preload="metadata"/>
      <img v-else loading="lazy" :src="mediaUrl(m.hash)" alt="素材预览"/>
      <b :title="m.name">{{m.name}}</b><small>{{m.ext.toUpperCase()}} · {{(m.size/1048576).toFixed(2)}} MB · {{uses(m.hash).length}} 处引用</small>
    </button></div><a-empty v-if="!assets.length" description="没有匹配的素材"/>
  </div>

  <a-modal :visible="dialog==='新建制作批次'" title="新建制作批次" @cancel="dialog=''" :footer="false">
    <p>填写录制时的 DSH 提交 SHA，或使用便于识别的批次名称。只填名称的成片需要在发版前确认适用性。</p>
    <a-input v-model="candidate" placeholder="例如 商品套图 · 冬季模板" :max-length="120"/>
    <div class="end"><a-button @click="dialog=''">取消</a-button><a-button type="primary" @click="createVersion">开始选题</a-button></div>
  </a-modal>
  <a-modal :visible="dialog==='新建版本'||dialog==='编辑版本'" :title="dialog" @cancel="dialog=''" :footer="false">
    <div class="form"><label>版本日期<input type="date" v-model="newDate" :disabled="dialog==='编辑版本'"/></label>
      <label>候选版本<a-input v-model="candidate" placeholder="发布候选提交 SHA 或版本标识"/></label></div>
    <p>正式发布使用完整提交 SHA。更换候选会保留成片审核结论，发版前核对相关功能变化。</p>
    <div class="end"><a-button @click="dialog=''">取消</a-button><a-button type="primary" :loading="loading" @click="createVersion">保存</a-button></div>
  </a-modal>
  <a-modal :visible="dialog==='编辑演示'||dialog==='新增选题'" :title="dialog" :width="740" :footer="false" :mask-closable="false" @cancel="dialog=''">
    <div class="form">
      <label>功能 ID<a-input v-model="editing.id" :disabled="!!original" placeholder="小写英文、数字和连字符"/></label>
      <label>标题<a-input v-model="editing.title" :max-length="120" placeholder="用户看到的功能名"/></label>
      <label class="wide">公告简介<a-textarea v-model="editing.summary" :max-length="500" placeholder="介绍这项功能有什么用"/></label>
      <label>制作方式<a-select v-model="editing.mode"><a-option v-for="(s,k) in modes" :key="k" :value="k">{{s}}</a-option></a-select></label>
      <label>体验入口<a-select v-model="editing.action"><a-option v-for="(s,k) in actions" :key="k" :value="k">{{s}}</a-option></a-select></label>
      <label v-if="['template','example'].includes(editing.action)">模板 ID<a-input v-model="editing.templateId"/></label>
      <label v-if="editing.action==='example'">示例参数（JSON）<a-textarea v-model="params"/></label>
      <div class="wide row slots">
        <div v-for="slot in slots" :key="slot" class="slot">
          <b>{{fields[slot]}}</b>
          <div v-if="editing[slot]" class="chosen">
            <video v-if="slot==='video'&&!isGif(editing[slot])" :src="mediaUrl(editing[slot])" controls muted/>
            <img v-else :src="mediaUrl(editing[slot])" :alt="fields[slot]"/>
          </div>
          <div class="row"><label class="upload">上传<input hidden type="file" :disabled="uploading" :accept="slot==='video'?'video/mp4,video/webm,image/gif':'image/jpeg,image/png,image/webp'" @change="uploadFiles($event,slot)"/></label>
          <a-button size="small" @click="pick=slot">素材库</a-button><a-button v-if="editing[slot]" type="text" size="small" @click="editing[slot]=null">移除</a-button></div>
        </div>
      </div>
      <details class="wide"><summary>推荐信息、操作步骤及英文文案</summary>
        <div class="form">
          <label>推荐理由<a-textarea v-model="editing.reason"/></label><label>演示步骤（每行一步）<a-textarea v-model="steps"/></label>
          <label>开放范围及依据<a-input v-model="editing.access"/></label><label>预计用时<a-input v-model="editing.estimate"/></label>
          <label>制作脚本<a-select v-model="editing.recipe"><a-option value="manual">按选题制作后导入</a-option><a-option value="product-set" :disabled="editing.id!=='product-set'">商品套图自动录制</a-option></a-select></label>
          <label>英文标题<a-input v-model="editing.titleEn"/></label><label>英文简介<a-textarea v-model="editing.summaryEn"/></label>
        </div>
      </details>
    </div>
    <div class="line"><a-checkbox v-model="editing.selected">选入本版</a-checkbox>
      <div class="row"><a-button @click="dialog=''">取消</a-button><a-button type="primary" :loading="uploading||loading" @click="saveItem">保存演示</a-button></div></div>
    <p v-if="original">更换素材、文案或体验入口后，当前项需要重新审核。</p>
  </a-modal>
  <a-modal :visible="!!pick" title="从素材库选择" :width="780" :footer="false" @cancel="pick=null">
    <div class="grid"><button class="tile" v-for="m in library.filter(a=>isVideo(a)===(pick==='video'))" :key="m.hash" @click="pickAsset(m)">
      <video v-if="isVideo(m)&&m.ext!=='gif'" :src="mediaUrl(m.hash)+'#t=0.1'" muted preload="metadata"/>
      <img v-else :src="mediaUrl(m.hash)" alt="素材"/><b>{{m.name}}</b></button></div>
    <a-empty v-if="!library.some(a=>isVideo(a)===(pick==='video'))" description="没有可用素材，请先上传"/>
  </a-modal>
  <a-modal :visible="!!assetView" :title="assetView?.name" :width="720" :footer="false" @cancel="assetView=undefined">
    <template v-if="assetView"><div class="screen">
      <video v-if="isVideo(assetView)&&assetView.ext!=='gif'" :src="mediaUrl(assetView.hash)" autoplay controls muted loop/>
      <img v-else :src="mediaUrl(assetView.hash)" alt="素材"/>
    </div><p>上传人 {{assetView.actor}}　{{stamp(assetView.at)}}</p>
    <p>当前引用：{{uses(assetView.hash).join('，')||'无'}}</p><small>SHA-256　{{assetView.hash}}</small></template>
  </a-modal>
  <a-drawer :visible="dialog==='审核记录'" title="审核记录" :width="540" :footer="false" @cancel="dialog=''">
    <div v-if="historical"><a-button @click="historical=undefined">返回记录</a-button>
      <h3>{{historical.date}} · 第 {{historical.revision}} 次修改</h3><p>{{historical.candidate}}</p>
      <article v-for="i in historical.items" :key="i.id"><b>{{i.title}} · {{stateOf(i)}}</b><p>{{i.summary}}</p><p>{{actions[i.action]}} {{i.templateId}}</p>
        <video v-if="i.video&&!isGif(i.video)" controls muted :src="mediaUrl(i.video)" style="width:100%" :poster="mediaUrl(i.poster)"/>
        <img v-else-if="i.video" :src="mediaUrl(i.video)" style="width:100%" alt="演示"/>
        <p>{{i.decision?.comment}}</p><small>{{i.digest}}</small></article>
    </div>
    <div v-else><article v-for="c in changes" :key="c.revision"><div class="line"><b>{{c.action}} {{c.feature}}</b><a-button type="text" @click="showChange(c)">查看当时版本</a-button></div>
      <small>{{stamp(c.at)}} · {{c.actor}} · #{{c.revision}}</small><p>{{c.comment}}</p></article></div>
  </a-drawer>
</div>
</template>
<style scoped>
.ann{max-width:1800px;margin:auto;--accent:rgb(var(--primary-6))}
h1,h2,h3,p{margin:0}h1{font-size:23px}h2{font-size:19px}h3{font-size:16px}
p,small,.sub{color:var(--color-text-3);overflow-wrap:anywhere}p{margin:7px 0;line-height:1.65;font-size:13px}small,.sub{font-size:12px}
.line,.row,.end,.choice,.choice-body small,nav{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.line{justify-content:space-between}.end{justify-content:flex-end;margin-top:20px}
nav{gap:25px;margin:10px 0 20px;border-bottom:1px solid var(--color-border-2)}
nav button,.choice-body,.arrows button,.tile{background:none;font:inherit;border:0;cursor:pointer;color:inherit}
nav button{padding:12px 2px;border-bottom:3px solid transparent;color:var(--color-text-2)}nav button.current{color:var(--accent);border-color:var(--accent);font-weight:600}
.panel{background:var(--color-bg-2);border:1px solid var(--color-border-2);padding:21px;border-radius:12px;min-width:0}
.edition{margin-bottom:16px}.review{display:grid;grid-template-columns:clamp(285px,25%,370px) minmax(0,1fr);gap:16px;align-items:start}
.choice{border:1px solid transparent;flex-wrap:nowrap;margin-top:5px;padding:12px 8px;border-radius:8px;cursor:pointer;gap:6px}
.choice:hover,.tile:hover{background:var(--color-fill-2)}.choice.active{border-color:rgb(var(--primary-4));background:var(--color-primary-light-1)}
.choice-body{flex:1;text-align:left;min-width:0;word-break:break-word;line-height:1.5;padding:0 4px}
.choice-body small{gap:6px;margin-top:7px}.choice input{width:15px;height:15px;accent-color:var(--accent)}
.drag,.arrows{color:var(--color-text-3)}.drag{cursor:grab}.arrows button{display:block;font-size:12px;padding:3px}.arrows button:disabled{opacity:.25;cursor:default}
.counts{padding:9px 0;color:var(--color-text-2);font-size:13px;border-bottom:1px solid var(--color-border-2)}
.content{display:grid;grid-template-columns:minmax(0,1fr) minmax(150px,22%);gap:20px;margin:18px 0}
.screen,.chosen,.missing{border-radius:9px;background:var(--color-fill-2);display:grid;place-items:center;overflow:hidden}
.screen{aspect-ratio:16/10;border:1px solid var(--color-border-2)}
.screen>*{max-width:100%;max-height:100%;min-height:0}.screen video,.screen img{width:100%;height:100%;object-fit:contain}
.facts img,.missing{width:100%;aspect-ratio:16/10;border:1px solid var(--color-border-2);border-radius:6px;object-fit:contain}
.facts small{display:block;margin:16px 0 7px}.facts small:first-child{margin-top:0}.facts b{font-size:13px}.facts p{font-size:12px}
details,article{padding:14px 0;border-top:1px solid var(--color-border-2);line-height:1.7}summary{cursor:pointer;font-weight:500}
.decide .line{margin-top:14px}.prior{padding:10px 14px;background:var(--color-fill-2);border-radius:7px;margin:0 0 14px;overflow-wrap:anywhere}
.export,.upload{display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:rgb(var(--primary-6));font-size:14px}
.export,.primary{padding:0 14px;height:32px;border-radius:4px;color:white;background:rgb(var(--primary-6))}
.table-wrap{overflow:auto;margin-top:20px}table{width:100%;border-collapse:collapse;white-space:nowrap;text-align:left}
td,th{padding:15px 12px;border-bottom:1px solid var(--color-border-2)}th{background:var(--color-fill-2);font-size:13px}progress{width:76px;accent-color:var(--accent)}
.form,.grid{display:grid;gap:16px}.form{grid-template-columns:repeat(2,minmax(0,1fr));margin:10px 0 20px}.form>label{display:grid;gap:7px;align-content:start;min-width:0}
.wide{grid-column:1/-1}.form input[type=date]{height:32px;border:0;background:var(--color-fill-2);color:inherit;padding:0 10px}
.slots{align-items:flex-start}.slot{flex:1;min-width:170px;padding:10px;background:var(--color-fill-1);border-radius:8px}.slot b{font-size:13px}.slot .row{margin-top:8px}
.chosen{margin-top:6px}.chosen>*{width:100%;height:105px;object-fit:contain}
.grid{grid-template-columns:repeat(auto-fill,minmax(194px,1fr));margin-top:16px}
.tile{display:grid;min-width:0;text-align:left;gap:9px;padding:9px;border:1px solid var(--color-border-2);border-radius:10px}.tile b{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:13px}
.tile img,.tile video{width:100%;height:145px;object-fit:contain;background:var(--color-fill-2);border-radius:6px}
@media(max-width:1050px){.review{grid-template-columns:1fr}.choices{max-height:370px;overflow:auto}.content{grid-template-columns:1fr}.facts img{width:160px}.panel{padding:14px}}
</style>
