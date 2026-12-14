import { createRouter, createWebHashHistory } from 'vue-router';
import { api, onUnauthorized } from './api';
import { useConsole } from './store';
const Login = () => import('./views/Login.vue');
const Overview = () => import('./views/Overview.vue');
const Members = () => import('./views/Members.vue');
const Roles = () => import('./views/Roles.vue');
const Tenants = () => import('./views/Tenants.vue');
const Usage = () => import('./views/Usage.vue');
const ProductTemplates = () => import('./views/ProductTemplates.vue');
const Feedback = () => import('./views/Feedback.vue');
const Announcements = () => import('./views/Announcements.vue');
const TemplateNames = () => import('./views/TemplateNames.vue');
const Luopan = () => import('./views/Luopan.vue');
const Settings = () => import('./views/Settings.vue');
const Models = () => import('./views/Models.vue');
const Projects = () => import('./views/Projects.vue');
const Tasks = () => import('./views/Tasks.vue');
const ProxyHealth = () => import('./views/ProxyHealth.vue');
const Audit = () => import('./views/Audit.vue');
const Admins = () => import('./views/Admins.vue');

export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', redirect: '/overview' },
    { path: '/overview', component: Overview, meta: { title: '综合概览' } },
    { path: '/baoluo/status', component: Tenants, meta: { title: '租户状态', group: 'Baoluo' } },
    { path: '/baoluo/usage', component: Usage, meta: { title: '使用统计', group: 'Baoluo' } },
    { path: '/baoluo/grsai', redirect: '/baoluo/usage' },
    { path: '/baoluo/users', component: Members, meta: { title: '成员管理', group: 'Baoluo' } },
    { path: '/baoluo/roles', component: Roles, meta: { title: '角色与权限', group: 'Baoluo' } },
    { path: '/baoluo/product-templates', component: ProductTemplates, meta: { title: '商品模板统计', group: 'Baoluo' } },
    { path: '/baoluo/feedback', component: Feedback, meta: { title: '反馈与评价', group: 'Baoluo' } },
    { path: '/baoluo/announcements', component: Announcements, meta: { title: '版本公告', group: 'Baoluo' } },
    { path: '/baoluo/luopan', component: Luopan, meta: { title: '罗盘报告', group: 'Baoluo' } },
    { path: '/baoluo/settings', component: Settings, meta: { title: '系统设置', group: 'Baoluo' } },
    { path: '/baoluo/models', component: Models, meta: { title: '模型管理', group: 'Baoluo' } },
    { path: '/content/template-names', component: TemplateNames, meta: { title: '模板名称', group: '内容管理' } },
    { path: '/projects', component: Projects, meta: { title: '项目服务', group: '运维' } },
    { path: '/tasks', component: Tasks, meta: { title: '计划任务', group: '运维' } },
    { path: '/proxy-health', component: ProxyHealth, meta: { title: '代理健康', group: '运维' } },
    { path: '/baoluo/audit', component: Audit, meta: { title: '操作记录', group: '管理' } },
    { path: '/admins', component: Admins, meta: { title: '管理员', group: '管理' } },
    { path: '/login', component: Login },
    { path: '/:pathMatch(.*)*', redirect: '/overview' },
  ],
});
router.beforeEach(async to => {
  const store = useConsole();
  if (to.path === '/login') return true;
  try {
    const me = await api<{ username: string; visibleMenus: string[] | null }>('/api/auth/me');
    store.username = me.username;
    store.visibleMenus = me.visibleMenus ?? null;
    if (to.path === '/baoluo/announcements' && me.visibleMenus && !me.visibleMenus.includes(to.path)) return '/overview';
    return true;
  } catch {
    store.reset();
    return { path: '/login', query: { redirect: to.fullPath } };
  }
});
onUnauthorized(() => {
  useConsole().reset();
  void router.replace({ path: '/login', query: { redirect: router.currentRoute.value.fullPath } });
});

