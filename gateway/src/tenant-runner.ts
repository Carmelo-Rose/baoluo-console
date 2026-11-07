/** Stop the installed DSH process tree when the owning Gateway disappears. */
import { spawn, spawnSync } from 'node:child_process'
import { basename, dirname, join, resolve } from 'node:path'
import { resolveTenantLaunch, tenantRootFromDeploymentsFile } from './tenant-deployments.ts'

const [node, ...rawArgs] = process.argv.slice(2)
if (!node || !process.send) throw new Error('tenant runner requires a Gateway IPC owner and Node executable')

function deploymentFileFromEnvironment(): string | undefined {
  const explicit = process.env.DSH_TENANT_DEPLOYMENTS_FILE
  if (explicit !== undefined && explicit !== '') return resolve(explicit)
  const routingFile = process.env.DSH_MODEL_ROUTING_FILE
  if (routingFile === undefined || routingFile === '') return undefined
  return join(dirname(resolve(routingFile)), 'tenant-deployments.json')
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
const child = spawn(node, args, {
  stdio: ['ignore', 'inherit', 'inherit'], env, cwd, windowsHide: true,
  detached: process.platform !== 'win32',
})
let stopping = false
let finished = false
// Under the supervisor's 10s wait: SIGTERM, then SIGKILL, then give up.
const KILL_AFTER_MS = 8_000
const GIVE_UP_MS = 9_000

function signalTree(force: boolean): void {
  if (child.pid === undefined) return
  if (process.platform === 'win32') {
    const taskkillArgs = ['/PID', String(child.pid), '/T']
    if (force) taskkillArgs.push('/F')
    spawnSync('taskkill', taskkillArgs, { stdio: 'ignore', windowsHide: true })
    return
  }
  const signal = force ? 'SIGKILL' : 'SIGTERM'
  try {
    process.kill(-child.pid, signal)
  } catch {
    try { child.kill(signal) } catch { /* already gone */ }
  }
}

/** Tell the supervisor whether the dsh tree has exited, then exit with that status. */
function report(ok: boolean, code: number | null): void {
  if (finished) return
  finished = true
  const status = ok ? (code ?? 0) : 1
  const payload = { type: 'tenant-tree-exit', ok, code }
  try {
    if (typeof process.send === 'function') {
      process.send(payload, () => { process.exit(status) })
      setTimeout(() => { process.exit(status) }, 200).unref()
      return
    }
  } catch { /* the gateway is already gone */ }
  process.exit(status)
}

function stop(): void {
  if (stopping) return
  stopping = true
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    report(child.exitCode !== null || child.signalCode !== null, child.exitCode)
    return
  }
  signalTree(false)
  const killTimer = setTimeout(() => { signalTree(true) }, KILL_AFTER_MS)
  const giveUp = setTimeout(() => { report(false, null) }, GIVE_UP_MS)
  killTimer.unref()
  child.once('exit', (code: number | null) => {
    clearTimeout(killTimer)
    clearTimeout(giveUp)
    report(true, code)
  })
}

process.on('disconnect', stop)
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
child.once('error', error => {
  process.stderr.write(`tenant runner: ${error.message}\n`)
  if (!stopping) process.exit(1)
})
child.once('exit', (code: number | null) => {
  if (!stopping) process.exit(code ?? 1)
})
