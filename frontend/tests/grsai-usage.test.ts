import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import ArcoVue from '@arco-design/web-vue';
import GrsaiPanel from '../src/views/usage/GrsaiPanel.vue';
import { useConsole } from '../src/store';
import { GRSAI_MAX_SPAN_DAYS, beforeDataFloor, bindingLabel, categoryLabel, fillTrend, formatCredits, formatYuanRef, rangeCovered, statsCsv, sumDays, tokenBanner } from '../src/grsai-usage';
import type { GrsaiBindingsResponse, GrsaiStats, GrsaiStatus, GrsaiTokenStatus } from '../src/types';
import { clearRevision, onUnauthorized } from '../src/api';

const members = [{ name: 'alice', displayName: '小张', role: '运营', running: true, stale: false }];
const token = (state: GrsaiTokenStatus['state'], extra: Partial<GrsaiTokenStatus> = {}): GrsaiTokenStatus =>
  ({ state, expiresAt: null, daysLeft: null, isAuth: true, email: '', probedAt: null, error: '', ...extra });

it('formats credits and reference yuan', () => {
  expect(formatYuanRef(40000, 20000)).toBe('¥2.00');
  expect(formatYuanRef(17199380, 20000)).toBe('¥859.97');
  expect(formatCredits(1234567)).toBe('1,234,567');
  expect(categoryLabel('image')).toBe('图片');
  expect(categoryLabel('brand-new')).toBe('其他');
});

it('zero-fills the trend over the selected Shanghai days', () => {
  const days = [{ date: '2026-11-10', label: '11/10', weekend: false }, { date: '2026-11-11', label: '11/11', weekend: false }];
  const filled = fillTrend([{ date: '2026-11-11', credits: 0, consumedCredits: 20000, tasks: 1, yuan: 1 }], days, 'consumedCredits');
  expect(filled.map(item => item.value)).toEqual([0, 20000]);
});

it('shows the paste input only when the token is unusable', () => {
  expect(tokenBanner(token('valid', { daysLeft: 20, email: 'a@b.c' })).showInput).toBe(false);
  expect(tokenBanner(token('expiring', { daysLeft: 3 })).type).toBe('warning');
  expect(tokenBanner(token('expired')).showInput).toBe(true);
  expect(tokenBanner(token('missing')).showInput).toBe(true);
  expect(tokenBanner(token('unconfigured')).showInput).toBe(false);
  expect(tokenBanner(token('unknown')).showInput).toBe(false);
});

it('sums a day slice and refuses a window that starts before the oldest log', () => {
  const covered = sumDays(stats.byDay, [{ date: '2026-11-11' }]);
  expect(covered).toEqual({ consumedCredits: 20000, yuan: 1, tasks: 5 });
  expect(sumDays(stats.byDay, [{ date: '2026-11-10' }])).toEqual({ consumedCredits: 0, yuan: 0, tasks: 0 });
  const start = Date.parse('2026-11-11T00:00:00+08:00') / 1000;
  const end = Date.parse('2026-11-11T23:59:59+08:00') / 1000;
  expect(rangeCovered(start, end, [{ date: '2026-11-11' }])).toBe(true);
  expect(rangeCovered(start, end - 10, [{ date: '2026-11-11' }])).toBe(false);
  expect(beforeDataFloor('2026-11-01', start)).toBe(true);
  expect(beforeDataFloor('2026-11-11', start)).toBe(false);
  expect(beforeDataFloor('2026-11-01', null)).toBe(false);
  expect(GRSAI_MAX_SPAN_DAYS).toBe(366);
});

it('prefers tenant displayName over label over unbound', () => {
  expect(bindingLabel({ tenant: 'alice', label: '图片' }, members)).toBe('小张');
  expect(bindingLabel({ tenant: null, label: '公共' }, members)).toBe('公共');
  expect(bindingLabel({ tenant: null, label: '' }, members)).toBe('未绑定');
});

const stats: GrsaiStats = {
  since: 0, until: 0, source: 'aggregate', creditsPerYuan: 20000,
  totals: { consumedCredits: 40000, yuan: 2, credits: -50000, tasks: 10, keys: 1, days: 3 },
  byDay: [{ date: '2026-11-11', credits: -20000, consumedCredits: 20000, tasks: 5, yuan: 1 }],
  byModel: [{ model: 'nano-banana-2.1', name: 'nano-banana-2.1', category: 'image', credits: -20000, consumedCredits: 20000, tasks: 5, yuan: 1, sharePct: 50 }],
  byKey: [{ apikey: 'sk-c********3267', tenant: null, label: '', consumedCredits: 40000, yuan: 2 }],
  byTenant: [{ group: '未绑定', tenant: null, label: '', consumedCredits: 40000, yuan: 2, keys: ['sk-c********3267'] }],
  aggregateRows: 3,
};

