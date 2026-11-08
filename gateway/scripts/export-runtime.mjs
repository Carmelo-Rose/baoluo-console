/** Pack the validated deployment build and install it outside the DSH workspace. */
import { createHash } from 'node:crypto'
import { globSync, mkdirSync, readFileSync, writeFileSync, readdirSync, copyFileSync, existsSync } from 'node:fs'
import { join, resolve, basename, isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { prepareManagementSource, sealManagement } from './prepare-management.mjs'
import { parseTarget, selectPlatformPackages } from './platform-deps.mjs'

const WEB_FRONTEND = '@deepseek-ai/dsh-web-frontend'

export function assertWebFrontendLock(runtime) {
  const lock = JSON.parse(readFileSync(join(runtime, 'package-lock.json'), 'utf8'))
  const spec = lock.packages?.['']?.dependencies?.[WEB_FRONTEND]
  const entry = lock.packages?.[`node_modules/${WEB_FRONTEND}`]
  if (typeof spec !== 'string' || !spec.startsWith('file:tarballs/') || typeof entry?.resolved !== 'string' || !entry.resolved.startsWith('file:tarballs/')) {
    throw new Error('web frontend lock must resolve to the packed tarball')
  }
  if (/https?:/i.test(entry.resolved) || /registry\.npmjs\.org/i.test(entry.resolved)) throw new Error('web frontend lock points at the registry')
  const tarball = join(runtime, entry.resolved.slice('file:'.length))
  if (!existsSync(tarball)) throw new Error('web frontend tarball is missing from the runtime')
  if (typeof entry.integrity !== 'string' || !entry.integrity.startsWith('sha512-')) throw new Error('web frontend lock is missing sha512 integrity')
  const actual = `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`
  if (entry.integrity !== actual) throw new Error('web frontend integrity does not match the packed tarball')
}

function run(args, cwd) {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, args, { cwd, stdio: 'inherit' })
    child.on('exit', code => code === 0 ? done() : reject(new Error(`artifact command failed (${code}): ${basename(args[0])}`)))
  })
}

async function packMembers(source, tarballs) {
  const manifests = globSync([
    'packages/*/*/package.json',
    'apps/cli/package.json',
    'apps/web/package.json',
    'vendor/*/package.json',
    'native/system/package.json',
  ], { cwd: source })
  const members = manifests.map(file => ({ file, manifest: JSON.parse(readFileSync(join(source, file), 'utf8')) }))
    .filter(({ manifest }) => manifest.name?.startsWith('@deepseek-ai/') && !manifest.name.includes('test-'))
  if (!members.some(({ manifest }) => manifest.name === WEB_FRONTEND)) throw new Error(`export requires ${WEB_FRONTEND} from apps/web`)
  const pnpm = join(source, 'node_modules/pnpm/bin/pnpm.cjs')
  let index = 0
  const pack = async () => {
    while (index < members.length) {
      const member = members[index++]
      const tarball = `${member.manifest.name.replace('@', '').replace('/', '-')}-${member.manifest.version}.tgz`
      await run([pnpm, '--ignore-workspace', 'pack', '--out', join(tarballs, tarball)], join(source, member.file, '..'))
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, members.length) }, pack))
  return members
}

function dependencyMap(tarballs, members, target) {
  const selected = selectPlatformPackages(members.map(({ manifest }) => manifest), target)
  const dependencies = {}
  const optionalDependencies = {}
  for (const file of readdirSync(tarballs).filter(file => file.endsWith('.tgz')).sort()) {
    const name = members.find(({ manifest }) => file === `${manifest.name.replace('@', '').replace('/', '-')}-${manifest.version}.tgz`)?.manifest.name
    if (!name) throw new Error(`unknown tarball ${file}`)
    if (selected.omitted.includes(name)) continue
    const spec = `file:tarballs/${file}`
    if (selected.optionalDependencies.includes(name)) optionalDependencies[name] = spec
    else dependencies[name] = spec
  }
  return { dependencies, optionalDependencies }
}

