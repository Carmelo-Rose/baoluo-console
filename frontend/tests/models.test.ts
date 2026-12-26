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
const selectionInitial = {
  version: 1 as const,
  global: [
    { provider: 'qianwen-plan' as const, model: 'qwen3.8-flash' },
    { provider: 'qianwen-plan' as const, model: 'deepseek-v4-flash-0731' },
  ],
  tenants: { tenant_one: { models: null, defaultModel: null } },
  users: [{ name: 'tenant_one', displayName: '租户一' }, { name: 'tenant_two', displayName: '租户二' }],
  publishedDefault: { provider: 'qianwen-plan' as const, model: 'deepseek-v4-flash-0731' },
};
const selectionWithPlan = {
  ...selectionInitial,
  global: [
    { provider: 'qianwen-plan' as const, model: 'qwen3.8-flash' },
    { provider: 'qianwen-plan' as const, model: 'glm-5.3' },
  ],
  publishedDefault: { provider: 'qianwen-plan' as const, model: 'qwen3.8-flash' },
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
async function routing(wrapper: ReturnType<typeof mount>) {
  await wrapper.findAll('button[role="tab"]').find(item => item.text() === '密钥与默认路由')!.trigger('click');
  await flushPromises();
}
function globalModelSelection(wrapper: ReturnType<typeof mount>) {
  const found = wrapper.findAllComponents({ name: 'Select' }).find(item => item.props('multiple') === true);
  if (!found) throw new Error('Missing global model selection');
  return found;
}
function mockFetch(implementation: typeof fetch) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation((path, init) => {
    if (String(path) === '/api/baoluo/models/usage') return Promise.resolve(response({ tenants: {}, unpricedModels: [] }));
    if (String(path) === '/api/baoluo/models/credit-rates') return Promise.resolve(response({ version: 1, calibrationFactor: 1, models: {} }));
    return implementation(path, init);
  });
}
const response = (body: unknown, etag = '"models-1"', status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { etag } });
const responseFor = (path: unknown) => String(path) === '/api/baoluo/models/selection'
  ? response(selectionInitial, '"selection-1"')
  : response(initial, '"models-1"');

it.each([true, false])('preserves reasoning policies when toggling weekly visibility (perModel=%s)', async withPerModel => {
  const perModel = { 'qwen4-max': { defaultEffort: 'low', allowedEfforts: ['low', 'high'] } };
  const globalReasoning = { mode: 'locked', defaultEffort: 'high', ...(withPerModel ? { perModel } : {}) };
  const tenantReasoning = { mode: 'configurable', defaultEffort: 'high', allowedEfforts: ['low', 'high'], ...(withPerModel ? { perModel } : {}) };
  const saved = { ...selectionInitial, version: 2, reasoning: globalReasoning, tenants: {
    tenant_one: { models: null, defaultModel: null, reasoning: tenantReasoning },
  } };
  const fetcher = mockFetch(async path =>
    String(path) === '/api/baoluo/models/selection' ? response(saved, '"selection-1"') : response(initial));
  const wrapper = await render();
  const toggle = wrapper.findAllComponents({ name: 'Switch' }).find(item => item.attributes('aria-label') === '客户端周用量可见')!;
  await toggle.vm.$emit('update:modelValue', true);
  await flushPromises();
  await button(wrapper, '保存并立即生效').trigger('click');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/baoluo/models/selection' && init?.method === 'PUT')!;
  const payload = JSON.parse(String(request[1]!.body));
  expect(payload.reasoning).toEqual(globalReasoning);
  expect(payload.tenants.tenant_one.reasoning).toEqual(tenantReasoning);
  expect(payload.quotaDefaults.visible).toBe(true);
});

it('saves a selected production route as a draft without publishing it', async () => {
  const fetcher = mockFetch(async path => responseFor(path));
  const wrapper = await render();
  await routing(wrapper);
  expect(wrapper.text()).toContain('保存草稿后，点击下方按钮统一应用');
  await wrapper.findAllComponents({ name: 'Select' })[0]!.vm.$emit('update:modelValue', 'qianwen-plan::qwen3.8-flash');
  await flushPromises();
  expect(button(wrapper, '应用到正式环境').attributes('disabled')).toBeDefined();
  await button(wrapper, '保存草稿').trigger('click');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/baoluo/models/route' && init?.method === 'PUT')!;
  expect(JSON.parse(String(request[1]!.body))).toEqual({ slot: 'conversation', model: 'qwen3.8-flash', provider: 'qianwen-plan' });
  expect(new Headers(request[1]!.headers).get('if-match')).toBe('"models-1"');
  expect(fetcher.mock.calls.some(([path]) => path === '/api/baoluo/models/publish-all')).toBe(false);
});

