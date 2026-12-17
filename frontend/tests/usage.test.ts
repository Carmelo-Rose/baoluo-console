import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import ArcoVue from '@arco-design/web-vue';
import TenantPanel from '../src/views/usage/TenantPanel.vue';
import { useConsole } from '../src/store';
import { attention, compareText, formatYuan, imageModelUsage, lastActiveText, periodTotals, presetDays, previousAvailable, previousDays, rangeDays, rangeLastActive, rangeLastActiveText, rankFeatures, rankUiActions, rowsCsv, tenantRows } from '../src/usage';
import type { UsageDay, UsageReportData, UsageResponse } from '../src/types';
import { clearRevision, onUnauthorized } from '../src/api';

const NOW = Date.parse('2026-10-21T10:00:00+08:00');
const zero = { sessions: 0, forks: 0, subagentSessions: 0, userMessages: 0, turns: 0, toolCalls: 0, toolErrors: 0,
  image2Jobs: 0, image2Images: 0, image2Failed: 0, productOk: 0, productFailed: 0, productOther: 0, scriptCutTasks: 0 };
const day = (date: string, extra: Partial<UsageDay>): UsageDay => ({ ...zero, date, active: true, features: [], ...extra });

const report: UsageReportData = {
  version: 1, generatedAt: NOW, durationMs: 1200, timeZone: 'Asia/Shanghai', scanned: 'D:/tenants', since: null, until: null,
  categories: { tool: '工具', image2ModelImagesMissing: 'Image2模型出图数缺失' }, warningCount: 0, warnings: [],
  tenants: [
    { user: 'alice', sessionLogVersions: { v4: 2 }, features: [],
      totals: { ...zero, activeDays: 2, firstActive: NOW - 86_400_000 * 20, lastActive: NOW - 3_600_000 },
      days: [
        day('2026-10-21', { userMessages: 5, toolCalls: 30, toolErrors: 3, productOk: 2, productFailed: 1,
          features: [['tool', 'product_set', 25, 3], ['tool', 'pwsh', 5, 0], ['model', 'deepseek/deepseek-flash', 4, 0], ['ui', 'image2/storyboard', 2, 0], ['ui', 'image2/retry', 1, 0], ['ui', 'custom-plugin/future-action', 4, 0]] }),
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
  expect(presetDays(NOW, -1).map(item => item.date)).toEqual(['2026-10-20']);
});

it('ranks interface clicks apart from tool calls and keeps an unknown action readable', () => {
  const rows = tenantRows(report, dates(7), members);
  const alice = rows.find(row => row.user === 'alice')!;
  expect(alice.uiClicks).toBe(7);
  expect(rankUiActions(rows).map(item => [item.id, item.label, item.count, item.tenants])).toEqual([
    ['custom-plugin/future-action', 'custom-plugin · future-action', 4, 1],
    ['image2/storyboard', '图片生成 · 分镜', 2, 1],
    ['image2/retry', '图片生成 · 重试', 1, 1],
  ]);
  expect(rankFeatures(rows, 'all').map(item => item.id)).not.toContain('image2/storyboard');
  expect(rowsCsv([alice], NOW)).toContain('图片生成 · 分镜');
  expect(tenantRows(report, dates(1), members).find(row => row.user === 'bob')!.uiClicks).toBe(0);
});

it('ranks business features, folds Image2 jobs in, and flags error rates and idle tenants', () => {
  const rows = tenantRows(report, dates(30), members);
  const biz = rankFeatures(rows, 'biz');
  expect(biz.map(item => item.id)).toEqual(['product_set', 'image2']);
  expect(biz[0].pct).toBeCloseTo(25 / 27 * 100);
  expect(biz[1].pct).toBeCloseTo(2 / 27 * 100);
  expect(biz[1]).toMatchObject({ label: 'Image2 生图', count: 2, errors: 1, tenants: 1 });
  expect(rankFeatures(rows, 'tool').map(item => item.id)).toEqual(['read', 'pwsh']);
  const notes = attention(rows, NOW);
  expect(notes.map(item => item.title)).toEqual(['1 人出错', '商品套图失败 1 次', '1 个租户 7 天以上未使用']);
  expect(notes[0]).toMatchObject({ kind: 'errors', text: '小张', users: ['alice'] });
  expect(notes[1].users).toEqual(['alice']);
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

it('prices successful images and keeps missing counts and unknown models unpriced', () => {
  const priced: UsageReportData = {
    ...report,
    tenants: [{ ...report.tenants[0]!, days: [day('2026-10-21', { features: [
      ['image2Model', 'gpt-image-2.5', 1, 0], ['image2ModelImages', 'gpt-image-2.5', 1, 0],
      ['image2Model', 'nano-banana-2-lite', 3, 0], ['image2ModelImages', 'nano-banana-2-lite', 0, 0],
      ['image2Model', 'custom', 2, 0], ['image2ModelImages', 'custom', 2, 0],
      ['image2Model', 'nano-banana-3', 2, 0], ['image2ModelImages', 'nano-banana-3', 4, 0],
      ['image2Model', 'gpt-image-2-vip', 1, 0],
      ['image2Model', 'gpt-image-2.6', 2, 0], ['image2ModelImages', 'gpt-image-2.6', 2, 0],
      ['image2ModelImagesMissing', 'gpt-image-2.6', 1, 0],
    ] })] }],
  };
  const usage = imageModelUsage(tenantRows(priced, dates(7), members).find(row => row.user === 'alice')!);
  expect(usage.find(item => item.model === 'gpt-image-2.5')?.amount).toBe(30);
  expect(usage.find(item => item.model === 'nano-banana-2-lite')?.amount).toBe(0);
  expect(usage.find(item => item.model === 'nano-banana-3')).toEqual({
    model: 'nano-banana-3', jobs: 2, images: 4, amount: 280,
  });
  expect(usage.find(item => item.model === 'custom')?.amount).toBeNull();
  expect(usage.find(item => item.model === 'gpt-image-2-vip')).toMatchObject({ images: null, amount: null });
  expect(usage.find(item => item.model === 'gpt-image-2.6')).toMatchObject({ images: null, amount: null });
  const old = { ...priced, categories: { image2ModelImages: 'Image2模型出图' } };
  expect(imageModelUsage(tenantRows(old, dates(7), members)[0]!).every(item => item.amount === null)).toBe(true);
  expect(formatYuan(30)).toBe('¥0.03');
  expect(formatYuan(22)).toBe('¥0.022');
  expect(formatYuan(120)).toBe('¥0.12');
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

it('compares the previous window, keeps images separate from product jobs, and recomputes last active', () => {
  const days = rangeDays(NOW, 7);
  expect(days[0].date).toBe('2026-10-15');
  expect(previousDays(days).map(day => day.date)).toEqual(['2026-10-08', '2026-10-09', '2026-10-10', '2026-10-11', '2026-10-12', '2026-10-13', '2026-10-14']);
  expect(previousAvailable(30, 90)).toBe(true);
  expect(previousAvailable(45, 90)).toBe(true);
  expect(previousAvailable(46, 90)).toBe(false);
  expect(previousAvailable(90, 90)).toBe(false);
  expect(compareText(112, 100)).toBe('较前一段 +12%');
  expect(compareText(92, 100)).toBe('较前一段 -8%');
  expect(compareText(100.4, 100)).toBe('较前一段持平');
  expect(compareText(100.5, 100)).toBe('较前一段 +1%');
  expect(compareText(0, 0)).toBe('较前一段持平');
  expect(compareText(5, 0)).toBe('前一段为 0');
  expect(compareText(1, null)).toBeNull();
  const month = tenantRows(report, dates(30), members);
  expect(periodTotals(month)).toMatchObject({ active: 2, opened: 2, messages: 45, images: 3, productOk: 2, productFailed: 1 });
  const week = tenantRows(report, dates(7), members);
  expect(week.find(row => row.user === 'alice')!.rangeLastActive).toBe(NOW - 3_600_000);
  expect(week.find(row => row.user === 'bob')!.rangeLastActive).toBeNull();
  expect(week.find(row => row.user === 'bob')!.lastActive).toBe(NOW - 86_400_000 * 9);
  expect(rangeLastActiveText(null, true, NOW)).toBe('所选时间内无');
  expect(rangeLastActive({
    totals: { lastActive: Date.parse('2026-10-01T08:00:00+08:00') },
    days: [{ date: '2026-10-20', active: true }, { date: '2026-10-18', active: false }],
  }, new Set(['2026-10-18', '2026-10-20']))).toBe(Date.parse('2026-10-20T12:00:00+08:00'));
});

const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => { for (const wrapper of wrappers.splice(0)) wrapper.unmount(); vi.restoreAllMocks(); clearRevision(); });
async function render(body: UsageResponse) {
  onUnauthorized(() => {});
  setActivePinia(createPinia());
  useConsole().roles = { users: members, roles: [], features: [], defaultRole: '', adminRoles: [], writable: false, catalogReady: true, catalog: { keys: [] } };
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body)));
  const wrapper = mount(TenantPanel, { global: { plugins: [ArcoVue] } });
  wrappers.push(wrapper); await flushPromises(); return wrapper;
}
const status = { configured: true, running: false, generatedAt: NOW, lastAttemptAt: NOW, error: '', intervalMinutes: 60, days: 90 };

it('renders counters, the ranking and member names, and opens the tenant drawer', async () => {
  const wrapper = await render({ status, report });
  expect(wrapper.text()).toContain('租户明细');
  expect(wrapper.text()).toContain('活跃成员');
  expect(wrapper.text()).toContain('已开通 2 人');
  expect(wrapper.text()).toContain('出图张数');
  expect(wrapper.text()).not.toContain('功能调用');
  expect(wrapper.text()).not.toContain('日均');
  expect(wrapper.text()).not.toContain('模型占比');
  expect(wrapper.text()).toContain('商品套图');
  expect(wrapper.text()).toContain('图片生成 · 分镜');
  expect(wrapper.text()).toContain('按钮点击，不含新建任务');
  expect(wrapper.text()).toContain('小张');
  expect(wrapper.text()).not.toContain('小李');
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
  expect(document.body.textContent).toContain('待确认');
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
  expect([...row.querySelectorAll('td')].map(cell => cell.textContent?.trim())).toEqual(['gpt-image-2.5', '1', '0', '¥0.00']);
  expect(document.body.textContent).toContain('合计 ¥0.00');
  expect(document.body.textContent).not.toContain('待确认');
});

it('offers compact range presets including today', async () => {
  const wrapper = await render({ status, report });
  const ranges = wrapper.find('.toolbar').findAll('.arco-radio-button');
  expect(ranges.map(node => node.text())).toEqual(['今日', '昨天', '7天', '30天']);
  expect(wrapper.text()).toContain('更多');
  await ranges[0].find('input').setValue(true);
  await flushPromises();
  expect(wrapper.text()).toContain('活跃成员');
});

it('filters the member table from an attention row and clears it on the second click', async () => {
  const wrapper = await render({ status, report });
  const button = wrapper.findAll('button.attention').find(node => node.text().includes('套图失败'))!;
  await button.trigger('click');
  const names = () => wrapper.findAll('tr').map(row => row.text());
  expect(names().some(text => text.includes('小张'))).toBe(true);
  expect(names().some(text => text.includes('bob'))).toBe(false);
  await button.trigger('click');
  expect(names().some(text => text.includes('bob'))).toBe(true);
});

it('opens the full scan window when idle tenants are selected', async () => {
  const wrapper = await render({ status, report });
  const button = wrapper.findAll('button.attention').find(node => node.text().includes('未使用'))!;
  await button.trigger('click');
  expect(wrapper.find('.toolbar').text()).toContain('90 天');
  const rows = wrapper.findAll('tr').map(row => row.text());
  expect(rows.some(text => text.includes('bob'))).toBe(true);
  expect(rows.some(text => text.includes('小张'))).toBe(false);
});

it('shows warning text from the report', async () => {
  const wrapper = await render({ status, report: { ...report, warningCount: 1, warnings: ['alice/session: torn final frame skipped'] } });
  expect(wrapper.text()).toContain('torn final frame skipped');
});

it('explains a missing tenant root instead of showing empty statistics', async () => {
  const wrapper = await render({ status: { ...status, configured: false, generatedAt: null }, report: null });
  expect(wrapper.text()).toContain('还没有配置租户目录');
  expect(wrapper.text()).not.toContain('租户明细');
});