/** Stop the installed DSH process tree when the owning Gateway disappears. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { basename, dirname, join, resolve } from 'node:path'
import { resolveTenantLaunch, tenantRootFromDeploymentsFile } from './tenant-deployments.ts'
import { createWindowsTenantJob, type WindowsTenantJob } from './windows-tenant-job.ts'
import { observeUntilEmpty, startObservedJob } from './windows-job-observer.ts'

if (process.argv[2] === '--observe-tenant-job') {
  try { await observeUntilEmpty(); process.exit(0) }
  catch (error) { console.error('tenant Job observer:', error); process.exit(1) }
}
const managed = process.platform === 'win32' && process.argv[2] === '--managed-job'
const [node, ...rawArgs] = process.argv.slice(managed ? 5 : 2)
if (!node || !process.send) throw new Error('tenant runner requires a Gateway IPC owner and Node executable')

// dsh shutdown ≤5s, this wait ~7s, the supervisor's budget is 10s.
const WINDOWS_STOP_WAIT_MS = 7_000
const POSIX_KILL_AFTER_MS = 8_000
const POSIX_GIVE_UP_MS = 9_000
const STOP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

function deploymentFileFromEnvironment(): string | undefined {
  const explicit = process.env.DSH_TENANT_DEPLOYMENTS_FILE
  if (explicit !== undefined && explicit !== '') return resolve(explicit)
  const routingFile = process.env.DSH_MODEL_ROUTING_FILE
  if (routingFile === undefined || routingFile === '') return undefined
  return join(dirname(resolve(routingFile)), 'tenant-deployments.json')
}

/** Test seam. Unset means the real platform. The supervisor strips this from inherited env. */
function runnerPlatform(): NodeJS.Platform {
  const override = process.env.DSH_RUNNER_PLATFORM
  if (override === 'win32' || override === 'linux' || override === 'darwin') return override
  return process.platform
}

function windowsStopWaitMs(): number {
  const raw = process.env.DSH_RUNNER_STOP_WAIT_MS
  if (raw === undefined || raw === '') return WINDOWS_STOP_WAIT_MS
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > WINDOWS_STOP_WAIT_MS) return WINDOWS_STOP_WAIT_MS
  return parsed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function ignore(reason: string): void {
  process.stderr.write(`tenant runner: ignored ipc (${reason})\n`)
}

