import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beginStopHold, readStopHolds, recordJobAttachment, tenantJobName } from '../src/luopan-holds.ts'
import { expect, it } from 'vitest'
import { isPreviousJobGone, observeWindowsTenantJob } from '../src/windows-tenant-job.ts'

it.runIf(process.platform === 'win32')('keeps a durable empty-Job receipt when the IPC owner disappears', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-loss-'))
  const tenants = join(root, 'tenants')
  const id = beginStopHold(tenants, 'alice', 0)
  const script = [
    "import { spawn } from 'node:child_process'",
    "import { updateStopPid } from './src/luopan-holds.ts'",
    "const [root, id] = process.argv.slice(1)",
    "const runner = spawn(process.execPath, ['dist/tenant-runner.js', '--managed-job', root, 'alice', process.execPath, '-e',",
    "  'process.on(\"message\", () => process.exit(0)); console.log(\"ready\"); setInterval(() => {}, 1000)'],",
    "  { detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit', 'ipc'], env: { ...process.env, DSH_GATEWAY_TENANT_GENERATION: id } })",
    "updateStopPid(root, 'alice', id, runner.pid)",
    "runner.stdout.once('data', () => process.exit(23))",
    "setTimeout(() => process.exit(24), 5000)",
  ].join('\n')
  const owner = spawn(process.execPath, ['--input-type=module', '-e', script, tenants, id], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
  })
  try {
    expect((await once(owner, 'exit'))[0]).toBe(23)
    await expect.poll(() => readStopHolds(tenants), { timeout: 5000 }).toMatchObject([{ id, user: 'alice', jobDrained: true }])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 12000)

it.runIf(process.platform === 'win32')('pins one runner, rejects an unrelated process and refuses termination before exit', async () => {
  const name = 'Local\\BaoluoTest-' + randomUUID()
  const script = [
    "import { createWindowsTenantJob } from './src/windows-tenant-job.ts'",
    'const job = createWindowsTenantJob(process.argv[1])',
    'process.on("disconnect", () => process.exit(0))',
    'let error = ""',
    'try { createWindowsTenantJob(process.argv[1]) } catch (cause) { error = String(cause) }',
    'process.send({ error, count: job.activeProcesses() })',
  ].join('\n')
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, name], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
  })
  const exited = once(child, 'exit')
  try {
    const [reply] = await Promise.race([once(child, 'message'), exited])
    expect(reply).toMatchObject({ count: 1, error: expect.stringContaining('already exists') })
    expect(() => observeWindowsTenantJob(name, process.pid)).toThrow(/outside/)
    expect(isPreviousJobGone(name, child.pid!)).toBe(false)
    // An absent PID alone is not evidence while the attached Job is occupied.
    expect(isPreviousJobGone(name, 0x7fffffff)).toBe(false)
    const observer = observeWindowsTenantJob(name, child.pid!)
    try {
      expect(observer.runnerExited()).toBe(false)
      expect(() => observer.terminate()).toThrow(/alive/)
      child.disconnect()
      await exited
      expect(observer.runnerExited()).toBe(true)
      await expect.poll(() => observer.activeProcesses()).toBe(0)
    } finally { observer.close() }
  } finally {
    if (child.connected) child.disconnect()
    await exited
  }
})

it.runIf(process.platform === 'win32')('does not adopt legacy or altered stop generations as observed Jobs', () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-job-binding-'))
  const tenants = join(root, 'tenants')
  const id = beginStopHold(tenants, 'alpha', process.pid)
  const initial = readStopHolds(tenants)[0]!
  expect(initial.jobName).toBeUndefined()
  expect(() => recordJobAttachment(tenants, 'alpha', id, process.pid, 'stale')).toThrow()
  recordJobAttachment(tenants, 'alpha', id, process.pid, initial.version)
  expect(readStopHolds(tenants)[0]?.jobName).toBe(tenantJobName(initial.version))
  const file = join(root, '.tenants-luopan-unconfirmed-stops', 'alpha.json')
  const original = JSON.parse(readFileSync(file, 'utf8'))
  for (const changed of [{ pid: process.pid + 1 }, { id: randomUUID() }, { jobHost: 'other-' + original.jobHost }]) {
    writeFileSync(file, JSON.stringify({ ...original, ...changed }))
    expect(readStopHolds(tenants)[0]).toMatchObject({ state: 'damaged', pid: null })
  }
})
