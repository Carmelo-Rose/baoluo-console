<script setup lang="ts">
import { ref, watch, onUnmounted, nextTick } from 'vue';
import { useConsole } from '../store';
import { api } from '../api';
const store = useConsole();
const lines = ref('');
const error = ref('');
const pane = ref<HTMLElement>();
let source: EventSource | null = null;
let generation = 0;
const drawerWidth = Math.min(760, window.innerWidth);
function cleanup() {
  generation++;
  if (source) { source.onmessage = null; source.onerror = null; source.close(); source = null; }
}
function append(text: string) {
  const stick = !pane.value || pane.value.scrollTop + pane.value.clientHeight >= pane.value.scrollHeight - 30;
  lines.value = (lines.value + text + '\n').slice(-200000);
  if (stick) void nextTick(() => { if (pane.value) pane.value.scrollTop = pane.value.scrollHeight; });
}
function onLog(event: Event) {
  const msg = (event as CustomEvent).detail;
  if (store.log?.kind === 'project' && msg.project_id === store.log.id) (msg.lines || [msg.line]).filter(Boolean).forEach(append);
}
watch(() => store.log, async log => {
  cleanup(); lines.value = ''; error.value = '';
  if (!log) return;
  const current = generation;
  if (log.kind === 'tenant') {
    const stream = new EventSource('/api/baoluo/logs/' + encodeURIComponent(log.id));
    source = stream;
    stream.onmessage = event => { if (current === generation) append(event.data); };
    stream.onerror = () => { if (current !== generation) return; error.value = '日志流已中断，可关闭后重新打开。'; stream.close(); };
    return;
  }
  try {
    const result = await api<{ lines: string[] }>('/api/projects/' + encodeURIComponent(log.id) + '/logs');
    if (current !== generation) return;
    result.lines.forEach(append);
  } catch (e) { if (current === generation) error.value = String((e as Error).message); }
});
window.addEventListener('project-log', onLog);
onUnmounted(() => { cleanup(); window.removeEventListener('project-log', onLog); });
</script>
<template>
  <a-drawer :visible="!!store.log" :width="drawerWidth" :title="store.log?.title || '日志'" :footer="false" @cancel="store.log = null">
    <a-alert v-if="error" type="warning" :title="error" class="section-alert" />
    <pre ref="pane" class="log-pane">{{ lines || (error ? '暂无日志' : '正在连接日志…') }}</pre>
  </a-drawer>
</template>
