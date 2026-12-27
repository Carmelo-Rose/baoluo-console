/** Deployment preflight for an exported Baoluo runtime and its matching Gateway policies. */
import { dirname, resolve, join } from 'node:path'
import { readFileSync } from 'node:fs'
import yaml from 'js-yaml'
import { verifyManagementRelease } from '../dist/management-release.js'
const [runtimeArg, policyArg = '.', configArg] = process.argv.slice(2)
if (!runtimeArg) throw new Error('usage: npm run verify:management -- <runtime> [gateway release] [deployment config]')
const runtime = resolve(runtimeArg), policy = resolve(policyArg)
const configured = yaml.load(readFileSync(configArg ? resolve(configArg) : join(policy, 'gateway.config.yaml'), 'utf8'))
const composition = { patches: configured.harness?.patches ?? [], rolePatches: configured.harness?.rolePatches ?? {} }
const storage = configured.unifiedStorage
let unifiedStorage
if (storage?.enabled && storage.tenantPrincipals?.length) {
  if (!storage.tenantPatch) throw new Error('Missing tenant storage patch')
  const tenantPatch = storage.tenantPatch === '@runtime' ? join(runtime, 'storage', storage.previewOnly === true
    ? 'unified-storage-preview.patch.yml' : 'unified-storage-tenant.patch.yml')
    : resolve(configArg ? dirname(resolve(configArg)) : policy, storage.tenantPatch)
  unifiedStorage = { ...storage, tenantPatch }
}
const release = verifyManagementRelease({ repoRoot: runtime, policyRoot: policy,
  unifiedStorage,
  managementReleaseFile: join(runtime, 'management/release.json'),
  entitlementCatalogFile: join(runtime, 'management/entitlement-catalog.json'), featureCatalogFile: join(runtime, 'management/features.yaml'),
  dshCli: join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), patches: composition.patches.map(file => resolve(policy, file)),
  rolePatches: Object.fromEntries(Object.entries(composition.rolePatches).map(([role, files]) => [role, files.map(file => resolve(policy, file))])) })
console.log(`management release verified: ${release}`)
