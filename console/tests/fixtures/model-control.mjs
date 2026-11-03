import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadGatewayConfig } from '../../../gateway/src/config.ts'
import { createModelControl } from '../../../gateway/src/model-control.ts'

const root = realpathSync.native(process.argv[2])
const configFile = join(root, 'gateway.yaml')
const serviceKey = join(root, 'service.key')
const tenantRoot = join(root, 'tenants')
const release = join(root, 'release')
const cli = join(release, 'cli.js')
mkdirSync(tenantRoot, { recursive: true })
mkdirSync(release, { recursive: true })
writeFileSync(serviceKey, 'fixture-model-control-key-longer-than-32')
writeFileSync(configFile, `tenants:\n  root: '${tenantRoot.replaceAll('\\', '/')}'\ninternalAdmin:\n  credentialFile: '${serviceKey.replaceAll('\\', '/')}'\n`)
writeFileSync(cli, '// candidate')
const config = loadGatewayConfig(configFile)
config.internalAdmin.port = 0
config.usersFile = join(root, 'users.yaml')
config.consoleSettingsFile = join(root, 'settings.yaml')
config.consoleStateFile = join(root, 'state.yaml')
config.loginLinksFile = join(root, 'links.json')
config.auditFile = join(root, 'audit.jsonl')
config.publishedDir = join(root, 'published')
config.consoleOverlayDir = ''
config.tenantDeploymentsFile = join(root, 'tenant-deployments.json')
config.dshCli = cli
writeFileSync(config.usersFile, 'users:\n  - name: test\n    role: member\n')
writeFileSync(config.tenantDeploymentsFile, JSON.stringify({ version: 1, revision: 1, tenantRoot,
  releases: { stable: { repoRoot: release, cli, cliSha256: createHash('sha256').update('// candidate').digest('hex'), patches: {} } },
  policies: {}, assignments: {}, defaults: { newTenants: null } }))
const server = createModelControl(config, 'stable')
await server.listen()
console.log(server.server.address().port)
