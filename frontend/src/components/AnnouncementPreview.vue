<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { presentation, type Edition, type Asset } from '../announcements';
const props = defineProps<{ doc:Edition;library:Asset[] }>();
const frames = ref<HTMLIFrameElement[]>([]);
const surfaces = [['card','左下角卡片'],['dialog','居中弹窗'],['history','更新日志回看']];
const edition = computed(()=>presentation(props.doc,props.library));
function paint(frame:HTMLIFrameElement) {
  frame.contentWindow?.postMessage({type:'bc-release',surface:frame.name,edition:JSON.parse(JSON.stringify(edition.value)),
    dark:document.body.getAttribute('arco-theme')==='dark'}, location.origin);
}
function receive(e:MessageEvent){
  if(e.origin!==location.origin||e.data?.type!=='dsh-release-ready') return;
  const frame=frames.value.find(f=>f.contentWindow===e.source);
  if(frame)paint(frame);
}
watch(edition,()=>frames.value.forEach(paint));
const observer=new MutationObserver(()=>frames.value.forEach(paint));
onMounted(()=>{
  window.addEventListener('message',receive);
  observer.observe(document.body,{attributes:true,attributeFilter:['arco-theme']});
});
onUnmounted(()=>{observer.disconnect();window.removeEventListener('message',receive)});
</script>
<template>
  <div class="preview-head"><b>DSH 公告预览</b><span>共 {{edition.pages.length}} 项 · 体验按钮仅展示跳转目标</span></div>
  <div class="surfaces" v-if="edition.pages.length">
    <section v-for="[key,label] in surfaces" :key="key">
      <header>{{label}} <a-tag v-if="doc.layout===key" color="arcoblue" size="small">已选</a-tag></header>
      <iframe ref="frames" :name="key" :title="label" src="/static/release-viewer/index.html" @load="paint($event.target as HTMLIFrameElement)" />
    </section>
  </div>
  <a-empty v-else description="勾选选题并配齐视频和封面后，可在这里预览。" />
</template>
<style scoped>
.preview-head,header{display:flex;gap:12px;align-items:center;margin:0 0 14px}.preview-head span{color:var(--color-text-3);font-size:13px}
.surfaces{display:grid;grid-template-columns:minmax(282px,1fr) minmax(300px,1.13fr) minmax(284px,1.06fr);gap:12px;overflow:auto}
section{overflow:hidden;border:1px solid var(--color-border-2);border-radius:10px}header{margin:0;padding:12px 15px;font-weight:600;height:48px}
iframe{width:100%;height:clamp(535px,62vh,800px);display:block;border:0;border-top:1px solid var(--color-border-2)}
</style>
