import type { AuditEntry, Member, Operation, Project } from './types';
export const ACTIONS: Record<string, string> = {
  'user.create': '新增成员', 'user.role': '修改角色', 'user.password': '设置密码', 'user.profile': '修改姓名',
  'user.link': '生成登录链接', 'user.delete': '删除成员', 'role.create': '新建角色', 'role.delete': '删除角色',
  'role.entitlements': '修改配额', 'role.features': '修改功能权限', 'role.capabilities-review': '确认新版本权限', 'settings.template': '更新新员工模板',
  'settings.luopan': '更新罗盘收件人', 'luopan.backfill': '补发罗盘历史报告', 'settings.model-provider': '更新模型供应商', 'tenant.restart': '重启租户后端', 'feedback.triage': '处理反馈', start: '启动项目', stop: '停止项目', restart: '重启项目',
};
export const LAYERS: Record<string, string> = { shared: '共享配置', role: '角色配置', console: '管理台' };
type BadgeStatus = 'normal' | 'warning' | 'success' | 'processing' | 'danger';
export function memberStatus(user: Member): { text: string; status: BadgeStatus } {
  return !user.running ? { text: '离线', status: 'normal' } : user.stale ? { text: '待重启', status: 'warning' } : { text: '在线', status: 'success' };
}
export function projectStatus(project: Project): { text: string; status: BadgeStatus } {
  if (!project.host_online) return { text: '主机离线', status: 'normal' };
  if (project.status === 'running') return { text: project.external ? '运行中（外部）' : '运行中', status: project.external ? 'warning' : 'success' };
  return ({ stopped: { text: '已停止', status: 'normal' }, starting: { text: '启动中', status: 'processing' }, conflict: { text: '端口冲突', status: 'warning' }, crashlooped: { text: '反复崩溃', status: 'danger' } } as Record<string, { text: string; status: BadgeStatus }>)[project.status] || { text: '未知', status: 'normal' };
}
export function canProjectAction(project: Project, action: string) {
  if (!project.host_online) return false;
  if (action === 'logs') return true;
  if (project.manage !== 'own' || project.status === 'starting') return false;
  const running = ['running', 'conflict'].includes(project.status);
  return action === 'start' ? !running : running;
}
export function parseRoster(text: string) {
  return text.split(/\r?\n/).map(row => row.trim()).filter(row => row && !row.startsWith('#')).map(row => {
    const [name = '', displayName = '', role = ''] = row.split(/[\t,，]+|\s+/).map(cell => cell.trim());
    return { name: name.toLowerCase(), displayName, ...(role ? { role } : {}) };
  });
}
export function formatTime(value?: string | number) {
  if (!value) return '—';
  const date = new Date(typeof value === 'number' ? value * 1000 : value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { hour12: false });
}
export function activityRows(audit: AuditEntry[], operations: Operation[]) {
  return [...audit.map((row, index) => ({ id: `baoluo-${row.ts}-${index}`, time: row.ts, actor: row.actor, action: ACTIONS[row.action] || row.action, target: row.target, summary: row.summary, source: 'Baoluo', result: '已记录' })),
    ...operations.map((row, index) => ({ id: `console-${row.ts}-${index}`, time: new Date(row.ts * 1000).toISOString(), actor: row.username, action: ACTIONS[row.action] || row.action, target: row.project_id, summary: row.message, source: '项目运维', result: row.ok ? '成功' : '失败' }))]
    .sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime());
}
export async function copyText(text: string) {
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch {}
  const field = document.createElement('textarea');
  field.value = text; field.style.position = 'fixed'; field.style.opacity = '0'; document.body.appendChild(field); field.select();
  const copied = document.execCommand('copy'); field.remove(); return copied;
}
