import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import ArcoVue from '@arco-design/web-vue';
import Usage from '../src/views/Usage.vue';
import { useConsole } from '../src/store';
import { attention, formatYuan, imageModelUsage, lastActiveText, rangeDays, rankFeatures, tenantRows } from '../src/usage';
import type { UsageDay, UsageReportData, UsageResponse } from '../src/types';
import { clearRevision, onUnauthorized } from '../src/api';

const NOW = Date.parse('2026-10-21T10:00:00+08:00');
const zero = { sessions: 0, forks: 0, subagentSessions: 0, userMessages: 0, turns: 0, toolCalls: 0, toolErrors: 0,
  image2Jobs: 0, image2Images: 0, image2Failed: 0, productOk: 0, productFailed: 0, productOther: 0, scriptCutTasks: 0 };
const day = (date: string, extra: Partial<UsageDay>): UsageDay => ({ ...zero, date, active: true, features: [], ...extra });

const report: UsageReportData = {
  version: 1, generatedAt: NOW, durationMs: 1200, timeZone: 'Asia/Shanghai', scanned: 'D:/tenants', since: null, until: null,
  categories: { tool: '工具' }, warningCount: 0, warnings: [],
  tenants: [
    { user: 'alice', sessionLogVersions: { v4: 2 }, features: [],
      totals: { ...zero, activeDays: 2, firstActive: NOW - 86_400_000 * 20, lastActive: NOW - 3_600_000 },
      days: [
        day('2026-10-21', { userMessages: 5, toolCalls: 30, toolErrors: 3, productOk: 2, productFailed: 1,
          features: [['tool', 'product_set', 25, 3], ['tool', 'pwsh', 5, 0], ['model', 'deepseek/deepseek-flash', 4, 0]] }),
        // Outside a 7-day range.
        day('2026-10-01', { userMessages: 40, features: [['tool', 'read', 40, 0]] }),
      ] },
    { user: 'bob', sessionLogVersions: {}, features: [],
      totals: { ...zero, activeDays: 1, firstActive: NOW - 86_400_000 * 9, lastActive: NOW - 86_400_000 * 9 },
      days: [day('2026-10-12', { image2Jobs: 2, image2Images: 3, features: [['image2Model', 'gpt-image-2.5', 2, 1]] })] },
  ],
};
const members = [{ name: 'alice', displayName: '小张', role: '运营', running: true, stale: false },
  { name: 'carol', displayName: '小李', role: '设计', running: false, stale: false }];
const dates = (span: number) => new Set(rangeDays(NOW, span).map(item => item.date));

it('aggregates only the selected Shanghai days and adds configured members with no data', () => {
  const rows = tenantRows(report, dates(7), members);
  const alice = rows.find(row => row.user === 'alice')!;
  expect(alice).toMatchObject({ name: '小张', role: '运营', userMessages: 5, toolCalls: 30, activeDays: 1, hasData: true });
  expect(rows.find(row => row.user === 'bob')!.userMessages).toBe(0);
  expect(rows.find(row => row.user === 'carol')).toMatchObject({ name: '小李', hasData: false, lastActive: null });
  expect(tenantRows(report, dates(30), members).find(row => row.user === 'alice')!.userMessages).toBe(45);
  expect(rangeDays(NOW, 7).at(-1)!.date).toBe('2026-10-21');
});

it('ranks business features, folds Image2 jobs in, and flags error rates and idle tenants', () => {
  const rows = tenantRows(report, dates(30), members);
  const biz = rankFeatures(rows, 'biz');
  expect(biz.map(item => item.id)).toEqual(['product_set', 'image2']);
  expect(biz[1]).toMatchObject({ label: 'Image2 生图', count: 2, errors: 1, tenants: 1 });
  expect(rankFeatures(rows, 'tool').map(item => item.id)).toEqual(['read', 'pwsh']);
  const notes = attention(rows, NOW).map(item => item.title);
  expect(notes).toContain('商品套图 出错率 12%');
  expect(notes).toContain('1 个租户 7 天以上未使用');
  expect(notes).toContain('商品套图失败 1 次');
  expect(lastActiveText(NOW - 3_600_000, NOW)).toBe('今天 09:00');
  expect(lastActiveText(NOW - 86_400_000 * 9, NOW)).toBe('9 天前');
});