const withPlan = {
  ...initial,
  providers: [
    { id: 'qianwen-plan', label: '千问 Plan', credentialConfigured: true,
      models: [{ id: 'qwen3.8-flash', capabilities: ['text', 'image', 'video', 'tools'] }, { id: 'glm-5.3', capabilities: ['text', 'tools'] }] },
  ],
};

it('saves a route against the Token Plan provider when a plan model is chosen', async () => {
  const fetcher = mockFetch(async path => String(path) === '/api/baoluo/models/selection' ? response(selectionWithPlan, '"selection-1"') : response(withPlan, '"models-1"'));
  const wrapper = await render();
  await routing(wrapper);
  expect(wrapper.text()).toContain('千问 Plan');
  await wrapper.findAllComponents({ name: 'Select' })[0]!.vm.$emit('update:modelValue', 'qianwen-plan::qwen3.8-flash');
  await flushPromises();
  await button(wrapper, '保存草稿').trigger('click');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/baoluo/models/route' && init?.method === 'PUT')!;
  expect(JSON.parse(String(request[1]!.body))).toEqual({ slot: 'conversation', model: 'qwen3.8-flash', provider: 'qianwen-plan' });
});

it('saves the Qianwen Plan key', async () => {
  const fetcher = mockFetch(async path => String(path) === '/api/baoluo/models/selection' ? response(selectionWithPlan, '"selection-1"') : response(withPlan, '"models-1"'));
  const wrapper = await render();
  await routing(wrapper);
  await wrapper.find('input[aria-label="千问 Plan API Key"]').setValue('sk-plan-test-only');
  await wrapper.find('form.credential-form').trigger('submit');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/baoluo/models/credential' && init?.method === 'PUT')!;
  expect(JSON.parse(String(request[1]!.body))).toEqual({ apiKey: 'sk-plan-test-only', provider: 'qianwen-plan' });
  expect(wrapper.text()).not.toContain('sk-plan-test-only');
});

it('requires confirmation before publishing the saved configuration to all tenants', async () => {
  const fetcher = mockFetch(async path => responseFor(path));
  const confirm = vi.spyOn(Modal, 'confirm').mockImplementation(() => ({}) as never);
  const wrapper = await render();
  await routing(wrapper);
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
  const fetcher = mockFetch(async (path, init) =>
    init?.method === 'PUT' ? response({ detail: '配置已改变' }, '"models-2"', 409) : responseFor(path));
  const wrapper = await render();
  await routing(wrapper);
  await wrapper.findAllComponents({ name: 'Select' })[0]!.vm.$emit('update:modelValue', 'qianwen-plan::qwen3.8-flash');
  await flushPromises();
  await button(wrapper, '保存草稿').trigger('click');
  await flushPromises();
  expect(wrapper.text()).toContain('请刷新后重新核对模型配置');
  expect(button(wrapper, '保存草稿').attributes('disabled')).toBeDefined();
  expect(button(wrapper, '应用到正式环境').attributes('disabled')).toBeDefined();
  expect(fetcher.mock.calls.some(([path]) => path === '/api/baoluo/models/publish-all')).toBe(false);
});

it('keeps test environment changes separate from production', async () => {
  const fetcher = mockFetch(async path =>
    String(path).startsWith('/api/test-models') ? response(initial, '"test-revision"') : responseFor(path));
  const wrapper = await render();
  await button(wrapper, '测试环境 · 3080').trigger('click');
  await flushPromises();
  expect(wrapper.text()).toContain('独立测试配置，保存后立即生效，不影响正式环境');
  await wrapper.findAllComponents({ name: 'Select' })[0]!.vm.$emit('update:modelValue', 'qianwen-plan::qwen3.8-flash');
  await flushPromises();
  await button(wrapper, '应用').trigger('click');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/test-models/route' && init?.method === 'PUT')!;
  expect(JSON.parse(String(request[1]!.body))).toEqual({ slot: 'conversation', model: 'qwen3.8-flash', provider: 'qianwen-plan' });
  expect(new Headers(request[1]!.headers).get('if-match')).toBe('"test-revision"');
  expect(fetcher.mock.calls.some(([path]) => String(path).startsWith('/api/baoluo/models/publish'))).toBe(false);
});

