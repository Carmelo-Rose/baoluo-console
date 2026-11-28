import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createRouter, createMemoryHistory } from 'vue-router';
import ArcoVue from '@arco-design/web-vue';
import TemplateNames from '../src/views/TemplateNames.vue';
import type { ProductTemplateNamesReport } from '../src/types';
import { clearRevision, onUnauthorized } from '../src/api';

const data = (): ProductTemplateNamesReport => ({
  shelves: [
    { key: 'shomarne/it-cap', brandId: 'shomarne', categoryId: 'it-cap', original: '型麦-IT棒球帽', name: '型麦·IT帽',
      templates: [{ workflowId: 'hat-closeup-ulzzang-v2', original: '年轻人群25-40', name: null },
        { workflowId: 'hat-it-street-style-v1', original: '男女街头穿搭', name: '街头穿搭' }] },
    { key: 'universal/scarf', brandId: 'universal', categoryId: 'scarf', original: '通用-围巾', name: null,
      templates: [{ workflowId: 'scarf-universal-v1', original: '围巾·通用', name: null }] },
  ],
});
const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => { for (const wrapper of wrappers.splice(0)) wrapper.unmount(); vi.restoreAllMocks(); clearRevision(); document.body.innerHTML = ''; });
async function render(path = '/') {
  onUnauthorized(() => {});
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', component: TemplateNames }, { path: '/projects', component: { template: '<div />' } },
  ] });
  await router.push(path); await router.isReady();
  const wrapper = mount(TemplateNames, { global: { plugins: [router, ArcoVue] }, attachTo: document.body });
  wrappers.push(wrapper); await flushPromises(); return wrapper;
}
const usage = (metadataError?: string) => ({
  generatedAt: 1, metadataError, templates: [
    { workflowId: 'hat-closeup-ulzzang-v2', name: '年轻人群25-40', brand: '', category: '', available: true,
      release: 'stable', creator: '小王', useCount: 1, tenantCount: 1, firstUsedAt: 1, lastUsedAt: 1, tenants: [] },
    { workflowId: 'hat-it-street-style-v1', name: '街头穿搭', brand: '', category: '', available: true,
      release: 'stable', creator: '', useCount: 0, tenantCount: 0, firstUsedAt: null, lastUsedAt: null, tenants: [] },
    { workflowId: 'old-v0', name: '旧模板', brand: '', category: '', available: false,
      release: null, creator: '小周', useCount: 2, tenantCount: 1, firstUsedAt: 1, lastUsedAt: 1, tenants: [] },
  ], tenants: [], imageInspirations: [],
});
function installFetch(names: ProductTemplateNamesReport = data(), usageBody: unknown = usage()) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (init?.method === 'PUT') return json({ ok: true });
    const url = String(input);
    if (url.includes('product-template-usage')) return json(usageBody);
    return json(names);
  });
}
const json = (body: unknown, etag = '"r1"') => new Response(JSON.stringify(body), { headers: { etag } });

it('shows current and original shelf and template names', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(data()));
  const wrapper = await render();
  expect(wrapper.text()).toContain('型麦·IT帽');
  expect(wrapper.text()).toContain('原名：型麦-IT棒球帽');
  expect(wrapper.text()).toContain('街头穿搭');
  expect(wrapper.text()).toContain('男女街头穿搭');
  expect(wrapper.text()).toContain('通用-围巾');
  expect(wrapper.findAll('button').filter(button => button.text() === '恢复默认')).toHaveLength(2);
});

it('saves a renamed template with the current revision and restores a shelf with null', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(data()));
  const wrapper = await render();
  const rename = wrapper.findAll('button').filter(button => button.text() === '改名');
  await rename[1]!.trigger('click');
  await flushPromises();
  const input = document.querySelector<HTMLInputElement>('.arco-modal input')!;
  input.value = '  年轻人群 25-40 ';
  input.dispatchEvent(new Event('input'));
  await flushPromises();
  const save = [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === '保存')!;
  save.click();
  await flushPromises();
  const put = fetch.mock.calls.find(([, init]) => init?.method === 'PUT')!;
  expect(put[0]).toBe('/api/baoluo/product-template-names/templates/hat-closeup-ulzzang-v2');
  expect(JSON.parse(String(put[1]!.body))).toEqual({ name: '年轻人群 25-40' });
  expect(new Headers(put[1]!.headers).get('if-match')).toBe('"r1"');

  fetch.mockClear();
  await wrapper.findAll('button').find(button => button.text() === '恢复默认')!.trigger('click');
  await flushPromises();
  const restore = fetch.mock.calls.find(([, init]) => init?.method === 'PUT')!;
  expect(restore[0]).toBe('/api/baoluo/product-template-names/shelves/shomarne/it-cap');
  expect(JSON.parse(String(restore[1]!.body))).toEqual({ name: null });
});

it('reports a gateway failure instead of an empty catalog', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: '网关未运行' }), { status: 503 }));
  const wrapper = await render();
  expect(wrapper.text()).toContain('模板名称暂时不可用');
  expect(wrapper.text()).toContain('网关未运行');
});

it('locates a template from the query and saves a trimmed creator', async () => {
  const fetch = installFetch();
  const wrapper = await render('/?workflow=hat-closeup-ulzzang-v2');
  expect(wrapper.text()).toContain('已定位到该模板');
  expect(wrapper.text()).toContain('hat-closeup-ulzzang-v2');
  expect(wrapper.text()).toContain('小王');
  expect(wrapper.text()).not.toContain('围巾·通用');
  await wrapper.findAll('button').find(button => button.text() === '修改创建者')!.trigger('click');
  await flushPromises();
  const input = document.querySelector<HTMLInputElement>('input[aria-label="模板创建者姓名"]')!;
  input.value = '  小李 ';
  input.dispatchEvent(new Event('input'));
  await flushPromises();
  [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === '保存')!.click();
  await flushPromises();
  const put = fetch.mock.calls.find(([, init]) => init?.method === 'PUT')!;
  expect(put[0]).toBe('/api/baoluo/product-template-usage/hat-closeup-ulzzang-v2/creator');
  expect(JSON.parse(String(put[1]!.body))).toEqual({ creator: '小李' });
  expect(new Headers(put[1]!.headers).get('if-match')).toBe('"r1"');
});

it('disables creator editing when metadata cannot be read', async () => {
  installFetch(data(), usage('模板创建者信息无法读取或格式无效，请检查管理台状态文件；暂时不能编辑创建者'));
  const wrapper = await render();
  expect(wrapper.text()).toContain('暂时不能编辑创建者');
  const creators = wrapper.findAll('button').filter(button => button.text().includes('创建者'));
  expect(creators.length).toBeGreaterThan(0);
  expect(creators.every(button => button.attributes('disabled') !== undefined)).toBe(true);
  expect(wrapper.findAll('button').find(button => button.text() === '改名')!.attributes('disabled')).toBeUndefined();
});

it('keeps creator editing for a template that is outside the name catalog', async () => {
  installFetch();
  const wrapper = await render('/?workflow=old-v0');
  expect(wrapper.text()).toContain('不能改显示名');
  expect(wrapper.text()).toContain('小周');
  const button = wrapper.findAll('button').find(item => item.text() === '修改创建者');
  expect(button?.attributes('disabled')).toBeUndefined();
});
