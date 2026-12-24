/** Admin-only targeted replay of frozen Luopan report batches. */
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { assertAdmin } from './admin-authorization.ts'
import { appendAudit } from './admin-audit.ts'
import { effectiveLuopan } from './console-settings.ts'
import { backendPayload, postToBackend, readToken } from './luopan-deliveries.ts'
import { loadUsers } from './users.ts'
import type { GatewayConfig, LuopanLaneConfig, LuopanRecipientConfig } from './config.ts'
import type { Supervisor } from './supervisor.ts'

interface Batch { batchId: string; beijingTime: string; time: number }
type Result = { batchId: string; beijingTime: string; status: 'delivered' | 'duplicate' | 'failed'; error?: string }
export interface BackfillJob {
  id: string
  user: string
  lane: string
  startDate: string
  endDate: string
  status: 'running' | 'completed'
  total: number
  results: Result[]
  counts: { delivered: number; duplicate: number; failed: number }
}
const jobs = new Map<string, BackfillJob>()
const MAX_JOBS = 100
const MAX_BATCHES = 2000

function dateInBeijing(time: number): string { return new Date(time + 8 * 3_600_000).toISOString().slice(0, 10) }

/** Open read-only; absent or incompatible ledgers are errors, not empty histories. */
function readBatches(path: string, lane: string, startDate: string, endDate: string): Batch[] {
  if (path === '') throw new Error('未配置罗盘采集库路径')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    // Include one extra calendar day on each side before interpreting the ISO
    // offset. Date.parse below is the same conversion used by the report plugin.
    const lower = dateInBeijing(Date.parse(`${startDate}T00:00:00+08:00`) - 86_400_000)
    const upper = dateInBeijing(Date.parse(`${endDate}T00:00:00+08:00`) + 2 * 86_400_000)
    const rows = db.prepare('SELECT batch_id, beijing_time FROM report_delivery WHERE lane = ? AND beijing_time >= ? AND beijing_time < ?').all(lane, lower, upper)
    const batches: Batch[] = []
    for (const row of rows) {
      if (typeof row.batch_id !== 'string' || typeof row.beijing_time !== 'string') throw new Error('罗盘批次账本格式无效')
      const time = Date.parse(row.beijing_time)
      if (!Number.isFinite(time)) throw new Error(`罗盘批次 ${row.batch_id} 的时间无效`)
      const date = dateInBeijing(time)
      if (date >= startDate && date <= endDate) batches.push({ batchId: row.batch_id, beijingTime: row.beijing_time, time })
    }
    batches.sort((a, b) => a.time - b.time || a.batchId.localeCompare(b.batchId))
    if (batches.length > MAX_BATCHES) throw new Error(`批次超过 ${MAX_BATCHES} 条，请联系管理员检查采集库`)
    return batches
  } finally { db.close() }
}

function recipientOf(config: GatewayConfig, laneName: string, user: string): { lane: LuopanLaneConfig; recipient: LuopanRecipientConfig } {
  if (laneName === 'picks') throw new Error('AI 选品不支持罗盘历史报告补发')
  if (!loadUsers(config.usersFile).has(user)) throw new Error(`没有用户 ${JSON.stringify(user)}`)
  const luopan = effectiveLuopan(config)
  if (luopan === undefined || luopan.tokenFile === '') throw new Error('罗盘报告投递未启用')
  const lane = luopan.lanes[laneName]
  if (lane === undefined) throw new Error(`没有罗盘线路 ${JSON.stringify(laneName)}`)
  const recipient = lane.recipients.find(item => item.user === user)
  if (recipient === undefined) throw new Error('该成员不是此线路的收件人，请先保存收件人设置')
  if (!lane.scopePrefixes.some(prefix => prefix !== '')) throw new Error('此线路没有授权报告范围')
  return { lane, recipient }
}

function prepare(config: GatewayConfig, actor: string, lane: string, user: unknown, now: number) {
  assertAdmin(config, actor)
  if (typeof user !== 'string' || user === '') throw new Error('请选择成员')
  const mapping = recipientOf(config, lane, user)
  if (readToken(config.luopan!.tokenFile) === undefined) throw new Error('罗盘投递凭据不可读取')
  const endDate = dateInBeijing(now), startDate = dateInBeijing(now - 86_400_000)
  const batches = readBatches(config.luopan?.dbPath ?? '', lane, startDate, endDate)
  const fingerprint = createHash('sha256').update(JSON.stringify({ user, lane, startDate, endDate, mapping, batches })).digest('hex')
  return { user, lane, startDate, endDate, batches, fingerprint }
}

