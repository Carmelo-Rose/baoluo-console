/** Build the management inventory from the same DSH build and Baoluo policies as the application. */
import { createHash } from 'node:crypto'
import { copyFileSync, globSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import yaml from 'js-yaml'
import { fileHash, verifyManagementRelease } from '../dist/management-release.js'

const jsType = new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: text => ({ expression: text }) })
const schema = yaml.JSON_SCHEMA.extend(jsType)

/** Shared, role, and fixed administrator overlays selected by this deployment. */
export function policyCompositionFiles(policy) {
  const config = yaml.load(readFileSync(join(policy, 'gateway.config.yaml'), 'utf8'))
  const patches = config.harness?.patches ?? [], roles = Object.values(config.harness?.rolePatches ?? {}).flat()
  return [...new Set([...patches, ...roles, 'model-selection-policy.cordis.patch.yml', 'admin-surfaces.cordis.patch.yml'])]
    .map(file => resolve(policy, file))
}

/** Resolve Loader plugin rows, retaining every named row even when initially disabled. */
export function compositionRows(files) {
  const rows = new Map()
  function visit(entries) {
    if (!Array.isArray(entries)) return
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue
      if (typeof entry.id === 'string' && typeof entry.name === 'string' && entry.insert === undefined) rows.set(entry.id, entry.name)
      visit(entry.insert)
      visit(entry.config)
    }
  }
  for (const file of files) visit(yaml.load(readFileSync(file, 'utf8'), { schema }))
  return rows
}

/** Reject unmanaged deployment rows and composer contributions absent from the operator's feature list. */
export function assertManagementCoverage(features, composition, businessRows, composerPackages) {
  const managed = new Set(features.features.flatMap(feature => feature.rows))
  const unmanaged = new Set((features.unmanagedRows ?? []).map(row => row.id))
  const missing = []
  for (const row of businessRows.keys()) if (!managed.has(row) && !unmanaged.has(row)) missing.push(row)
  for (const [row, name] of composition) {
    if (composerPackages.has(name) && !managed.has(row)) missing.push(row)
  }
  for (const feature of features.features) {
    for (const row of feature.rows) if (!composition.has(row)) throw new Error(`management coverage: ${feature.id} names absent Loader row ${row}`)
  }
  for (const row of features.unmanagedRows ?? []) {
    if (!row.reason?.trim() || !businessRows.has(row.id) || managed.has(row.id)) throw new Error(`management coverage: invalid infrastructure exception ${row.id}`)
  }
  if (missing.length) throw new Error(`management coverage: declare business features for ${[...new Set(missing)].join(', ')}`)
}

/** Check source declarations before packaging; the DSH generator checks every declared entitlement key. */
export async function prepareManagementSource(source, policy) {
  const result = spawnSync(process.execPath, ['--import', 'tsx/esm', 'scripts/gen-entitlement-catalog.ts', '--check'], { cwd: source, encoding: 'utf8', windowsHide: true })
  if (result.error || result.status !== 0) throw new Error(`management catalog validation failed: ${result.error?.message ?? result.stderr}`)
  const { scanSlotFiles, slotRegistrations } = await import(pathToFileURL(join(source, 'scripts/slot-walk.ts')))
  const composerPackages = new Set(scanSlotFiles(source, ['packages/*/*/src/**/*.ts', 'packages/*/*/src/**/*.tsx'])
    .flatMap(slotRegistrations).filter(row => row.key === 'conversation.input.left').map(row => row.package))
  const business = policyCompositionFiles(policy)
  const files = [join(source, 'packages/bundle/base/cordis.patch.yml'), join(source, 'packages/bundle/web-app/cordis.patch.yml'), ...business]
  const features = yaml.load(readFileSync(join(policy, 'features.yaml'), 'utf8'))
  assertManagementCoverage(features, compositionRows(files), compositionRows(business), composerPackages)
  const ts = createRequire(join(source, 'package.json'))('typescript')
  const generator = ts.createSourceFile('catalog.ts', readFileSync(join(source, 'scripts/gen-entitlement-catalog.ts'), 'utf8'), ts.ScriptTarget.Latest, true)
  const imports = new Map(), catalogBindings = []
  for (const statement of generator.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    const bindings = statement.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    const parts = statement.moduleSpecifier.text.replace(/^\.\.\//, '').split('/')
    if (parts[0] !== 'packages' || parts[3] !== 'src') continue
    const packageName = JSON.parse(readFileSync(join(source, ...parts.slice(0, 3), 'package.json'), 'utf8')).name
    for (const binding of bindings.elements) imports.set(binding.name.text, {
      packageName, file: parts.slice(4).join('/') === 'index.ts' ? 'lib/index.js' : 'lib/types/' + parts.slice(4).join('/').replace(/\.ts$/, '.js'),
      exportName: binding.propertyName?.text ?? binding.name.text,
    })
  }
  for (const statement of generator.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (declaration.name.getText(generator) !== 'KEY_VOCABULARIES') continue
      if (!declaration.initializer || !ts.isObjectLiteralExpression(declaration.initializer)) throw new Error('management catalog: KEY_VOCABULARIES must list exported consumer constants')
      for (const property of declaration.initializer.properties) {
        if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.initializer)) throw new Error('management catalog: every key must use an exported consumer constant')
        const binding = imports.get(property.initializer.text)
        if (!binding) throw new Error(`management catalog: no installed consumer binding for ${property.name.getText(generator)}`)
        catalogBindings.push({ key: property.name.text, ...binding })
      }
    }
  }
  const catalog = JSON.parse(readFileSync(join(source, 'docs/entitlement-catalog.json'), 'utf8'))
  if (catalogBindings.length !== catalog.keys.length) throw new Error('management catalog: every key needs an installed consumer binding')
  const config = yaml.load(readFileSync(join(policy, 'gateway.config.yaml'), 'utf8'))
  const composition = { patches: config.harness?.patches ?? [], rolePatches: config.harness?.rolePatches ?? {} }
  return { composerPackages, features, catalogBindings, composition }
}