it('groups image jobs and output by tenant and selected dates, including zero and unknown models', () => {
  const imageReport: UsageReportData = {
    ...report,
    categories: { ...report.categories, image2ModelImages: 'Image2模型出图' },
    tenants: [
      { ...report.tenants[0]!, days: [
        day('2026-10-21', { features: [['image2Model', 'z-model', 1, 0], ['image2ModelImages', 'z-model', 2, 0], ['image2Model', 'a-model', 1, 1], ['image2ModelImages', 'a-model', 0, 0], ['image2Model', '?', 1, 0], ['image2ModelImages', '?', 1, 0], ['model', 'chat', 9, 0]] }),
        day('2026-10-12', { features: [['image2Model', 'z-model', 2, 0], ['image2ModelImages', 'z-model', 3, 0]] }),
      ] },
      { ...report.tenants[1]!, days: [day('2026-10-21', { features: [['image2Model', 'z-model', 4, 0], ['image2ModelImages', 'z-model', 8, 0]] })] },
    ],
  };
  const week = tenantRows(imageReport, dates(7), members);
  expect(imageModelUsage(week.find(row => row.user === 'alice')!)).toEqual([
    { model: 'a-model', jobs: 1, images: 0, amount: null },
    { model: 'z-model', jobs: 1, images: 2, amount: null },
    { model: '未知模型', jobs: 1, images: 1, amount: null },
  ]);
  expect(imageModelUsage(week.find(row => row.user === 'bob')!)).toEqual([{ model: 'z-model', jobs: 4, images: 8, amount: null }]);
  const month = tenantRows(imageReport, dates(30), members);
  expect(imageModelUsage(month.find(row => row.user === 'alice')!)[0]).toEqual({ model: 'z-model', jobs: 3, images: 5, amount: null });
  expect(rankFeatures(month, 'biz').find(item => item.id === 'image2')?.count).toBe(9);
});

it('prices each image job by the call rate and leaves unknown models unpriced', () => {
  const priced: UsageReportData = {
    ...report,
    tenants: [{ ...report.tenants[0]!, days: [day('2026-10-21', { features: [
      ['image2Model', 'gpt-image-2.5', 1, 0], ['image2ModelImages', 'gpt-image-2.5', 1, 0],
      ['image2Model', 'nano-banana-2-lite', 3, 0], ['image2Model', 'custom', 2, 0],
    ] })] }],
  };
  const usage = imageModelUsage(tenantRows(priced, dates(7), members).find(row => row.user === 'alice')!);
  expect(usage.find(item => item.model === 'gpt-image-2.5')?.amount).toBe(30);
  expect(usage.find(item => item.model === 'nano-banana-2-lite')?.amount).toBe(66);
  expect(usage.find(item => item.model === 'custom')?.amount).toBeNull();
  expect(formatYuan(30)).toBe('¥0.03');
  expect(formatYuan(22)).toBe('¥0.022');
  expect(formatYuan(120)).toBe('¥0.12');
});

const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => { for (const wrapper of wrappers.splice(0)) wrapper.unmount(); vi.restoreAllMocks(); clearRevision(); });
async function render(body: UsageResponse) {
  onUnauthorized(() => {});
  setActivePinia(createPinia());
  useConsole().roles = { users: members, roles: [], features: [], defaultRole: '', adminRoles: [], writable: false, catalogReady: true, catalog: { keys: [] } };
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body)));
  const wrapper = mount(Usage, { global: { plugins: [ArcoVue] } });
  wrappers.push(wrapper); await flushPromises(); return wrapper;
}
const status = { configured: true, running: false, generatedAt: NOW, lastAttemptAt: NOW, error: '', intervalMinutes: 60, days: 90 };

it('renders counters, the ranking and member names, and opens the tenant drawer', async () => {
  const wrapper = await render({ status, report });
  expect(wrapper.text()).toContain('使用统计');
  expect(wrapper.text()).toContain('2 / 3');
  expect(wrapper.text()).toContain('商品套图');
  expect(wrapper.text()).toContain('小张');
  await wrapper.findAll('button').find(button => button.text() === '详情')!.trigger('click');
  await flushPromises();
  expect(document.body.textContent).toContain('功能使用');
  expect(document.body.textContent).toContain('deepseek/deepseek-flash');
  expect(document.body.textContent).toContain('对话模型占比');
  expect(document.body.textContent).toContain('所选时间内没有图片生成任务');
});

it('shows model job counts from an old cache while output waits for refresh', async () => {
  const wrapper = await render({ status, report });
  const bobRow = wrapper.findAll('tr').find(row => row.text().includes('bob'))!;
  await bobRow.find('button').trigger('click');
  await flushPromises();
  expect(document.body.textContent).toContain('图片生成模型');
  expect(document.body.textContent).toContain('gpt-image-2.5');
  expect(document.body.textContent).toContain('待刷新');
});

