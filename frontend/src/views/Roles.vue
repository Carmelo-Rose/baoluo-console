<script setup lang="ts">
import { reactive, ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { onBeforeRouteLeave, useRouter } from 'vue-router';
import { Message, Modal } from '@arco-design/web-vue';
import PageHead from '../components/PageHead.vue';
import GatewayGuard from '../components/GatewayGuard.vue';
import { useConsole } from '../store';
import { api, send } from '../api';
import { LAYERS, memberStatus } from '../domain';
import type { Role, Entitlements, CapabilityReviewChange, CapabilityReviewRole } from '../types';

const store = useConsole();
const router = useRouter();
const drafts = reactive<Record<string, Record<string, boolean>>>({});
const saving = ref(false);
const savingQuota = ref(false);
const view = ref<'role' | 'matrix'>('role');
const selectedName = ref('');
const newVisible = ref(false);
const newRole = reactive({ name: '', copyFrom: '' });
const newError = ref('');
const quotaError = ref('');
const quota = reactive<Record<string, { unrestricted: boolean; allowed: string[]; limits: Record<string, number | undefined> }>>({});
const timezone = ref('');
const reviews = ref<CapabilityReviewRole[]>([]);
const reviewOpen = ref(false);
const reviewing = ref('');
const modalWidth = Math.min(840, window.innerWidth - 32);
const quotaWritable = computed(() => !!store.roles?.writable && !!store.roles?.catalogReady);
const current = computed(() => store.roles?.roles.find(role => role.name === selectedName.value) || null);
const roleMembers = computed(() => (store.roles?.users || []).filter(user => user.role === selectedName.value).sort((a, b) => a.name.localeCompare(b.name)));
const dirty = computed(() => Object.entries(drafts).reduce((count, [name, changes]) => count + Object.entries(changes).filter(([id, value]) => value !== saved(name, id)).length, 0));

function saved(name: string, id: string) { return store.roles?.roles.find(role => role.name === name)?.featureStates[id]?.enabled ?? true; }
function value(name: string, id: string) { return drafts[name]?.[id] ?? saved(name, id); }
function change(name: string, id: string, enabled: boolean) { (drafts[name] ||= {})[id] = enabled; }
function discard() { Object.keys(drafts).forEach(key => delete drafts[key]); }
function leave() {
  if (!dirty.value) return true;
  return new Promise<boolean>(resolve => Modal.confirm({ title: '权限修改尚未保存', content: '离开后会丢弃当前功能权限修改。', okText: '丢弃并离开', cancelText: '继续编辑', onOk: () => resolve(true), onCancel: () => resolve(false) }));
}
onBeforeRouteLeave(leave);
function beforeUnload(event: BeforeUnloadEvent) { if (dirty.value) { event.preventDefault(); event.returnValue = ''; } }
function loadQuota(role: Role) {
  quotaError.value = '';
  timezone.value = role.entitlementSources.effective.resetTimezone || '';
  Object.keys(quota).forEach(key => delete quota[key]);
  for (const entry of store.roles?.catalog.keys || []) {
    const allowed = role.entitlementSources.effective.allow[entry.key];
    quota[entry.key] = { unrestricted: allowed === undefined, allowed: allowed?.map(String) || entry.values.map(String), limits: { ...(role.entitlementSources.effective.dailyLimits[entry.key] || {}) } };
  }
}
watch(selectedName, name => {
  const role = store.roles?.roles.find(item => item.name === name);
  if (role) loadQuota(role);
});
watch(() => store.roles?.roles.map(role => role.name).join('\n') ?? '', () => {
  const names = store.roles?.roles.map(role => role.name) ?? [];
  if (!names.includes(selectedName.value)) {
    const preferred = store.roles?.defaultRole;
    selectedName.value = preferred && names.includes(preferred) ? preferred : (names[0] ?? '');
  }
}, { immediate: true });
async function loadReviews() {
  try {
    const payload = await api<{ roles?: CapabilityReviewRole[] } | CapabilityReviewRole[]>('/api/baoluo/roles/capability-review');
    reviews.value = Array.isArray(payload) ? [] : (payload?.roles || []);
  } catch { reviews.value = []; }
}
onMounted(() => { window.addEventListener('beforeunload', beforeUnload); void loadReviews(); });
onUnmounted(() => window.removeEventListener('beforeunload', beforeUnload));
function showAffected(affected: string[] | undefined) {
  const names = [...new Set(affected || [])];
  if (!names.length) return;
  const labels = names.map(name => store.roles?.users.find(user => user.name === name)?.displayName || name);
  Modal.confirm({
    title: '这些成员受这次保存影响',
    content: labels.join('、') + '。在线成员要重启后端才生效。',
    okText: '去租户状态',
    cancelText: '留在本页',
    onOk: () => router.push('/baoluo/status'),
  });
}
async function saveFeatures() {
  if (!store.roles) return;
  saving.value = true;
  const affected = new Set<string>();
  try {
    for (const role of store.roles.roles) {
      if (!Object.entries(drafts[role.name] || {}).some(([id, enabled]) => enabled !== saved(role.name, id))) continue;
      const features = Object.fromEntries(store.roles.features.map(feature => [feature.id, value(role.name, feature.id)]));
      const result = await send<{ affected?: string[] }>('PUT', '/api/baoluo/roles/' + encodeURIComponent(role.name) + '/features', { features });
      for (const name of result?.affected || []) affected.add(name);
      delete drafts[role.name];
    }
    await store.refreshBaoluo();
    Message.success('功能权限已保存，在线成员重启后端后生效');
    showAffected([...affected]);
  } catch (e) { Message.error((e as Error).message); await store.refreshBaoluo(); } finally { saving.value = false; }
}
function create() { newRole.name = ''; newRole.copyFrom = store.roles?.defaultRole || ''; newError.value = ''; newVisible.value = true; }
async function createRole() {
  try {
    if (!newRole.name.trim()) throw new Error('请输入角色名。');
    await send('POST', '/api/baoluo/roles', { name: newRole.name.trim(), copyFrom: newRole.copyFrom });
    await store.refreshBaoluo();
    Message.success('角色已创建');
    return true;
  } catch (e) { newError.value = (e as Error).message; return false; }
}
function deleteRole(role: Role) {
  Modal.confirm({
    title: '删除角色 ' + role.name,
    content: '仍有成员使用、或作为默认角色 / 业务管理员角色时，服务器会拒绝删除。',
    okText: '删除',
    cancelText: '取消',
    onOk: async () => {
      try { await send('DELETE', '/api/baoluo/roles/' + encodeURIComponent(role.name)); delete drafts[role.name]; await store.refreshBaoluo(); Message.success('角色已删除'); }
      catch (e) { Message.error((e as Error).message); return false; }
    },
  });
}
async function saveQuota() {
  const role = current.value;
  if (!role || !quotaWritable.value) return;
  const draft: Entitlements = { allow: {}, dailyLimits: {} };
  savingQuota.value = true;
  try {
    for (const [key, axis] of Object.entries(quota)) {
      if (!axis.unrestricted) draft.allow[key] = axis.allowed;
      const entries = Object.entries(axis.limits).filter(([, limit]) => limit !== undefined && limit !== null);
      if (entries.some(([, limit]) => !Number.isInteger(limit) || limit! < 0)) throw new Error('每日上限必须是非负整数。');
      if (entries.length) draft.dailyLimits[key] = Object.fromEntries(entries) as Record<string, number>;
    }
    if (timezone.value.trim()) draft.resetTimezone = timezone.value.trim();
    const result = await send<{ affected?: string[] }>('PUT', '/api/baoluo/roles/' + encodeURIComponent(role.name), draft);
    await store.refreshBaoluo();
    const fresh = store.roles?.roles.find(item => item.name === role.name);
    if (fresh) loadQuota(fresh);
    quotaError.value = '';
    Message.success('配额已保存');
    showAffected(result?.affected);
  } catch (e) { quotaError.value = (e as Error).message; } finally { savingQuota.value = false; }
}
function source(role: string, id: string) {
  const feature = store.roles?.roles.find(item => item.name === role)?.featureStates[id];
  return (feature?.partial ? '部分组件已关闭；' : '') + (feature?.source ? '当前值来自' + (LAYERS[feature.source.layer] || feature.source.layer) : '默认开启');
}
function kindLabel(kind: string) { return kind === 'chip' ? '对话框工具' : '后台工具'; }
function reviewText(change: CapabilityReviewChange) {
  const value = change.value === undefined ? '' : ' ' + String(change.value);
  if (change.kind === 'feature-added') return change.label + '：新功能，' + (change.defaultOn ? '默认开启' : '默认关闭');
  if (change.kind === 'feature-removed') return change.label + '：功能已从目录移除';
  if (change.kind === 'feature-changed') return change.label + '：功能定义有变化，当前开关保持不变';
  if (change.kind === 'value-added') return change.label + value + '：新取值，' + (change.unrestricted ? '该维度全部可用，新取值自动可用' : (change.defaultOn ? '默认开启' : '默认关闭'));
  return change.label + value + '：取值已从目录移除';
}
async function openReview() { await loadReviews(); if (reviews.value.length) reviewOpen.value = true; }
async function confirmReview(name: string) {
  reviewing.value = name;
  try {
    await send('POST', '/api/baoluo/roles/' + encodeURIComponent(name) + '/capability-review');
    await loadReviews();
    Message.success(name + ' 的新版本变更已记为审阅');
    if (!reviews.value.length) reviewOpen.value = false;
  } catch (e) { Message.error((e as Error).message); } finally { reviewing.value = ''; }
}
function openMembers(name: string) { return router.push({ path: '/baoluo/users', query: { role: name } }); }
</script>
<template>
  <PageHead title="角色与权限" description="按角色管理功能开关和配额。关掉的功能，对话框入口和 agent 工具都不可用；保存后，在线成员要重启后端才生效。">
    <a-button type="primary" :disabled="!store.roles?.writable" @click="create">新建角色</a-button>
  </PageHead>
  <GatewayGuard><template v-if="store.roles">
    <a-alert v-if="store.stale.length" type="warning" class="section-alert" :title="store.stale.length + ' 位成员的配置待生效'">重启后端后应用最新角色与权限。<template #action><a-button size="small" @click="router.push('/baoluo/status')">查看租户状态</a-button></template></a-alert>
    <a-alert v-if="!store.roles.writable" type="info" class="section-alert" title="当前配置只读">网关未配置管理台生成目录，暂时不能修改角色与权限。</a-alert>
    <a-alert type="info" class="section-alert" title="默认角色和业务管理员角色只能改配置文件">默认角色是 gateway.config.yaml 里的 harness.defaultRole，业务管理员角色是同一文件的 admin.roles。没设置环境变量 DSH_GATEWAY_DATA 时，文件在 gateway 目录下的 gateway.config.yaml；设置了该变量时，在它的 config 子目录里。本页不能修改这两项。</a-alert>
    <a-alert v-if="reviews.length" type="warning" class="section-alert" :title="reviews.length + ' 个角色有未审阅的新版本变更'">按角色查看新功能和权益的默认开关。确认后写入该角色已有的审阅记录，不会改当前的功能开关和配额。<template #action><a-button size="small" @click="openReview">按角色确认</a-button></template></a-alert>
    <a-space class="section-alert">
      <a-button :type="view === 'role' ? 'primary' : 'secondary'" @click="view = 'role'">当前角色</a-button>
      <a-button :type="view === 'matrix' ? 'primary' : 'secondary'" @click="view = 'matrix'">高级</a-button>
    </a-space>
    <div v-if="view === 'role'" class="role-layout">
      <div class="role-pick">
        <button v-for="role in store.roles.roles" :key="role.name" type="button" class="role-pick-item" :class="{ 'is-on': role.name === selectedName }" :aria-pressed="role.name === selectedName" @click="selectedName = role.name">
          <div class="table-name">{{ role.name }}</div>
          <div class="secondary small">{{ role.holders }} 人 · {{ role.isProtected ? '内置' : '复制自 ' + (role.base || '—') }}</div>
          <a-space size="mini"><a-tag v-if="role.name === store.roles.defaultRole" size="small">默认</a-tag><a-tag v-if="role.isAdmin" color="arcoblue" size="small">业务管理员</a-tag></a-space>
        </button>
      </div>
      <div v-if="current">
        <a-card :bordered="false">
          <div class="page-head">
            <div><h2 class="role-title">{{ current.name }}</h2><div class="secondary small">{{ current.holders }} 人 · {{ current.isProtected ? '内置' : '复制自 ' + (current.base || '—') }}</div></div>
            <a-button v-if="!current.isProtected" type="text" status="danger" :disabled="!store.roles.writable" @click="deleteRole(current)">删除</a-button>
          </div>
        </a-card>
        <a-card title="这个角色的成员" :bordered="false" class="section-card">
          <template #extra><a-link @click="openMembers(current.name)">在成员页查看</a-link></template>
          <p class="secondary small">这里只列出成员。要改角色，请到成员页。</p>
          <a-empty v-if="!roleMembers.length" description="还没有成员使用这个角色" />
          <a-table v-else :data="roleMembers" row-key="name" :pagination="false" :bordered="false"><template #columns>
            <a-table-column title="成员" :width="220"><template #cell="{record}"><div class="table-name">{{ record.displayName || record.name }}</div><div class="secondary small mono">{{ record.name }}</div></template></a-table-column>
            <a-table-column title="状态" :width="120"><template #cell="{record}"><a-badge :status="memberStatus(record).status" :text="memberStatus(record).text" /></template></a-table-column>
          </template></a-table>
        </a-card>
        <a-card title="功能开关" :bordered="false" class="section-card">
          <template #extra><span class="secondary small">关掉后，对话框入口和 agent 工具都不可用</span></template>
          <div v-if="!store.roles.features.length" class="secondary">还没有功能目录</div>
          <div v-for="feature in store.roles.features" :key="feature.id" class="feature-row">
            <div><div class="table-name">{{ feature.name }}</div><div class="secondary small">{{ feature.description }}</div><a-tag size="small">{{ kindLabel(feature.kind) }}</a-tag></div>
            <div>
              <a-tooltip :content="source(current.name, feature.id)"><a-switch :model-value="value(current.name, feature.id)" :disabled="!store.roles.writable || saving" :aria-label="current.name + ' · ' + feature.name" @change="enabled => current && change(current.name, feature.id, Boolean(enabled))" /></a-tooltip>
              <div v-if="value(current.name, feature.id) !== saved(current.name, feature.id)" class="small primary-text">未保存</div>
              <div v-else-if="current.featureStates[feature.id]?.partial" class="small secondary">部分</div>
            </div>
          </div>
          <div v-if="dirty" class="save-bar"><span>{{ dirty }} 处修改未保存</span><a-space><a-button :disabled="saving" @click="discard">撤销</a-button><a-button type="primary" :loading="saving" @click="saveFeatures">保存权限</a-button></a-space></div>
        </a-card>
        <a-card title="配额" :bordered="false" class="section-card">
          <a-alert v-if="quotaError" type="error" :title="quotaError" class="section-alert" />
          <a-alert v-if="!store.roles.catalogReady" type="warning" title="权益目录未配置，暂时不能编辑配额。" class="section-alert" />
          <a-alert v-else-if="!store.roles.writable" type="info" title="当前配置只读" class="section-alert" />
          <span v-if="!store.roles.catalog.keys.length" class="secondary">未配置配额目录</span>
          <div v-for="entry in store.roles.catalog.keys" :key="entry.key" class="quota-axis">
            <template v-if="quota[entry.key]">
              <div class="quota-head"><div><strong>{{ entry.moduleNameZh }} · {{ entry.axisNameZh }}</strong><div class="secondary small">{{ entry.key }}</div><div class="secondary small">当前值来自 {{ LAYERS[(current.entitlementSources.allowSources[entry.key] || current.entitlementSources.dailyLimitSources[entry.key])?.layer] || '默认配置' }}</div></div><a-checkbox v-model="quota[entry.key].unrestricted" :disabled="!quotaWritable">全部可用</a-checkbox></div>
              <div v-for="option in entry.values" :key="String(option)" class="quota-value"><a-checkbox :model-value="quota[entry.key].unrestricted || quota[entry.key].allowed.includes(String(option))" :disabled="quota[entry.key].unrestricted || !quotaWritable" @change="on => quota[entry.key].allowed = on ? [...quota[entry.key].allowed, String(option)] : quota[entry.key].allowed.filter(item => item !== String(option))">{{ option }}</a-checkbox><span class="secondary small">每日上限</span><a-input-number v-model="quota[entry.key].limits[String(option)]" :min="0" :precision="0" placeholder="不限" :disabled="!quotaWritable" :input-attrs="{'aria-label': entry.axisNameZh + ' ' + option + ' 每日上限'}" style="width:130px" /></div>
            </template>
          </div>
          <a-form :model="{ timezone }" layout="vertical"><a-form-item label="每日配额重置时区"><a-input v-model="timezone" placeholder="Asia/Shanghai" :disabled="!quotaWritable" :input-attrs="{'aria-label': '配额重置时区'}" /></a-form-item></a-form>
          <a-button type="primary" :disabled="!quotaWritable" :loading="savingQuota" @click="saveQuota">保存配额</a-button>
        </a-card>
      </div>
    </div>
    <a-card v-else title="功能权限" :bordered="false">
      <template #extra><span class="secondary small">保存时提交该角色的全部功能开关</span></template>
      <a-table :data="store.roles.features" row-key="id" :pagination="false" :bordered="false" :scroll="{ x: 260 + store.roles.roles.length * 160 }"><template #columns>
        <a-table-column title="功能" :width="260" fixed="left"><template #cell="{record}"><div class="table-name">{{ record.name }}</div><div class="secondary small">{{ record.description }}</div><a-tag size="small">{{ kindLabel(record.kind) }}</a-tag></template></a-table-column>
        <a-table-column v-for="role in store.roles.roles" :key="role.name" :width="160" align="center"><template #title><div>{{ role.name }} · {{ role.holders }} 人</div><a-tag v-if="role.isAdmin" color="arcoblue" size="small">业务管理员</a-tag></template><template #cell="{record}"><a-tooltip :content="source(role.name, record.id)"><a-switch :model-value="value(role.name, record.id)" :disabled="!store.roles.writable || saving" :aria-label="role.name + ' · ' + record.name" @change="enabled => change(role.name, record.id, Boolean(enabled))" /></a-tooltip><div v-if="value(role.name, record.id) !== saved(role.name, record.id)" class="small primary-text">未保存</div><div v-else-if="role.featureStates[record.id]?.partial" class="small secondary">部分</div></template></a-table-column>
      </template></a-table>
      <div v-if="dirty" class="save-bar"><span>{{ dirty }} 处修改未保存</span><a-space><a-button :disabled="saving" @click="discard">撤销</a-button><a-button type="primary" :loading="saving" @click="saveFeatures">保存权限</a-button></a-space></div>
    </a-card>
  </template></GatewayGuard>
  <a-modal v-model:visible="newVisible" title="新建角色" :on-before-ok="createRole" ok-text="创建"><a-alert v-if="newError" type="error" :title="newError" class="section-alert" /><a-form :model="newRole" layout="vertical"><a-form-item label="角色名"><a-input v-model="newRole.name" placeholder="例如 designer" :input-attrs="{'aria-label': '新角色名'}" /></a-form-item><a-form-item label="复制自"><a-select v-model="newRole.copyFrom" aria-label="复制角色来源"><a-option v-for="role in store.roles?.roles || []" :key="role.name" :value="role.name">{{ role.name }}</a-option></a-select></a-form-item></a-form></a-modal>
  <a-modal v-model:visible="reviewOpen" title="确认新版本功能与权益" :width="modalWidth" :footer="false">
    <p class="secondary">新功能的默认状态以各项说明为准。业务管理员角色的新取值默认开启，其他角色默认关闭；配额维度如果本来是全部可用，新取值会自动可用。确认表示这一批变更已经看过，只写入该角色的审阅记录。</p>
    <div v-for="row in reviews" :key="row.name" class="review-role">
      <a-space><strong>{{ row.name }}</strong><a-tag v-if="row.isAdmin" color="arcoblue" size="small">业务管理员</a-tag></a-space>
      <div v-for="(change, index) in row.changes" :key="row.name + '-' + index" class="secondary">{{ reviewText(change) }}</div>
      <a-button type="primary" size="small" :disabled="!store.roles?.writable" :loading="reviewing === row.name" @click="confirmReview(row.name)">确认已审阅</a-button>
    </div>
  </a-modal>
</template>
