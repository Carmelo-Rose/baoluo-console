// 入口：会话闸门（调 /api/auth/me 判断是否登录）+ 一张 hash 路由表。加新页面：
// views/ 下加个模块，这里 ROUTES 加一行，不用动这个文件的其它部分。
import { api } from './api.js';
import { connect as connectWs } from './ws.js';
import * as projectsView from './views/projects.js';
import * as tasksView from './views/tasks.js';
import * as baoluoView from './views/baoluo.js';
import * as adminsView from './views/admins.js';
import { escapeHtml } from './ui/fmt.js';
import * as loginView from './views/login.js';

const ROUTES = {
  '': projectsView,
  '#/projects': projectsView,
  '#/tasks': tasksView,
  '#/baoluo/users': baoluoView,
  '#/baoluo/roles': baoluoView,
  '#/baoluo/luopan': baoluoView,
  '#/baoluo/status': baoluoView,
  '#/baoluo/settings': baoluoView,
  '#/baoluo/audit': baoluoView,
  '#/admins': adminsView,
  '#/login': loginView,
};

function currentRoute() {
  return ROUTES[location.hash] ? location.hash : '';
}

function currentView() {
  return ROUTES[currentRoute()] || projectsView;
}

function updateNav() {
  const active = currentRoute() || '#/projects';
  document.querySelectorAll('nav a[data-route]').forEach(a => {
    a.classList.toggle('active', a.getAttribute('href') === active || active.startsWith('#/baoluo/') && a.getAttribute('href') === '#/baoluo/users');
  });
}

function setWsStatus(status) {
  const el = document.getElementById('wsStatus');
  if (!el) return;
  if (status === 'connected') {
    el.textContent = '已连接';
    el.className = 'status connected';
  } else {
    el.textContent = '已断开，重连中…';
    el.className = 'status disconnected';
  }
}

function updateWhoami(username) {
  const el = document.getElementById('whoami');
  if (!el) return;
  el.innerHTML = `${escapeHtml(username)} · <a href="#" id="logoutLink">退出</a>`;
  el.querySelector('#logoutLink').addEventListener('click', async ev => {
    ev.preventDefault();
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch (e) {
      // 退出本身失败也无所谓，cookie 过期/没了都会被后续请求的 401 兜底
    }
    location.hash = '#/login';
    location.reload();
  });
}

let wsStarted = false;
let cleanup = null;
let generation = 0;

async function boot() {
  const currentGeneration = ++generation;
  if (cleanup) { cleanup(); cleanup = null; }
  const app = document.getElementById('app');
  // #app 这个节点本身在整个页面生命周期里只有一个、从不被替换，但各 view 的
  // mount() 会直接在拿到的容器上 addEventListener——如果每次都把 #app 原样
  // 传给下一个 view，上一个 view 绑的监听器永远不会被清掉，会在容器上越堆
  // 越多（同一个 view 反复 mount 也会重复绑）。这里每次 boot 都换一个全新的
  // 子节点交给 view，旧节点连同绑在它上面的监听器一起随 DOM 丢弃，不用每个
  // view 自己实现 unmount()。
  const mountPoint = document.createElement('div');
  app.replaceChildren(mountPoint);

  if (currentRoute() === '#/login') {
    await loginView.mount(mountPoint);
    return;
  }

  let me;
  try {
    me = await api('/api/auth/me'); // 未登录会被 api() 的 401 处理直接跳去 #/login 并 reload
  } catch (e) {
    return;
  }

  updateNav();
  updateWhoami(me.username);
  try {
    const dispose = await currentView().mount(mountPoint);
    if (currentGeneration !== generation) { if (typeof dispose === 'function') dispose(); return; }
    cleanup = typeof dispose === 'function' ? dispose : null;
    if (!wsStarted) {
      wsStarted = true;
      connectWs(setWsStatus);
    }
  } catch (e) {
    mountPoint.innerHTML = `<div class="empty">加载失败：${e.message}</div>`;
  }
}

window.addEventListener('hashchange', boot);
boot();
