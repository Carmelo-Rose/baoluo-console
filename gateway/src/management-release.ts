/** Verify that management definitions, application code, and deployment overlays ship together. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { GatewayConfig } from './config.ts'

/** Content hashes sealed by the runtime exporter, relative to their installation root. */
export interface ManagementRelease {
  schemaVersion: 1
  release: string
  runtimeFiles: Record<string, string>
  policyFiles: Record<string, string>
  composition: { patches: string[]; rolePatches: Record<string, string[]> }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hashes(value: unknown): value is Record<string, string> {
  return record(value) && Object.entries(value).every(([file, hash]) => file !== '' && typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))
}

/** Read a sealed release descriptor; missing or malformed descriptors refuse application startup. */
export function readManagementRelease(file: string): ManagementRelease {
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
  function paths(value: unknown): value is string[] { return Array.isArray(value) && value.every(path => typeof path === 'string') }
  if (!record(raw) || raw.schemaVersion !== 1 || typeof raw.release !== 'string' || !hashes(raw.runtimeFiles) || !hashes(raw.policyFiles)
    || !record(raw.composition) || !paths(raw.composition.patches) || !record(raw.composition.rolePatches)) {
    throw new Error(`management release: invalid descriptor ${file}`)
  }
  const rolePatches: Record<string, string[]> = {}
  for (const [role, files] of Object.entries(raw.composition.rolePatches)) {
    if (!paths(files)) throw new Error(`management release: invalid role overlays for ${role}`)
    rolePatches[role] = files
  }
  return { schemaVersion: 1, release: raw.release, runtimeFiles: raw.runtimeFiles, policyFiles: raw.policyFiles,
    composition: { patches: raw.composition.patches, rolePatches } }
}

/** Resolve a release inventory path while refusing paths outside its installation root. */
export function releaseFile(root: string, file: string): string {
  const target = resolve(root, file), rel = relative(root, target)
  if (isAbsolute(file) || rel === '' || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) {
    throw new Error(`management release: invalid inventory path ${file}`)
  }
  return target
}

/** SHA256 of the exact bytes shipped in one release file. */
export function fileHash(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/**
 * Reject missing, modified, or independently published management/application files.
 * @param config - Resolved runtime and deployment directories.
 * @returns The verified release identity.
 */
export function verifyManagementRelease(config: GatewayConfig): string {
  if (config.managementReleaseFile === undefined) throw new Error('management release: runtime descriptor is required')
  const manifest = readManagementRelease(config.managementReleaseFile)
  const required = [config.entitlementCatalogFile, config.featureCatalogFile, config.dshCli]
  if (config.unifiedStorage?.enabled && config.unifiedStorage.tenantPrincipals.length) {
    const patch = join(config.repoRoot, 'storage', config.unifiedStorage.previewOnly
      ? 'unified-storage-preview.patch.yml' : 'unified-storage-tenant.patch.yml')
    if (relative(patch, config.unifiedStorage.tenantPatch) !== '') {
      throw new Error('management release: tenant storage patch must belong to this runtime')
    }
    required.push(patch)
  }
  for (const file of required) {
    if (file === undefined || manifest.runtimeFiles[relative(config.repoRoot, file).replaceAll('\\', '/')] === undefined) {
      throw new Error(`management release: required runtime file is not sealed: ${file}`)
    }
  }
  const policyRoot = config.policyRoot ?? config.repoRoot
  const localPath = (file: string): string => relative(policyRoot, file).replaceAll('\\', '/')
  // The optional finance role is composed locally from member and a sealed
  // policy file. It is not part of the deployment YAML's role table.
  const declaredRoles = Object.entries(config.rolePatches).filter(([role]) => role !== 'finance' || config.financeRoleBase === undefined)
  const configured = { patches: config.patches.map(localPath), rolePatches: Object.fromEntries(declaredRoles
    .sort(([left], [right]) => left.localeCompare(right)).map(([role, files]) => [role, files.map(localPath)])) }
  const expected = { ...manifest.composition, rolePatches: Object.fromEntries(Object.entries(manifest.composition.rolePatches)
    .sort(([left], [right]) => left.localeCompare(right))) }
  if (JSON.stringify(configured) !== JSON.stringify(expected)) throw new Error('management release: configured composition differs from the exported deployment')
  for (const file of [...config.patches, ...Object.values(config.rolePatches).flat()]) {
    if (manifest.policyFiles[relative(policyRoot, file).replaceAll('\\', '/')] === undefined) {
      throw new Error(`management release: deployment overlay is not sealed: ${file}`)
    }
  }
  for (const [root, files] of [[config.repoRoot, manifest.runtimeFiles], [policyRoot, manifest.policyFiles]] as const) {
    for (const [file, expected] of Object.entries(files)) {
      if (fileHash(releaseFile(root, file)) !== expected) throw new Error(`management release: file changed after export: ${file}`)
    }
  }
  return manifest.release
}
