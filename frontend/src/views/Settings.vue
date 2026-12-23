<script setup lang="ts">
import { ref, watch, computed } from 'vue';
import { Message, Modal } from '@arco-design/web-vue';
import PageHead from '../components/PageHead.vue';
import GatewayGuard from '../components/GatewayGuard.vue';
import { useConsole } from '../store';
import { send } from '../api';
import type { HeroEffectsSettings, ModelProvider, ReasoningEffort } from '../types';
const store=useConsole();
const path=ref('');
const baseline=ref('');
const busy=ref(false);
const providerVisible=ref(false);
const providerBusy=ref(false);
const providerError=ref('');
const editingId=ref<string|null>(null);
const providerForm=ref({name:'',api:'openai-completions' as ModelProvider['api'],baseURL:'',models:'',apiKey:''});
function resetProvider(){providerError.value='';editingId.value=null;providerForm.value={name:'',api:'openai-completions',baseURL:'',models:'',apiKey:''};}
function openProvider(provider?:ModelProvider){resetProvider();if(provider){editingId.value=provider.id;providerForm.value={name:provider.name,api:provider.api,baseURL:provider.baseURL,models:provider.models.join('\n'),apiKey:''};}providerVisible.value=true;}
async function saveProvider(){
  if(providerBusy.value)return false;
  providerBusy.value=true;providerError.value='';
  const data={...providerForm.value,models:providerForm.value.models.split(/[\n,]/u).map(value=>value.trim()).filter(Boolean)};
  try{
    await send(editingId.value ? 'PUT' : 'POST', '/api/baoluo/settings/model-providers'+(editingId.value ? '/'+encodeURIComponent(editingId.value) : ''),data);
    await store.refreshBaoluo();Message.success('模型供应商已保存，在线成员重启后生效');resetProvider();return true;
  }catch(e){providerError.value=(e as Error).message;return false;}finally{providerBusy.value=false;}
}
function removeProvider(provider:ModelProvider){
  Modal.confirm({title:'删除模型供应商',content:`删除 ${provider.name} 后，该供应商在成员后端重启后不可用。`,okText:'删除',cancelText:'取消',onOk:async()=>{
    try{await send('DELETE','/api/baoluo/settings/model-providers/'+encodeURIComponent(provider.id));await store.refreshBaoluo();Message.success('供应商已删除，在线成员重启后生效');}
    catch(e){Message.error((e as Error).message);throw e;}
  }});
}
watch(()=>store.settings?.template,template=>{if(template && path.value===baseline.value){path.value=template.path;baseline.value=template.path;}},{immediate:true});
const labels:Record<string,string>={listen:'监听地址',adminRoles:'业务管理员角色',defaultRole:'默认角色',maxActive:'同时在线后端上限',idleTimeout:'空闲回收',startupTimeout:'启动超时',sessionMaxAge:'业务登录有效期',loginLinkTtl:'登录链接有效期',tenantRoot:'租户目录',repoRoot:'代码目录',patches:'共享配置层',rolePatches:'角色配置层',overlayDir:'管理台生成目录',featureCatalogFile:'功能目录'};
const runtime=computed(()=>Object.entries(store.settings?.runtime || {}).map(([key,value])=>({label:labels[key] || key,value:Array.isArray(value) ? value.join('、') : value && typeof value==='object' ? Object.entries(value).map(([k,v])=>k + '：' + (Array.isArray(v) ? v.join('、') : v)).join('\n') : String(value ?? '—')})));
async function save(value:string|null){
  busy.value=true;
  try{await send('PUT','/api/baoluo/settings/template',{path:value});path.value=baseline.value;await store.refreshBaoluo();Message.success('模板设置已保存，只影响之后新建的个人目录');}
  catch(e){Message.error((e as Error).message);}finally{busy.value=false;}
}
function disable(){Modal.confirm({title:'不使用新员工模板',content:'之后新成员将从空目录开始，已有个人目录不受影响。',okText:'停用模板',cancelText:'取消',onOk:()=>save('')});}
const effortLabels:Record<ReasoningEffort,string>={off:'关闭 off',low:'低 low',high:'高 high（默认）',max:'最高 max'};
const effort=ref<ReasoningEffort>('high');
const effortBusy=ref(false);
watch(()=>store.settings?.reasoning?.effort,value=>{if(value) effort.value=value;},{immediate:true});
async function saveEffort(value:ReasoningEffort|null){
  effortBusy.value=true;
  try{
    const result=await send<{restart:string[]}>('PUT','/api/baoluo/settings/reasoning',{effort:value});
    await store.refreshBaoluo();
    Message.success(result.restart.length ? '思考档位已保存，' + result.restart.length + ' 个在线成员重启后端后生效' : '思考档位已保存，成员下次启动后端时生效');
  }catch(e){Message.error((e as Error).message);}finally{effortBusy.value=false;}
}
const heroBusy=ref(false);
const heroForm=ref<HeroEffectsSettings>({
  enabled:false,showWordmark:true,showGlow:true,showGarland:false,showSnow:true,locked:true,
  logoMode:'always3d',randomLogoMode:false,logoSkin:'christmas3d',randomLogoSkin:false,ambience:'subtle',renderEngine:'auto',
});
watch(()=>store.settings?.heroEffects,value=>{
  if(value){
    const { source: _s, ...fields }=value;
    heroForm.value={...fields};
  }
},{immediate:true});
async function saveHero(reset=false){
  heroBusy.value=true;
  try{
    await send('PUT','/api/baoluo/settings/hero-effects',reset?{reset:true}:heroForm.value);
    await store.refreshBaoluo();
    Message.success(reset?'已恢复默认首页特效设置（已启用热重载的成员即时生效）':'首页特效已保存，已启用热重载的成员即时生效');
  }catch(e){Message.error((e as Error).message);}finally{heroBusy.value=false;}
}
</script>
<template>
  <PageHead title="系统设置" description="管理模型供应商、新成员目录模板和成员思考档位，并查看网关运行参数。" />
  <GatewayGuard section="settings"><template v-if="store.settings">
    <a-card title="模型供应商" :bordered="false">
      <template #extra><a-button type="primary" @click="openProvider()">新增供应商</a-button></template>
      <p>支持 OpenAI 兼容接口。保存后为新启动的成员后端注册模型路由；在线成员需重启后端，模型选择权限仍遵循现有设置。成员原有模型设置文件不被改写。</p>
      <a-empty v-if="!(store.settings.modelProviders || []).length" description="尚未配置模型供应商" />
      <div v-for="provider in store.settings.modelProviders || []" :key="provider.id" class="provider-row">
        <div><strong>{{ provider.name }}</strong><div class="secondary small mono">{{ provider.baseURL }}</div><div class="secondary small">{{ provider.models.join('、') }} · 密钥{{ provider.hasKey ? '已配置' : '未配置' }}</div></div>
        <a-space><a-button size="small" :aria-label="'编辑 '+provider.name" @click="openProvider(provider)">编辑</a-button><a-button size="small" status="danger" :aria-label="'删除 '+provider.name" @click="removeProvider(provider)">删除</a-button></a-space>
      </div>
    </a-card>
    <a-card title="新员工模板" :bordered="false">
      <template #extra><a-tag>{{ store.settings.template.source==='console' ? '管理台设置' : '配置文件' }}</a-tag></template>
      <p>新成员第一次登录时，从服务机目录复制个人配置。已有个人目录不受影响。</p>
      <a-alert v-if="store.settings.template.summary && !store.settings.template.summary.exists" type="error" class="section-alert" title="模板目录不存在，请修正路径或停用模板。" />
      <a-form :model="{path}" layout="vertical"><a-form-item label="服务机上的绝对目录"><a-input v-model="path" placeholder="/workspace/baoluo-lab/template" class="mono" :input-attrs="{'aria-label':'新员工模板路径'}" /></a-form-item></a-form>
      <a-space wrap><a-button type="primary" :loading="busy" @click="save(path)">保存模板</a-button><a-button :disabled="busy" @click="disable">不使用模板</a-button><a-button v-if="store.settings.template.source==='console'" :disabled="busy" @click="save(null)">恢复为配置文件</a-button></a-space>
      <div v-if="store.settings.template.summary" class="secondary small section-card"><p>会复制：{{ store.settings.template.summary.copied.join('、') || '空目录' }}</p><p v-if="store.settings.template.summary.skipped.length">跳过运行时数据：{{ store.settings.template.summary.skipped.join('、') }}</p></div>
    </a-card>
    <a-card v-if="store.settings.reasoning" title="思考档位" :bordered="false" class="section-card">
      <template #extra><a-tag>{{ store.settings.reasoning.source==='console' ? '管理台设置' : '默认' }}</a-tag></template>
      <p>统一设定所有非管理员成员的 DeepSeek 思考档位。管理员账号不受影响，成员的聊天界面也不变。</p>
      <a-radio-group v-model="effort" type="button" aria-label="思考档位"><a-radio v-for="choice in store.settings.reasoning.choices" :key="choice" :value="choice">{{ effortLabels[choice] }}</a-radio></a-radio-group>
      <div class="section-card"><a-space wrap><a-button type="primary" :loading="effortBusy" :disabled="effort===store.settings.reasoning.effort" @click="saveEffort(effort)">保存档位</a-button><a-button v-if="store.settings.reasoning.source==='console'" :disabled="effortBusy" @click="saveEffort(null)">恢复默认（high）</a-button></a-space></div>
      <p class="secondary small">在线成员需重启后端才生效（成员页显示「待重启」）；离线或空闲回收的成员下次登录自动生效。生效后，新对话和已有对话都从下一条消息起使用新档位。</p>
    </a-card>
    <a-card v-if="store.settings.heroEffects" title="首页特效（热生效）" :bordered="false" class="section-card">
      <template #extra><a-tag>{{ store.settings.heroEffects.source==='console' ? '管理台设置' : '默认' }}</a-tag></template>
      <p>实时写入 hero-effects.cordis.patch.yml，由租户端 dsh-hmr 热推送生效，无需重启或刷新页面。已运行的旧成员进程需重启一次以挂载该配置文件。关闭总开关后完全不加载 3D 插件代码与素材。</p>
      <a-form :model="heroForm" layout="horizontal" auto-label-width>
        <a-form-item label="启用插件（总开关）"><a-switch v-model="heroForm.enabled" /></a-form-item>
        <template v-if="heroForm.enabled">
          <a-form-item label="3D 字母 Logo"><a-switch v-model="heroForm.showWordmark" /></a-form-item>
          <a-form-item label="背景光晕"><a-switch v-model="heroForm.showGlow" /></a-form-item>
          <a-form-item label="顶部彩灯挂饰"><a-switch v-model="heroForm.showGarland" /></a-form-item>
          <a-form-item label="输入框飘雪与角霜"><a-switch v-model="heroForm.showSnow" /></a-form-item>
          <a-form-item label="锁定成员设置"><a-switch v-model="heroForm.locked" /></a-form-item>
          <a-form-item label="刷新随机交互模式"><a-switch v-model="heroForm.randomLogoMode" /></a-form-item>
          <a-form-item label="刷新随机 3D 皮肤"><a-switch v-model="heroForm.randomLogoSkin" /></a-form-item>
          <a-form-item label="词标形态"><a-radio-group v-model="heroForm.logoMode" type="button" :disabled="heroForm.randomLogoMode"><a-radio value="always3d">常态 3D</a-radio><a-radio value="hoverpop">悬停弹出</a-radio></a-radio-group></a-form-item>
          <a-form-item label="3D 皮肤"><a-radio-group v-model="heroForm.logoSkin" type="button" :disabled="heroForm.randomLogoSkin"><a-radio value="christmas3d">圣诞 3D</a-radio><a-radio value="pop3d">波普 3D</a-radio></a-radio-group></a-form-item>
          <a-form-item label="光晕强度"><a-radio-group v-model="heroForm.ambience" type="button"><a-radio value="subtle">精致</a-radio><a-radio value="festive">浓厚</a-radio><a-radio value="winter">冬日</a-radio></a-radio-group></a-form-item>
          <a-form-item label="渲染引擎"><a-radio-group v-model="heroForm.renderEngine" type="button"><a-radio value="auto">自动检测</a-radio><a-radio value="force3d">强制 3D</a-radio><a-radio value="fallback">静态精灵</a-radio></a-radio-group></a-form-item>
        </template>
      </a-form>
      <a-space wrap><a-button type="primary" :loading="heroBusy" @click="saveHero(false)">保存并立即生效</a-button><a-button v-if="store.settings.heroEffects.source==='console'" :disabled="heroBusy" @click="saveHero(true)">恢复默认</a-button></a-space>
    </a-card>
    <a-card title="运行参数" :bordered="false" class="section-card"><template #extra><a-tag>只读</a-tag></template><a-descriptions :data="runtime" :column="1" :label-style="{width:'180px'}" :value-style="{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}" /></a-card>
    <a-card title="配置生效方式" :bordered="false" class="section-card"><a-typography-paragraph>角色、功能与配额在后端启动时组装。在线成员需要重启后端才生效；网关运行参数需修改配置文件并重启网关。</a-typography-paragraph></a-card>
  </template></GatewayGuard>
  <a-modal v-model:visible="providerVisible" :title="editingId ? '编辑模型供应商' : '新增模型供应商'" :on-before-ok="saveProvider" :ok-loading="providerBusy" :mask-closable="!providerBusy" :closable="!providerBusy" ok-text="保存" @cancel="resetProvider" @close="resetProvider">
    <a-alert v-if="providerError" type="error" :title="providerError" class="section-alert" />
    <a-form :model="providerForm" layout="vertical">
      <a-form-item label="供应商名称"><a-input v-model="providerForm.name" :input-attrs="{'aria-label':'供应商名称'}" /></a-form-item>
      <a-form-item label="接口协议"><a-select v-model="providerForm.api" aria-label="接口协议"><a-option value="openai-completions">OpenAI Chat Completions</a-option><a-option value="openai-responses">OpenAI Responses</a-option></a-select></a-form-item>
      <a-form-item label="API 地址"><a-input v-model="providerForm.baseURL" placeholder="https://api.example.com/v1" :input-attrs="{'aria-label':'API 地址'}" /></a-form-item>
      <a-form-item label="可用模型 ID（每行一个）"><a-textarea v-model="providerForm.models" :textarea-attrs="{'aria-label':'可用模型 ID'}" /></a-form-item>
      <a-form-item :label="editingId ? '替换 API 密钥（留空保留原密钥）' : 'API 密钥'"><a-input-password v-model="providerForm.apiKey" autocomplete="new-password" :input-attrs="{'aria-label':'API 密钥',autocomplete:'new-password'}" /></a-form-item>
    </a-form>
  </a-modal>
</template>
<style scoped>
.provider-row{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:14px 0;border-top:1px solid var(--color-border-2)}
.provider-row:first-of-type{border-top:0}
</style>
