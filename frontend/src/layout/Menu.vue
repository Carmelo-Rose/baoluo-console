<script setup lang="ts">
import { computed, ref, watch, type Component } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { IconDashboard, IconUserGroup, IconSafe, IconCompass, IconThunderbolt, IconSettings, IconDesktop, IconCalendar, IconFile, IconUser, IconMessage, IconEdit, IconBarChart, IconDragDotVertical, IconUp, IconDown, IconCheck, IconRefresh } from '@arco-design/web-vue/es/icon';
import { useConsole } from '../store';
import { applyMenuLayout, menuCatalog, menuLayoutStorageKey, moveTo, parseMenuLayout, toMenuLayout, type MenuGroupDef, type MenuLayout } from '../menu-layout';
const props = defineProps<{ collapsed?: boolean }>();
const emit = defineEmits<{ navigate: [] }>();
const route = useRoute();
const router = useRouter();
const store = useConsole();
function navigate(path: string) { void router.push(path); emit('navigate'); }

interface Entry { key: string; title: string; icon: Component; show?: () => boolean }
const icons: Record<string, Component> = {
  '/baoluo/announcements': IconEdit,
  '/overview': IconDashboard, '/baoluo/status': IconThunderbolt, '/baoluo/usage': IconBarChart,
  '/baoluo/users': IconUserGroup, '/baoluo/roles': IconSafe, '/baoluo/models': IconSettings, '/baoluo/luopan': IconCompass,
  '/baoluo/product-templates': IconFile, '/baoluo/feedback': IconMessage, '/baoluo/settings': IconSettings,
  '/content/template-names': IconEdit, '/projects': IconDesktop, '/tasks': IconCalendar, '/proxy-health': IconThunderbolt,
  '/baoluo/audit': IconFile, '/admins': IconUser,
};
const defaults: MenuGroupDef<Entry>[] = menuCatalog.map(group => ({
  ...group,
  items: group.items.map(item => ({
    ...item, icon: icons[item.key],
    ...(item.key === '/baoluo/luopan' ? { show: () => !!store.settings?.luopan.enabled } : {}),
  })),
}));

function load(): MenuLayout | null {
  try { return parseMenuLayout(localStorage.getItem(menuLayoutStorageKey)); } catch { return null; }
}
function persist(layout: MenuLayout | null) {
  try {
    if (layout) localStorage.setItem(menuLayoutStorageKey, JSON.stringify(layout));
    else localStorage.removeItem(menuLayoutStorageKey);
  } catch { /* storage blocked: the order still applies until reload */ }
}

const saved = ref<MenuLayout | null>(load());
const arranged = computed(() => applyMenuLayout(defaults, saved.value));
const customized = computed(() => saved.value !== null);
// Normal mode hides pages the current settings turn off; edit mode shows the same set so rows match what will appear.
const groups = computed(() => arranged.value
  .map(g => ({ ...g, items: g.items.filter(i => (store.visibleMenus === null || store.visibleMenus.includes(i.key)) && (!i.show || i.show())) }))
  .filter(g => g.items.length));

const editing = ref(false);
watch(() => props.collapsed, collapsed => { if (collapsed) editing.value = false; });

function commit(next: readonly MenuGroupDef<Entry>[]) {
  saved.value = toMenuLayout(next);
  persist(saved.value);
}
function moveGroup(from: number, to: number) {
  const movable = arranged.value.filter(g => !g.pinned);
  const fromIndex = movable.findIndex(g => g.id === groups.value[from]?.id);
  const toIndex = movable.findIndex(g => g.id === groups.value[to]?.id);
  if (fromIndex < 0 || toIndex < 0) return;
  commit([...arranged.value.filter(g => g.pinned), ...moveTo(movable, fromIndex, toIndex)]);
}
function moveItem(groupId: string, fromKey: string, toKey: string) {
  commit(arranged.value.map(g => {
    if (g.id !== groupId) return g;
    return { ...g, items: moveTo(g.items, g.items.findIndex(i => i.key === fromKey), g.items.findIndex(i => i.key === toKey)) };
  }));
}
function shiftItem(groupId: string, key: string, delta: number) {
  const visible = groups.value.find(g => g.id === groupId)?.items ?? [];
  const at = visible.findIndex(i => i.key === key);
  const target = visible[at + delta];
  if (target) moveItem(groupId, key, target.key);
}
function shiftGroup(index: number, delta: number) {
  const target = index + delta;
  if (groups.value[target] && !groups.value[target].pinned) moveGroup(index, target);
}
function reset() { saved.value = null; persist(null); }

