import { api } from '../api.js';
import { escapeHtml as esc } from '../ui/fmt.js';
import { toast } from '../ui/toast.js';

export async function mount(root) {
  root.innerHTML = `<h2>管理员</h2><p class="muted">管理账号独立于 Baoluo 业务成员。停用或改密后，该账号的所有管理会话失效。</p>
    <form id="newAdmin" class="card admin-form"><h3>新增管理员</h3>
      <label>账号<input name="username" required pattern="[a-z0-9][a-z0-9._-]{0,63}" autocomplete="off"></label>
      <label>密码<input name="password" required type="password" minlength="12" autocomplete="new-password"></label>
      <button class="primary">创建</button><span id="adminError"></span></form>
    <div class="card"><table class="admin-table"><thead><tr><th>账号</th><th>状态</th><th>操作</th></tr></thead><tbody id="admins"></tbody></table></div>`;
  async function load() {
    const rows = await api('/api/admins');
    root.querySelector('#admins').innerHTML = rows.map(row => `<tr><td>${esc(row.username)}</td><td>${row.enabled ? '启用' : '停用'}</td>
      <td><button data-reset="${esc(row.username)}">重置密码</button> <button data-toggle="${esc(row.username)}" data-enabled="${row.enabled ? 'false' : 'true'}">${row.enabled ? '停用' : '启用'}</button></td></tr>`).join('');
  }
  const send = (path, method, body) => api(path, {method, headers:{'content-type':'application/json'}, body:JSON.stringify(body)});
  root.querySelector('#newAdmin').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.target;
    try { await send('/api/admins', 'POST', Object.fromEntries(new FormData(form))); form.reset(); await load(); toast('管理员已创建'); }
    catch (error) { root.querySelector('#adminError').textContent = error.message; }
  });
  root.addEventListener('click', async event => {
    const target = event.target.closest('button');
    if (!target) return;
    if (target.dataset.toggle) {
      try { await send('/api/admins/' + encodeURIComponent(target.dataset.toggle), 'PUT', {enabled: target.dataset.enabled === 'true'}); await load(); }
      catch (error) { toast(error.message, true); }
    }
    if (target.dataset.reset) {
      const dialog = document.createElement('dialog');
      dialog.innerHTML = `<form class="admin-form"><h3>重置 ${esc(target.dataset.reset)} 的密码</h3><p>保存后所有已有会话失效。</p>
        <input name="password" type="password" minlength="12" required autocomplete="new-password"><p class="error"></p>
        <button class="primary">保存</button><button type="button" data-cancel>取消</button></form>`;
      root.appendChild(dialog); dialog.showModal();
      dialog.querySelector('[data-cancel]').onclick = () => {dialog.close(); dialog.remove();};
      dialog.querySelector('form').onsubmit = async ev => {
        ev.preventDefault();
        try { await send('/api/admins/' + encodeURIComponent(target.dataset.reset), 'PUT', Object.fromEntries(new FormData(ev.target))); dialog.close(); dialog.remove(); toast('密码已重置，原会话已撤销'); }
        catch (error) {dialog.querySelector('.error').textContent = error.message;}
      };
    }
  });
  await load();
}
