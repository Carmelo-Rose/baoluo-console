import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ArcoVue from '@arco-design/web-vue';
import ProxyHealth from '../src/views/ProxyHealth.vue';

afterEach(() => vi.restoreAllMocks());

it.each([false, true])('reports missing inspection targets only when unconfigured: %s', async configured => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
    checks: [], probes: [], runtime: { checks: true, checks_configured: configured, egress: false, checks_interval: 3600, egress_interval: 3600, egress_error: '' },
  })));
  const wrapper = mount(ProxyHealth, { global: { plugins: [ArcoVue] } });
  await flushPromises();
  expect(wrapper.text().includes('尚未配置巡检目标')).toBe(!configured);
  expect(wrapper.text()).toContain('库登记每 1 小时查三家库');
  expect(wrapper.text()).toContain('每 1 小时走一次节点');
  wrapper.unmount();
});