type Drag = { kind: 'group'; id: string } | { kind: 'item'; group: string; key: string };
const drag = ref<Drag | null>(null);
const overKey = ref('');
function startDrag(event: DragEvent, value: Drag) {
  event.stopPropagation();
  drag.value = value;
  if (event.dataTransfer) { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', ''); }
}
function endDrag() { drag.value = null; overKey.value = ''; }
function overItem(event: DragEvent, group: string, key: string) {
  const d = drag.value;
  if (d?.kind !== 'item' || d.group !== group) return;
  event.preventDefault();
  overKey.value = key;
}
function dropItem(group: string, key: string) {
  const d = drag.value;
  if (d?.kind === 'item' && d.group === group) moveItem(group, d.key, key);
  endDrag();
}
function overGroup(event: DragEvent, id: string) {
  if (drag.value?.kind !== 'group') return;
  event.preventDefault();
  overKey.value = id;
}
function dropGroup(id: string) {
  const d = drag.value;
  if (d?.kind === 'group') moveGroup(groups.value.findIndex(g => g.id === d.id), groups.value.findIndex(g => g.id === id));
  endDrag();
}
</script>
<template>
  <a-menu v-if="!editing" class="app-menu" :selected-keys="[route.path]" :collapsed="collapsed" auto-open-selected @menu-item-click="navigate">
    <template v-for="group in groups" :key="group.id">
      <a-menu-item-group v-if="group.title" :title="group.title">
        <a-menu-item v-for="item in group.items" :key="item.key"><template #icon><component :is="item.icon" /></template>{{ item.title }}<a-tag v-if="item.key === '/baoluo/status' && store.stale.length && !collapsed" size="small" color="orange" class="nav-count">{{ store.stale.length }}</a-tag></a-menu-item>
      </a-menu-item-group>
      <a-menu-item v-for="item in group.items" v-else :key="item.key"><template #icon><component :is="item.icon" /></template>{{ item.title }}</a-menu-item>
    </template>
  </a-menu>
  <div v-else class="menu-edit" role="list" aria-label="拖动调整菜单顺序">
    <div
      v-for="(group, gi) in groups" :key="group.id" class="menu-edit-group" role="listitem"
      :class="{ 'is-over': drag?.kind === 'group' && overKey === group.id && drag.id !== group.id }"
      @dragover="overGroup($event, group.id)" @drop.prevent="dropGroup(group.id)"
    >
      <div
        v-if="group.title" class="menu-edit-title" :draggable="true"
        @dragstart="startDrag($event, { kind: 'group', id: group.id })" @dragend="endDrag"
      >
        <IconDragDotVertical class="menu-edit-grip" /><span>{{ group.title }}</span>
        <span class="menu-edit-step">
          <a-button type="text" size="mini" :disabled="gi <= 1" :aria-label="'上移分组 ' + group.title" @click="shiftGroup(gi, -1)"><IconUp /></a-button>
          <a-button type="text" size="mini" :disabled="gi === groups.length - 1" :aria-label="'下移分组 ' + group.title" @click="shiftGroup(gi, 1)"><IconDown /></a-button>
        </span>
      </div>
      <div
        v-for="(item, ii) in group.items" :key="item.key" class="menu-edit-item" :draggable="group.items.length > 1"
        :class="{ 'is-over': drag?.kind === 'item' && overKey === item.key && drag.key !== item.key, 'is-dragging': drag?.kind === 'item' && drag.key === item.key }"
        @dragstart="startDrag($event, { kind: 'item', group: group.id, key: item.key })" @dragend="endDrag"
        @dragover="overItem($event, group.id, item.key)" @drop.prevent.stop="dropItem(group.id, item.key)"
      >
        <IconDragDotVertical class="menu-edit-grip" /><component :is="item.icon" class="menu-edit-icon" /><span class="menu-edit-label">{{ item.title }}</span>
        <span v-if="group.items.length > 1" class="menu-edit-step">
          <a-button type="text" size="mini" :disabled="ii === 0" :aria-label="'上移 ' + item.title" @click="shiftItem(group.id, item.key, -1)"><IconUp /></a-button>
          <a-button type="text" size="mini" :disabled="ii === group.items.length - 1" :aria-label="'下移 ' + item.title" @click="shiftItem(group.id, item.key, 1)"><IconDown /></a-button>
        </span>
      </div>
    </div>
  </div>
  <div v-if="!collapsed" class="menu-edit-bar">
    <a-button v-if="!editing" type="text" size="small" @click="editing = true"><template #icon><IconEdit /></template>自定义顺序</a-button>
    <template v-else>
      <a-button type="primary" size="small" @click="editing = false"><template #icon><IconCheck /></template>完成</a-button>
      <a-button type="text" size="small" :disabled="!customized" @click="reset"><template #icon><IconRefresh /></template>恢复默认</a-button>
    </template>
  </div>
</template>
