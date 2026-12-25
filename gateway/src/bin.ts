/**
 * Entry point for the standalone Baoluo Gateway.
 *
 *   node dist/bin.js serve
 *   node dist/bin.js adduser <name> [password] [--role <role>]
 *   node dist/bin.js link <name> [--display <姓名>] [--role <role>] [--host <host:port>]
 *   node dist/bin.js users
 *
 * WHAT THIS IS. One `dsh web` process per logged-in user, each with its own
 * DSH_HOME under the tenant root. Sessions, workspaces, settings and
 * attachments are isolated because the processes are; the harness is unmodified.
 *
 * WHAT THIS IS NOT. A security boundary. Every backend runs as the SAME Windows
 * account, and the Windows ACL sandbox restricts writes, not reads. A user who
 * asks their agent to read another tenant's directory will succeed. API keys are
 * inherited from this process's environment and are readable by every agent, so
 * usage cannot be attributed per person. Real isolation needs one Windows account
 * per user plus CreateProcessAsUser; supervisor.ts is where that would go.
 *
 * Traffic is plain HTTP: cookies and prompts cross the LAN in the clear.
 */

import { listenForWindowsStop, requestWindowsStop } from './windows-stop.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { networkInterfaces } from 'node:os'
import { createInterface } from 'node:readline/promises'
import { loadGatewayConfig } from './config.ts'
import { Gateway } from './server.ts'
import { loadOrCreateSecret } from './session-cookie.ts'
import { consoleRoleBases, loadConsoleState, syncGeneratedOverlays } from './admin-entitlements.ts'
import { initializeModelPolicy } from './admin-models.ts'
import { assertFeaturesComposed, loadFeatureCatalog } from './admin-features.ts'
import { issueLoginCredentials, LOGIN_LINK_PATH } from './login-links.ts'
import { ensureUser, loadUsers, upsertUser } from './users.ts'
import { acquireTenantRoot } from './tenant-root-lease.ts'
import { canonicalTenantRoot } from './luopan-holds.ts'

const USAGE = `Baoluo Gateway

  serve                      run the gateway (default)
  stop                       request graceful Windows shutdown and wait for root release
  adduser <name> [password] [--role <role>]
                             add or reset a user in users.yaml; --role sets the
                             business entitlement role; Console administrator
                             accounts are initialized separately in Console
  link <name> [--display <姓名>] [--role <role>] [--host <host:port>]
                             add <name> as a password-free user when missing,
                             set initial password 111111 if no password is set,
                             then print a one-time login link and account details
  users                      list the configured login names
`

async function promptPassword(): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    // Echoed: this is an operator-side admin command, not a login prompt.
    return (await rl.question('password (visible as you type): ')).trim()
  } finally {
    rl.close()
  }
}

/** Positionals with each `--<flag> <value>` / `--<flag>=<value>` in `flags` lifted out. */
function takeFlags(args: readonly string[], flags: readonly string[]): { positionals: string[]; values: Map<string, string> } {
  const positionals: string[] = []
  const values = new Map<string, string>()
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === undefined) continue
    const flag = flags.find(name => arg === `--${name}` || arg.startsWith(`--${name}=`))
    if (flag === undefined) {
      positionals.push(arg)
      continue
    }
    if (arg.startsWith(`--${flag}=`)) {
      values.set(flag, arg.slice(`--${flag}=`.length))
      continue
    }
    const value = args[index + 1]
    if (value === undefined) throw new Error(`gateway: --${flag} needs a value`)
    values.set(flag, value)
    index += 1
  }
  return { positionals, values }
}

/** `adduser` positionals with `--role <role>` / `--role=<role>` lifted out. */
function takeRoleFlag(args: readonly string[]): { positionals: string[]; role?: string } {
  const { positionals, values } = takeFlags(args, ['role'])
  const role = values.get('role')
  return { positionals, ...role === undefined ? {} : { role } }
}

/** A new row must not be given a home a previous delete failed to erase. */
function leftoverHome(config: ReturnType<typeof loadGatewayConfig>, name: string): boolean {
  if (loadUsers(config.usersFile).has(name)) return false
  if (!existsSync(join(config.tenantRoot, name))) return false
  process.stderr.write(`gateway: refusing to recreate ${name}: the previous home could not be deleted\n`)
  return true
}

/** The address a LAN colleague most likely reaches this machine at: a private IPv4, else any external one. */
function lanAddress(): string | undefined {
  const addresses = Object.values(networkInterfaces())
    .flatMap(entries => entries ?? [])
    .filter(entry => entry.family === 'IPv4' && !entry.internal)
    .map(entry => entry.address)
  return addresses.find(address => address.startsWith('192.168.')) ?? addresses[0]
}

async function link(args: readonly string[]): Promise<number> {
  const config = loadGatewayConfig()
  const { positionals, values } = takeFlags(args, ['display', 'role', 'host'])
  const name = positionals[0]
  if (name === undefined) {
    process.stderr.write('gateway: link needs a login name\n')
    return 2
  }
  const role = values.get('role')
  if (role !== undefined) {
    // The operator channel, like `adduser --role`: no admin check, because it
    // is how the first admin comes to exist. The role must still resolve, or
    // their backend would refuse to start.
    const known = new Set([...Object.keys(config.rolePatches), ...consoleRoleBases(loadConsoleState(config)).keys()])
    if (known.size > 0 && !known.has(role)) {
      process.stderr.write(`gateway: role ${JSON.stringify(role)} is not defined; known roles are ${[...known].sort().join(', ')}\n`)
      return 2
    }
  }
  if (leftoverHome(config, name)) return 2
  const displayName = values.get('display')
  const existed = ensureUser(config.usersFile, name, {
    ...displayName === undefined ? {} : { displayName },
    ...role === undefined ? {} : { role },
  })
  const { token, expiresAt, initialPassword } = await issueLoginCredentials(config, name)
  const host = values.get('host') ?? `${lanAddress() ?? 'localhost'}:${String(config.listenPort)}`
  process.stdout.write(`gateway: ${existed ? 'updated' : 'added'} ${name} in ${config.usersFile}\n`)
  process.stdout.write(`gateway: account ${name}; ${initialPassword === null ? 'existing password preserved' : `initial password ${initialPassword}`}\n`)
  process.stdout.write(`gateway: one-time login link, valid until ${new Date(expiresAt).toLocaleString()}:\n`)
  process.stdout.write(`http://${host}${LOGIN_LINK_PATH}?t=${token}\n`)
  return 0
}

