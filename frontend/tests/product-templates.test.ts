import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createRouter, createMemoryHistory } from 'vue-router';
import ArcoVue from '@arco-design/web-vue';
import ProductTemplates from '../src/views/ProductTemplates.vue';
import type { ProductTemplateUsageReport } from '../src/types';
import { clearRevision, onUnauthorized } from '../src/api';

const data: ProductTemplateUsageReport = {
  generatedAt: 1700000000000,
  templates: [
    { workflowId: 'cap-v2', name: '棒球帽模板', brand: '品牌甲', category: '棒球帽', available: true,
      release: 'stable', creator: '小王',
      useCount: 9, tenantCount: 2, firstUsedAt: 1000, lastUsedAt: 4000,
      tenants: [{ user: 'alice', displayName: '小张', useCount: 5, firstUsedAt: 1000, lastUsedAt: 3000 },
        { user: 'bob', displayName: '小李', useCount: 4, firstUsedAt: 3000, lastUsedAt: 4000 }] },
    { workflowId: 'future-v1', name: '未来模板', brand: '品牌甲', category: '围巾', available: true,
      release: 'beta', creator: '',
      useCount: 0, tenantCount: 0, firstUsedAt: null, lastUsedAt: null, tenants: [] },
  ],
  tenants: [{ user: 'alice', displayName: '小张', recorded: true }, { user: 'bob', displayName: '小李', recorded: true },
    { user: 'carol', displayName: '', recorded: false }],
  imageInspirations: [],
};
const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => { for (const wrapper of wrappers.splice(0)) wrapper.unmount(); vi.restoreAllMocks(); clearRevision(); });
async function render() {
  onUnauthorized(() => {});
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', component: ProductTemplates }, { path: '/projects', component: { template: '<div />' } },
    { path: '/content/template-names', component: { template: '<div />' } },
  ] });
  await router.push('/'); await router.isReady();
  const wrapper = mount(ProductTemplates, { global: { plugins: [router, ArcoVue] } });
  wrappers.push(wrapper); await flushPromises(); return wrapper;
}

it('renders ranked counters, zero-use templates, collection status and tenant details with real Arco controls', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(data)));
  const wrapper = await render();
  expect(wrapper.text()).toContain('商品模板统计');
  expect(wrapper.text()).toContain('棒球帽模板');
  expect(wrapper.text()).toContain('未来模板');
  expect(wrapper.text()).toContain('1 个租户暂无采集记录');
  const search = wrapper.find('input[placeholder="搜索模板名称、ID、品牌或品类"]');
  await search.setValue('未来');
  expect(wrapper.text()).toContain('未来模板');
  expect(wrapper.text()).not.toContain('棒球帽模板');
  await search.setValue('');
  await wrapper.findAll('button').find(button => button.text() === '查看')!.trigger('click');
  await flushPromises();
  expect(document.body.textContent).toContain('模板使用明细');
  expect(document.body.textContent).toContain('小张');
  expect(document.body.textContent).toContain('小李');
});

it('defaults a selected tenant to templates they used, and keeps catalog comparison on the other tab', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(data)));
  const wrapper = await render();
  expect(wrapper.findComponent({ name: 'Tabs' }).exists()).toBe(false);
  const values = () => wrapper.findAllComponents({ name: 'Statistic' }).map(item => item.props('value'));
  expect(values()).toEqual([9, 1, 1, 2]);
  const selects = wrapper.findAllComponents({ name: 'Select' });
  await selects[0]!.vm.$emit('update:modelValue', 'alice');
  await flushPromises();
  expect(wrapper.text()).toContain('该租户用过');
  expect(wrapper.text()).toContain('棒球帽模板');
  expect(wrapper.text()).not.toContain('未来模板');
  expect(values()).toEqual([5, 1, 0, 1]);
  await selects[1]!.vm.$emit('update:modelValue', 'unused');
  await flushPromises();
  expect(wrapper.text()).toContain('棒球帽模板');
  expect(values()).toEqual([5, 1, 0, 1]);
  await wrapper.findComponent({ name: 'Tabs' }).vm.$emit('update:activeKey', 'all');
  await flushPromises();
  expect(wrapper.text()).toContain('未来模板');
  expect(values()).toEqual([5, 1, 1, 1]);
  await selects[1]!.vm.$emit('update:modelValue', 'unused');
  await flushPromises();
  expect(wrapper.text()).toContain('未来模板');
  expect(wrapper.text()).not.toContain('棒球帽模板');
  expect(values()).toEqual([5, 1, 1, 1]);
  await selects[0]!.vm.$emit('update:modelValue', 'carol');
  await flushPromises();
  expect(wrapper.text()).toContain('没有符合条件的模板');
  expect(wrapper.text()).toContain('1 个租户暂无采集记录');
  expect(values()).toEqual([0, 0, 0, 0]);
  await wrapper.findComponent({ name: 'Tabs' }).vm.$emit('update:activeKey', 'all');
  await selects[1]!.vm.$emit('update:modelValue', 'unused');
  await flushPromises();
  expect(wrapper.text()).toContain('棒球帽模板');
  expect(wrapper.text()).toContain('未来模板');
  expect(values()).toEqual([0, 0, 2, 0]);
});

