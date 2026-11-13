import { beforeEach, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { createRouter, createMemoryHistory } from 'vue-router';
import ArcoVue from '@arco-design/web-vue';
import Menu from '../src/layout/Menu.vue';
import { menuLayoutStorageKey } from '../src/menu-layout';
import { useConsole } from '../src/store';

async function mountMenu() {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { template: '<div />' } }] });
  await router.push('/overview');
  const wrapper = mount(Menu, { attachTo: document.body, global: { plugins: [createPinia(), router, ArcoVue] } });
  await flushPromises();
  return wrapper;
}
const labels = (wrapper: Awaited<ReturnType<typeof mountMenu>>) => wrapper.findAll('.arco-menu-item').map(n => n.text());
const editLabels = (wrapper: Awaited<ReturnType<typeof mountMenu>>) => wrapper.findAll('.menu-edit-item').map(n => n.text());
const button = (wrapper: Awaited<ReturnType<typeof mountMenu>>, label: string) => wrapper.find(`[aria-label="${label}"]`);

beforeEach(() => { setActivePinia(createPinia()); localStorage.clear(); document.body.innerHTML = ''; });

it('keeps the default order until the user customizes it', async () => {
  const wrapper = await mountMenu();
  expect(labels(wrapper).slice(0, 3)).toEqual(['综合概览', '租户状态', '使用统计']);
  expect(localStorage.getItem(menuLayoutStorageKey)).toBeNull();
});

it('reorders pages and groups, persists the order and restores the default', async () => {
  const wrapper = await mountMenu();
  await wrapper.find('.menu-edit-bar button').trigger('click');
  expect(wrapper.find('.arco-menu').exists()).toBe(false);

  await button(wrapper, '上移 使用统计').trigger('click');
  expect(editLabels(wrapper).slice(0, 3)).toEqual(['综合概览', '使用统计', '租户状态']);
  await button(wrapper, '下移分组 Baoluo').trigger('click');
  expect(wrapper.findAll('.menu-edit-title').map(n => n.text())[0]).toBe('内容管理');

  await wrapper.findAll('.menu-edit-bar button')[0].trigger('click');
  expect(labels(wrapper)).toEqual(['综合概览', '模板名称', '使用统计', '租户状态', '成员管理', '角色与权限', '模型管理', '商品模板统计', '反馈与评价', '系统设置', '项目服务', '计划任务', '代理健康', '操作记录', '管理员']);

  const remounted = await mountMenu();
  expect(labels(remounted)[1]).toBe('模板名称');

  await remounted.find('.menu-edit-bar button').trigger('click');
  await remounted.findAll('.menu-edit-bar button')[1].trigger('click');
  expect(localStorage.getItem(menuLayoutStorageKey)).toBeNull();
  await remounted.findAll('.menu-edit-bar button')[0].trigger('click');
  expect(labels(remounted)[1]).toBe('租户状态');
});

it('shows only the administrator selected menus in normal and edit mode', async () => {
  const wrapper = await mountMenu();
  const store = useConsole();
  store.visibleMenus = ['/overview', '/proxy-health'];
  await flushPromises();
  expect(labels(wrapper)).toEqual(['综合概览', '代理健康']);
  await wrapper.find('.menu-edit-bar button').trigger('click');
  expect(editLabels(wrapper)).toEqual(['综合概览', '代理健康']);
  store.reset();
  expect(store.visibleMenus).toBeNull();
});

it('drags a page onto another page in the same group and ignores drops from other groups', async () => {
  const wrapper = await mountMenu();
  await wrapper.find('.menu-edit-bar button').trigger('click');
  const rows = () => wrapper.findAll('.menu-edit-item');
  const indexOf = (label: string) => rows().findIndex(node => node.text() === label);
  const dataTransfer = { setData() {}, effectAllowed: '' };
  await rows()[indexOf('租户状态')].trigger('dragstart', { dataTransfer });
  await rows()[indexOf('成员管理')].trigger('dragover', { dataTransfer });
  await rows()[indexOf('成员管理')].trigger('drop', { dataTransfer });
  expect(editLabels(wrapper).slice(0, 5)).toEqual(['综合概览', '使用统计', '成员管理', '租户状态', '角色与权限']);

  await rows()[indexOf('租户状态')].trigger('dragstart', { dataTransfer });
  await rows()[indexOf('管理员')].trigger('drop', { dataTransfer });
  expect(editLabels(wrapper).slice(0, 5)).toEqual(['综合概览', '使用统计', '成员管理', '租户状态', '角色与权限']);
});
