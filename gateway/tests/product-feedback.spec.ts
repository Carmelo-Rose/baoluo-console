import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { withConsoleAdmin } from '../src/admin-principal.ts'
import { loadGatewayConfig } from '../src/config.ts'
import {
  exportFeedback, FeedbackConflictError, listFeedback, parseFeedbackFilter, parseTriageRequest, putFeedbackTriage, readFeedbackItem,
} from '../src/feedback-ledger.ts'
import { MAX_PRODUCT_IMAGE_BYTES, parseProductSubmission, PRODUCT_FEEDBACK_PATH, productScope } from '../src/product-feedback.ts'
import { Gateway } from '../src/server.ts'
import { GATEWAY_COOKIE, mintSession } from '../src/session-cookie.ts'

const roots: string[] = []
const gateways: Gateway[] = []
const alice = { name: 'alice', sessionPrincipalId: '11111111-1111-4111-8111-111111111111' }
const bob = { name: 'bob', sessionPrincipalId: '22222222-2222-4222-8222-222222222222' }
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aWQAAAAASUVORK5CYII='

afterEach(async () => {
  for (const gateway of gateways.splice(0)) {
    gateway['supervisor'].shutdown()
    gateway['server'].closeAllConnections()
    await new Promise<void>(resolve => { gateway['server'].close(() => resolve()) })
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function start() {
  const root = await mkdtemp(join(tmpdir(), 'product-feedback-'))
  roots.push(root)
  const file = join(root, 'config.yaml')
  await writeFile(file, '{}\n')
  const config = loadGatewayConfig(file)
  config.listenHost = '127.0.0.1'
  config.listenPort = 0
  delete config.internalAdmin
  config.usersFile = join(root, 'users.yaml')
  config.tenantRoot = join(root, 'tenants')
  config.feedbackTriageFile = join(root, 'triage.json')
  config.auditFile = join(root, 'audit.jsonl')
  const writeUsers = async (principal = alice.sessionPrincipalId) => {
    await writeFile(config.usersFile, 'users:\n  - name: alice\n    sessionPrincipalId: ' + principal
      + '\n  - name: bob\n    sessionPrincipalId: ' + bob.sessionPrincipalId + '\n')
  }
  await writeUsers()
  const secret = Buffer.alloc(32, 8)
  const gateway = new Gateway(config, secret)
  gateways.push(gateway)
  await gateway.listen()
  const base = 'http://127.0.0.1:' + String((gateway['server'].address() as AddressInfo).port)
  const cookie = (user: { name: string; sessionPrincipalId: string }) =>
    GATEWAY_COOKIE + '=' + mintSession(secret, user.name, config.sessionMaxAgeMs, user.sessionPrincipalId).value
  const headers = (user: { name: string; sessionPrincipalId: string }) => ({
    cookie: cookie(user), origin: base, 'x-feedback-scope': productScope(user), 'content-type': 'application/json',
  })
  const post = (user: typeof alice, body: unknown) => fetch(base + PRODUCT_FEEDBACK_PATH, {
    method: 'POST', headers: headers(user), body: JSON.stringify(body),
  })
  const get = (user: typeof alice, query = '') => fetch(base + PRODUCT_FEEDBACK_PATH + query, { headers: headers(user) })
  return { config, base, headers, post, get, writeUsers }
}

it('requires a session, same-origin JSON and the current account scope', async () => {
  const { base, headers, post } = await start()
  const url = base + PRODUCT_FEEDBACK_PATH
  const body = JSON.stringify({ id: randomUUID(), category: 'bug', note: '页面打不开' })
  expect((await fetch(url)).status).toBe(401)
  expect((await fetch(url, { headers: { cookie: headers(alice).cookie } })).status).toBe(403)
  expect((await fetch(url, { method: 'POST', body, headers: { ...headers(alice), origin: 'https://evil.example' } })).status).toBe(403)
  expect((await fetch(url, { method: 'POST', body, headers: { ...headers(alice), origin: '' } })).status).toBe(403)
  expect((await fetch(url, { method: 'POST', body, headers: { ...headers(alice), 'x-feedback-scope': productScope(bob) } })).status).toBe(403)
  expect((await fetch(url, { method: 'POST', body, headers: { ...headers(alice), 'content-type': 'text/plain' } })).status).toBe(415)
  expect((await fetch(url, { method: 'POST', body: '{', headers: headers(alice) })).status).toBe(400)
  expect((await post(alice, { id: 'bad', category: 'bug', note: 'x' })).status).toBe(400)
})

it('persists idempotently, isolates accounts, and exposes only public triage status', async () => {
  const { config, post, get, writeUsers } = await start()
  const id = randomUUID()
  const submission = { id, category: 'bug', note: ' 图片异常 ', screenshot: png, user: 'bob' }
  const responses = await Promise.all([post(alice, submission), post(alice, submission)])
  expect(responses.map(r => r.status)).toEqual([200, 200])
  expect(await responses[0]!.json()).toEqual({ id })
  expect((await post(alice, { ...submission, note: '不同内容' })).status).toBe(409)
  expect((await post(bob, { id, category: 'suggestion', note: '另一个账户' })).status).toBe(200)
  const admin = <T>(run: () => Promise<T>) => withConsoleAdmin('operator', run)
  const listed = await admin(() => listFeedback(config, 'operator', parseFeedbackFilter(new URLSearchParams('kind=product'))))
  expect(listed.total).toBe(2)
  expect(listed.stats).toMatchObject({ product: 2, positive: 0, negative: 0, session: 0, positiveRate: null })
  const row = listed.items.find(item => item.tenant === 'alice')!
  expect(row).toMatchObject({ kind: 'product', category: 'bug', note: '图片异常', hasScreenshot: true })
  expect(row).not.toHaveProperty('sessionId')
  expect(row).not.toHaveProperty('screenshot')
  const detail = await admin(() => readFeedbackItem(config, 'operator', row.key))
  expect(detail.screenshot).toBe(png)
  const exported = await admin(() => exportFeedback(config, 'operator', {}))
  expect(exported.items.every(item => !('screenshot' in item))).toBe(true)
  await admin(() => putFeedbackTriage(config, 'operator', parseTriageRequest({
    key: row.key, status: 'planned', tags: ['内部'], remark: '内部处理说明', expected: null,
  })))
  const alicePage = await (await get(alice)).json()
  expect(alicePage).toEqual({ items: [{ id, category: 'bug', note: '图片异常', createdAt: row.createdAt, status: 'planned' }] })
  const bobPage = await (await get(bob)).json()
  expect(bobPage).toEqual({ items: [{ id, category: 'suggestion', note: '另一个账户', createdAt: expect.any(Number), status: 'new' }] })
  const replacement = '33333333-3333-4333-8333-333333333333'
  await writeUsers(replacement)
  expect((await get(alice)).status).toBe(401)
  expect(await (await get({ ...alice, sessionPrincipalId: replacement })).json()).toEqual({ items: [] })
})

it('serializes conflicting administrator changes and hides storage errors from tenants', async () => {
  const { config, post, get } = await start()
  const id = randomUUID()
  expect((await post(alice, { id, category: 'bug', note: '问题' })).status).toBe(200)
  const admin = <T>(run: () => Promise<T>) => withConsoleAdmin('operator', run)
  const report = await admin(() => listFeedback(config, 'operator', { kind: 'product' }))
  const key = report.items[0]!.key
  const update = (status: 'confirmed' | 'ignored') => admin(() => putFeedbackTriage(config, 'operator',
    parseTriageRequest({ key, status, tags: [], remark: '仅管理员可见', expected: null })))
  const results = await Promise.allSettled([update('confirmed'), update('ignored')])
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  const rejected = results.find(result => result.status === 'rejected')
  expect(rejected?.status === 'rejected' && rejected.reason instanceof FeedbackConflictError).toBe(true)
  await writeFile(config.feedbackTriageFile, '{"remark":"private text"')
  const failed = await get(alice)
  expect(failed.status).toBe(500)
  expect(await failed.json()).toEqual({ error: '反馈暂时无法读取，请稍后重试' })
})

it('pages newest first and validates image formats and size', async () => {
  const { post, get } = await start()
  for (let i = 0; i < 3; i++) expect((await post(alice, { id: randomUUID(), category: 'suggestion', note: '建议 ' + String(i) })).status).toBe(200)
  const first = await (await get(alice, '?limit=2')).json() as { items: { id: string }[]; nextCursor: string }
  expect(first.items).toHaveLength(2)
  const second = await (await get(alice, '?limit=2&cursor=' + first.nextCursor)).json() as { items: { id: string }[] }
  expect(second.items).toHaveLength(1)
  expect(first.items.map(item => item.id)).not.toContain(second.items[0]!.id)
  expect(await (await get(alice, '?filter=resolved')).json()).toEqual({ items: [] })
  expect((await get(alice, '?filter=unknown')).status).toBe(400)
  expect((await get(alice, '?limit=201')).status).toBe(400)
  expect((await get(alice, '?cursor=bad')).status).toBe(400)
  const base = { id: randomUUID(), category: 'bug', note: 'x' }
  expect(() => parseProductSubmission({ ...base, screenshot: 'data:image/svg+xml;base64,PHN2Zz4=' })).toThrow()
  expect(() => parseProductSubmission({ ...base, screenshot: 'data:image/jpeg;base64,AAAA' })).toThrow()
  expect(() => parseProductSubmission({ ...base, note: ' '.repeat(10) })).toThrow()
  const oversized = Buffer.alloc(MAX_PRODUCT_IMAGE_BYTES + 1)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(oversized)
  expect(() => parseProductSubmission({ ...base, screenshot: 'data:image/png;base64,' + oversized.toString('base64') })).toThrow()
  expect(parseProductSubmission({ ...base, screenshot: png }).image?.type).toBe('image/png')
})
