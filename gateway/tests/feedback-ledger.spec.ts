import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { loadGatewayConfig, type GatewayConfig } from '../src/config.ts'
import { withConsoleAdmin } from '../src/admin-principal.ts'
import {
  exportFeedback, FeedbackConflictError, listFeedback, parseFeedbackFilter, parseTriageRequest, putFeedbackTriage, readFeedbackItem,
} from '../src/feedback-ledger.ts'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

async function setup(): Promise<GatewayConfig> {
  const root = await mkdtemp(join(tmpdir(), 'baoluo-feedback-'))
  roots.push(root)
  const file = join(root, 'config.yaml')
  await writeFile(file, '{}\n')
  const cfg = loadGatewayConfig(file)
  cfg.usersFile = join(root, 'users.yaml')
  cfg.tenantRoot = join(root, 'tenants')
  cfg.feedbackTriageFile = join(root, 'feedback-triage.json')
  cfg.auditFile = join(root, 'audit.jsonl')
  await writeFile(cfg.usersFile, 'users:\n  - name: alice\n    displayName: 小张\n    role: member\n  - name: bob\n    role: member\n  - name: carol\n    role: member\n')
  return cfg
}

async function ledger(cfg: GatewayConfig, user: string, lines: unknown[]): Promise<string> {
  const dir = join(cfg.tenantRoot, user, 'storages')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'feedback_ledger.jsonl')
  await writeFile(file, lines.map(line => typeof line === 'string' ? `${line}\n` : `${JSON.stringify(line)}\n`).join(''))
  return file
}

const rated = (session: string, message: string, rating: 'positive' | 'negative', at: number, extra: object = {}) => ({
  v: 1, op: 'put', kind: 'message', id: `m:${session}:${message}`, at, sessionId: session, messageId: message, rating,
  createdAt: at, updatedAt: at, prompt: '帮我写文案', response: '文案内容', model: 'deepseek-chat', provider: 'deepseek', ...extra,
})
const removed = (session: string, message: string, at: number) => ({
  v: 1, op: 'delete', kind: 'message', id: `m:${session}:${message}`, at, sessionId: session, messageId: message,
})
const remark = (session: string, seq: number, at: number, note: string) => ({
  v: 1, op: 'put', kind: 'session', id: `s:${session}:${seq}`, at, sessionId: session, seq, createdAt: at, note, category: 'service-stability',
})
const admin = <T>(run: () => Promise<T>) => withConsoleAdmin('operator', run)
const list = async (cfg: GatewayConfig, query = '', offset = 0, limit = 50) =>
  admin(() => listFeedback(cfg, 'operator', parseFeedbackFilter(new URLSearchParams(query)), offset, limit))

it('folds each tenant ledger, keeps the newest line per id, and reports unreadable lines without dropping tenants', async () => {
  const cfg = await setup()
  const alice = await ledger(cfg, 'alice', [
    rated('s1', 'a', 'positive', 1_000),
    rated('s1', 'a', 'negative', 3_000, { note: '跑题了', category: 'instruction-following', response: 'x'.repeat(500) }),
    rated('s1', 'a', 'positive', 2_000),
    rated('s1', 'b', 'positive', 1_500),
    removed('s1', 'b', 1_600),
    remark('s1', 9, 4_000, '整体太慢'),
    'not json',
  ])
  await ledger(cfg, 'bob', [rated('s2', 'c', 'positive', 5_000, { model: 'deepseek-reasoner' })])
  const before = await readFile(alice, 'utf8')

  const report = await list(cfg)
  expect(report.items.map(item => item.key)).toEqual(['bob/m:s2:c', 'alice/s:s1:9', 'alice/m:s1:a'])
  expect(report.items[2]).toMatchObject({ rating: 'negative', note: '跑题了', tenantName: '小张', triage: { status: 'new', revision: null } })
  expect(report.items[2]!.response!.length).toBe(161)
  expect(report.stats).toMatchObject({ total: 3, positive: 1, negative: 1, session: 1, positiveRate: 0.5, byStatus: { new: 3 } })
  expect(report.stats.byModel).toEqual([
    { model: 'deepseek-reasoner', positive: 1, negative: 0, session: 0, product: 0 },
    { model: 'deepseek-chat', positive: 0, negative: 1, session: 0, product: 0 },
  ])
  expect(report.tenants).toEqual([
    { user: 'alice', displayName: '小张', recorded: true, entries: 2, invalidLines: 1 },
    { user: 'bob', displayName: '', recorded: true, entries: 1, invalidLines: 0 },
    { user: 'carol', displayName: '', recorded: false, entries: 0, invalidLines: 0 },
  ])
  expect(report.models).toEqual(['deepseek-chat', 'deepseek-reasoner'])
  expect(await readFile(alice, 'utf8')).toBe(before)

  const full = await admin(() => readFeedbackItem(cfg, 'operator', 'alice/m:s1:a'))
  expect(full.response).toBe('x'.repeat(500))
  await expect(admin(() => readFeedbackItem(cfg, 'operator', 'alice/m:s1:b'))).rejects.toThrow(/不存在/u)
})

