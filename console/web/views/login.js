// Independent Console administrator login.
import { api } from '../api.js';

export async function mount(el) {
  el.innerHTML = `
    <div class="login-page">
      <form class="login-card card" id="loginForm">
        <h2>登录 Baoluo 管理台</h2>
        <p class="login-hint">使用独立管理账号登录</p>
        <label>用户名<input type="text" id="loginUsername" name="username" autocomplete="username" autofocus required></label>
        <label>密码<input type="password" id="loginPassword" name="password" autocomplete="current-password" required></label>
        <div class="login-error" id="loginError"></div>
        <button type="submit" class="primary">登录</button>
      </form>
    </div>
  `;

  const form = el.querySelector('#loginForm');
  const errorEl = el.querySelector('#loginError');
  const submitBtn = form.querySelector('button');

  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    errorEl.textContent = '';
    submitBtn.disabled = true;
    const username = el.querySelector('#loginUsername').value.trim();
    const password = el.querySelector('#loginPassword').value;
    try {
      await api('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      location.hash = '#/projects';
      location.reload();
    } catch (e) {
      errorEl.textContent = e.message || '登录失败';
      submitBtn.disabled = false;
    }
  });
}
