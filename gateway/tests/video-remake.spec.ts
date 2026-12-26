import { createHmac } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadGatewayConfig, type GatewayConfig, type VideoRemakeConfig } from '../src/config.ts'
import { Gateway } from '../src/server.ts'
import { GATEWAY_COOKIE, mintSession } from '../src/session-cookie.ts'
import { issueShareToken, revokeShareToken } from '../src/share-token.ts'
import { Supervisor, type TenantBackend } from '../src/supervisor.ts'
import { hashPassword } from '../src/users.ts'
import { VideoRemake, VIDEO_REMAKE_EVENT_PATH } from '../src/video-remake.ts'
import { realpath, VIDEO_REMAKE_OPERATOR_EVENT_PATH } from '../src/video-remake-jalen.ts'

const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const newOwnerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const operatorId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const otherId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
const jobId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
const prefix = '/api/video-remake'
const notifyToken = 'notify-' + 'a'.repeat(32)
const deliveryToken = 'delivery-' + 'b'.repeat(32)
const source = { role: 'source', name: '原视频.mp4', size: 3, mediaType: 'video/mp4' }
const product = { role: 'product', name: '产品图.png', size: 4, mediaType: 'image/png' }
const request = { jobId, sessionId: 'session-existing', mode: 'product', notes: '保留字幕', files: [source, product] }
const roots: string[] = []
const servers: Server[] = []
const stores: VideoRemake[] = []
const supervisors: Supervisor[] = []

