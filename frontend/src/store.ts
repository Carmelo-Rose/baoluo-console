import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import { api, send, clearRevision, ApiError } from './api';
import type { Host, Project, Task, RolesData, Settings, GatewayStatus, AuditEntry, Operation } from './types';

export const useConsole = defineStore('console', () => {
  const username = ref('');
  const visibleMenus = ref<string[] | null>(null);
  const hosts = ref<Host[]>([]);
  const projects = ref<Project[]>([]);
  const tasks = ref<Task[]>([]);
  const roles = ref<RolesData | null>(null);
  const settings = ref<Settings | null>(null);
  const gateway = ref<GatewayStatus | null>(null);
  const audit = ref<AuditEntry[]>([]);
  const operations = ref<Operation[]>([]);
  const errors = ref<Record<string, string>>({});
  const connected = ref(false);
  const loading = ref(false);
  const stale = computed(() => roles.value?.users.filter(user => user.stale) || []);
  const log = ref<{ kind: 'project' | 'tenant'; id: string; title: string } | null>(null);
  let socket: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let delay = 1000;
  let epoch = 0;

  async function loadSection<T>(key: string, path: string, apply: (data: T) => void) {
    const current = epoch;
    try {
      const data = await api<T>(path);
      if (current !== epoch) return;
      apply(data); delete errors.value[key];
    } catch (error) {
      if (current !== epoch) return;
      errors.value[key] = error instanceof Error ? error.message : String(error);
      if (key === 'roles') roles.value = null;
      if (key === 'settings') settings.value = null;
      if (key === 'gateway') gateway.value = null;
    }
  }
  async function refreshConsole() {
    await Promise.all([
      loadSection<Host[]>('hosts', '/api/hosts', data => { hosts.value = data; }),
      loadSection<Project[]>('projects', '/api/projects', data => { projects.value = data; }),
      loadSection<Task[]>('tasks', '/api/tasks', data => { tasks.value = data; }),
      loadSection<Operation[]>('operations', '/api/operations?limit=200', data => { operations.value = data; }),
    ]);
  }
  async function refreshBaoluo() {
    await Promise.all([
      loadSection<RolesData>('roles', '/api/baoluo/roles', data => { roles.value = data; }),
      loadSection<Settings>('settings', '/api/baoluo/settings', data => { settings.value = data; }),
      loadSection<GatewayStatus>('gateway', '/api/baoluo/status', data => { gateway.value = data; }),
      loadSection<AuditEntry[]>('audit', '/api/baoluo/audit', data => { audit.value = data; }),
    ]);
  }
  async function refresh() {
    loading.value = true;
    try { await Promise.all([refreshConsole(), refreshBaoluo()]); } finally { loading.value = false; }
  }
  function applyMessage(message: any) {
    if (message.type === 'host_status') {
      const host = hosts.value.find(item => item.id === message.host_id);
      if (host) host.online = message.online;
      projects.value.filter(item => item.host === message.host_id).forEach(item => { item.host_online = message.online; });
      tasks.value.filter(item => item.host === message.host_id).forEach(item => { item.host_online = message.online; });
    }
    if (message.type === 'project_state') {
      const project = projects.value.find(item => item.id === message.project_id);
      if (project) Object.assign(project, message.state);
    }
    if (message.type === 'snapshot') {
      Object.entries(message.state || {}).forEach(([id, state]) => {
        const project = projects.value.find(item => item.id === id);
        if (project) Object.assign(project, state);
      });
    }
    if (message.type === 'tasks') {
      const host = hosts.value.find(item => item.id === message.host_id);
      tasks.value = [...tasks.value.filter(item => item.host !== message.host_id),
        ...(message.tasks || []).map((item: Task) => ({ ...item, host: message.host_id, host_online: host?.online || false }))];
    }
    if (message.type === 'log') window.dispatchEvent(new CustomEvent('project-log', { detail: message }));
  }
  function connect() {
    if (!username.value || socket) return;
    const current = epoch;
    socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/ui');
    socket.onopen = () => {
      if (current !== epoch) return;
      connected.value = true; delay = 1000;
      void refreshConsole();
    };
    socket.onmessage = event => {
      if (current !== epoch) return;
      try { applyMessage(JSON.parse(event.data)); } catch { /* Ignore malformed frames. */ }
    };
    socket.onerror = () => socket?.close();
    socket.onclose = () => {
      if (current !== epoch) return;
      socket = null; connected.value = false;
      retry = setTimeout(async () => {
        try { await api('/api/auth/me'); connect(); }
        catch (error) {
          if (error instanceof ApiError && error.status === 401) { reset(); location.hash = '#/login'; }
          else retry = setTimeout(connect, delay);
        }
      }, delay);
      delay = Math.min(delay * 2, 10000);
    };
    if (!timer) timer = setInterval(() => { if (username.value) void refreshBaoluo(); }, 30000);
  }
  function reset() {
    epoch++;
    clearTimeout(retry); clearInterval(timer); timer = undefined;
    if (socket) { socket.onclose = null; socket.close(); socket = null; }
    connected.value = false; username.value = ''; visibleMenus.value = null; log.value = null;
    hosts.value = []; projects.value = []; tasks.value = [];
    roles.value = null; settings.value = null; gateway.value = null;
    audit.value = []; operations.value = []; errors.value = {}; clearRevision();
  }
  async function logout() { try { await send('POST', '/api/auth/logout'); } finally { reset(); } }
  return { username, visibleMenus, hosts, projects, tasks, roles, settings, gateway, audit, operations, errors, connected, loading, stale, log, refresh, refreshConsole, refreshBaoluo, connect, reset, logout, applyMessage };
});