it('shows a zero output count after a fresh scan', async () => {
  const fresh: UsageReportData = {
    ...report,
    categories: { ...report.categories, image2ModelImages: 'Image2模型出图' },
    tenants: report.tenants.map(tenant => tenant.user !== 'bob' ? tenant : {
      ...tenant,
      days: [day('2026-10-12', { features: [['image2Model', 'gpt-image-2.5', 1, 1], ['image2ModelImages', 'gpt-image-2.5', 0, 0]] })],
    }),
  };
  const wrapper = await render({ status, report: fresh });
  await wrapper.findAll('tr').find(row => row.text().includes('bob'))!.find('button').trigger('click');
  await flushPromises();
  const row = [...document.querySelectorAll('tr')].find(item => item.textContent?.includes('gpt-image-2.5'))!;
  expect([...row.querySelectorAll('td')].map(cell => cell.textContent?.trim())).toEqual(['gpt-image-2.5', '1', '0', '¥0.03']);
  expect(document.body.textContent).toContain('合计 ¥0.03');
  expect(document.body.textContent).not.toContain('待刷新');
  expect(document.body.textContent).not.toContain('暂无单价');
});

it('caps the idle list and ignores members without a data directory', () => {
  const idleReport: UsageReportData = {
    ...report,
    tenants: Array.from({ length: 8 }, (_, i) => ({
      user: `tenant-${i}`, sessionLogVersions: {}, features: [],
      totals: { ...zero, activeDays: 1, firstActive: NOW - 30 * 86_400_000, lastActive: NOW - (10 + i) * 86_400_000 },
      days: [],
    })),
  };
  const rows = tenantRows(idleReport, dates(30), members);
  const item = attention(rows, NOW).find(entry => entry.title.includes('未使用'))!;
  expect(item.title).toBe('8 个租户 7 天以上未使用');
  expect(item.text).toContain('等 8 个');
  expect(item.text).not.toContain('tenant-0');
  expect(item.text).not.toContain('小李');
});

it('shows a standalone today snapshot taken from the report day', async () => {
  const wrapper = await render({ status, report });
  const card = wrapper.find('.today-card');
  expect(card.exists()).toBe(true);
  expect(card.text()).toContain('今日');
  expect(card.text()).toContain('10/21');
  expect(card.text()).toContain('截至 10:00');
  const metric = (label: string) => card.findAll('.today-metric').find(item => item.text().includes(label))!.text();
  expect(metric('活跃租户')).toContain('1 / 3');
  expect(metric('用户消息')).toContain('5');
  expect(metric('功能调用')).toContain('30');
  expect(metric('产出')).toContain('2');
});

it('offers a today range and hides the snapshot card there', async () => {
  const wrapper = await render({ status, report });
  const ranges = wrapper.findAll('.arco-radio-button').slice(0, 5);
  expect(ranges.map(node => node.text())).toEqual(['今日', '近 7 天', '近 14 天', '近 30 天', '近 90 天']);
  await ranges[0].find('input').setValue(true);
  await flushPromises();
  expect(wrapper.find('.today-card').exists()).toBe(false);
});

it('caps the idle list and ignores members without a data directory', () => {
  const idleReport: UsageReportData = {
    ...report,
    tenants: Array.from({ length: 8 }, (_, i) => ({
      user: `tenant-${i}`, sessionLogVersions: {}, features: [],
      totals: { ...zero, activeDays: 1, firstActive: NOW - 30 * 86_400_000, lastActive: NOW - (10 + i) * 86_400_000 },
      days: [],
    })),
  };
  const rows = tenantRows(idleReport, dates(30), members);
  const item = attention(rows, NOW).find(entry => entry.title.includes('未使用'))!;
  expect(item.title).toBe('8 个租户 7 天以上未使用');
  expect(item.text).toContain('等 8 个');
  expect(item.text).not.toContain('tenant-0');
  expect(item.text).not.toContain('小李');
});

it('shows a standalone today snapshot taken from the report day', async () => {
  const wrapper = await render({ status, report });
  const card = wrapper.find('.today-card');
  expect(card.exists()).toBe(true);
  expect(card.text()).toContain('今日');
  expect(card.text()).toContain('10/21');
  expect(card.text()).toContain('截至 10:00');
  const metric = (label: string) => card.findAll('.today-metric').find(item => item.text().includes(label))!.text();
  expect(metric('活跃租户')).toContain('1 / 3');
  expect(metric('用户消息')).toContain('5');
  expect(metric('功能调用')).toContain('30');
  expect(metric('产出')).toContain('2');
});

it('offers a today range and hides the snapshot card there', async () => {
  const wrapper = await render({ status, report });
  const ranges = wrapper.findAll('.arco-radio-button').slice(0, 5);
  expect(ranges.map(node => node.text())).toEqual(['今日', '近 7 天', '近 14 天', '近 30 天', '近 90 天']);
  await ranges[0].find('input').setValue(true);
  await flushPromises();
  expect(wrapper.find('.today-card').exists()).toBe(false);
});

it('explains a missing tenant root instead of showing empty statistics', async () => {
  const wrapper = await render({ status: { ...status, configured: false, generatedAt: null }, report: null });
  expect(wrapper.text()).toContain('还没有配置租户目录');
  expect(wrapper.text()).not.toContain('租户明细');
});