/** Check every generated option list against its installed consumer's compiled declaration. */
export async function assertInstalledVocabularies(runtime, bindings, catalog) {
  for (const binding of bindings) {
    const module = await import(pathToFileURL(join(runtime, 'node_modules', binding.packageName, binding.file)))
    const entry = catalog.keys.find(entry => entry.key === binding.key)
    if (!Array.isArray(module[binding.exportName]) || JSON.stringify(module[binding.exportName]) !== JSON.stringify(entry?.values)) {
      throw new Error(`management catalog: installed consumer differs for ${binding.key}; rebuild and export the same source revision`)
    }
  }
}

/** Seal installed application files and management definitions; release.json is written only after validation. */
export async function sealManagement(source, runtime, policy, prepared, clientBuild) {
  const management = join(runtime, 'management')
  mkdirSync(management, { recursive: true })
  copyFileSync(join(source, 'docs/entitlement-catalog.json'), join(management, 'entitlement-catalog.json'))
  copyFileSync(join(policy, 'features.yaml'), join(management, 'features.yaml'))
  await assertInstalledVocabularies(runtime, prepared.catalogBindings, JSON.parse(readFileSync(join(management, 'entitlement-catalog.json'), 'utf8')))
  const installed = [join(runtime, 'node_modules/@deepseek-ai/dsh-base/cordis.patch.yml'), join(runtime, 'node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml')]
  const business = policyCompositionFiles(policy)
  assertManagementCoverage(prepared.features, compositionRows([...installed, ...business]), compositionRows(business), prepared.composerPackages)
  const runtimePaths = ['management/entitlement-catalog.json', 'management/features.yaml', 'package-lock.json',
    ...globSync(['storage/unified-storage-*.patch.yml', 'node_modules/@deepseek-ai/dsh-unified-storage/profile/*',
      'node_modules/@deepseek-ai/*/package.json', 'node_modules/@deepseek-ai/*/lib/**/*',
      'node_modules/@deepseek-ai/*/dist/**/*', 'node_modules/@deepseek-ai/*/cordis.patch.yml',
      'node_modules/@deepseek-ai/dsh-web-app/cua.patch.yml',
      'node_modules/@deepseek-ai/dsh-cua-windows/native/bin/*/dsh-cua-windows.exe',
      'node_modules/@deepseek-ai/dsh-cua-windows/native/bin/*/System.Text.Json.dll'], { cwd: runtime })
      .filter(file => statSync(join(runtime, file)).isFile()).map(file => file.replaceAll('\\', '/'))]
  const policyPaths = globSync(['package.json', 'dist/*.js', '*.yml', 'bundle/**/*.yml', 'roles/*.yml'], { cwd: policy })
    .map(file => file.replaceAll('\\', '/')).sort()
  const runtimeFiles = Object.fromEntries([...new Set(runtimePaths)].sort().map(file => [file, fileHash(join(runtime, file))]))
  const policyFiles = Object.fromEntries(policyPaths.map(file => [file, fileHash(join(policy, file))]))
  const composition = prepared.composition
  const release = createHash('sha256').update(JSON.stringify({ runtimeFiles, policyFiles, clientBuild, composition })).digest('hex')
  writeFileSync(join(management, 'release.json'), JSON.stringify({ schemaVersion: 1, release, runtimeFiles, policyFiles, composition }, null, 2) + '\n')
  verifyManagementRelease({ repoRoot: runtime, policyRoot: policy, managementReleaseFile: join(management, 'release.json'),
    entitlementCatalogFile: join(management, 'entitlement-catalog.json'), featureCatalogFile: join(management, 'features.yaml'),
    dshCli: join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), patches: composition.patches.map(file => resolve(policy, file)),
    rolePatches: Object.fromEntries(Object.entries(composition.rolePatches).map(([role, files]) => [role, files.map(file => resolve(policy, file))])) })
  return release
}