function runtimeManifest(dependencies, optionalDependencies) {
  const ordered = Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  const body = { name: 'baoluo-dsh-runtime', version: '1.0.0', private: true, type: 'module', dependencies: ordered }
  if (Object.keys(optionalDependencies).length > 0) {
    body.optionalDependencies = Object.fromEntries(Object.entries(optionalDependencies).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  }
  return JSON.stringify(body, null, 2)
}

function writeRuntime(output, tarballs, members, bundleTarball, versions, record, target) {
  const { dependencies, optionalDependencies } = dependencyMap(tarballs, members, target)
  writeFileSync(join(output, 'package.json'), runtimeManifest(dependencies, optionalDependencies))
  const bundleFile = basename(bundleTarball)
  copyFileSync(bundleTarball, join(tarballs, bundleFile))
  dependencies['baoluo-deployment-bundle'] = `file:tarballs/${bundleFile}`
  writeFileSync(join(output, 'package.json'), runtimeManifest(dependencies, optionalDependencies))
  writeFileSync(join(output, 'provenance.json'), JSON.stringify({
    upstream: 'deepseek-ai/deepseek-harness',
    clientBuild: record,
    versions,
    packed: readdirSync(tarballs).filter(file => file.endsWith('.tgz')).sort().map(file => ({
      file,
      sha256: createHash('sha256').update(readFileSync(join(tarballs, file))).digest('hex'),
    })),
  }, null, 2))
}

async function packRuntime(source, output, bundleTarball, target) {
  if (existsSync(output)) throw new Error(`runtime output already exists: ${output}; use a new release directory`)
  const policy = resolve(import.meta.dirname, '..')
  const prepared = await prepareManagementSource(source, policy)
  const { readClientBuildRecord } = await import(pathToFileURL(join(source, 'scripts/client-build-environment.ts')).href)
  const record = readClientBuildRecord(source)
  const tarballs = join(output, 'tarballs')
  mkdirSync(tarballs, { recursive: true })
  const members = await packMembers(source, tarballs)
  const versions = Object.fromEntries(members.map(({ manifest }) => [manifest.name, manifest.version]).sort(([a], [b]) => a < b ? -1 : 1))
  writeRuntime(output, tarballs, members, bundleTarball, versions, record, target)
  return { prepared, record, policy }
}

function inputs(prepared, record) {
  return {
    schemaVersion: 1,
    clientBuild: record,
    composerPackages: [...prepared.composerPackages].sort(),
    features: prepared.features,
    catalogBindings: prepared.catalogBindings,
    composition: prepared.composition,
  }
}

function strict(value, label) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.split('/').includes('..')) throw new Error(`${label} must be an absolute path`)
  return value
}

function flags(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) throw new Error(`unexpected argument ${token}`)
    const key = token.slice(2)
    const value = argv[++i]
    if (value === undefined) throw new Error(`${token} requires a value`)
    if (out[key] !== undefined) throw new Error(`duplicate ${token}`)
    out[key] = value
  }
  return out
}

function required(got, key) {
  if (got[key] === undefined) throw new Error(`--${key} is required`)
  return strict(got[key], `--${key}`)
}

function rejectCheckout(dir, label) {
  if (existsSync(join(dir, '.git')) || existsSync(join(dir, 'pnpm-workspace.yaml')) || existsSync(join(dir, 'packages'))) {
    throw new Error(`${label} must not be a source checkout`)
  }
}

function takeTarget(argv) {
  const rest = []
  let target
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== '--target') { rest.push(argv[i]); continue }
    if (target !== undefined) throw new Error('duplicate --target')
    target = argv[++i]
    if (target === undefined) throw new Error('--target requires a value')
  }
  return { rest, target: parseTarget(target ?? `${process.platform}-${process.arch}`) }
}

