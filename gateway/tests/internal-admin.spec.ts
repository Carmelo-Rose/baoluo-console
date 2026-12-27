import { createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AddressInfo } from 'node:net'
import { beforeEach, afterEach, describe, it, expect } from 'vitest'
import { loadGatewayConfig, type GatewayConfig } from '../src/config.ts'
import { InternalAdmin } from '../src/internal-admin.ts'
import { Supervisor } from '../src/supervisor.ts'
import { beginLuopanHold, hasLuopanHold } from '../src/luopan-holds.ts'
import { loadUsers, verifyPassword } from '../src/users.ts'
import { initializeModelPolicy, PLAN_MODEL_CATALOG } from '../src/admin-models.ts'
import { withConversationSelectionRemoved } from '../src/admin-model-selection.ts'

let root: string, server: InternalAdmin, supervisor: Supervisor, config: GatewayConfig, base: string
const key = 'service-test-key-that-is-long-enough-for-signing'
function signed(method: string, path: string, body = '', revision = '', actor = 'operator') {
  const timestamp = String(Date.now()), nonce = randomBytes(16).toString('hex')
  const uri = '/internal/admin/v1' + path
  const message = [method, uri, actor, timestamp, nonce, createHash('sha256').update(body).digest('hex'), revision].join('\n')
  return {authorization:`Bearer ${key}`, 'x-baoluo-actor':actor, 'x-baoluo-timestamp':timestamp,
    'x-baoluo-nonce':nonce, 'x-baoluo-signature':createHmac('sha256',key).update(message).digest('hex'), 'if-match':revision}
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(),'baoluo-internal-'))
  const file = join(root,'config.yaml'), token = join(root,'key')
  writeFileSync(token,key)
  writeFileSync(file, `tenants:\n  root: '${root.replaceAll('\\','/')}/tenants'\ninternalAdmin:\n  credentialFile: '${token.replaceAll('\\','/')}'\n`)
  config = loadGatewayConfig(file)
  config.usersFile = join(root,'users.yaml'); config.consoleStateFile = join(root,'state.yaml')
  config.consoleSettingsFile = join(root,'settings.yaml'); config.loginLinksFile = join(root,'links.json')
  config.auditFile = join(root,'audit.jsonl'); config.consoleOverlayDir = ''
  config.feedbackTriageFile = join(root,'feedback-triage.json')
  config.publishedDir = join(root,'published'); config.productTemplatesDir = join(root,'templates')
  mkdirSync(join(config.productTemplatesDir,'cap-v1'),{recursive:true})
  writeFileSync(join(config.productTemplatesDir,'cap-v1','template.json'), JSON.stringify({version:'cap-v1',detail:{name:{zh:'棒球帽'},taxonomy:{brand:{id:'acme',zh:'甲'},category:{id:'cap',zh:'帽'}}}}))
  config.internalAdmin!.port = 0
  writeFileSync(config.usersFile,'users:\n  - name: member\n    role: member\n')
  mkdirSync(config.tenantRoot,{recursive:true})
  supervisor = new Supervisor(config)
  server = new InternalAdmin(config,supervisor)
  await server.listen()
  base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}/internal/admin/v1`
})
afterEach(() => {server.close();supervisor.shutdown();rmSync(root,{recursive:true,force:true})})
describe('signed independent management API', () => {
  it('binds DSH actions to the signed Console actor and guards versions, config and secrets', async () => {
    const read = () => fetch(base + '/storage', { headers: signed('GET', '/storage') })
    expect((await read()).status).toBe(503)
    const taskId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
    const token = 'storage-service-token-never-return-this-to-the-client'
    const tokenFile = join(root, 'storage.key')
    writeFileSync(tokenFile, token)
    const tuning = { redisHost: '127.0.0.1', redisPort: 6379, redisMaxBytes: 1024, quotaBytes: 0,
      diskQuotaBytes: 1, publicQuotaBytes: 128, ttlSeconds: 30, cleanupSeconds: 60,
      watch: false, reconcileSeconds: 60, concurrency: 1, migrationBatchSize: 10, retrySeconds: 5 }
    const received: unknown[] = []
    let failure = 0
    const publisher = createServer(async (req, res) => {
      if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(403); res.end('{}'); return }
      if (failure) {
        res.writeHead(failure, { location: '/should-never-follow' })
        res.end(JSON.stringify({ error: 'private error details' }))
      } else if (req.method === 'GET' && req.url === '/v1/storage') {
        res.end(JSON.stringify({ revision: 3, config: tuning, tenants: [{ id: taskId, accessKey: 'private' }],
          publicIndexes: [], overview: { status: 'online', errors: [] }, cache: [], migrations: [], operations: [],
          tokenFile: 'private' }))
      } else if (req.method === 'POST' && req.url === '/v1/storage/actions') {
        let text = ''
        for await (const chunk of req) text += chunk
        received.push(JSON.parse(text))
        res.end(JSON.stringify({ taskId, status: 'queued', secret: 'private' }))
      } else { res.writeHead(404); res.end('{}') }
    })
    await new Promise<void>(resolve => publisher.listen(0, '127.0.0.1', resolve))
    try {
      config.unifiedStorage = { enabled: true, tokenFile, url: 'http://127.0.0.1:' + (publisher.address() as AddressInfo).port,
        environment: 'staging', root: join(root, 'data'), tenantPatch: '', tenantPrincipals: [] }
      expect((await fetch(base + '/storage')).status).toBe(401)
      const snapshot = await read()
      expect(snapshot.status).toBe(200)
      expect(await snapshot.text()).not.toContain('private')
      const revision = snapshot.headers.get('etag')!
      const post = (input: object, etag = revision) => {
        const body = JSON.stringify(input)
        return fetch(base + '/storage/actions', { method: 'POST', body, headers: signed('POST', '/storage/actions', body, etag) })
      }
      const command = { action: 'index.rebuild', target: 'products', actor: 'spoofed', confirmed: true }
      expect((await post(command, '')).status).toBe(428)
      expect((await post(command, 'stale')).status).toBe(409)
      expect((await post({ ...command, confirmed: false })).status).toBe(400)
      expect((await post({ ...command, action: 'tenant.quota.reset', target: taskId })).status).toBe(428)
      const update = { action: 'config.update', target: 'system', confirmed: true, expectedRevision: 3 }
      for (const config of [{ watch: true }, { ...tuning, redisHost: 'external' }, { ...tuning, password: 'private' }]) {
        expect((await post({ ...update, config })).status).toBe(400)
      }
      expect(received).toHaveLength(0)
      const accepted = await post(command)
      expect(await accepted.json()).toEqual({ taskId, status: 'queued' })
      expect(received).toEqual([{ ...command, actor: 'operator' }])
      expect((await post({ ...update, config: tuning })).status).toBe(200)
      failure = 409
      const conflict = await post(command)
      expect(conflict.status).toBe(409)
      expect(await conflict.text()).not.toContain('private')
      failure = 302
      expect((await read()).status).toBe(502)
      const audit = readFileSync(config.auditFile, 'utf8')
      expect(audit).toContain('storage.action')
      expect(audit).not.toContain('spoofed')
      expect(audit).not.toContain(token)
    } finally {
      publisher.closeAllConnections()
      await new Promise<void>(resolve => publisher.close(() => resolve()))
    }
  })

  it('exposes recovery through authenticated internal administration with revision and audit', async () => {
    beginLuopanHold(join(config.tenantRoot, 'member'), 'member', '{"batchId":"b"}', 123, 1)
    const listPath = '/luopan/holds'
    expect((await fetch(base + listPath)).status).toBe(401)
    const list = await fetch(base + listPath, { headers: signed('GET', listPath) })
    expect(list.status).toBe(200)
    const value = await list.json() as { holds: { user: string, version: string }[] }
    const path = '/luopan/holds/recover'
    const body = JSON.stringify({ user: 'member', version: value.holds[0]!.version, treeExited: true, batchChecked: true, batchState: 'absent', treeEvidence: 'runner and process tree exited', batchEvidence: 'reopened journal does not contain b' })
    expect((await fetch(base + path, { method: 'POST', body, headers: signed('POST', path, body) })).status).toBe(428)
    expect(hasLuopanHold(config.tenantRoot, 'member')).toBe(true)
    const result = await fetch(base + path, { method: 'POST', body, headers: signed('POST', path, body, list.headers.get('etag')!) })
    expect(result.status).toBe(200)
    expect(hasLuopanHold(config.tenantRoot, 'member')).toBe(false)
    expect(readFileSync(config.auditFile, 'utf8')).toContain('reopened journal does not contain b')
  })
  it('protects preview and targeted backfill behind signed management requests and revision checks', async () => {
    const cfg = config
    const dbPath = join(root, 'compass.db'), token = join(root, 'luopan-token')
    writeFileSync(token, 'test-token')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE report_delivery (batch_id TEXT, lane TEXT, beijing_time TEXT)')
    db.close()
    cfg.luopan = { dbPath, tokenFile: token, lanes: { main: { scopePrefixes: ['video_order'], recipients: [{ user: 'member', workspace: '' }] } } }
    const previewPath = '/settings/luopan/main/backfill-preview?user=member'
    expect((await fetch(base + previewPath)).status).toBe(401)
    const preview = await fetch(base + previewPath, { headers: signed('GET', previewPath) })
    expect(preview.status).toBe(200)
    const value = await preview.json() as { fingerprint: string; total: number }
    expect(value.total).toBe(0)
    const path = '/settings/luopan/main/backfill', body = JSON.stringify({ user: 'member', fingerprint: value.fingerprint })
    expect((await fetch(base + path, { method: 'POST', body, headers: signed('POST', path, body) })).status).toBe(428)
    const response = await fetch(base + path, { method: 'POST', body, headers: signed('POST', path, body, preview.headers.get('etag')!) })
    expect(response.status).toBe(200)
    const result = await response.json() as { job: { id: string } }
    const statusPath = '/settings/luopan/backfill/' + result.job.id
    expect((await fetch(base + statusPath)).status).toBe(401)
    const status = await fetch(base + statusPath, { headers: signed('GET', statusPath) })
    expect(status.status).toBe(200)
    expect(await status.json()).toMatchObject({ job: { user: 'member', lane: 'main', total: 0 } })
  })
  it('does not silently recreate a missing initialized routing policy', () => {
    const cfg = loadGatewayConfig(join(root, 'config.yaml'))
    cfg.consoleSettingsFile = join(root, 'settings.yaml')
    initializeModelPolicy(cfg)
    expect(JSON.parse(readFileSync(join(root,'model-drafts','model-routing.json'),'utf8')).routes.conversation).toBeNull()
    rmSync(join(root, 'model-drafts', 'model-routing.json'))
    expect(() => initializeModelPolicy(cfg)).toThrow(/missing after initialization/)
  })
  it('keeps inherited routes until an authenticated administrator assigns a compatible model', async () => {
    const get = () => fetch(base + '/models', { headers: signed('GET', '/models') })
    expect((await fetch(base + '/models')).status).toBe(401)
    const initial = await get()
    const initialRevision = initial.headers.get('etag')!
    const initialPayload = await initial.json() as { models: unknown[]; routes: Record<string, unknown>; credentialConfigured: boolean }
    expect(initialPayload.models).toHaveLength(PLAN_MODEL_CATALOG.length)
    expect(Object.values(initialPayload.routes)).toEqual(Array(6).fill(null))
    expect(initialPayload.credentialConfigured).toBe(false)
    const route = JSON.stringify({ slot:'imageToPrompt', model:'qwen3.8-flash' })
    const noKey = await fetch(base+'/models/route', {method:'PUT', body:route, headers:signed('PUT','/models/route',route,initialRevision)})
    expect(noKey.status).toBe(400)
    const secret = 'test-private-api-key'
    const keyBody = JSON.stringify({apiKey:secret})
    const keyWrite = await fetch(base+'/models/credential', {method:'PUT', body:keyBody, headers:signed('PUT','/models/credential',keyBody,initialRevision)})
    expect(keyWrite.status).toBe(200)
    const revision = keyWrite.headers.get('etag')!
    expect(revision).not.toBe(initialRevision)
    expect((await fetch(base+'/models/route', {method:'PUT', body:route, headers:signed('PUT','/models/route',route,initialRevision)})).status).toBe(409)
    const wrong = JSON.stringify({slot:'imageToPrompt',model:'deepseek-v4-flash-0731'})
    expect((await fetch(base+'/models/route', {method:'PUT', body:wrong, headers:signed('PUT','/models/route',wrong,revision)})).status).toBe(400)
    const saved = await fetch(base+'/models/route', {method:'PUT', body:route, headers:signed('PUT','/models/route',route,revision)})
    expect(saved.status).toBe(200)
    const listing = await get()
    const serialized = await listing.text()
    expect(serialized).not.toContain(secret)
    expect(JSON.parse(serialized)).toMatchObject({credentialConfigured:true,routes:{imageToPrompt:{provider:'qianwen-plan',model:'qwen3.8-flash'},conversation:null}})
    expect(readFileSync(join(root,'model-drafts','model-routing.json'),'utf8')).not.toContain(secret)
    expect(readFileSync(join(root,'audit.jsonl'),'utf8')).not.toContain(secret)
    const restore = JSON.stringify({slot:'imageToPrompt',model:null})
    const restored = await fetch(base+'/models/route', {method:'PUT', body:restore, headers:signed('PUT','/models/route',restore,listing.headers.get('etag')!)})
    expect(restored.status).toBe(200)
    expect((await (await get()).json() as {routes:{imageToPrompt:unknown}}).routes.imageToPrompt).toBeNull()
  })
  it('saves per-tenant conversation permissions immediately with the shared admin revision', async () => {
    const publishedDefault = { provider: 'qianwen', model: 'qwen3.8-max' }
    writeFileSync(join(root, '.qianwen-api-key'), 'published-qianwen-key')
    writeFileSync(join(root, 'model-routing.json'), JSON.stringify({ version: 1, routes: { conversation: publishedDefault } }))
    const publishedPolicy = readFileSync(join(root, 'model-routing.json'), 'utf8')
    const path = '/models/selection'
    const initial = await fetch(base + path, { headers: signed('GET', path) })
    expect(initial.status).toBe(200)
    expect(await initial.json()).toMatchObject({ users: [{ name: 'member', displayName: '' }], publishedDefault })
    expect((await fetch(base + path, { method: 'PUT', body: JSON.stringify({ version: 1, global: [], tenants: {} }), headers: signed('PUT', path, JSON.stringify({ version: 1, global: [], tenants: {} })) })).status).toBe(428)

    const body = JSON.stringify({ version: 1, global: [publishedDefault],
      tenants: { member: { models: null, defaultModel: null } } })
    const saved = await fetch(base + path, { method: 'PUT', body, headers: signed('PUT', path, body, initial.headers.get('etag')!) })
    expect(saved.status).toBe(200)
    expect(saved.headers.get('etag')).not.toBe(initial.headers.get('etag'))
    expect(await saved.json()).toMatchObject({ version: 1, global: [publishedDefault],
      tenants: { member: { models: null, defaultModel: null } }, publishedDefault })
    const draftBody = JSON.stringify({ slot: 'conversation', model: 'qwen3.8-flash' })
    const staleDraft = await fetch(base + '/models/route', { method: 'PUT', body: draftBody,
      headers: signed('PUT', '/models/route', draftBody, initial.headers.get('etag')!) })
    expect(staleDraft.status).toBe(409)
    expect(JSON.parse(readFileSync(join(root, 'conversation-model-selection.json'), 'utf8'))).toEqual({ version: 1, global: [publishedDefault],
      tenants: { member: { models: null, defaultModel: null } } })
    expect(readFileSync(join(root, 'model-routing.json'), 'utf8')).toBe(publishedPolicy)
    expect(readFileSync(join(root, 'audit.jsonl'), 'utf8')).toContain('models.selection')
    const stale = await fetch(base + path, { method: 'PUT', body, headers: signed('PUT', path, body, initial.headers.get('etag')!) })
    expect(stale.status).toBe(409)
  })
  it('preserves the previous permission when a global edit empties an inherited list', async () => {
    const path = '/models/selection'
    const route = { provider: 'qianwen-plan', model: 'qwen3.8-max' }
    const file = join(root, 'conversation-model-selection.json')
    const tenants = { member: { models: null, defaultModel: null } }
    const previous = JSON.stringify({ version: 1, global: [route], tenants })
    writeFileSync(file, previous)
    const revision = (await fetch(base + path, { headers: signed('GET', path) })).headers.get('etag')!
    const body = JSON.stringify({ version: 1, global: [], tenants })
    const rejected = await fetch(base + path, { method: 'PUT', body, headers: signed('PUT', path, body, revision) })
    expect(rejected.status).toBe(400)
    expect(readFileSync(file, 'utf8')).toBe(previous)
    expect(() => withConversationSelectionRemoved(config, 'member', () => { throw new Error('delete failed') }))
      .toThrow('delete failed')
    expect(readFileSync(file, 'utf8')).toBe(previous)
  })
  it('removes an account permission override before deleting its account', async () => {
    const route = { provider: 'qianwen-plan', model: 'qwen3.8-max' }
    const selectionFile = join(root, 'conversation-model-selection.json')
    writeFileSync(selectionFile, JSON.stringify({ version: 1, global: [route],
      tenants: { member: { models: [route], defaultModel: route } } }))
    const revision = (await fetch(base + '/models/selection', { headers: signed('GET', '/models/selection') })).headers.get('etag')!
    const response = await fetch(base + '/users/member', { method: 'DELETE', headers: signed('DELETE', '/users/member', '', revision) })
    expect(response.status).toBe(200)
    expect(JSON.parse(readFileSync(selectionFile, 'utf8')).tenants).toEqual({})
    expect(loadUsers(config.usersFile).has('member')).toBe(false)
  })
  it('serves tenant feedback and records triage only through signed administrator requests', async () => {
    mkdirSync(join(root,'tenants','member','storages'),{recursive:true})
    writeFileSync(join(root,'tenants','member','storages','feedback_ledger.jsonl'), JSON.stringify({
      v:1, op:'put', kind:'message', id:'m:s1:a', at:1000, sessionId:'s1', messageId:'a', rating:'negative', createdAt:1000, updatedAt:1000,
    })+'\n')
    expect((await fetch(base+'/feedback')).status).toBe(401)
    const listed = await fetch(base+'/feedback', { headers: signed('GET','/feedback') })
    expect(listed.status).toBe(200)
    expect(await listed.json()).toMatchObject({ total:1, items:[{ key:'member/m:s1:a', triage:{ status:'new', revision:null } }] })
    const revision = listed.headers.get('etag') ?? ''
    const body = JSON.stringify({ key:'member/m:s1:a', status:'confirmed', tags:['套图'], remark:'', expected:null })
    const put = await fetch(base+'/feedback/triage', { method:'PUT', body, headers: signed('PUT','/feedback/triage',body,revision) })
    expect(put.status).toBe(200)
    const stale = await fetch(base+'/feedback/triage', { method:'PUT', body, headers: signed('PUT','/feedback/triage',body,revision) })
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ triage:{ status:'confirmed', tags:['套图'] } })
  })
  it('serves template statistics only through signed administrator requests', async () => {
    const path = '/product-template-usage'
    expect((await fetch(base + path)).status).toBe(401)
    const response = await fetch(base + path, { headers: signed('GET', path) })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ templates: [{ workflowId: 'cap-v1', useCount: 0 }], tenants: [{ user: 'member', recorded: false }] })
    const traversal = path + '?tenant=..%2Fkey'
    expect((await fetch(base + traversal, { headers: signed('GET', traversal) })).status).toBe(400)
  })
  it('initializes passwords through authenticated link issuance and retains them on reissue', async () => {
    const read = await fetch(base+'/status', {headers:signed('GET','/status')})
    const revision = read.headers.get('etag')!
    const body = JSON.stringify({names:['member']})
    const response = await fetch(base+'/login-links', {method:'POST',headers:signed('POST','/login-links',body,revision),body})
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({links:[{name:'member',initialPassword:'111111'}]})
    const password = loadUsers(join(root,'users.yaml')).get('member')?.password
    expect(await verifyPassword('111111', password)).toBe(true)
    const nextRevision = response.headers.get('etag')!
    expect(nextRevision).not.toBe(revision)
    const repeated = await fetch(base+'/login-links', {method:'POST',headers:signed('POST','/login-links',body,nextRevision),body})
    expect(repeated.status).toBe(200)
    expect(await repeated.json()).toMatchObject({links:[{name:'member',initialPassword:null}]})
    expect(loadUsers(join(root,'users.yaml')).get('member')?.password).toBe(password)
    expect(readFileSync(join(root,'audit.jsonl'),'utf8')).not.toContain('111111')
  })
  it('publishes template display names under the configuration revision', async () => {
    const read = await fetch(base+'/product-template-names', {headers:signed('GET','/product-template-names')})
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({shelves:[{key:'acme/cap',original:'甲-帽',name:null,templates:[{workflowId:'cap-v1',name:null}]}]})
    const revision = read.headers.get('etag')!
    const body = JSON.stringify({name:'新名字'})
    expect((await fetch(base+'/product-template-names/templates/cap-v1',{method:'PUT',headers:signed('PUT','/product-template-names/templates/cap-v1',body),body})).status).toBe(428)
    const written = await fetch(base+'/product-template-names/templates/cap-v1',{method:'PUT',headers:signed('PUT','/product-template-names/templates/cap-v1',body,revision),body})
    expect(written.status).toBe(200)
    expect(written.headers.get('etag')).not.toBe(revision)
    expect(JSON.parse(readFileSync(join(root,'published','product-template-names.json'),'utf8'))).toEqual({version:1,templates:{'cap-v1':{zh:'新名字'}},shelves:{}})
    const stale = await fetch(base+'/product-template-names/shelves/acme/cap',{method:'PUT',headers:signed('PUT','/product-template-names/shelves/acme/cap',body,revision),body})
    expect(stale.status).toBe(409)
  })
  it('requires service authentication and a signed identity independent of business roles', async () => {
    expect((await fetch(base+'/status')).status).toBe(401)
    expect((await fetch(base+'/status',{headers:{authorization:`Bearer ${key}`,'x-baoluo-actor':'operator'}})).status).toBe(401)
    expect((await fetch(base+'/status',{headers:signed('GET','/status')})).status).toBe(200)
  })
  it('rejects a forged actor, tampered body, incorrect service key, and replay',async () => {
    const forged = signed('GET','/status'); forged['x-baoluo-actor']='pretend-admin'
    expect((await fetch(base+'/status',{headers:forged})).status).toBe(401)
    const wrong = signed('GET','/status'); wrong.authorization = 'Bearer wrong'
    expect((await fetch(base+'/status',{headers:wrong})).status).toBe(401)
    expect((await fetch(base+'/users/member',{method:'PUT',headers:signed('PUT','/users/member','{}'),body:'{"displayName":"tampered"}'})).status).toBe(401)
    const replay = signed('GET','/status')
    expect((await fetch(base+'/status',{headers:replay})).status).toBe(200)
    expect((await fetch(base+'/status',{headers:replay})).status).toBe(401)
  })
  it('serializes conflicting writes and rejects a stale configuration revision', async () => {
    const read = await fetch(base+'/status',{headers:signed('GET','/status')})
    const revision = read.headers.get('etag')!
    const bodyA='{"displayName":"A"}', bodyB='{"displayName":"B"}'
    expect((await fetch(base+'/users/member',{method:'PUT',headers:signed('PUT','/users/member',bodyA),body:bodyA})).status).toBe(428)
    const results = await Promise.all([bodyA,bodyB].map(body=>fetch(base+'/users/member',{method:'PUT',headers:signed('PUT','/users/member',body,revision),body})))
    expect(results.map(r=>r.status).sort()).toEqual([200,409])
    expect(results.find(r=>r.status===200)!.headers.get('etag')).not.toBe(revision)
  })
  it('rejects log traversal and a second listener on the same port', async () => {
    const path='/logs/..%2Fkey'
    expect((await fetch(base+path,{headers:signed('GET',path)})).status).toBe(400)
    const blocker = new InternalAdmin({...loadGatewayConfig(join(root,'config.yaml')), internalAdmin:{port:(server.server.address() as AddressInfo).port, credentialFile:join(root,'key'),consoleUrl:'http://localhost:8090',publicUrl:'http://localhost:9090'}},supervisor)
    await expect(blocker.listen()).rejects.toThrow(/EADDRINUSE/)
    blocker.close()
  })
})
