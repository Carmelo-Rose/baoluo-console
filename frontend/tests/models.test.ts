import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ArcoVue, { Modal } from '@arco-design/web-vue';
import Models from '../src/views/Models.vue';
import { clearRevision } from '../src/api';

const initial = {
  models: [
    { id: 'qwen3.8-flash', capabilities: ['text', 'image', 'video', 'tools'] },
    { id: 'deepseek-v4-flash-0731', capabilities: ['text', 'tools'] },
  ],
  routes: { conversation: null, imageToPrompt: null, videoToPrompt: null, dewuJudge: null, complianceVision: null, productAngle: null },
  credentialConfigured: true,
};
const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => { wrappers.splice(0).forEach(wrapper => wrapper.unmount()); vi.restoreAllMocks(); clearRevision(); });
async function render() {
  const wrapper = mount(Models, { global: { plugins: [ArcoVue] } });
  wrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}
function button(wrapper: ReturnType<typeof mount>, text: string) {
  const found = wrapper.findAll('button').find(item => item.text() === text);
  if (!found) throw new Error(`Missing button: ${text}`);
  return found;
}
const response = (body: unknown, etag = '"models-1"', status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { etag } });

it('saves a selected production route as a draft without publishing it', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response(initial));
  const wrapper = await render();
  expect(wrapper.text()).toContain('正式环境配置，保存草稿后统一应用');
  await wrapper.findAllComponents({ name: 'Select' })[0]!.vm.$emit('update:modelValue', 'qwen3.8-flash');
  await flushPromises();
  expect(button(wrapper, '应用到正式环境').attributes('disabled')).toBeDefined();
  await button(wrapper, '保存草稿').trigger('click');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/baoluo/models/route' && init?.method === 'PUT')!;
  expect(JSON.parse(String(request[1]!.body))).toEqual({ slot: 'conversation', model: 'qwen3.8-flash', provider: 'qianwen' });
  expect(new Headers(request[1]!.headers).get('if-match')).toBe('"models-1"');
  expect(fetcher.mock.calls.some(([path]) => path === '/api/baoluo/models/publish-all')).toBe(false);
});

const withPlan = {
  ...initial,
  providers: [
    { id: 'qianwen', label: '千问 AI 平台', models: initial.models, credentialConfigured: true },
    { id: 'qianwen-plan', label: '千问 Plan', credentialConfigured: true,
      models: [{ id: 'qwen3.8-flash', capabilities: ['text', 'image', 'video', 'tools'] }, { id: 'glm-5.3', capabilities: ['text', 'tools'] }] },
  ],
};

it('saves a route against the Token Plan provider when a plan model is chosen', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response(withPlan));
  const wrapper = await render();
  expect(wrapper.text()).toContain('千问 Plan');
  await wrapper.findAllComponents({ name: 'Select' })[0]!.vm.$emit('update:modelValue', 'qianwen-plan::qwen3.8-flash');
  await flushPromises();
  await button(wrapper, '保存草稿').trigger('click');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/baoluo/models/route' && init?.method === 'PUT')!;
  expect(JSON.parse(String(request[1]!.body))).toEqual({ slot: 'conversation', model: 'qwen3.8-flash', provider: 'qianwen-plan' });
});

it('saves the Token Plan key independently of the platform key', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response(withPlan));
  const wrapper = await render();
  await wrapper.find('input[aria-label="千问 Plan API Key"]').setValue('sk-plan-test-only');
  await wrapper.findAll('form.credential-form')[1]!.trigger('submit');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/baoluo/models/credential' && init?.method === 'PUT')!;
  expect(JSON.parse(String(request[1]!.body))).toEqual({ apiKey: 'sk-plan-test-only', provider: 'qianwen-plan' });
  expect(wrapper.text()).not.toContain('sk-plan-test-only');
});

it('requires confirmation before publishing the saved configuration to all tenants', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response(initial));
  const confirm = vi.spyOn(Modal, 'confirm').mockImplementation(() => ({}) as never);
  const wrapper = await render();
  await button(wrapper, '应用到正式环境').trigger('click');
  expect(confirm).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls.some(([path]) => path === '/api/baoluo/models/publish-all')).toBe(false);
  const options = confirm.mock.calls[0]![0]!;
  await options.onOk!();
  await flushPromises();
  const request = fetcher.mock.calls.find(([path]) => path === '/api/baoluo/models/publish-all')!;
  expect(request[1]!.method).toBe('POST');
  expect(JSON.parse(String(request[1]!.body))).toEqual({});
  expect(new Headers(request[1]!.headers).get('if-match')).toBe('"models-1"');
});

it('blocks edits and publishing after a stale-revision failure until configuration is refreshed', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_path, init) =>
    init?.method === 'PUT' ? response({ detail: '配置已改变' }, '"models-2"', 409) : response(initial));
  const wrapper = await render();
  await wrapper.findAllComponents({ name: 'Select' })[0]!.vm.$emit('update:modelValue', 'qwen3.8-flash');
  await flushPromises();
  await button(wrapper, '保存草稿').trigger('click');
  await flushPromises();
  expect(wrapper.text()).toContain('请刷新后重新核对模型配置');
  expect(button(wrapper, '保存草稿').attributes('disabled')).toBeDefined();
  expect(button(wrapper, '应用到正式环境').attributes('disabled')).toBeDefined();
  expect(fetcher.mock.calls.some(([path]) => path === '/api/baoluo/models/publish-all')).toBe(false);
});

it('keeps test environment changes separate from production', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async path =>
    response(initial, String(path).startsWith('/api/test-models') ? '"test-revision"' : '"prod-revision"'));
  const wrapper = await render();
  await button(wrapper, '测试环境 · 3080').trigger('click');
  await flushPromises();
  expect(wrapper.text()).toContain('独立测试配置，不影响正式环境');
  await wrapper.findAllComponents({ name: 'Select' })[0]!.vm.$emit('update:modelValue', 'qwen3.8-flash');
  await flushPromises();
  await button(wrapper, '应用').trigger('click');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/test-models/route' && init?.method === 'PUT')!;
  expect(JSON.parse(String(request[1]!.body))).toEqual({ slot: 'conversation', model: 'qwen3.8-flash', provider: 'qianwen' });
  expect(new Headers(request[1]!.headers).get('if-match')).toBe('"test-revision"');
  expect(fetcher.mock.calls.some(([path]) => String(path).startsWith('/api/baoluo/models/publish'))).toBe(false);
});

it('sends the replacement key only on save, then clears the input', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response(initial));
  const wrapper = await render();
  const input = wrapper.find('input[aria-label="千问 AI 平台 API Key"]');
  await input.setValue('sk-test-only');
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  expect(button(wrapper, '应用到正式环境').attributes('disabled')).toBeDefined();
  await wrapper.find('form.credential-form').trigger('submit');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/baoluo/models/credential' && init?.method === 'PUT')!;
  expect(JSON.parse(String(request[1]!.body))).toEqual({ apiKey: 'sk-test-only', provider: 'qianwen' });
  expect((input.element as HTMLInputElement).value).toBe('');
  expect(wrapper.text()).not.toContain('sk-test-only');
});

it('warns when the selected conversation model cannot receive images', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response(initial));
  const wrapper = await render();
  await wrapper.findAllComponents({ name: 'Select' })[0]!.vm.$emit('update:modelValue', 'deepseek-v4-flash-0731');
  await flushPromises();
  expect(wrapper.text()).toContain('依赖看图的工具可能无法工作');
});
