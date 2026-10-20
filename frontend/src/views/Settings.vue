<script setup lang="ts">
import { ref, watch, computed } from 'vue';
import { Message, Modal } from '@arco-design/web-vue';
import PageHead from '../components/PageHead.vue';
import GatewayGuard from '../components/GatewayGuard.vue';
import { useConsole } from '../store';
import { send } from '../api';
import type { ReasoningEffort } from '../types';
const store=useConsole();
const path=ref('');
const baseline=ref('');
const busy=ref(false);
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
</script>
<template>
  <PageHead title="系统设置" description="管理新成员目录模板和成员思考档位，并查看网关运行参数。" />
  <GatewayGuard section="settings"><template v-if="store.settings">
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
    <a-card title="运行参数" :bordered="false" class="section-card"><template #extra><a-tag>只读</a-tag></template><a-descriptions :data="runtime" :column="1" :label-style="{width:'180px'}" :value-style="{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}" /></a-card>
    <a-card title="配置生效方式" :bordered="false" class="section-card"><a-typography-paragraph>角色、功能与配额在后端启动时组装。在线成员需要重启后端才生效；网关运行参数需修改配置文件并重启网关。</a-typography-paragraph></a-card>
  </template></GatewayGuard>
</template>
