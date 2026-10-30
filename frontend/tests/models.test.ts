import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ArcoVue from '@arco-design/web-vue';
import Models from '../src/views/Models.vue';
import { clearRevision } from '../src/api';

const initial = {
  models: [
    { id: 'qwen3.8-flash', capabilities: ['text', 'image', 'video', 'tools'] },
    { id: 'qwen3.8-omni-flash', capabilities: ['text', 'image', 'video', 'audio', 'tools'] },
    { id: 'deepseek-v4-flash-0731', capabilities: ['text', 'tools'] },
  ],
  routes: { conversation: null, imageToPrompt: null, videoToPrompt: null, dewuJudge: null, complianceVision: null, productAngle: null },
  credentialConfigured: true,
  endpoint: 'https://maas.qianwenaiapi.com/compatible-mode/v1',
};
const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => { wrappers.splice(0).forEach(wrapper => wrapper.unmount()); vi.restoreAllMocks(); clearRevision(); });
async function render() {
  const wrapper = mount(Models, { global: { plugins: [ArcoVue] } });
  wrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

it('shows inherited settings and applies only the selected slot using the current revision', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(initial), { headers: { etag: '"models-1"' } }));
  const wrapper = await render();
  expect(wrapper.text()).toContain('沿用现有配置');
  expect(wrapper.text()).toContain('整品和局部识别不随之改变');
  await wrapper.findAllComponents({ name: 'Select' })[0]!.vm.$emit('update:modelValue', 'qwen3.8-flash');
  await flushPromises();
  await wrapper.findAll('button').find(button => button.text() === '应用')!.trigger('click');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/baoluo/models/route' && init?.method === 'PUT')!;
  expect(JSON.parse(String(request[1]!.body))).toEqual({ slot: 'conversation', model: 'qwen3.8-flash' });
  expect(new Headers(request[1]!.headers).get('if-match')).toBe('"models-1"');
});

it('warns when the conversation model cannot receive images', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(initial)));
  const wrapper = await render();
  await wrapper.findAllComponents({ name: 'Select' })[0]!.vm.$emit('update:modelValue', 'deepseek-v4-flash-0731');
  await flushPromises();
  expect(wrapper.text()).toContain('依赖看图的口播剪辑和其他图片类工具可能无法工作');
});

it('shows observed configuration as a clue and marks unverified entries unknown', async () => {
  const baseline = {
    conversation: { status: 'observed', observations: [{ source: 'tenant-profile', provider: 'deepseek-official', model: 'deepseek-flash', count: 25 }], unknownCount: 1 },
    imageToPrompt: { status: 'unknown', observations: [], unknownCount: 1 },
  };
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ...initial, baseline })));
  const wrapper = await render();
  expect(wrapper.text()).toContain('deepseek-official / deepseek-flash（租户配置 25 处）');
  expect(wrapper.text()).toContain('另有 1 处未知');
  expect(wrapper.text()).toContain('原有配置线索：未知');
  expect(wrapper.text()).toContain('实际生效情况可能受租户、会话或运行环境覆盖');
});

it('sends a replacement key only on save and clears the input afterwards', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(initial), { headers: { etag: '"models-2"' } }));
  const wrapper = await render();
  const input = wrapper.find('input[aria-label="千问平台通用 API Key"]');
  await input.setValue('sk-test-only');
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  await wrapper.findAll('button').find(button => button.text() === '保存密钥')!.trigger('click');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/baoluo/models/credential' && init?.method === 'PUT')!;
  expect(JSON.parse(String(request[1]!.body))).toEqual({ apiKey: 'sk-test-only' });
  expect((input.element as HTMLInputElement).value).toBe('');
  expect(wrapper.text()).not.toContain('sk-test-only');
});
