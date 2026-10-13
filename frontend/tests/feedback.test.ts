import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createRouter, createMemoryHistory } from 'vue-router';
import ArcoVue from '@arco-design/web-vue';
import Feedback from '../src/views/Feedback.vue';
import type { FeedbackItem, FeedbackReport } from '../src/types';
import { clearRevision, onUnauthorized } from '../src/api';
import { toCsv, toJsonl } from '../src/feedback';

const item: FeedbackItem = {
  key: 'alice/m:s1:a', tenant: 'alice', tenantName: '小张', kind: 'message', rating: 'negative', category: 'task-result',
  note: '图片糊了', sessionId: 's1', messageId: 'a', createdAt: 1700000000000, updatedAt: 1700000000000,
  prompt: '帮我出一张主图', response: '已生成', model: 'deepseek-chat', provider: 'deepseek', tools: ['generate_image'],
  triage: { status: 'new', tags: [], remark: '', revision: null },
};
const tally = { positive: 0, negative: 1, session: 0 };
const data: FeedbackReport = {
  generatedAt: 1700000000000, total: 1, offset: 0, limit: 20, items: [item],
  stats: { total: 1, ...tally, positiveRate: 0, byStatus: { new: 1, confirmed: 0, planned: 0, resolved: 0, ignored: 0 },
    byCategory: [{ category: 'task-result', ...tally }], byTenant: [{ user: 'alice', displayName: '小张', ...tally }],
    byModel: [{ model: 'deepseek-chat', ...tally }], daily: [{ date: '2023-11-15', ...tally }] },
  tenants: [{ user: 'alice', displayName: '小张', recorded: true, entries: 1, invalidLines: 0 },
    { user: 'bob', displayName: '', recorded: false, entries: 0, invalidLines: 0 }],
  tags: [], models: ['deepseek-chat'],
};
const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => { for (const wrapper of wrappers.splice(0)) wrapper.unmount(); vi.restoreAllMocks(); clearRevision(); });
async function render() {
  onUnauthorized(() => {});
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', component: Feedback }, { path: '/projects', component: { template: '<div />' } },
  ] });
  await router.push('/'); await router.isReady();
  const wrapper = mount(Feedback, { global: { plugins: [router, ArcoVue] } });
  wrappers.push(wrapper); await flushPromises(); return wrapper;
}

it('lists feedback with statistics, opens the full exchange, and saves triage with the observed revision', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.startsWith('/api/baoluo/feedback/item')) return new Response(JSON.stringify({ ...item, response: '已生成完整回答' }));
    if (url === '/api/baoluo/feedback/triage') {
      return new Response(JSON.stringify({ ok: true, triage: { status: 'confirmed', tags: [], remark: '', revision: 'r1', updatedBy: 'operator', updatedAt: 1 } }));
    }
    return new Response(JSON.stringify(data), { headers: { etag: '"rev"' } });
  });
  const wrapper = await render();
  expect(calls[0]!.url).toBe('/api/baoluo/feedback?offset=0&limit=20');
  expect(wrapper.text()).toContain('反馈与评价');
  expect(wrapper.text()).toContain('图片糊了');
  expect(wrapper.text()).toContain('1 个租户暂无反馈记录');

  await wrapper.findAll('button').find(button => button.text() === '查看')!.trigger('click');
  await flushPromises();
  expect(document.body.textContent).toContain('已生成完整回答');
  expect(document.body.textContent).toContain('generate_image');
  const confirmed = [...document.body.querySelectorAll('label')].find(label => label.textContent === '已确认');
  confirmed!.click();
  await flushPromises();
  [...document.body.querySelectorAll('button')].find(button => button.textContent?.includes('保存处理'))!.click();
  await flushPromises();
  const put = calls.find(call => call.url === '/api/baoluo/feedback/triage')!;
  expect(new Headers(put.init!.headers).get('if-match')).toBe('"rev"');
  expect(JSON.parse(String(put.init!.body))).toEqual({ key: item.key, status: 'confirmed', tags: [], remark: '', expected: null });
});

it('exports JSONL lines and spreadsheet-safe CSV', () => {
  expect(toJsonl([item]).trim().split('\n').map(line => JSON.parse(line).key)).toEqual([item.key]);
  const csv = toCsv([{ ...item, note: '说"糊",看不清\n第二行' }]);
  expect(csv.startsWith('﻿key,租户')).toBe(true);
  expect(csv).toContain('"说""糊"",看不清\n第二行"');
  expect(csv).toContain('差评,任务结果');
});