/** Preview counts from the same ledger and permission checks used by start. */
export function previewLuopanBackfill(config: GatewayConfig, actor: string, lane: string, user: unknown, now = Date.now()): { user: string; lane: string; startDate: string; endDate: string; total: number; fingerprint: string } {
  const prepared = prepare(config, actor, lane, user, now)
  return { user: prepared.user, lane, startDate: prepared.startDate, endDate: prepared.endDate, total: prepared.batches.length, fingerprint: prepared.fingerprint }
}

/** Start fast and do the potentially long-running deliveries outside the admin mutation queue. */
export function startLuopanBackfill(config: GatewayConfig, supervisor: Supervisor, actor: string, lane: string, user: unknown, fingerprint: unknown, now = Date.now()): BackfillJob {
  assertAdmin(config, actor)
  if (typeof user !== 'string' || user === '') throw new Error('请选择成员')
  recipientOf(config, lane, user)
  if (readToken(config.luopan!.tokenFile) === undefined) throw new Error('罗盘投递凭据不可读取')
  const running = [...jobs.values()].find(job => job.user === user && job.lane === lane && job.status === 'running')
  if (running !== undefined) return running
  const prepared = prepare(config, actor, lane, user, now)
  if (typeof fingerprint !== 'string' || fingerprint !== prepared.fingerprint) throw new Error('预览已失效，请重新预览后再补发')
  const { startDate, endDate, batches } = prepared
  // Evict completed jobs only; never silently replace a running task.
  while (jobs.size >= MAX_JOBS) {
    const old = [...jobs.values()].find(job => job.status === 'completed')
    if (old === undefined) throw new Error('补发任务过多，请稍后重试')
    jobs.delete(old.id)
  }
  const job: BackfillJob = { id: randomUUID(), user, lane, startDate, endDate, status: 'running', total: batches.length, results: [], counts: { delivered: 0, duplicate: 0, failed: 0 } }
  jobs.set(job.id, job)
  appendAudit(config, { actor, action: 'luopan.backfill', target: user, summary: `started lane=${lane} dates=${startDate}..${endDate} batches=${batches.length} job=${job.id}` })
  setImmediate(() => { void runJob(config, supervisor, actor, job, batches) })
  return job
}

async function runJob(config: GatewayConfig, supervisor: Supervisor, actor: string, job: BackfillJob, batches: Batch[]): Promise<void> {
  try {
    for (const batch of batches) {
      let result: Result
      try {
        // Re-check the current mapping, so a removed recipient cannot continue receiving.
        recipientOf(config, job.lane, job.user)
        const token = readToken(config.luopan!.tokenFile)
        if (token === undefined) throw new Error('罗盘投递凭据不可读取')
        const backend = await supervisor.ensureReady(job.user)
        if (supervisor.isStale(backend)) throw new Error('成员后端设置已变化，请先重启该成员后端再补发')
        // Account or authorization may have changed while startup was pending.
        const current = recipientOf(config, job.lane, job.user)
        supervisor.assertRootIdentity()
        const reply = await postToBackend(backend, token, backendPayload({ lane: job.lane, batchId: batch.batchId }, current.lane, current.recipient), undefined, () => supervisor.assertRootIdentity())
        supervisor.touch(backend)
        if (reply.status !== 200) throw new Error(`报告后端返回 ${reply.status}: ${reply.body.toString('utf8').slice(0, 300)}`)
        const parsed: unknown = JSON.parse(reply.body.toString('utf8'))
        if (typeof parsed !== 'object' || parsed === null || !('reportId' in parsed) || typeof parsed.reportId !== 'string' || !('sessionId' in parsed) || typeof parsed.sessionId !== 'string') throw new Error('报告后端返回无效结果')
        result = { batchId: batch.batchId, beijingTime: batch.beijingTime, status: 'duplicate' in parsed && parsed.duplicate === true ? 'duplicate' : 'delivered' }
      } catch (error) {
        result = { batchId: batch.batchId, beijingTime: batch.beijingTime, status: 'failed', error: error instanceof Error ? error.message : String(error) }
      }
      job.results.push(result)
      job.counts[result.status]++
    }
  } finally {
    job.status = 'completed'
    appendAudit(config, { actor, action: 'luopan.backfill', target: job.user, summary: `completed lane=${job.lane} dates=${job.startDate}..${job.endDate} delivered=${job.counts.delivered} duplicate=${job.counts.duplicate} failed=${job.counts.failed} job=${job.id}` })
  }
}

export function getLuopanBackfill(config: GatewayConfig, actor: string, id: string): BackfillJob | undefined {
  assertAdmin(config, actor)
  return jobs.get(id)
}