it('shows incomplete data and permits retry after a gateway failure', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('{"detail":"网关不可用"}', { status: 503 }));
  const wrapper = await render();
  expect(wrapper.text()).toContain('模板统计暂时不可用');
  expect(wrapper.text()).toContain('查看项目服务');
  fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ ...data, catalogError: '模板目录不可用',
    tenants: [{ user: 'alice', displayName: '小张', recorded: false, error: '文件损坏' }] })));
  await wrapper.findAll('button').find(button => button.text() === '重试')!.trigger('click');
  await flushPromises();
  expect(wrapper.text()).toContain('模板目录不可用');
  expect(wrapper.text()).toContain('1 个租户的统计读取失败');
  expect(wrapper.text()).toContain('当前合计未包含这些租户');
});

it('filters by template release and links creator edits to the template name page', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(data), { headers: { etag: '"r1"' } }));
  const wrapper = await render();
  expect(wrapper.text()).toContain('小王');
  expect(wrapper.text()).toContain('Beta 实验');
  const selects = wrapper.findAllComponents({ name: 'Select' });
  await selects[2]!.vm.$emit('update:modelValue', 'stable');
  await flushPromises();
  expect(wrapper.text()).toContain('棒球帽模板');
  expect(wrapper.text()).not.toContain('未来模板');
  expect(wrapper.find('input[aria-label="模板创建者姓名"]').exists()).toBe(false);
  const creator = wrapper.findAll('a').find(anchor => anchor.text() === '修改创建者');
  expect(creator?.attributes('href')).toContain('/content/template-names?workflow=cap-v2');
});

it('prefers a template-name override and links that row to the rename page', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input);
    if (url.includes('product-template-names')) {
      return new Response(JSON.stringify({
        shelves: [{ key: 'brand/cap', brandId: 'brand', categoryId: 'cap', original: '品牌甲-棒球帽', name: null,
          templates: [{ workflowId: 'cap-v2', original: '棒球帽模板', name: '改名后的帽子' }] }],
      }));
    }
    return new Response(JSON.stringify(data));
  });
  const wrapper = await render();
  expect(wrapper.text()).toContain('改名后的帽子');
  expect(wrapper.text()).toContain('目录名：棒球帽模板');
  const link = wrapper.findAll('a').find(anchor => anchor.text() === '改名' && anchor.attributes('href')?.includes('workflow=cap-v2'));
  expect(link).toBeTruthy();
  await wrapper.find('input[placeholder="搜索模板名称、ID、品牌或品类"]').setValue('改名后的帽子');
  expect(wrapper.text()).toContain('改名后的帽子');
  expect(wrapper.text()).not.toContain('未来模板');
});

it('shows builtin and saved inspiration counts, and an empty state for tenants with no file', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
    ...data,
    imageInspirations: [
      { user: 'alice', displayName: '小张', entries: [
        { id: 'studio-soft', origin: 'builtin', name: '柔光棚拍', count: 12, updatedAt: '2026-11-01T08:00:00.000Z' },
        { id: 'saved-night', origin: 'saved', name: '', count: 3, updatedAt: '2026-11-02T08:00:00.000Z' },
      ] },
      { user: 'bob', displayName: '小李', entries: [] },
      { user: 'carol', displayName: '', entries: [], error: '灵感模板统计文件无法读取或格式无效' },
    ],
  })));
  const wrapper = await render();
  expect(wrapper.text()).toContain('商品模板统计');
  expect(wrapper.text()).toContain('棒球帽模板');
  expect(wrapper.text()).toContain('图片灵感模板（按租户 × 模板）');
  expect(wrapper.text()).toContain('不是左侧那种按模板跨租户排行');
  expect(wrapper.text()).toContain('柔光棚拍');
  expect(wrapper.text()).toContain('内置');
  expect(wrapper.text()).toContain('saved-night');
  expect(wrapper.text()).toContain('自存');
  const inspiration = wrapper.findAllComponents({ name: 'Table' }).at(1)!;
  expect(inspiration.props('data')).toEqual([
    expect.objectContaining({ user: 'alice', label: '柔光棚拍', origin: 'builtin', count: 12 }),
    expect.objectContaining({ user: 'alice', label: 'saved-night', origin: 'saved', count: 3 }),
  ]);
  expect(wrapper.text()).toContain('1 个租户的灵感模板统计读取失败');
  expect(wrapper.text()).not.toContain('模板统计暂时不可用');
  const selects = wrapper.findAllComponents({ name: 'Select' });
  await selects[0]!.vm.$emit('update:modelValue', 'bob');
  await flushPromises();
  expect(wrapper.text()).toContain('暂无图片灵感模板使用记录');
  expect(wrapper.text()).not.toContain('柔光棚拍');
  expect(wrapper.text()).toContain('棒球帽模板');
  expect(wrapper.text()).not.toContain('灵感模板统计读取失败');
});

it('cancels outstanding reads when leaving the page', async () => {
  let signal: AbortSignal | null | undefined;
  vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
    signal = init?.signal;
    return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  });
  const wrapper = await render();
  wrapper.unmount();
  expect(signal?.aborted).toBe(true);
  await flushPromises();
});