async function prepare(argv) {
  const { rest, target } = takeTarget(argv)
  const got = flags(rest)
  const source = required(got, 'source')
  const output = required(got, 'output')
  const bundle = required(got, 'bundle')
  const kit = required(got, 'kit')
  for (const key of Object.keys(got)) if (!['source', 'output', 'bundle', 'kit'].includes(key)) throw new Error(`unexpected --${key}`)
  if (existsSync(kit)) throw new Error(`build kit already exists: ${kit}`)
  if (!existsSync(source)) throw new Error(`source does not exist: ${source}`)
  if (!existsSync(bundle)) throw new Error(`bundle tarball does not exist: ${bundle}`)
  const packed = await packRuntime(source, output, bundle, target)
  mkdirSync(join(kit, 'docs'), { recursive: true })
  writeFileSync(join(kit, 'build-inputs.json'), `${JSON.stringify(inputs(packed.prepared, packed.record), null, 2)}\n`)
  copyFileSync(join(source, 'docs/entitlement-catalog.json'), join(kit, 'docs/entitlement-catalog.json'))
  console.log(`runtime inputs prepared: ${output}`)
}

async function finalize(argv) {
  const got = flags(argv)
  const runtime = required(got, 'runtime')
  const policy = required(got, 'policy')
  const kit = required(got, 'kit')
  for (const key of Object.keys(got)) if (!['runtime', 'policy', 'kit'].includes(key)) throw new Error(`unexpected --${key}`)
  if (!existsSync(runtime)) throw new Error(`runtime does not exist: ${runtime}`)
  if (!existsSync(join(runtime, 'package.json')) || !existsSync(join(runtime, 'node_modules'))) throw new Error('runtime must already be materialized')
  rejectCheckout(runtime, '--runtime')
  rejectCheckout(kit, '--kit')
  rejectCheckout(policy, '--policy')
  if (!existsSync(join(policy, 'gateway.config.yaml'))) throw new Error('policy is missing gateway.config.yaml')
  const body = JSON.parse(readFileSync(join(kit, 'build-inputs.json'), 'utf8'))
  if (!Array.isArray(body.composerPackages) || body.composerPackages.some(name => typeof name !== 'string') || !body.features || !body.catalogBindings || !body.composition || !body.clientBuild) {
    throw new Error('build-inputs is missing management fields')
  }
  assertWebFrontendLock(runtime)
  const prepared = {
    composerPackages: new Set(body.composerPackages),
    features: body.features,
    catalogBindings: body.catalogBindings,
    composition: body.composition,
  }
  const release = await sealManagement(kit, runtime, policy, prepared, body.clientBuild)
  console.log(`runtime and management definitions sealed: ${release}`)
}

async function oneStep(argv) {
  const { rest, target } = takeTarget(argv)
  const [sourceArg, outputArg, bundleTarball] = rest
  argv = rest
  if (!sourceArg || !outputArg || !bundleTarball || argv.length !== 3) throw new Error('usage: node --import tsx/esm export-runtime.mjs <DSH build> <output> <Baoluo bundle tarball>')
  const source = resolve(sourceArg), output = resolve(outputArg)
  const packed = await packRuntime(source, output, bundleTarball, target)
  await run([resolve(process.execPath, '..', 'node_modules/npm/bin/npm-cli.js'), 'install', '--include=optional', '--no-audit', '--no-fund'], output)
  assertWebFrontendLock(output)
  const managementRelease = await sealManagement(source, output, packed.policy, packed.prepared, packed.record)
  console.log(`runtime and management definitions sealed: ${managementRelease}`)
}

async function main() {
  const [mode, ...rest] = process.argv.slice(2)
  if (mode === 'prepare') await prepare(rest)
  else if (mode === 'finalize') await finalize(rest)
  else await oneStep(process.argv.slice(2))
}

const entry = process.argv[1] ? resolve(process.argv[1]) : ''
if (entry === fileURLToPath(import.meta.url)) {
  try { await main() } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
