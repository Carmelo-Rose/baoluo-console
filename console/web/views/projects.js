import { api } from '../api.js';
import { on as onWs } from '../ws.js';
import { toast } from '../ui/toast.js';
import { escapeHtml } from '../ui/fmt.js';
import { openDrawer, setDrawerContent, appendDrawerContent, onDrawerClose } from '../ui/drawer.js';

let hosts = {};    // id -> {id, name, online}
let projects = {}; // id -> project object merged with live state
let openLogProjectId = null;
let container = null;

export async function mount(el) {
  container = el;
  container.addEventListener('click', onContainerClick);
  onWs('host_status', handleHostStatus);
  onWs('project_state', handleProjectState);
  onWs('snapshot', handleSnapshot);
  onWs('log', handleLog);
  onDrawerClose(() => { openLogProjectId = null; });

  container.innerHTML = '<div class="empty">加载中…</div>';
  await loadAll();
}

async function loadAll() {
  const [hostList, projectList] = await Promise.all([api('/api/hosts'), api('/api/projects')]);
  hosts = {};
  hostList.forEach(h => { hosts[h.id] = h; });
  projects = {};
  projectList.forEach(p => { projects[p.id] = p; });
  render();
}

function statusLabel(p) {
  if (!p.host_online) return { cls: 'unknown', text: '主机离线' };
  switch (p.status) {
    case 'running': return { cls: p.external ? 'running-external' : 'running', text: p.external ? '运行中（外部）' : '运行中' };
    case 'stopped': return { cls: 'stopped', text: '已停止' };
    case 'starting': return { cls: 'running-external', text: '启动中…' };
    case 'conflict': return { cls: 'running-external', text: '端口冲突' };
    case 'crashlooped': return { cls: 'stopped', text: '反复崩溃，已停止自动重试' };
    default: return { cls: 'unknown', text: '未知' };
  }
}

function render() {
  const hostIds = Object.keys(hosts).sort();
  if (hostIds.length === 0) {
    container.innerHTML = '<div class="empty">没有配置任何 host</div>';
    return;
  }

  container.innerHTML = hostIds.map(hid => {
    const host = hosts[hid];
    const projList = Object.values(projects).filter(p => p.host === hid).sort((a, b) => a.name.localeCompare(b.name));
    const rows = projList.length
      ? projList.map(renderRow).join('')
      : '<div class="empty">此机器上没有配置项目</div>';
    return `
      <div class="host-group">
        <div class="host-title">
          <span class="dot ${host.online ? 'online' : 'offline'}"></span>
          ${escapeHtml(host.name)}
          <span style="font-weight:400">${host.online ? '在线' : '离线'}</span>
        </div>
        <div class="card">${rows}</div>
      </div>`;
  }).join('');
}

function renderRow(p) {
  const st = statusLabel(p);
  const disabled = !p.host_online || p.status === 'starting' || p.manage !== 'own';
  const isRunning = p.status === 'running' || p.status === 'conflict';
  const tags = (p.tags || []).map(t => `<span class="tag">${escapeHtml(t)}</span>`).join('');
  const meta = [p.cwd, p.port ? `:${p.port}` : '', p.pid ? `pid ${p.pid}` : ''].filter(Boolean).join(' · ');
  const storageMeta = [p.data_dir ? `data ${p.data_dir}` : '', p.log_dir ? `logs ${p.log_dir}` : ''].filter(Boolean).join(' · ');
  return `
    <div class="project-row" data-id="${p.id}">
      <div class="project-main">
        <div class="project-name">${escapeHtml(p.name)} ${tags}</div>
        <div class="project-meta">${escapeHtml(meta)}</div>
        ${storageMeta ? `<div class="project-meta">${escapeHtml(storageMeta)}</div>` : ''}
        ${p.message ? `<div class="project-meta">${escapeHtml(p.message)}</div>` : ''}
      </div>
      <span class="badge ${st.cls}">${st.text}</span>
      <div class="actions">
        <button data-action="start" data-id="${p.id}" ${disabled || isRunning ? 'disabled' : ''}>启动</button>
        <button class="danger" data-action="stop" data-id="${p.id}" ${disabled || !isRunning ? 'disabled' : ''}>停止</button>
        <button data-action="restart" data-id="${p.id}" ${disabled || !isRunning ? 'disabled' : ''}>重启</button>
        <button data-action="logs" data-id="${p.id}" ${!p.host_online ? 'disabled' : ''}>日志</button>
      </div>
    </div>`;
}

function onContainerClick(e) {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const { action, id } = btn.dataset;
  if (action === 'logs') {
    openLogs(id);
  } else {
    doAction(id, action);
  }
}

async function doAction(id, action) {
  const verb = { start: '启动', stop: '停止', restart: '重启' }[action];
  try {
    toast(`正在${verb} ${projects[id]?.name || id}…`);
    await api(`/api/projects/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
    toast(`${verb}成功`);
  } catch (e) {
    toast(`${verb}失败：${e.message}`);
  }
}

// ---------- 日志抽屉 ----------

async function openLogs(id) {
  openLogProjectId = id;
  openDrawer(`日志 · ${projects[id]?.name || id}`);
  setDrawerContent('加载中…');
  try {
    const res = await api(`/api/projects/${encodeURIComponent(id)}/logs?tail=300`);
    setDrawerContent((res.lines || []).join('\n'));
  } catch (e) {
    setDrawerContent(`读取日志失败：${e.message}`);
  }
}

function handleLog(msg) {
  if (msg.project_id !== openLogProjectId) return;
  appendDrawerContent(msg.line);
}

// ---------- WebSocket 事件 ----------

function handleHostStatus(msg) {
  if (hosts[msg.host_id]) {
    hosts[msg.host_id].online = msg.online;
    render();
  }
}

function handleProjectState(msg) {
  mergeProjectState(msg.project_id, msg.state);
  render();
}

function handleSnapshot(msg) {
  Object.entries(msg.state || {}).forEach(([pid, st]) => mergeProjectState(pid, st));
  render();
}

function mergeProjectState(projectId, state) {
  const p = projects[projectId];
  if (!p) return;
  if ('status' in state) p.status = state.status;
  if ('pid' in state) p.pid = state.pid;
  if ('external' in state) p.external = state.external;
  if ('message' in state) p.message = state.message;
  p.host_online = hosts[p.host] ? hosts[p.host].online : p.host_online;
}
