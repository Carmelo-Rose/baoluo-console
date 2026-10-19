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
async function render() {
  onUnauthorized(() => {});
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', component: TemplateNames }, { path: '/projects', component: { template: '<div />' } },
  ] });
  await router.push('/'); await router.isReady();
  const wrapper = mount(TemplateNames, { global: { plugins: [router, ArcoVue] }, attachTo: document.body });
  wrappers.push(wrapper); await flushPromises(); return wrapper;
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
