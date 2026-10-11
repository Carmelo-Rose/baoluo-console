// Stage 4：计划任务清单，只读展示。v1 不放运行/启用/禁用按钮——Console 自己
// 的账号体系（Stage 5）还没有，谁按了这个按钮没法追责，先不给这个入口。
import { api } from '../api.js';
import { on as onWs } from '../ws.js';
import { escapeHtml } from '../ui/fmt.js';

let hosts = {};       // id -> {id, name, online}
let tasksByHost = {}; // host id -> task[]（每次都是整机全量快照，不是增量）
let container = null;

export async function mount(el) {
  container = el;
  onWs('host_status', handleHostStatus);
  onWs('tasks', handleTasks);

  container.innerHTML = '<div class="empty">加载中…</div>';
  await loadAll();
}

async function loadAll() {
  const [hostList, taskList] = await Promise.all([api('/api/hosts'), api('/api/tasks')]);
  hosts = {};
  hostList.forEach(h => { hosts[h.id] = h; });
  tasksByHost = {};
  taskList.forEach(t => {
    (tasksByHost[t.host] ||= []).push(t);
  });
  render();
}

const STATE_LABELS = { Ready: '就绪', Disabled: '已禁用', Running: '运行中', Queued: '已排队' };

// LastTaskResult 常见码，参见 agent/list-tasks.ps1 的注释。
const RESULT_LABELS = {
  0: { cls: 'running', text: '成功' },
  1: { cls: 'failed', text: '失败' },
  267009: { cls: 'running', text: '正在运行' },
  267011: { cls: 'unknown', text: '从未运行' },
  267014: { cls: 'stopped', text: '已终止/未运行' },
  3221225786: { cls: 'stopped', text: 'Ctrl-C 终止' },
  4294967295: { cls: 'failed', text: '失败' },
};

function resultLabel(code) {
  if (code === null || code === undefined) return { cls: 'unknown', text: '—' };
  return RESULT_LABELS[code] || { cls: 'unknown', text: `代码 ${code}` };
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', { hour12: false });
}

function render() {
  const hostIds = Object.keys(hosts).sort();
  if (hostIds.length === 0) {
    container.innerHTML = '<div class="empty">没有配置任何 host</div>';
    return;
  }

  container.innerHTML = hostIds.map(hid => {
    const host = hosts[hid];
    const list = (tasksByHost[hid] || [])
      .slice()
      .sort((a, b) => (a.display_name || a.Name).localeCompare(b.display_name || b.Name));
    const rows = list.length ? list.map(renderRow).join('') : '<div class="empty">没有可显示的计划任务</div>';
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

function renderRow(t) {
  const result = resultLabel(t.LastTaskResult);
  const neverRun = t.LastTaskResult === 267011;
  const tags = (t.tags || []).map(tag => `<span class="tag">${escapeHtml(tag)}</span>`).join('');
  const meta = [
    t.Path && t.Path !== '\\' ? t.Path : '',
    STATE_LABELS[t.State] || t.State,
    (!neverRun && t.LastRunTime) ? `上次运行 ${fmtTime(t.LastRunTime)}` : '',
    t.NextRunTime ? `下次运行 ${fmtTime(t.NextRunTime)}` : '',
  ].filter(Boolean).join(' · ');
  return `
    <div class="project-row">
      <div class="project-main">
        <div class="project-name">${escapeHtml(t.display_name || t.Name)} ${tags}</div>
        <div class="project-meta">${escapeHtml(meta)}</div>
      </div>
      <span class="badge ${result.cls}">${result.text}</span>
    </div>`;
}

// ---------- WebSocket 事件 ----------

function handleHostStatus(msg) {
  if (hosts[msg.host_id]) {
    hosts[msg.host_id].online = msg.online;
    render();
  }
}

function handleTasks(msg) {
  tasksByHost[msg.host_id] = msg.tasks || [];
  render();
}