it('filters, paginates, and exports the full exchange of every match', async () => {
  const cfg = await setup()
  await ledger(cfg, 'alice', [
    rated('s1', 'a', 'negative', 1_000, { note: '图片糊了' }),
    rated('s1', 'b', 'positive', 2_000),
    remark('s1', 3, 3_000, '能不能快一点'),
  ])
  await ledger(cfg, 'bob', [rated('s2', 'c', 'negative', 4_000)])

  expect((await list(cfg, 'rating=negative')).items.map(item => item.key)).toEqual(['bob/m:s2:c', 'alice/m:s1:a'])
  expect((await list(cfg, 'kind=session')).items.map(item => item.key)).toEqual(['alice/s:s1:3'])
  expect((await list(cfg, 'tenant=alice&q=糊')).items.map(item => item.key)).toEqual(['alice/m:s1:a'])
  expect((await list(cfg, 'from=1500&to=3500')).total).toBe(2)
  const page = await list(cfg, '', 1, 2)
  expect(page).toMatchObject({ total: 4, offset: 1, limit: 2 })
  expect(page.items.map(item => item.key)).toEqual(['alice/s:s1:3', 'alice/m:s1:b'])
  expect(page.stats.total).toBe(4)

  const exported = await admin(() => exportFeedback(cfg, 'operator', parseFeedbackFilter(new URLSearchParams('rating=negative'))))
  expect(exported.items.map(item => [item.key, item.prompt, item.response])).toEqual([
    ['bob/m:s2:c', '帮我写文案', '文案内容'], ['alice/m:s1:a', '帮我写文案', '文案内容'],
  ])

  await expect(list(cfg, 'tenant=..%2Fkey')).rejects.toThrow(/租户不存在/u)
  await expect(list(cfg, 'rating=bad')).rejects.toThrow(/rating/u)
  await expect(list(cfg, '', 0, 500)).rejects.toThrow(/分页/u)
})

it('stores triage with an optimistic revision, audits it, and joins it into later reads', async () => {
  const cfg = await setup()
  await ledger(cfg, 'alice', [rated('s1', 'a', 'negative', 1_000)])
  const put = (body: object) => admin(() => putFeedbackTriage(cfg, 'operator', parseTriageRequest(body)))

  const first = await put({ key: 'alice/m:s1:a', status: 'confirmed', tags: [' 套图 ', '套图', '得物'], remark: '复现了', expected: null })
  expect(first).toMatchObject({ status: 'confirmed', tags: ['套图', '得物'], remark: '复现了', updatedBy: 'operator' })
  await expect(put({ key: 'alice/m:s1:a', status: 'planned', tags: [], remark: '', expected: null })).rejects.toBeInstanceOf(FeedbackConflictError)
  const second = await put({ key: 'alice/m:s1:a', status: 'planned', tags: ['套图'], remark: '', expected: first.revision })
  expect(second.revision).not.toBe(first.revision)

  const report = await list(cfg, 'status=planned&tag=套图')
  expect(report.items[0]!.triage).toMatchObject({ status: 'planned', tags: ['套图'], revision: second.revision })
  expect(report.tags).toEqual(['套图'])
  expect((await readFile(cfg.auditFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line).action)).toEqual(['feedback.triage', 'feedback.triage'])

  await expect(put({ key: 'alice/m:s1:missing', status: 'ignored', tags: [], expected: null })).rejects.toThrow(/不存在/u)
  expect(() => parseTriageRequest({ key: 'alice/m:s1:a', status: 'done', tags: [], expected: null })).toThrow(/处理状态/u)
  expect(() => parseTriageRequest({ key: 'alice/m:s1:a', status: 'new', tags: Array.from({ length: 11 }, (_, i) => `t${i}`), expected: null })).toThrow(/标签/u)
})
