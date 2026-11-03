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

const child = spawn(node, args, { stdio: ['ignore', 'inherit', 'inherit'], env, cwd, windowsHide: true })
let stopping = false
function stop(): void {
  if (stopping) return
  stopping = true
  if (child.pid !== undefined) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {stdio:'ignore',windowsHide:true})
    else child.kill('SIGTERM')
  }
  process.exit(0)
}
process.on('disconnect', stop)
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
child.once('error', error => { stopping = true; process.stderr.write(`tenant runner: ${error.message}\n`); process.exit(1) })
child.once('exit', code => { stopping = true; process.exit(code ?? 1) })