function listen(listener: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> {
  const server = createServer(listener)
  servers.push(server)
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
}

afterEach(async () => {
  vi.useRealTimers()
  revokeShareToken('submitter')
  revokeShareToken('operator')
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
  for (const store of stores.splice(0)) store.close()
  for (const supervisor of supervisors.splice(0)) supervisor.shutdown()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function bearer(token: string): Record<string, string> { return { authorization: 'Bearer ' + token } }
function users(principal: string): string {
  return 'users:\n  - name: submitter\n    sessionPrincipalId: ' + principal
    + '\n  - name: operator\n    sessionPrincipalId: ' + operatorId
    + '\n  - name: other\n    sessionPrincipalId: ' + otherId + '\n'
}

async function deployment(jalen = false) {
  const root = mkdtempSync(join(tmpdir(), 'gateway-video-remake-'))
  roots.push(root)
  const usersFile = join(root, 'users.yaml')
  writeFileSync(usersFile, users(ownerId))
  const settings: VideoRemakeConfig = {
    submitters: ['submitter', 'other'], submitterRoles: [], operators: jalen ? ['operator', 'other'] : ['operator'],
    stateDir: join(root, 'state'), deliveryDir: join(root, 'shared'),
    notificationTokenFile: join(root, 'notify-key'), deliveryTokenFile: join(root, 'delivery-key'),
    deliveryOperator: 'operator', maxSourceBytes: 1024, maxImageBytes: 64, maxJobBytes: 2048,
    ...(jalen ? { jalen: { operator: 'operator', operatorPrincipal: operatorId, workspaceId: 'workspace-approved',
      workDir: join(root, 'shared', 'work'), workClientDir: 'Q:\\成片\\工作单', deliveryClientDir: 'Q:\\成片' } } : {}),
  }
  mkdirSync(settings.jalen?.workDir ?? settings.deliveryDir, { recursive: true })
  writeFileSync(settings.notificationTokenFile, notifyToken)
  writeFileSync(settings.deliveryTokenFile!, deliveryToken)
  const received: Array<{ url: string | undefined; authorization: string | undefined; body: unknown }> = []
  let ack: object = { ok: true }
  let operatorAck = true
  const backendPort = await listen((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      received.push({ url: req.url, authorization: req.headers.authorization, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(req.url !== VIDEO_REMAKE_OPERATOR_EVENT_PATH ? ack
        : operatorAck ? { ok: true, sessionId: 'video-remake-' + body.date } : { ok: false }))
    })
  })
  const backend: TenantBackend = {
    user: 'submitter', port: backendPort, home: root, cookies: new Map(), activeSockets: 0, lastActivity: 0, ready: true,
  }
  const operatorBackend: TenantBackend = { ...backend, user: 'operator', cookies: new Map() }
  const supervisor = new class extends Supervisor {
    override async ensureReady(user: string): Promise<TenantBackend> {
      if (jalen && user === 'operator') return operatorBackend
      if (user === 'other') return { ...backend, user: 'other', cookies: new Map() }
      expect(user).toBe('submitter')
      return backend
    }
  }({ usersFile, tenantRoot: join(root, 'tenants') } as GatewayConfig)
  supervisors.push(supervisor)
  const token = issueShareToken('submitter', ownerId)
  const operatorToken = issueShareToken('operator', operatorId)
  issueShareToken('other', otherId)
  let store = new VideoRemake(settings, usersFile, supervisor, 'member')
  stores.push(store)
  const port = await listen((req, res) => {
    const actor = req.headers['x-test-identity']
    void store.handle(req, res, new URL(req.url!, 'http://127.0.0.1'), typeof actor === 'string' ? actor : undefined)
  })
  const origin = 'http://127.0.0.1:' + port
  const call = (path: string, method: string, actor?: string, body?: object, headers?: Record<string, string>) =>
    fetch(origin + path, { method, headers: { origin,
      ...(actor === undefined ? {} : { 'x-test-identity': actor }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const uploadAt = (path: string, body: Buffer, actor = 'submitter') => fetch(origin + path, {
    method: 'PUT', headers: { origin, 'x-test-identity': actor, 'content-type': 'application/octet-stream' }, body,
  })
  const upload = (index: number, body: Buffer, actor = 'submitter', id = jobId) =>
    uploadAt(prefix + '/jobs/' + id + '/files/' + index, body, actor)
  return { call, upload, uploadAt, settings, received, usersFile, token, operatorToken,
    setReply: (reply: object) => { ack = reply },
    setOperatorReply: (reply: boolean) => { operatorAck = reply },
    operatorSession: (actor: string, date: string) => store.operatorDailySession(actor, date),
    restart: () => { store.close(); store = new VideoRemake(settings, usersFile, supervisor, 'member'); stores.push(store) },
  }
}

it('keeps batch slots stable and limits history, counts and comparison access to the original submitter', async () => {
  const { call, upload, received, usersFile } = await deployment()
  const batch = { ...request, batchId: '11111111-1111-4111-8111-111111111111', batchIndex: 1, batchSize: 2, itemNotes: '第 5 秒' }
  const create = (body: object) => call(prefix + '/jobs', 'POST', 'submitter', body)
  const history = (actor: string) => call(prefix + '/history?offset=0&limit=1&stage=pending', 'GET', actor)
  expect((await create(batch)).ok).toBe(true)
  expect(await (await history('submitter')).json()).toEqual({ items: [], total: 0 })
  expect((await create({ ...batch, itemNotes: 'changed' })).status).toBe(409)
  expect((await create({ ...batch, jobId: '22222222-2222-4222-8222-222222222222' })).status).toBe(409)
  expect((await upload(0, Buffer.from('123'))).ok).toBe(true)
  expect((await upload(1, Buffer.from('4567'))).ok).toBe(true)
  const path = prefix + '/jobs/' + jobId
  expect((await call(path + '/submit', 'POST', 'submitter')).ok).toBe(true)
  expect(await (await create(batch)).json()).toMatchObject({ stage: 'pending' })
  expect(received).toHaveLength(1)
  expect(await (await history('submitter')).json()).toMatchObject({ total: 1, items: [{ id: jobId, batchIndex: 1, itemNotes: batch.itemNotes }] })
  expect(await (await history('other')).json()).toEqual({ items: [], total: 0 })
  expect((await call(path + '/comparison/status', 'GET', 'other')).status).toBe(404)
  expect((await call(path + '/files/0?inline=1&revision=1', 'GET', 'other')).status).toBe(404)
  writeFileSync(usersFile, users(newOwnerId))
  expect(await (await history('submitter')).json()).toEqual({ items: [], total: 0 })
})

async function pendingOrder() {
  const env = await deployment(true)
  const { call, upload, received } = env
  const path = prefix + '/jobs/' + jobId
  expect((await call(prefix + '/jobs', 'POST', 'submitter', { ...request, revision: 1 })).ok).toBe(true)
  expect((await upload(0, Buffer.from('123'))).ok).toBe(true)
  expect((await upload(1, Buffer.from('4567'))).ok).toBe(true)
  expect((await call(path + '/submit', 'POST', 'submitter')).ok).toBe(true)
  const ready = async (id: string, revision: number) => {
    await vi.waitFor(async () => {
      expect(received).toContainEqual(expect.objectContaining({ body: expect.objectContaining({
        workspaceId: 'workspace-approved', record: expect.objectContaining({ jobId: id, stage: 'ready', revision }),
      }) }))
      expect((await call(prefix + '/jobs/' + id + '/directory-open', 'POST', 'operator', { kind: 'materials', revision })).ok).toBe(true)
    })
  }
  await ready(jobId, 1)
  return { ...env, ready, path }
}

describe('manual video remake', () => {
  it('removes a cancelled order from notifications and retries the same cancellation after restart', async () => {
    const { call, path, received, setReply, restart } = await pendingOrder()
    const cancel = () => call(path + '/cancel', 'POST', 'submitter', { revision: 1 })
    expect((await call(path + '/cancel', 'POST', 'submitter', { revision: 2 })).status).toBe(409)
    expect((await call(path + '/cancel', 'POST', 'submitter', { revision: 1 }, { origin: 'https://other.invalid' })).status).toBe(403)
    setReply({ ok: false })
    expect(await (await cancel()).json()).toMatchObject({ id: jobId, stage: 'cancelled' })
    const cancelled = { jobId, mode: 'product', revision: 1, stage: 'cancelled' }
    const callbacks = () => received.filter(item => item.url === VIDEO_REMAKE_EVENT_PATH)
      .map(item => item.body).filter(body => (body as { stage: string }).stage === 'cancelled')
    await vi.waitFor(() => expect(callbacks()).toEqual([{ ...cancelled, sessionId: request.sessionId }]))
    expect(await (await call(prefix + '/notifications', 'GET', undefined, undefined, bearer(notifyToken))).json()).toEqual({ jobs: [] })
    await vi.waitFor(async () => expect((await cancel()).ok).toBe(true))
    setReply({ ok: true })
    vi.setSystemTime(Date.now() + 60_000)
    restart()
    await vi.waitFor(() => expect(callbacks().length).toBeGreaterThanOrEqual(2))
    expect(callbacks().at(-1)).toEqual(callbacks()[0])
    expect(received).toContainEqual(expect.objectContaining({ url: VIDEO_REMAKE_OPERATOR_EVENT_PATH,
      body: expect.objectContaining({ record: cancelled }) }))
    expect((await call(path + '/deliver', 'POST', 'operator', {})).ok).toBe(false)
  })

  it('confirms one outcome when the submitter cancels while the operator starts', async () => {
    const { call, path, received } = await pendingOrder()
    const cancel = () => call(path + '/cancel', 'POST', 'submitter', { revision: 1 })
    const start = () => call(path + '/claim', 'POST', 'operator', { revision: 1 })
    expect((await call(path + '/cancel', 'POST', 'other', { revision: 1 })).ok).toBe(false)
    const [cancelled, started] = await Promise.all([cancel(), start()])
    const result = await (await call(path + '/edit', 'GET', 'submitter')).json()
    expect(['claimed', 'cancelled']).toContain(result.stage)
    const won = result.stage === 'cancelled'
    expect(cancelled.ok).toBe(won)
    if (started.ok) expect(await started.json()).toMatchObject({ stage: result.stage })
    if (won) expect(await (await cancel()).json()).toMatchObject({ stage: 'cancelled' })
    else expect((await cancel()).status).toBe(409)
    await vi.waitFor(() => {
      expect(received).toContainEqual(expect.objectContaining({
        url: VIDEO_REMAKE_EVENT_PATH, body: expect.objectContaining({ jobId, stage: won ? 'cancelled' : 'started' }),
      }))
      expect(received).toContainEqual(expect.objectContaining({
        url: VIDEO_REMAKE_OPERATOR_EVENT_PATH, body: expect.objectContaining({
          record: expect.objectContaining(won ? { jobId, stage: 'cancelled' } : { jobId, stage: 'ready', started: true }),
        }),
      }))
    })
    expect(received.filter(event => event.url === VIDEO_REMAKE_EVENT_PATH).map(event => event.body))
      .not.toContainEqual(expect.objectContaining({ stage: won ? 'started' : 'cancelled' }))
  })

  it('rebuilds the work package from the original uploads and the latest successful delivery', async () => {
    const { call, path, ready, settings, received, setReply, setOperatorReply } = await pendingOrder()
    const work = (id: string, revision: number) => join(settings.jalen!.workDir, 'submitter', id + '-r' + revision)
    const delivery = join(settings.deliveryDir, 'submitter')
    mkdirSync(delivery, { recursive: true })
    const deliver = async (id: string, revision: number, filename: string, seq: number) => {
      writeFileSync(join(delivery, filename), filename)
      writeFileSync(join(work(id, revision), id + '-delivery.json'), JSON.stringify({ version: 1, jobId: id, filename }))
      setReply({ ok: true, seq })
      await vi.waitFor(async () => expect((await call(prefix + '/jobs/' + id + '/deliver', 'POST', 'operator', {})).ok).toBe(true))
      await vi.waitFor(() => expect(existsSync(join(work(id, revision), id + '-source-1.mp4'))).toBe(false))
    }
    const claim = async (id: string, revision: number) => {
      await vi.waitFor(async () => expect(await (await call(prefix + '/jobs/' + id + '/claim', 'POST', 'operator', { revision })).json())
        .toMatchObject({ stage: 'claimed' }))
    }
    await claim(jobId, 1)
    await deliver(jobId, 1, 'v1.mp4', 8)
    expect(await (await call(prefix + '/deliveries', 'GET', 'other')).json()).toEqual({ jobs: [] })
    expect(await (await call(prefix + '/deliveries', 'GET', 'submitter')).json())
      .toEqual({ jobs: [{ jobId, sessionId: request.sessionId, seq: 8 }] })
    const first = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
    const declined = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
    const second = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4'
    const third = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc5'
    const repair = (id: string, base = jobId, version = 1, actor = 'submitter') =>
      call(prefix + '/jobs/' + base + '/repair', 'POST', actor, { jobId: id, deliveryVersion: version, feedback: '字幕提前半秒' })
    expect((await repair(first, jobId, 1, 'other')).ok).toBe(false)
    expect((await call(path + '/repair', 'POST', 'submitter', { jobId: first, deliveryVersion: 1, feedback: '  ' })).status).toBe(400)
    renameSync(join(delivery, 'v1.mp4'), join(delivery, 'missing.mp4'))
    try {
      expect((await repair(first)).ok).toBe(false)
    } finally {
      renameSync(join(delivery, 'missing.mp4'), join(delivery, 'v1.mp4'))
    }
    expect((await repair(first, jobId, 2)).status).toBe(409)
    setOperatorReply(false)
    expect((await repair(first)).status).toBe(503)
    setOperatorReply(true)
    expect(await (await repair(first)).json()).toMatchObject({ id: first, stage: 'pending' })
    await ready(first, 1)
    expect((await repair(first)).ok).toBe(true)
    expect((await repair(second)).status).toBe(409)
    expect((await call(prefix + '/jobs/' + first, 'GET', 'other')).status).toBe(404)
    const withdraw = () => call(prefix + '/jobs/' + first + '/cancel', 'POST', 'submitter', { revision: 1 })
    expect((await withdraw()).ok).toBe(true)
    await vi.waitFor(async () => expect((await withdraw()).ok).toBe(true))
    expect(await (await call(path + '/preview', 'GET', 'submitter')).text()).toBe('v1.mp4')
    expect((await repair(declined)).ok).toBe(true)
    await ready(declined, 1)
    expect((await call(prefix + '/jobs/' + declined + '/reject', 'POST', 'operator', { revision: 1 })).ok).toBe(true)
    expect((await repair(second)).ok).toBe(true)
    await ready(second, 1)
    const round = prefix + '/jobs/' + second
    expect(await (await call(round + '/edit', 'GET', 'submitter')).json()).toMatchObject({ editable: false })
    expect((await call(round + '/edit', 'POST', 'submitter', {
      editId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc6', revision: 1, mode: 'product', notes: '',
      files: [{ ...source, previousIndex: 0 }, { ...product, previousIndex: 1 }],
    })).status).toBe(409)
    const feedback = '字幕提前半秒，片尾降低音量'
    const amend = () => call(round + '/feedback', 'POST', 'submitter', { revision: 1, feedback })
    expect(await (await amend()).json()).toMatchObject({ revision: 2 })
    await ready(second, 2)
    expect(await (await amend()).json()).toMatchObject({ revision: 2 })
    expect((await call(round + '/feedback', 'POST', 'submitter', { revision: 1, feedback: '过期修改' })).status).toBe(409)
    expect((await call(round + '/claim', 'POST', 'operator', { revision: 1 })).status).toBe(409)
    expect(readFileSync(join(work(second, 2), second + '-source-1.mp4'), 'utf8')).toBe('123')
    expect(readFileSync(join(work(second, 2), second + '-source-2.mp4'), 'utf8')).toBe('v1.mp4')
    expect(JSON.parse(readFileSync(join(work(second, 2), second + '-request.json'), 'utf8'))).toMatchObject({
      repair: { rootJobId: jobId, baseJobId: jobId, baseVersion: 1, feedback },
      previousDelivery: { index: 2, fileName: 'v1.mp4', path: second + '-source-2.mp4' },
    })
    expect(received).toContainEqual(expect.objectContaining({ body: expect.objectContaining({
      sessionId: request.sessionId, jobId: second, stage: 'updated', revision: 2,
      repair: { rootJobId: jobId, baseJobId: jobId, baseVersion: 1, feedback },
    }) }))
    await claim(second, 2)
    expect((await call(round + '/feedback', 'POST', 'submitter', { revision: 2, feedback: '片尾静音' })).status).toBe(409)
    expect((await call(round + '/cancel', 'POST', 'submitter', { revision: 2 })).status).toBe(409)
    expect((await call(round + '/deliver', 'POST', 'operator', {})).status).toBe(409)
    writeFileSync(join(work(second, 2), second + '-delivery.json'), JSON.stringify({ version: 1, jobId: second, filename: 'v1.mp4' }))
    await vi.waitFor(async () => expect(await (await call(round + '/deliver', 'POST', 'operator', {})).json())
      .toMatchObject({ error: expect.stringContaining('另存') }))
    expect(await (await call(path + '/preview', 'GET', 'submitter')).text()).toBe('v1.mp4')
    await deliver(second, 2, 'v2.mp4', 19)
    expect(await (await call(prefix + '/deliveries', 'GET', 'submitter')).json())
      .toEqual({ jobs: [{ jobId: second, sessionId: request.sessionId, seq: 19 }] })
    expect((await call(round + '/seen', 'POST', 'other')).ok).toBe(false)
    expect((await call(round + '/seen', 'POST', 'submitter')).ok).toBe(true)
    expect(await (await call(prefix + '/deliveries', 'GET', 'submitter')).json()).toEqual({ jobs: [] })
    expect((await repair(third)).status).toBe(409)
    expect((await repair(third, second, 2)).ok).toBe(true)
    await ready(third, 1)
    expect(readFileSync(join(work(third, 1), third + '-source-2.mp4'), 'utf8')).toBe('v2.mp4')
    expect(existsSync(join(work(third, 1), third + '-source-3.mp4'))).toBe(false)
  })

  it('accepts a person-only request and rejects missing or extra image roles', async () => {
    const { call, upload, received } = await deployment(true)
    const person = { role: 'person', name: '人物.png', size: 4, mediaType: 'image/png' }
    const personRequest = { ...request, mode: 'person', files: [source, person] }
    expect((await call(prefix + '/jobs', 'POST', 'submitter', { ...personRequest, files: [source, product] })).ok).toBe(false)
    expect((await call(prefix + '/jobs', 'POST', 'submitter', { ...personRequest, files: [source, product, person] })).ok).toBe(false)
    expect((await call(prefix + '/jobs', 'POST', 'submitter', personRequest)).ok).toBe(true)
    expect((await upload(0, Buffer.from('123'))).ok).toBe(true)
    expect((await upload(1, Buffer.from('4567'))).ok).toBe(true)
    expect((await call(prefix + '/jobs/' + jobId + '/submit', 'POST', 'submitter')).ok).toBe(true)
    expect(received.some(item => (item.body as { mode?: string }).mode === 'person')).toBe(true)
    await vi.waitFor(() => expect(received.some(item => (item.body as { record?: { mode?: string } }).record?.mode === 'person')).toBe(true))
  })
  it('commits mixed material edits once and starts production from the exact current revision', async () => {
    const { call, upload, uploadAt, settings, received } = await deployment(true)
    const jobPath = prefix + '/jobs/' + jobId
    const editPath = jobPath + '/edit'
    const editId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
    const blockedId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
    const person = { role: 'person', name: '人物.png', size: 4, mediaType: 'image/png' }
    const newSource = { ...source, name: '新版视频.mp4' }
    const draft = { editId, revision: 1, mode: 'both', notes: '换人并换产品',
      files: [newSource, { ...product, previousIndex: 1 }, person] }

    expect((await call(prefix + '/jobs', 'POST', 'submitter', { ...request, revision: 1 })).status).toBe(200)
    expect((await upload(0, Buffer.from('123'))).status).toBe(200)
    expect((await upload(1, Buffer.from('4567'))).status).toBe(200)
    expect((await call(jobPath + '/submit', 'POST', 'submitter')).status).toBe(200)
    await vi.waitFor(async () => expect((await call(jobPath, 'GET', 'operator')).status).toBe(200))
    expect((await call(editPath, 'GET', 'operator')).status).toBe(404)
    expect((await call(editPath, 'POST', 'other', draft)).status).toBe(404)
    expect((await call(jobPath + '/claim', 'POST', 'operator')).status).toBe(409)
    expect(await (await call(editPath, 'POST', 'submitter', draft)).json()).toEqual({ editId, committed: false })
    expect((await uploadAt(editPath + '/' + editId + '/files/0', Buffer.from('789'))).status).toBe(200)
    expect((await uploadAt(editPath + '/' + editId + '/files/2', Buffer.from('9876'))).status).toBe(200)
    expect(await (await call(jobPath + '/files/0?revision=1', 'GET', 'submitter')).text()).toBe('123')

    let view: unknown
    await vi.waitFor(async () => {
      const committed = await call(editPath + '/' + editId + '/commit', 'POST', 'submitter')
      expect(committed.status).toBe(200)
      view = await committed.json()
    })
    expect(view).toEqual({ jobId, revision: 2, stage: 'pending', editable: true, mode: 'both', notes: draft.notes,
      files: [newSource, product, person] })
    expect(await (await call(editPath, 'POST', 'submitter', draft)).json()).toEqual({ editId, committed: true, view })
    expect((await call(jobPath + '/files/0?revision=1', 'GET', 'submitter')).status).toBe(404)
    expect(await (await call(jobPath + '/files/0?revision=2', 'GET', 'submitter')).text()).toBe('789')
    expect(await (await call(jobPath + '/files/1?revision=2', 'GET', 'operator')).text()).toBe('4567')
    expect((await call(jobPath + '/files/0?revision=2', 'GET', 'other')).status).toBe(404)
    expect((await call(jobPath + '/claim', 'POST', 'operator', { revision: 1 })).status).toBe(409)

    const nextDraft = { editId: blockedId, revision: 2, mode: 'person', notes: '',
      files: [{ ...newSource, previousIndex: 0 }, { ...person, previousIndex: 2 }] }
    expect((await call(editPath, 'POST', 'submitter', nextDraft)).status).toBe(200)
    const work = join(settings.jalen!.workDir, 'submitter', jobId + '-r2')
    const manifest = join(work, jobId + '-request.json')
    await vi.waitFor(async () => {
      expect((await call(jobPath + '/directory-open', 'POST', 'operator', { kind: 'materials', revision: 2 })).status).toBe(200)
    })
    expect((await call(jobPath + '/reject', 'POST', 'operator', { revision: 1 })).status).toBe(409)
    renameSync(manifest, manifest + '.unavailable')
    try {
      expect((await call(jobPath + '/claim', 'POST', 'operator', { revision: 2 })).status).toBe(409)
      expect(await (await call(editPath, 'GET', 'submitter')).json()).toMatchObject({ stage: 'pending', editable: true })
    } finally {
      renameSync(manifest + '.unavailable', manifest)
    }
    await vi.waitFor(async () => {
      const started = await call(jobPath + '/claim', 'POST', 'operator', { revision: 2 })
      expect(started.status).toBe(200)
      expect(await started.json()).toEqual({ id: jobId, stage: 'claimed', revision: 2 })
    })
    expect((await call(editPath + '/' + blockedId + '/commit', 'POST', 'submitter')).status).toBe(409)
    expect(await (await call(editPath, 'GET', 'submitter')).json()).toMatchObject({ revision: 2, stage: 'claimed', editable: false })
    const pathAction = jobPath + '/directory-open'
    expect((await call(pathAction, 'POST', 'submitter', { kind: 'materials', revision: 2 })).status).toBe(404)
    expect((await call(pathAction, 'POST', 'operator', { kind: 'materials', revision: 1 })).status).toBe(409)
    const opened = await call(pathAction, 'POST', 'operator', { kind: 'materials', revision: 2 })
    expect(opened.status).toBe(200)
    const { ticket } = await opened.json() as { ticket: string }
    const statusPath = pathAction + '?ticket=' + ticket
    const redeemPath = prefix + '/directory-open/' + ticket
    expect((await call(statusPath, 'GET', 'other')).status).toBe(404)
    expect(await (await call(statusPath, 'GET', 'operator')).json()).toEqual({ status: 'pending' })
    expect(await (await call(redeemPath, 'POST')).json()).toEqual({
      directory: 'Q:\\成片\\工作单\\submitter\\' + jobId + '-r2', createDirectory: false,
    })
    expect((await call(redeemPath, 'POST')).status).toBe(404)
    expect((await call(redeemPath, 'PUT', undefined, { opened: true })).status).toBe(200)
    expect(await (await call(statusPath, 'GET', 'operator')).json()).toEqual({ status: 'opened' })
    expect(JSON.parse(readFileSync(join(work, jobId + '-request.json'), 'utf8'))).toMatchObject({
      jobId, mode: 'both', notes: draft.notes,
    })
    expect(readFileSync(join(work, jobId + '-source-1.mp4'), 'utf8')).toBe('789')
    await vi.waitFor(() => expect(received.filter(item => item.url === VIDEO_REMAKE_EVENT_PATH).map(item => item.body))
      .toEqual([
        expect.objectContaining({ jobId, stage: 'submitted', revision: 1, mode: 'product' }),
        expect.objectContaining({ jobId, stage: 'updated', revision: 2, mode: 'both' }),
        expect.objectContaining({ jobId, stage: 'started', revision: 2, mode: 'both' }),
      ]))
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      url: VIDEO_REMAKE_OPERATOR_EVENT_PATH,
      body: expect.objectContaining({ record: expect.objectContaining({ jobId, mode: 'both', revision: 2, stage: 'ready', started: true }) }),
    })))
  })

  it('tracks the current submitter role without changing legacy login identities', async () => {
    const { call, upload, settings, usersFile, received } = await deployment()
    settings.submitters = []
    settings.submitterRoles = ['video']
    const legacy = users(ownerId).replace(`    sessionPrincipalId: ${ownerId}\n`, '')
    const asVideo = legacy.replace('  - name: submitter\n', '  - name: submitter\n    role: video\n')
    expect(await (await call(prefix + '/access', 'GET', 'submitter')).json()).toEqual({ submit: false, operator: false })
    writeFileSync(usersFile, asVideo)
    issueShareToken('submitter', undefined)
    expect(await (await call(prefix + '/access', 'GET', 'submitter')).json()).toEqual({ submit: true, operator: false })
    expect((await call(prefix + '/jobs', 'POST', 'submitter', request)).ok).toBe(true)
    expect((await upload(0, Buffer.from('123'))).ok).toBe(true)
    expect((await upload(1, Buffer.from('4567'))).ok).toBe(true)
    expect((await call(prefix + '/jobs/' + jobId + '/submit', 'POST', 'submitter')).ok).toBe(true)
    expect(received[0]?.body).toMatchObject({ jobId, stage: 'submitted' })
    writeFileSync(usersFile, legacy)
    expect(await (await call(prefix + '/access', 'GET', 'submitter')).json()).toEqual({ submit: false, operator: false })
    expect((await call(prefix + '/jobs', 'POST', 'submitter', request)).status).toBe(404)
    expect((await call(prefix + '/jobs/' + jobId + '/claim', 'POST', 'operator')).ok).toBe(true)
    writeFileSync(usersFile, legacy.replace(`    sessionPrincipalId: ${operatorId}\n`, ''))
    expect(await (await call(prefix + '/access', 'GET', 'operator')).json()).toEqual({ submit: false, operator: false })
    writeFileSync(usersFile, users(newOwnerId).replace('  - name: submitter\n', '  - name: submitter\n    role: video\n'))
    expect((await call(prefix + '/jobs/' + jobId + '/files/0', 'GET', 'operator')).status).toBe(409)
  })

  it('accepts role-only intake configuration and rejects malformed roles', () => {
    const root = mkdtempSync(join(tmpdir(), 'gateway-video-role-config-'))
    roots.push(root)
    const file = join(root, 'gateway.yaml')
    const base = 'videoRemake:\n  operators: [operator]\n  stateDir: private\n  deliveryDir: shared\n  notificationTokenFile: notify.token\n'
    writeFileSync(file, base + '  submitterRoles: [video]\n')
    expect(loadGatewayConfig(file).videoRemake?.submitterRoles).toEqual(['video'])
    writeFileSync(file, base + '  submitterRoles: ["bad role"]\n')
    expect(() => loadGatewayConfig(file)).toThrow('requires submitter accounts or roles')
    writeFileSync(file, base)
    expect(() => loadGatewayConfig(file)).toThrow('requires submitter accounts or roles')
  })

  it('resolves linked work directories before checking storage isolation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gateway-video-path-'))
    roots.push(root)
    const target = join(root, 'target')
    const link = join(root, 'link')
    mkdirSync(target)
    symlinkSync(target, link, 'junction')
    expect(await realpath(link)).toBe(realpathSync(target))
    await expect(realpath(join(root, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps a legacy login valid when its role gains and loses submission access', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gateway-video-role-cookie-'))
    roots.push(root)
    const file = join(root, 'gateway.yaml')
    writeFileSync(file, 'videoRemake:\n  submitterRoles: [video]\n  operators: [operator]\n'
      + '  stateDir: private\n  deliveryDir: shared\n  notificationTokenFile: notify.token\n')
    const config = loadGatewayConfig(file)
    config.listenPort = 0
    config.listenHost = '127.0.0.1'
    config.tenantRoot = join(root, 'tenants')
    config.usersFile = join(root, 'users.yaml')
    delete config.internalAdmin
    const secret = Buffer.alloc(32, 7)
    const cookie = GATEWAY_COOKIE + '=' + mintSession(secret, 'legacy', config.sessionMaxAgeMs).value
    const save = (role: string) => writeFileSync(config.usersFile, `users:\n  - name: legacy\n    role: ${role}\n`)
    save('member')
    const gateway = new Gateway(config, secret)
    try {
      await gateway.listen()
      const endpoint = 'http://127.0.0.1:' + (gateway['server'].address() as AddressInfo).port + prefix + '/access'
      const read = async () => (await fetch(endpoint, { headers: { cookie } })).json()
      expect(await read()).toEqual({ submit: false, operator: false })
      save('video')
      expect(await read()).toEqual({ submit: true, operator: false })
      save('member')
      expect(await read()).toEqual({ submit: false, operator: false })
    } finally {
      gateway.close()
      await gateway.awaitShutdown()
    }
  })

  it('checks the actual Gateway sign-in each time and never proxies the private callback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gateway-video-remake-public-'))
    roots.push(root)
    const configFile = join(root, 'gateway.yaml')
    writeFileSync(configFile, 'videoRemake:\n  submitters: [submitter]\n  operators: [operator]\n'
      + '  stateDir: private\n  deliveryDir: shared\n  notificationTokenFile: notify.token\n')
    const config = loadGatewayConfig(configFile)
    config.listenPort = 0
    config.listenHost = '127.0.0.1'
    config.tenantRoot = join(root, 'tenants')
    config.usersFile = join(root, 'users.yaml')
    delete config.internalAdmin
    const password = 'local-operator-test'
    writeFileSync(config.usersFile, users(ownerId).replace('name: operator\n',
      `name: operator\n    password: ${await hashPassword(password)}\n`))
    const secret = Buffer.alloc(32, 7)
    const gateway = new Gateway(config, secret)
    try {
      await gateway.listen()
      const endpoint = 'http://127.0.0.1:' + (gateway['server'].address() as AddressInfo).port
      const signed = (user: string, principal: string): { cookie: string } =>
        ({ cookie: GATEWAY_COOKIE + '=' + mintSession(secret, user, config.sessionMaxAgeMs, principal).value })
      expect(await (await fetch(endpoint + prefix + '/access')).json()).toEqual({ submit: false, operator: false })
      expect(await (await fetch(endpoint + prefix + '/access', { headers: signed('submitter', ownerId) })).json())
        .toEqual({ submit: true, operator: false })
      expect((await fetch(endpoint + '/video-remake/inbox', { headers: signed('submitter', ownerId) })).status).toBe(404)
      const submitterJobs = await fetch(endpoint + prefix + '/jobs', { headers: signed('submitter', ownerId) })
      expect(submitterJobs.status).toBe(404)
      expect(await submitterJobs.json()).toEqual({ error: 'not found' })
      const signedOut = await fetch(endpoint + '/video-remake/inbox', { redirect: 'manual' })
      expect(signedOut.status).toBe(302)
      const login = new URL(signedOut.headers.get('location')!, endpoint)
      expect(login.pathname).toBe('/__gw/login')
      const returnTo = login.searchParams.get('returnTo')
      expect(returnTo).toBeTruthy()
      expect(await (await fetch(login)).text()).toContain(`name="returnTo" value="${returnTo}"`)
      const signIn = (target: string) => fetch(login, { method: 'POST', redirect: 'manual',
        body: new URLSearchParams({ user: 'operator', password, returnTo: target }) })
      expect((await signIn('https://evil.invalid')).headers.get('location')).toBe('/')
      const signedIn = await signIn(returnTo!)
      expect(signedIn.headers.get('location')).toBe('/video-remake/inbox')
      const cookie = signedIn.headers.get('set-cookie')!.split(';', 1)[0]!
      const inbox = await fetch(endpoint + '/video-remake/inbox', { headers: { cookie } })
      expect(inbox.status).toBe(200)
      expect(await inbox.text()).toContain('复刻待办')
      expect(await (await fetch(endpoint + prefix + '/jobs', { headers: { cookie } })).json())
        .toEqual({ jobs: [], deliveryDirectory: config.videoRemake?.deliveryDir })
      expect((await fetch(endpoint + VIDEO_REMAKE_EVENT_PATH, {
        method: 'POST', headers: signed('operator', operatorId),
      })).status).toBe(404)
      const daily = '/video-remake/daily/2026-12-04'
      const dailyResponse = await fetch(endpoint + daily, { redirect: 'manual' })
      const dailySignIn = new URL(dailyResponse.headers.get('location')!, endpoint)
      expect(dailySignIn.pathname).toBe('/__gw/login')
      expect((await signIn(dailySignIn.searchParams.get('returnTo')!)).headers.get('location')).toBe(daily)
      expect((await fetch(endpoint + daily, { redirect: 'manual', headers: signed('submitter', ownerId) })).status).toBe(403)
      expect((await fetch(endpoint + VIDEO_REMAKE_OPERATOR_EVENT_PATH, {
        method: 'POST', headers: signed('operator', operatorId),
      })).status).toBe(404)
    } finally {
      gateway.close()
      await gateway.awaitShutdown()
    }
  })

  it('makes a complete request visible only after the original Session acknowledges it', async () => {
    const { call, upload, received, token, setReply } = await deployment()
    expect(await (await call(prefix + '/access', 'GET', 'submitter')).json()).toEqual({ submit: true, operator: false })
    expect((await call(prefix + '/jobs', 'POST', 'submitter', request, { origin: 'http://other.invalid' })).status).toBe(403)
    expect(await (await call(prefix + '/jobs', 'POST', 'submitter', request)).json()).toEqual({ id: jobId, stage: 'staging' })
    expect((await call(prefix + '/jobs/' + jobId + '/submit', 'POST', 'submitter')).status).toBe(409)
    expect((await upload(0, Buffer.from('123'), 'other')).status).toBe(404)
    expect((await upload(0, Buffer.from('1234'))).status).toBe(413)
    expect((await upload(0, Buffer.from('123'))).ok).toBe(true)
    expect((await upload(1, Buffer.from('4567'))).ok).toBe(true)
    setReply({ ok: false })
    expect((await call(prefix + '/jobs/' + jobId + '/submit', 'POST', 'submitter')).status).toBe(502)
    expect(await (await call(prefix + '/notifications', 'GET', undefined, undefined, bearer(notifyToken))).json()).toEqual({ jobs: [] })
    setReply({ ok: true })
    expect(await (await call(prefix + '/jobs/' + jobId + '/submit', 'POST', 'submitter')).json()).toEqual({ id: jobId, stage: 'pending' })
    expect(received).toHaveLength(2)
    expect(received[1]).toEqual({
      url: VIDEO_REMAKE_EVENT_PATH,
      authorization: 'Bearer ' + createHmac('sha256', token).update('video-remake-event-v1').digest('hex'),
      body: { jobId, sessionId: 'session-existing', mode: 'product', stage: 'submitted' },
    })
    expect(await (await call(prefix + '/notifications', 'GET', undefined, undefined, bearer(notifyToken))).json()).toEqual({
      jobs: [{ id: jobId, mode: 'product', createdAt: expect.any(String) }],
    })
    expect((await call(prefix + '/jobs/' + jobId + '/files/1', 'GET', 'submitter')).status).toBe(404)
    expect(await (await call(prefix + '/jobs/' + jobId + '/files/1', 'GET', 'operator')).text()).toBe('4567')
    const preview = await call(prefix + '/jobs/' + jobId + '/files/0?inline=1', 'GET', 'operator', undefined, { range: 'bytes=1-' })
    expect(preview.status).toBe(206)
    expect(preview.headers.get('content-range')).toBe('bytes 1-2/3')
    expect(await preview.text()).toBe('23')
  })

  it('pins an accepted request to the local day, publishes complete work, and waits for the operator receipt', async () => {
    const beforeMidnight = new Date(2026, 11, 4, 23, 59, 59)
    vi.setSystemTime(beforeMidnight)
    const { call, upload, received, settings, usersFile, operatorToken, setOperatorReply, restart, operatorSession } = await deployment(true)
    setOperatorReply(false)
    expect((await call(prefix + '/jobs', 'POST', 'submitter', request)).ok).toBe(true)
    expect((await upload(0, Buffer.from('123'))).ok).toBe(true)
    expect((await upload(1, Buffer.from('4567'))).ok).toBe(true)
    expect((await call(prefix + '/jobs/' + jobId + '/submit', 'POST', 'submitter')).ok).toBe(true)
    await vi.waitFor(() => expect(received).toHaveLength(2))
    const notify = async () => (await call(prefix + '/notifications', 'GET', undefined, undefined, bearer(notifyToken))).json()
    expect(await notify()).toEqual({ jobs: [] })
    expect((await call(prefix + '/jobs/' + jobId + '/claim', 'POST', 'operator')).status).toBe(404)
    const material = join(settings.jalen!.workDir, 'submitter')
    expect(readdirSync(material).sort()).toEqual([`${jobId}-product-1.png`, `${jobId}-request.json`, `${jobId}-source-1.mp4`])
    const manifest = readFileSync(join(material, `${jobId}-request.json`), 'utf8')
    expect(JSON.parse(manifest)).toEqual({
      version: 1, jobId, mode: 'product', notes: '保留字幕', submittedAt: beforeMidnight.toISOString(),
      files: [
        { role: 'source', path: `${jobId}-source-1.mp4`, originalName: source.name, size: 3, mediaType: 'video/mp4' },
        { role: 'product', path: `${jobId}-product-1.png`, originalName: product.name, size: 4, mediaType: 'image/png' },
      ],
    })
    expect(readFileSync(join(material, `${jobId}-source-1.mp4`), 'utf8')).toBe('123')
    expect(readFileSync(join(material, `${jobId}-product-1.png`), 'utf8')).toBe('4567')
    const date = '2026-12-04'
    const ready = {
      url: VIDEO_REMAKE_OPERATOR_EVENT_PATH,
      authorization: 'Bearer ' + createHmac('sha256', operatorToken).update('video-remake-event-v1').digest('hex'),
      body: { workspaceId: 'workspace-approved', date, record: {
        jobId, mode: 'product', stage: 'ready', workDirectory: 'Q:\\成片\\工作单\\submitter', deliveryDirectory: 'Q:\\成片\\submitter',
        tenantName: 'submitter', requestManifest: 'Q:\\成片\\工作单\\submitter\\' + jobId + '-request.json',
        deliveryManifest: 'Q:\\成片\\工作单\\submitter\\' + jobId + '-delivery.json',
        submittedAt: beforeMidnight.toISOString(), submitter: 'submitter', notes: '保留字幕',
        files: [{ name: source.name, role: 'source' }, { name: product.name, role: 'product' }],
      } },
    }
    expect(received[1]).toEqual(ready)
    vi.setSystemTime(new Date(2026, 11, 5, 0, 10))
    setOperatorReply(true)
    restart()
    await vi.waitFor(async () => expect(await notify()).toEqual({
      jobs: [{ id: jobId, mode: 'product', createdAt: beforeMidnight.toISOString(), openPath: '/video-remake/daily/' + date }],
    }))
    expect(received[2]).toEqual(ready)
    expect(readFileSync(join(material, `${jobId}-request.json`), 'utf8')).toBe(manifest)
    expect(operatorSession('operator', date)).toBe('video-remake-' + date)
    expect(operatorSession('other', date)).toBeUndefined()
    writeFileSync(usersFile, users(ownerId).replace('name: submitter\n', 'name: submitter\n    displayName: 测试租户\n'))
    const operatorDetails = await call(prefix + '/jobs/' + jobId, 'GET', 'operator')
    expect(await operatorDetails.json()).toMatchObject({ submitter: 'submitter', tenantDisplayName: '测试租户', deliveryPrepared: false })
    expect((await call(prefix + '/jobs/' + jobId, 'GET', 'other')).status).toBe(404)
    expect((await call(prefix + '/jobs/' + jobId + '/files/1', 'GET', 'other')).status).toBe(404)
    const previewPath = prefix + '/jobs/' + jobId + '/preview'
    expect((await call(previewPath, 'GET', 'submitter')).status).toBe(404)
    expect((await call(prefix + '/jobs/' + jobId + '/claim', 'POST', 'other')).status).toBe(404)
    expect((await call(prefix + '/jobs/' + jobId + '/claim', 'POST', 'operator')).ok).toBe(true)
    expect((await call(prefix + '/jobs/' + jobId + '/delivery-target', 'GET', undefined, undefined, bearer(notifyToken))).status).toBe(401)
    expect(await (await call(prefix + '/jobs/' + jobId + '/delivery-target', 'GET', undefined, undefined, bearer(deliveryToken))).json())
      .toEqual({ id: jobId, directory: 'Q:\\成片\\submitter' })

    setOperatorReply(false)
    mkdirSync(join(settings.deliveryDir, 'submitter'))
    writeFileSync(join(settings.deliveryDir, 'submitter', '07-终稿.mp4'), 'test-final')
    writeFileSync(join(settings.deliveryDir, 'submitter', 'other.mp4'), 'other-final')
    const deliverPath = prefix + '/jobs/' + jobId + '/deliver'
    const missingRecord = await call(deliverPath, 'POST', 'operator', {})
    expect(missingRecord.status).toBe(409)
    expect(await missingRecord.json()).toEqual({ error: '请先在交付目录中保存本任务的 delivery.json' })
    writeFileSync(join(material, `${jobId}-delivery.json`), JSON.stringify({ version: 1, jobId: 'wrong-job', filename: 'other.mp4' }))
    expect(await (await call(prefix + '/jobs/' + jobId, 'GET', 'operator')).json()).toMatchObject({ deliveryPrepared: false })
    expect((await call(deliverPath, 'POST', 'operator', {})).status).toBe(409)
    writeFileSync(join(material, `${jobId}-delivery.json`), JSON.stringify({ version: 1, jobId, filename: 'missing.mp4' }))
    expect(await (await call(prefix + '/jobs/' + jobId, 'GET', 'operator')).json()).toMatchObject({ deliveryPrepared: false })
    writeFileSync(join(material, `${jobId}-delivery.json`), JSON.stringify({ version: 1, jobId, filename: '07-终稿.mp4' }))
    expect(await (await call(prefix + '/jobs/' + jobId, 'GET', 'operator')).json()).toMatchObject({ deliveryPrepared: true })
    expect((await call(deliverPath, 'POST', 'operator', { filename: 'other.mp4' })).status).toBe(409)
    expect(await (await call(deliverPath, 'POST', 'operator', {})).json())
      .toEqual({ id: jobId, stage: 'delivered', filename: '07-终稿.mp4', directory: 'Q:\\成片\\submitter' })
    expect((await call(previewPath, 'GET')).status).toBe(401)
    expect((await call(previewPath, 'GET', 'other')).status).toBe(404)
    const preview = await call(previewPath, 'GET', 'submitter', undefined, { range: 'bytes=5-' })
    expect(preview.status).toBe(206)
    expect(preview.headers.get('content-range')).toBe('bytes 5-9/10')
    expect(preview.headers.get('content-type')).toBe('video/mp4')
    expect(await preview.text()).toBe('final')
    expect((await call(previewPath, 'GET', 'submitter', undefined, { range: 'bytes=10-' })).status).toBe(416)
    expect(existsSync(join(material, `${jobId}-source-1.mp4`))).toBe(true)
    await vi.waitFor(() => expect(received).toHaveLength(5))
    expect(received[3]?.body).toEqual({ jobId, sessionId: request.sessionId, mode: 'product',
      stage: 'delivered', deliveryVersion: 1, filename: '07-终稿.mp4', directory: 'Q:\\成片\\submitter' })
    expect(received[4]?.body).toEqual({ workspaceId: 'workspace-approved', date, record: {
      jobId, mode: 'product', stage: 'delivered', deliveryVersion: 1, filename: '07-终稿.mp4', directory: 'Q:\\成片\\submitter',
    } })
    vi.setSystemTime(new Date(2026, 11, 5, 0, 20))
    setOperatorReply(true)
    restart()
    await vi.waitFor(() => expect(received).toHaveLength(6))
    await vi.waitFor(() => expect(existsSync(join(material, `${jobId}-source-1.mp4`))).toBe(false))
    expect(existsSync(join(material, `${jobId}-product-1.png`))).toBe(false)
    expect(existsSync(join(material, `${jobId}-request.json`))).toBe(true)
    expect(existsSync(join(material, `${jobId}-delivery.json`))).toBe(true)
    expect(existsSync(join(settings.deliveryDir, 'submitter', '07-终稿.mp4'))).toBe(true)
    expect(received[5]).toEqual(received[4])
    expect(await notify()).toEqual({ jobs: [] })
    expect(await (await call(deliverPath, 'POST', 'operator', {})).json())
      .toEqual({ id: jobId, stage: 'delivered', filename: '07-终稿.mp4', directory: 'Q:\\成片\\submitter' })
  })

  it('sends an operator reply to both sessions and retries the same message', async () => {
    const { call, upload, received, setReply, restart } = await deployment(true)
    const jobPath = prefix + '/jobs/' + jobId
    expect((await call(prefix + '/jobs', 'POST', 'submitter', request)).ok).toBe(true)
    expect((await upload(0, Buffer.from('123'))).ok).toBe(true)
    expect((await upload(1, Buffer.from('4567'))).ok).toBe(true)
    expect((await call(jobPath + '/submit', 'POST', 'submitter')).ok).toBe(true)
    const notify = async () => (await call(prefix + '/notifications', 'GET', undefined, undefined, bearer(notifyToken))).json()
    await vi.waitFor(async () => expect(await notify()).toMatchObject({ jobs: [{ id: jobId }] }))

    expect((await call(jobPath + '/reply', 'POST', 'other', { message: 'hello' })).status).toBe(404)
    expect((await call(jobPath + '/reply', 'POST', 'submitter', { message: 'hello' })).status).toBe(404)
    expect((await call(jobPath + '/reply', 'POST', 'operator', { message: 'hello' }, { origin: 'https://other.example' })).status).toBe(403)
    expect((await call(jobPath + '/reply', 'POST', 'operator', { message: '   ' })).status).toBe(400)
    expect((await call(jobPath + '/reply', 'POST', 'operator', { message: 'x'.repeat(2001) })).status).toBe(400)

    setReply({ ok: false })
    const sent = await call(jobPath + '/reply', 'POST', 'operator', { message: '  先看灯光  ' })
    expect(sent.status).toBe(200)
    const body = await sent.json() as { id: string; replyId: string }
    expect(body).toMatchObject({ id: jobId })
    expect(body.replyId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu)
    const replyRecord = { jobId, mode: 'product', stage: 'reply', replyId: body.replyId, message: '先看灯光', sender: 'operator' }
    const replies = () => received.filter(item => JSON.stringify(item.body).includes(body.replyId))
    await vi.waitFor(() => expect(replies().length).toBeGreaterThanOrEqual(2))
    expect(replies()[0]).toMatchObject({ url: VIDEO_REMAKE_OPERATOR_EVENT_PATH, body: { record: { ...replyRecord, repliedAt: expect.any(String) } } })
    expect(replies()[1]?.body).toMatchObject({ ...replyRecord, sessionId: request.sessionId, repliedAt: expect.any(String) })
    const firstOperator = replies()[0]
    const firstTenant = replies()[1]

    setReply({ ok: true })
    vi.setSystemTime(Date.now() + 60_000)
    restart()
    await vi.waitFor(() => expect(replies()).toHaveLength(4))
    expect(replies()[2]).toEqual(firstOperator)
    expect(replies()[3]).toEqual(firstTenant)

    expect((await call(jobPath + '/reject', 'POST', 'operator')).status).toBe(202)
    await vi.waitFor(async () => {
      expect(await (await call(jobPath + '/reply', 'POST', 'operator', { message: 'too late' })).json()).toEqual({ error: '任务已拒接' })
    })
  })

  it('stops work on a declined job and retries the Session updates after restart', async () => {
    const { call, upload, received, setReply, restart } = await deployment(true)
    const jobPath = prefix + '/jobs/' + jobId
    const notify = async () => (await call(prefix + '/notifications', 'GET', undefined, undefined, bearer(notifyToken))).json()
    expect((await call(prefix + '/jobs', 'POST', 'submitter', request)).ok).toBe(true)
    expect((await upload(0, Buffer.from('123'))).ok).toBe(true)
    expect((await upload(1, Buffer.from('4567'))).ok).toBe(true)
    expect((await call(jobPath + '/submit', 'POST', 'submitter')).ok).toBe(true)
    await vi.waitFor(async () => expect(await notify()).toMatchObject({ jobs: [{ id: jobId }] }))

    expect((await call(jobPath + '/reject', 'POST', 'other')).status).toBe(404)
    expect((await call(jobPath + '/reject', 'POST', 'submitter')).status).toBe(404)
    expect((await call(jobPath + '/reject', 'POST', 'operator', undefined, { origin: 'https://other.example' })).status).toBe(403)
    setReply({ ok: false })
    expect((await call(jobPath + '/reject', 'POST', 'operator')).status).toBe(202)
    expect(await notify()).toEqual({ jobs: [] })
    await vi.waitFor(() => expect(received).toHaveLength(4))
    const rejection = { jobId, mode: 'product', stage: 'rejected' }
    expect(received[2]).toMatchObject({ url: VIDEO_REMAKE_OPERATOR_EVENT_PATH, body: { record: rejection } })
    expect(received[3]?.body).toEqual({ ...rejection, sessionId: request.sessionId })
    await vi.waitFor(async () => {
      expect(await (await call(jobPath + '/claim', 'POST', 'operator')).json()).toEqual({ error: '任务已拒接' })
    })
    expect(await (await call(jobPath + '/deliver', 'POST', 'operator', {})).json()).toEqual({ error: '任务已拒接' })
    setReply({ ok: true })
    vi.setSystemTime(Date.now() + 60_000)
    restart()
    await vi.waitFor(() => expect(received).toHaveLength(6))
    expect(received.slice(4)).toEqual(received.slice(2, 4))
    await vi.waitFor(async () => expect((await call(jobPath + '/reject', 'POST', 'operator')).status).toBe(202))
    expect(await notify()).toEqual({ jobs: [] })
  })

  it('keeps tenants with the same display name in separate work folders', async () => {
    const { call, upload, settings, usersFile, received } = await deployment(true)
    writeFileSync(usersFile, users(ownerId)
      .replace('  - name: submitter\n', '  - name: submitter\n    displayName: 测试\n')
      .replace('  - name: other\n', '  - name: other\n    displayName: 测试\n'))
    const second = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
    const third = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
    for (const [actor, id] of [['submitter', jobId], ['submitter', third], ['other', second]] as const) {
      expect((await call(prefix + '/jobs', 'POST', actor, { ...request, jobId: id })).ok).toBe(true)
      expect((await upload(0, Buffer.from('123'), actor, id)).ok).toBe(true)
      expect((await upload(1, Buffer.from('4567'), actor, id)).ok).toBe(true)
      expect((await call(prefix + '/jobs/' + id + '/submit', 'POST', actor)).ok).toBe(true)
    }
    await vi.waitFor(() => expect(received.filter(event => event.url === VIDEO_REMAKE_OPERATOR_EVENT_PATH)).toHaveLength(3))
    expect(existsSync(join(settings.jalen!.workDir, '测试', `${jobId}-request.json`))).toBe(true)
    expect(existsSync(join(settings.jalen!.workDir, '测试', `${third}-request.json`))).toBe(true)
    expect(existsSync(join(settings.jalen!.workDir, '测试（other）', `${second}-request.json`))).toBe(true)
    const records = received.filter(event => event.url === VIDEO_REMAKE_OPERATOR_EVENT_PATH)
      .map(event => (event.body as { record: { tenantName: string } }).record.tenantName)
    expect(records).toEqual(['submitter', 'submitter', 'other'])
  })

  it('accepts an unavailable work share, alerts the operator, and publishes after recovery', async () => {
    const { call, upload, received, settings, restart } = await deployment(true)
    rmdirSync(settings.jalen!.workDir)
    expect((await call(prefix + '/jobs', 'POST', 'submitter', request)).ok).toBe(true)
    expect((await upload(0, Buffer.from('123'))).ok).toBe(true)
    expect((await upload(1, Buffer.from('4567'))).ok).toBe(true)
    expect((await call(prefix + '/jobs/' + jobId + '/submit', 'POST', 'submitter')).ok).toBe(true)
    await vi.waitFor(() => expect(received.some(event => event.url === VIDEO_REMAKE_OPERATOR_EVENT_PATH
      && (event.body as { record: { stage: string } }).record.stage === 'waiting')).toBe(true))
    await vi.waitFor(async () => expect((await (await call(prefix + '/notifications', 'GET', undefined, undefined, bearer(notifyToken))).json()).jobs)
      .toHaveLength(1))
    mkdirSync(settings.jalen!.workDir)
    vi.setSystemTime(new Date(Date.now() + 60_000))
    restart()
    await vi.waitFor(() => expect(received.some(event => event.url === VIDEO_REMAKE_OPERATOR_EVENT_PATH
      && (event.body as { record: { stage: string } }).record.stage === 'ready')).toBe(true))
    expect(existsSync(join(settings.jalen!.workDir, 'submitter', `${jobId}-request.json`))).toBe(true)
  })

  it('retries the origin receipt after restart and leaves prior inbox-only requests in their original lane', async () => {
    const acceptedAt = new Date(2026, 11, 4, 21, 20)
    vi.setSystemTime(acceptedAt)
    const { call, upload, received, settings, setReply, restart } = await deployment(true)
    const lane = settings.jalen!
    delete settings.jalen
    const legacy = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc9'
    const stage = async (id: string) => {
      expect((await call(prefix + '/jobs', 'POST', 'submitter', { ...request, jobId: id })).ok).toBe(true)
      expect((await upload(0, Buffer.from('123'), 'submitter', id)).ok).toBe(true)
      expect((await upload(1, Buffer.from('4567'), 'submitter', id)).ok).toBe(true)
    }
    await stage(legacy)
    expect((await call(prefix + '/jobs/' + legacy + '/submit', 'POST', 'submitter')).ok).toBe(true)
    settings.jalen = lane
    restart()
    await stage(jobId)
    setReply({ ok: false })
    expect((await call(prefix + '/jobs/' + jobId + '/submit', 'POST', 'submitter')).status).toBe(502)
    expect(received.every(event => event.url === VIDEO_REMAKE_EVENT_PATH)).toBe(true)
    expect(existsSync(join(lane.workDir, jobId))).toBe(false)
    vi.setSystemTime(new Date(2026, 11, 5, 8))
    setReply({ ok: true })
    restart()
    await vi.waitFor(async () => {
      const feed = await (await call(prefix + '/notifications', 'GET', undefined, undefined, bearer(notifyToken))).json()
      expect(feed).toEqual({ jobs: [
        { id: jobId, mode: 'product', createdAt: acceptedAt.toISOString(), openPath: '/video-remake/daily/2026-12-04' },
        { id: legacy, mode: 'product', createdAt: acceptedAt.toISOString() },
      ] })
    })
    expect(received.filter(event => event.url === VIDEO_REMAKE_OPERATOR_EVENT_PATH)).toHaveLength(1)
    expect(existsSync(join(lane.workDir, legacy))).toBe(false)
    const inbox = await (await call(prefix + '/jobs', 'GET', 'operator')).json()
    expect(inbox.jobs.map((job: { id: string }) => job.id)).toEqual([legacy])
  })

  it('reclaims inactive staging slots without discarding a submission awaiting acknowledgement', async () => {
    vi.setSystemTime(new Date('2026-10-01T00:00:00Z'))
    const { call, upload, settings, setReply } = await deployment()
    const abandoned = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
    const fresh = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
    const start = (id: string) => call(prefix + '/jobs', 'POST', 'submitter', { ...request, jobId: id })
    const files = join(settings.stateDir, 'materials')
    expect((await start(abandoned)).ok).toBe(true)
    expect((await upload(0, Buffer.from('123'), 'submitter', abandoned)).ok).toBe(true)
    expect((await start(fresh)).ok).toBe(true)
    expect((await upload(0, Buffer.from('123'), 'submitter', fresh)).ok).toBe(true)
    expect((await start(jobId)).ok).toBe(true)
    expect((await upload(0, Buffer.from('123'))).ok).toBe(true)
    expect((await upload(1, Buffer.from('4567'))).ok).toBe(true)
    setReply({ ok: false })
    expect((await call(prefix + '/jobs/' + jobId + '/submit', 'POST', 'submitter')).status).toBe(502)

    vi.setSystemTime(new Date('2026-10-01T23:00:00Z'))
    expect((await start(fresh)).ok).toBe(true)
    for (let index = 4; index <= 12; index++) {
      expect((await start(`cccccccc-cccc-4ccc-8ccc-${index.toString(16).padStart(12, '0')}`)).ok).toBe(true)
    }
    const next = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4'
    expect((await start(next)).status).toBe(429)
    expect(existsSync(join(files, abandoned))).toBe(true)

    vi.setSystemTime(new Date('2026-10-02T01:00:00Z'))
    expect(await (await start(next)).json()).toEqual({ id: next, stage: 'staging' })
    expect(existsSync(join(files, abandoned))).toBe(false)
    expect((await call(prefix + '/jobs/' + abandoned + '/submit', 'POST', 'submitter')).status).toBe(404)
    expect(await (await start(fresh)).json()).toEqual({ id: fresh, stage: 'staging' })
    expect(existsSync(join(files, fresh, '0'))).toBe(true)
    expect(await (await start(jobId)).json()).toEqual({ id: jobId, stage: 'submitting' })
    expect(existsSync(join(files, jobId, '0'))).toBe(true)
    setReply({ ok: true })
    expect(await (await call(prefix + '/jobs/' + jobId + '/submit', 'POST', 'submitter')).json())
      .toEqual({ id: jobId, stage: 'pending' })
  })

  it('accepts the local publisher after a claim even when the Gateway cannot access the share', async () => {
    const { call, upload, received, settings, restart } = await deployment()
    await call(prefix + '/jobs', 'POST', 'submitter', request)
    await upload(0, Buffer.from('123'))
    await upload(1, Buffer.from('4567'))
    expect((await call(prefix + '/jobs/' + jobId + '/submit', 'POST', 'submitter')).ok).toBe(true)
    const delivery = { filename: '07-换产品-15秒.mp4' }
    const path = prefix + '/jobs/' + jobId + '/deliver'
    expect((await call(path, 'POST', undefined, delivery, bearer(notifyToken))).status).toBe(401)
    expect((await call(path, 'POST', undefined, delivery, bearer(deliveryToken))).status).toBe(409)
    expect((await call(prefix + '/jobs/' + jobId + '/claim', 'POST', 'operator')).ok).toBe(true)
    expect((await call(path, 'POST', 'operator', { filename: '../secret.mp4' })).status).toBe(400)
    const missing = await call(path, 'POST', 'operator', delivery)
    expect(missing.status).toBe(409)
    expect(await missing.json()).toEqual({ error: '请确认终稿已放入交付目录，且文件名和 .mp4 扩展名完整' })
    rmdirSync(settings.deliveryDir)
    expect(await (await call(path, 'POST', 'operator', delivery)).json()).toEqual({ error: '网关无法打开交付目录，请用本机发布终稿' })
    const reply = { id: jobId, stage: 'delivered', filename: delivery.filename, directory: settings.deliveryDir }
    expect(await (await call(path, 'POST', undefined, delivery, bearer(deliveryToken))).json()).toEqual(reply)
    expect(received[1]?.body).toEqual({ jobId, sessionId: 'session-existing', mode: 'product',
      stage: 'delivered', filename: delivery.filename, directory: settings.deliveryDir })
    restart()
    expect(await (await call(path, 'POST', 'operator', delivery)).json()).toEqual(reply)
    expect(received).toHaveLength(2)
  })

  it('withholds files, notifications, and delivery after the original account is replaced', async () => {
    const { call, upload, received, usersFile } = await deployment()
    await call(prefix + '/jobs', 'POST', 'submitter', request)
    await upload(0, Buffer.from('123'))
    await upload(1, Buffer.from('4567'))
    expect((await call(prefix + '/jobs/' + jobId + '/submit', 'POST', 'submitter')).ok).toBe(true)
    writeFileSync(usersFile, users(newOwnerId))
    expect(await (await call(prefix + '/notifications', 'GET', undefined, undefined, bearer(notifyToken))).json()).toEqual({ jobs: [] })
    expect((await call(prefix + '/jobs/' + jobId + '/files/0', 'GET', 'operator')).status).toBe(409)
    expect((await call(prefix + '/jobs/' + jobId + '/deliver', 'POST', 'operator', { filename: 'out.mp4' })).status).toBe(409)
    expect(received).toHaveLength(1)
  })
})