it('exports a BOM-prefixed CSV with escaped cells', () => {
  const csv = statsCsv(stats, 'key', members);
  expect(csv.startsWith('\uFEFF')).toBe(true);
  expect(csv).toContain('sk-c********3267');
  expect(csv).toContain('未绑定');
  expect(csv.split('\r\n').length).toBeGreaterThan(2);
});

const status = (overrides: Partial<GrsaiStatus> = {}): GrsaiStatus => ({
  configured: true, enabled: true, running: false, error: '', nextRunAt: 1794600000, creditsPerYuan: 20000,
  dailyRunTime: '00:00', lastSuccessAt: 1794500000, lastResult: null, token: token('valid', { daysLeft: 20, email: 'a@b.c' }),
  ...overrides,
});
const bindings: GrsaiBindingsResponse = { bindings: [], knownKeys: ['sk-c********3267'], providerHints: {} };

const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => { for (const wrapper of wrappers.splice(0)) wrapper.unmount(); vi.restoreAllMocks(); clearRevision(); });

async function render(opts: { status?: GrsaiStatus; stats?: GrsaiStats | null; bindings?: GrsaiBindingsResponse } = {}) {
  onUnauthorized(() => {});
  setActivePinia(createPinia());
  useConsole().roles = { users: members, roles: [], features: [], defaultRole: '', adminRoles: [], writable: false, catalogReady: true, catalog: { keys: [] } };
  const s = opts.status ?? status();
  const st = opts.stats === undefined ? stats : opts.stats;
  const b = opts.bindings ?? bindings;
  const calls: { url: string; method: string; body?: string }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body });
    if (method !== 'GET') return new Response(JSON.stringify({ ok: true, token: s.token, started: true }));
    if (url.includes('/api/grsai/status')) return new Response(JSON.stringify(s));
    if (url.includes('/api/grsai/stats')) return new Response(JSON.stringify(st));
    if (url.includes('/api/grsai/bindings')) return new Response(JSON.stringify(b));
    return new Response(JSON.stringify({}));
  });
  const wrapper = mount(GrsaiPanel, { global: { plugins: [ArcoVue] } });
  wrappers.push(wrapper); await flushPromises();
  return { wrapper, calls };
}

it('renders credits and reference yuan, model category and the unbound bucket', async () => {
  const { wrapper } = await render();
  expect(wrapper.text()).toContain('按模型查看');
  expect(wrapper.text()).toContain('参考金额');
  expect(wrapper.text()).toContain('日志条数，含失败');
  expect(wrapper.text()).not.toContain('日均积分');
  expect(wrapper.text()).toContain('40,000');
  expect(wrapper.text()).toContain('¥2.00');
  expect(wrapper.text()).toContain('图片');
  expect(wrapper.text()).toContain('未绑定');
  expect(wrapper.find('.grsai-token-form').exists()).toBe(false);
});

it('shows the paste-token input when the token is expired', async () => {
  const { wrapper } = await render({ status: status({ token: token('expired') }) });
  expect(wrapper.text()).toContain('token 已过期');
  expect(wrapper.find('.grsai-token-form').exists()).toBe(true);
});

it('explains an unconfigured collector instead of showing tables', async () => {
  const { wrapper } = await render({ status: status({ configured: false, enabled: false, token: token('unconfigured') }), stats: null });
  expect(wrapper.text()).toContain('grsai 采集未启用');
  expect(wrapper.text()).not.toContain('按模型查看');
});

it('requests the previous window once when the current stats do not cover it', async () => {
  const { calls } = await render();
  expect(calls.filter(call => call.url.includes('/api/grsai/stats'))).toHaveLength(2);
});

it('slices byDay instead of requesting again when the payload already covers both windows', async () => {
  const { calls } = await render({ stats: { ...stats, since: 0, until: 4_000_000_000 } });
  expect(calls.filter(call => call.url.includes('/api/grsai/stats'))).toHaveLength(1);
});

it('skips the comparison when the previous window starts before the oldest log', async () => {
  const { wrapper, calls } = await render({ status: status({ oldestCreateTs: Math.floor(Date.now() / 1000) }) });
  expect(calls.filter(call => call.url.includes('/api/grsai/stats'))).toHaveLength(1);
  expect(wrapper.text()).not.toContain('较前一段');
  expect(wrapper.text()).not.toContain('前一段为 0');
});

it('saves a binding via POST and reloads', async () => {
  const { wrapper, calls } = await render();
  const keyRow = wrapper.findAll('tr').find(row => row.text().includes('sk-c********3267'))!;
  await keyRow.find('button').trigger('click');
  await flushPromises();
  const modalOk = [...document.querySelectorAll('.arco-modal-footer button')].find(button => button.textContent?.includes('确定') || button.textContent?.includes('OK'));
  modalOk?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await flushPromises();
  expect(calls.some(call => call.method === 'POST' && call.url.includes('/api/grsai/bindings'))).toBe(true);
});