let args = rawArgs
let env = process.env
let cwd = process.cwd()
try {
  const deploymentsFile = deploymentFileFromEnvironment()
  if (deploymentsFile !== undefined) {
    const tenantRoot = tenantRootFromDeploymentsFile(deploymentsFile)
    if (tenantRoot !== undefined) {
      const home = process.env.DSH_HOME
      if (home === undefined || home === '') throw new Error('tenant deployments: DSH_HOME is required when a registry exists')
      const launch = resolveTenantLaunch({
        deploymentsFile,
        tenantRoot,
        user: basename(resolve(home)),
        home: resolve(home),
        args: rawArgs,
        env: process.env,
        cwd: process.cwd(),
      })
      args = [...launch.args]
      env = launch.env
      cwd = launch.cwd
    }
  }
} catch (error) {
  process.stderr.write(`tenant runner: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}

// Own process group so a signal reaches dsh and the children it spawns.
// ponytail: a grandchild that calls setsid leaves the group; the deleted-login
// record outside the home is what still refuses that late directory.
const win = runnerPlatform() === 'win32'
let tenantJob: WindowsTenantJob | undefined
let child: ChildProcess | undefined
let stopping = false
let finished = false
let forced = false
let gracefulStopSent = false
let stopRequested = false
let retryTimer: NodeJS.Timeout | undefined
let retryDeadline: NodeJS.Timeout | undefined
let jobPoll: NodeJS.Timeout | undefined

function clearRetry(): void {
  clearInterval(retryTimer)
  clearTimeout(retryDeadline)
}

/** Tell the supervisor whether the dsh tree has exited, then exit with that status. */
function report(ok: boolean, code: number | null, graceful: boolean): void {
  if (finished) return
  finished = true
  clearRetry()
  clearInterval(jobPoll)
  const status = ok ? (code ?? 0) : 1
  const payload = { type: 'tenant-tree-exit', ok, code, graceful, ...(tenantJob === undefined ? {} : { scope: 'win32-job-v1' }) }
  try {
    if (typeof process.send === 'function') {
      process.send(payload, () => { process.exit(status) })
      setTimeout(() => { process.exit(status) }, 200).unref()
      return
    }
  } catch { /* the gateway is already gone */ }
  process.exit(status)
}

function forceKill(target: ChildProcess): void {
  if (target.pid === undefined) return
  forced = true
  if (tenantJob !== undefined) {
    // Exiting closes this runner's Job handle. A numeric child PID may have
    // been reused even if Node has not yet delivered its exit event.
    report(false, null, false)
    return
  }
  if (runnerPlatform() === 'win32') {
    spawnSync('taskkill', ['/PID', String(target.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    return
  }
  try {
    process.kill(-target.pid, 'SIGKILL')
  } catch {
    try { target.kill('SIGKILL') } catch { /* already gone */ }
  }
}

function posixTerm(target: ChildProcess): void {
  if (target.pid === undefined) return
  try {
    process.kill(-target.pid, 'SIGTERM')
  } catch {
    try { target.kill('SIGTERM') } catch { /* already gone */ }
  }
}

function sendGracefulStop(target: ChildProcess): void {
  if (gracefulStopSent) return
  const attempt = (): void => {
    if (gracefulStopSent || finished) return
    try {
      if (target.connected === true && target.send({ type: 'dsh-graceful-stop' }) !== false) {
        gracefulStopSent = true
        clearRetry()
      }
    } catch { /* still starting, or the channel is already gone */ }
  }
  attempt()
  if (gracefulStopSent) return
  retryTimer = setInterval(attempt, 20)
  retryDeadline = setTimeout(() => { clearInterval(retryTimer) }, 1_000)
  retryTimer.unref()
  retryDeadline.unref()
}

function watchExit(target: ChildProcess, killTimer: NodeJS.Timeout, giveUp: NodeJS.Timeout): void {
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    clearTimeout(killTimer)
    const settle = (): void => {
      try {
        if (tenantJob !== undefined && tenantJob.activeProcesses() !== 1) return
        clearTimeout(giveUp)
        report(true, code, !forced && code === 0 && signal === null)
      } catch (error) {
        process.stderr.write(`tenant runner: cannot confirm Windows tenant Job: ${String(error)}\n`)
        clearTimeout(giveUp)
        report(false, null, false)
      }
    }
    settle()
    if (!finished) { jobPoll = setInterval(settle, 25); jobPoll.unref() }
  }
  target.once('exit', onExit)
  if (target.exitCode !== null || target.signalCode !== null) onExit(target.exitCode, target.signalCode)
}

function stop(): void {
  const target = child
  if (stopping || target === undefined) return
  stopping = true
  if (target.pid === undefined) {
    report(false, null, false)
    return
  }
  if (runnerPlatform() === 'win32') {
    const wait = windowsStopWaitMs()
    const killTimer = setTimeout(() => { forceKill(target) }, wait)
    const giveUp = setTimeout(() => { report(false, null, false) }, wait + 500)
    killTimer.unref()
    watchExit(target, killTimer, giveUp)
    sendGracefulStop(target)
    return
  }
  posixTerm(target)
  const killTimer = setTimeout(() => { forceKill(target) }, POSIX_KILL_AFTER_MS)
  const giveUp = setTimeout(() => { report(false, null, false) }, POSIX_GIVE_UP_MS)
  killTimer.unref()
  watchExit(target, killTimer, giveUp)
}

function requestStop(): void {
  if (child === undefined) { stopRequested = true; return }
  stop()
}

function handleParent(message: unknown): void {
  if (!isRecord(message)) { ignore('not an object'); return }
  if (message.type !== 'tenant-stop') { ignore('unknown type'); return }
  const keys = Object.keys(message)
  if (keys.length !== 2 || typeof message.id !== 'string' || !STOP_ID.test(message.id)) {
    ignore('invalid tenant-stop')
    return
  }
  requestStop()
}

function handleChild(message: unknown): void {
  if (!isRecord(message) || message.type !== 'dsh-draining' || Object.keys(message).length !== 1) {
    ignore('invalid dsh message')
  }
}

process.on('message', handleParent)
process.on('disconnect', requestStop)
process.on('SIGTERM', requestStop)
process.on('SIGINT', requestStop)

if (win && process.platform === 'win32') {
  try {
    tenantJob = managed
      ? await startObservedJob(process.argv[3]!, process.argv[4]!, process.env.DSH_GATEWAY_TENANT_GENERATION!)
      : createWindowsTenantJob()
  } catch (error) {
    console.error('tenant runner: could not establish Windows tenant Job:', error)
    process.exit(1)
  }
}
if (managed && (!process.connected || stopRequested)) process.exit(1)
child = spawn(node, args, {
  stdio: win ? ['ignore', 'inherit', 'inherit', 'ipc'] : ['ignore', 'inherit', 'inherit'],
  env: win ? { ...env, DSH_PARENT_IPC_SHUTDOWN: '1' } : env,
  cwd,
  windowsHide: true,
  detached: !win,
})
child.on('message', handleChild)
child.once('error', error => {
  process.stderr.write(`tenant runner: ${error.message}\n`)
  if (!stopping) process.exit(1)
})
child.once('exit', (code: number | null) => {
  if (!stopping) process.exit(code ?? 1)
})
if (stopRequested) stop()