it('sends the replacement key only on save, then clears the input', async () => {
  const fetcher = mockFetch(async path => responseFor(path));
  const wrapper = await render();
  await routing(wrapper);
  const input = wrapper.find('input[aria-label="千问 Plan API Key"]');
  await input.setValue('sk-test-only');
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  expect(button(wrapper, '应用到正式环境').attributes('disabled')).toBeDefined();
  await wrapper.find('form.credential-form').trigger('submit');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/baoluo/models/credential' && init?.method === 'PUT')!;
  expect(JSON.parse(String(request[1]!.body))).toEqual({ apiKey: 'sk-test-only', provider: 'qianwen-plan' });
  expect((input.element as HTMLInputElement).value).toBe('');
  expect(wrapper.text()).not.toContain('sk-test-only');
});

it('warns when the selected conversation model cannot receive images', async () => {
  mockFetch(async path => responseFor(path));
  const wrapper = await render();
  await routing(wrapper);
  await wrapper.findAllComponents({ name: 'Select' })[0]!.vm.$emit('update:modelValue', 'qianwen-plan::deepseek-v4-flash-0731');
  await flushPromises();
  expect(wrapper.text()).toContain('依赖看图的工具可能无法工作');
});

it('shows the effective default and saves ordered tenant model permissions immediately', async () => {
  let saved = selectionInitial;
  const fetcher = mockFetch(async (path, init) => {
    if (String(path) === '/api/baoluo/models/selection') {
      if (init?.method === 'PUT') saved = { ...saved, ...JSON.parse(String(init.body)) };
      return response(saved, saved === selectionInitial ? '"selection-1"' : '"selection-2"');
    }
    return response(initial, '"models-1"');
  });
  const wrapper = await render();
  expect(wrapper.text()).toContain('当前默认');
  expect(wrapper.text()).toContain('默认：deepseek-v4-flash-0731');
  await wrapper.find('button[aria-label="将 deepseek-v4-flash-0731 上移"]').trigger('click');
  await button(wrapper, '保存并立即生效').trigger('click');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/baoluo/models/selection' && init?.method === 'PUT')!;
  expect(JSON.parse(String(request[1]!.body))).toEqual({
    version: 1,
    global: [selectionInitial.global[1], selectionInitial.global[0]],
    tenants: selectionInitial.tenants,
  });
  expect(new Headers(request[1]!.headers).get('if-match')).toBe('"selection-1"');
  expect(fetcher.mock.calls.some(([path]) => path === '/api/baoluo/models/publish-all')).toBe(false);
});

it('blocks saving when an authorized tenant would have no available models', async () => {
  mockFetch(async path => responseFor(path));
  const wrapper = await render();
  await globalModelSelection(wrapper).vm.$emit('change', []);
  await flushPromises();
  expect(wrapper.text()).toContain('租户一 已获授权，但没有可用的对话模型');
  expect(button(wrapper, '保存并立即生效').attributes('disabled')).toBeDefined();
});

it('keeps a dirty selection draft bound to its original revision after refresh', async () => {
  let selectionReads = 0;
  const fetcher = mockFetch(async (path, init) => {
    if (String(path) === '/api/baoluo/models/selection') {
      if (init?.method === 'PUT') return response({ detail: '权限配置已改变' }, '"selection-2"', 409);
      selectionReads += 1;
      return response(selectionInitial, selectionReads === 1 ? '"selection-1"' : '"selection-2"');
    }
    return response(initial, '"models-1"');
  });
  const wrapper = await render();
  await globalModelSelection(wrapper).vm.$emit('change', ['qianwen-plan::qwen3.8-flash']);
  await flushPromises();
  await button(wrapper, '刷新').trigger('click');
  await flushPromises();
  await button(wrapper, '保存并立即生效').trigger('click');
  await flushPromises();
  const request = fetcher.mock.calls.find(([path, init]) => path === '/api/baoluo/models/selection' && init?.method === 'PUT')!;
  expect(new Headers(request[1]!.headers).get('if-match')).toBe('"selection-1"');
  expect(wrapper.text()).toContain('权限配置已改变');
});