async function adduser(args: readonly string[]): Promise<number> {
  const config = loadGatewayConfig()
  const { positionals, role } = takeRoleFlag(args)
  const name = positionals[0]
  if (name === undefined) {
    process.stderr.write('gateway: adduser needs a login name\n')
    return 2
  }
  if (leftoverHome(config, name)) return 2
  const password = positionals[1] ?? await promptPassword()
  const replaced = await upsertUser(config.usersFile, name, password, role)
  process.stdout.write(`gateway: ${replaced ? 'reset password for' : 'added'} ${name} in ${config.usersFile}\n`)
  if (role !== undefined) {
    const admin = config.adminRoles.includes(role) ? ' (a business administrator role; Console login is independent)' : ''
    process.stdout.write(`gateway: their entitlement role is ${role}${admin}\n`)
  }
  process.stdout.write(`gateway: their home will be ${config.tenantRoot}\\${name}\n`)
  return 0
}

function listUsers(): number {
  const config = loadGatewayConfig()
  const users = loadUsers(config.usersFile)
  if (users.size === 0) {
    process.stdout.write(`gateway: no users yet in ${config.usersFile}; run "adduser <name>"\n`)
    return 0
  }
  for (const name of [...users.keys()].sort()) process.stdout.write(`${name}\n`)
  return 0
}

async function serve(): Promise<number> {
  const loaded = loadGatewayConfig()
  const lease = acquireTenantRoot(loaded.tenantRoot)
  const config = { ...loaded, tenantRoot: lease.root }
  let features: ReturnType<typeof loadFeatureCatalog>
  let users: ReturnType<typeof loadUsers>
  let gateway: Gateway
  try {
    if (canonicalTenantRoot(loaded.tenantRoot) !== lease.root) throw new Error('gateway tenant root alias changed')
    lease.assertIdentity()
    initializeModelPolicy(config)
    // Before any backend spawns, verify the feature composition.
    features = loadFeatureCatalog(config)
    assertFeaturesComposed(config, features)
    lease.assertIdentity()
    const secret = loadOrCreateSecret(config.secretFile)
    users = loadUsers(config.usersFile)
    gateway = new Gateway(config, secret, lease)
  } catch (error) { lease(); throw error }
  if (users.size === 0) {
    process.stderr.write(`gateway: warning — no users in ${config.usersFile}; nobody can sign in yet\n`)
  }
  await gateway.listen()
  // Claim both listeners before regenerating shared deployment files.
  try { lease.assertIdentity(); syncGeneratedOverlays(config, features) }
  catch (error) { gateway.close(); throw error }
  const shown = config.listenHost === '0.0.0.0' ? 'this machine\'s LAN address' : config.listenHost
  process.stdout.write(`gateway: listening on http://${config.listenHost}:${String(config.listenPort)} (share ${shown}:${String(config.listenPort)})\n`)
  process.stdout.write(`gateway: tenants under ${config.tenantRoot}; ${String(users.size)} user(s) configured\n`)
  process.stdout.write(`gateway: backends run from ${config.repoRoot} on 127.0.0.1:${String(config.basePort)}+\n`)
  process.stdout.write('gateway: convenience isolation only — one Windows account backs every tenant\n')
  let stopping = false
  const stop = (signal: string): void => {
    if (stopping) return
    stopping = true
    process.stdout.write(`\ngateway: ${signal} received, stopping backends\n`)
    // Close code 1012 goes to every browser first. Give the frames a moment to
    // leave before the sockets are destroyed and the process exits.
    gateway.announceRestart()
    setTimeout(() => {
      try { gateway.close() } catch (error) {
        stopping = false
        console.error(`gateway: shutdown refused because a stop record could not be persisted: ${String(error)}`)
        return
      }
      void gateway.awaitShutdown().finally(() => { process.exit(0) })
    }, 250)
  }
  if (process.platform === 'win32') {
    try { listenForWindowsStop(config.tenantRoot, () => stop('operator request')) }
    catch (error) { console.error('gateway: local stop unavailable', error) }
  }
  process.on('SIGINT', () => { stop('SIGINT') })
  process.on('SIGTERM', () => { stop('SIGTERM') })
  // The listener keeps the process alive.
  return new Promise<number>(() => {})
}

async function main(): Promise<number> {
  const [command = 'serve', ...args] = process.argv.slice(2)
  switch (command) {
    case 'serve': return serve()
    case 'stop': return requestWindowsStop(loadGatewayConfig().tenantRoot)
    case 'adduser': return adduser(args)
    case 'link': return link(args)
    case 'users': return listUsers()
    case '--help': case '-h': case 'help':
      process.stdout.write(USAGE)
      return 0
    default:
      process.stderr.write(`gateway: unknown command ${JSON.stringify(command)}\n\n${USAGE}`)
      return 2
  }
}

main().then((code) => {
  process.exitCode = code
}, (error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
