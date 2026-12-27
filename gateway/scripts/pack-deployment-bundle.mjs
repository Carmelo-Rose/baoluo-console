/** Deterministic baoluo-deployment-bundle packer (WINDOWS-BUILD-CONTRACT §3). */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import yaml from 'js-yaml'
import { formatTarget, parseTarget, selectPlatformPackages } from './platform-deps.mjs'

const EXACT = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/
const SHA = /^[0-9a-f]{40}$/
const jsType = new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: data => String(data) })
const schema = yaml.JSON_SCHEMA.extend(jsType)

// Windows' system tar reads package manifests but lacks the GNU flags used to
// make a reproducible archive. Keep this choice local to the output commands.
function archiveTools() {
  if (process.platform === 'win32') {
    const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true })
    if (git.status === 0 && isAbsolute(git.stdout.trim())) {
      const bin = resolve(git.stdout.trim(), '../../../usr/bin')
      const tar = join(bin, 'tar.exe')
      const gzip = join(bin, 'gzip.exe')
      if (existsSync(tar) && existsSync(gzip)) return { tar, gzip }
    }
  }
  return { tar: 'tar', gzip: 'gzip' }
}

export function packDeploymentBundle(options) {
  const epoch = process.env.SOURCE_DATE_EPOCH ?? ''
  if (!/^\d+$/.test(epoch)) throw new Error('SOURCE_DATE_EPOCH is required')
  const bc = requiredSha(options.bc, '--bc')
  const dsh = requiredSha(options.dsh, '--dsh')
  const overlays = list(options.overlay, '--overlay')
  const base = absolute(options.base, '--base')
  const webApp = absolute(options.webApp, '--web-app')
  const packageRoot = absolute(options.packageRoot, '--package-root')
  const tarballs = absolute(options.tarballs, '--tarballs')
  const out = absolute(options.out, '--out')
  const whitelistFile = absolute(
    options.whitelist ?? fileURLToPath(new URL('../bundle/deployment-packages.json', import.meta.url)),
    '--whitelist',
  )
  const required = new Set(whitelist(whitelistFile))
  const excluded = dependencyNames(base).union(dependencyNames(webApp))
  const derived = packageNames(overlays).difference(excluded)
  const extra = [...derived.difference(required)].sort()
  const missing = [...required.difference(derived)].sort()
  if (extra.length || missing.length) {
    throw new Error(`bundle package set does not match deployment-packages.json: extra ${extra.join(', ') || '-'}; missing ${missing.join(', ') || '-'}`)
  }
  const packed = packedManifests(tarballs)
  const sources = sourceManifests(packageRoot)
  const records = []
  for (const name of [...required].sort()) {
    const files = packed.get(name) ?? []
    if (files.length === 0) throw new Error(`missing package ${name}`)
    if (files.length > 1) throw new Error(`duplicate package ${name}`)
    const source = sources.get(name) ?? []
    if (source.length === 0) throw new Error(`missing source manifest ${name}`)
    if (source.length > 1) throw new Error(`duplicate package ${name}`)
    const version = files[0].version
    if (!EXACT.test(version)) throw new Error(`range version ${name}: ${version}`)
    if (source[0].version !== version) throw new Error(`version drift ${name}: source ${source[0].version} packed ${version}`)
    if (JSON.stringify(source[0].os ?? null) !== JSON.stringify(files[0].os ?? null) || JSON.stringify(source[0].cpu ?? null) !== JSON.stringify(files[0].cpu ?? null)) {
      throw new Error(`platform drift ${name}`)
    }
    records.push({ name, version, os: source[0].os, cpu: source[0].cpu, dependencies: source[0].dependencies, optionalDependencies: source[0].optionalDependencies, peerDependencies: source[0].peerDependencies, file: files[0].file })
  }
  const target = parseTarget(options.target ?? `${process.platform}-${process.arch}`)
  const selected = selectPlatformPackages(records, target)
  const dependencies = {}
  const optionalDependencies = {}
  const packages = {}
  for (const record of records) {
    if (selected.omitted.includes(record.name)) continue
    if (selected.optionalDependencies.includes(record.name)) optionalDependencies[record.name] = record.version
    else dependencies[record.name] = record.version
    packages[record.name] = { version: record.version, tarball: record.file, sha256: sha256(readFileSync(record.file)) }
  }
  const manifest = {
    name: 'baoluo-deployment-bundle',
    version: `1.0.3-bc.${bc.slice(0, 12)}.dsh.${dsh.slice(0, 12)}`,
    private: true,
    files: ['cordis.patch.yml'],
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    dependencies,
    ...(Object.keys(optionalDependencies).length > 0 ? { optionalDependencies } : {}),
    repository: { type: 'git', url: 'https://github.com/Carmelo-Rose/baoluo-console.git' },
  }
  const packageJson = `${JSON.stringify(manifest, null, 2)}\n`
  const patch = '[]\n'
  const stage = join(out + '.stage')
  rmSync(stage, { recursive: true, force: true })
  const root = join(stage, 'package')
  mkdirSync(root, { recursive: true })
  chmodSync(stage, 0o755)
  chmodSync(root, 0o755)
  writeFileSync(join(root, 'cordis.patch.yml'), patch)
  writeFileSync(join(root, 'package.json'), packageJson)
  chmodSync(join(root, 'cordis.patch.yml'), 0o644)
  chmodSync(join(root, 'package.json'), 0o644)
  const { tar, gzip } = archiveTools()
  const archived = spawnSync(tar, [
    '--sort=name', `--mtime=@${epoch}`, '--owner=0', '--group=0', '--numeric-owner', '--format=ustar',
    '-cf', '-', 'package',
  ], { cwd: stage })
  if (archived.status !== 0) throw new Error(`GNU tar failed: ${archived.error ?? archived.stderr}`)
  const gzipped = spawnSync(gzip, ['-n', '-9'], { input: archived.stdout })
  if (gzipped.status !== 0) throw new Error(`gzip failed: ${gzipped.error ?? gzipped.stderr}`)
  writeFileSync(out, gzipped.stdout)
  rmSync(stage, { recursive: true, force: true })
  const files = {
    'package/cordis.patch.yml': sha256(Buffer.from(patch)),
    'package/package.json': sha256(Buffer.from(packageJson)),
  }
  return {
    version: manifest.version,
    tarball: { file: out, sha256: sha256(gzipped.stdout) },
    files,
    packages,
    bc, dsh, epoch,
    generator: 'gateway/scripts/pack-deployment-bundle.mjs',
    target: formatTarget(target),
    omitted: selected.omitted,
  }
}

function whitelist(file) {
  const body = JSON.parse(readFileSync(file, 'utf8'))
  const names = body?.packages
  if (!Array.isArray(names) || names.some(name => typeof name !== 'string')) throw new Error('deployment-packages.json must list package names')
  if (new Set(names).size !== names.length) throw new Error('duplicate package in deployment-packages.json')
  return names
}

function packageNames(files) {
  const names = new Set()
  for (const file of files) {
    walk(yaml.load(readFileSync(file, 'utf8'), { schema }), value => {
      if (value && typeof value === 'object' && typeof value.name === 'string' && value.name.startsWith('@deepseek-ai/')) names.add(value.name)
    })
  }
  return names
}

function dependencyNames(file) {
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  return new Set(['dependencies', 'peerDependencies', 'optionalDependencies'].flatMap(key => Object.keys(manifest[key] ?? {})))
}

function packedManifests(dir) {
  const found = new Map()
  for (const file of readdirSync(dir).filter(name => name.endsWith('.tgz')).sort()) {
    const manifest = readPacked(join(dir, file))
    const list = found.get(manifest.name) ?? []
    list.push({ version: manifest.version, file: join(dir, file), os: manifest.os, cpu: manifest.cpu })
    found.set(manifest.name, list)
  }
  return found
}

function readPacked(file) {
  const result = spawnSync('tar', ['-xOzf', './' + basename(file), 'package/package.json'],
    { cwd: dirname(file), encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`invalid tarball ${basename(file)}`)
  let manifest
  try { manifest = JSON.parse(result.stdout) } catch { throw new Error(`invalid tarball manifest ${basename(file)}`) }
  if (typeof manifest?.name !== 'string' || typeof manifest.version !== 'string') throw new Error(`invalid tarball manifest ${basename(file)}`)
  return manifest
}

function sourceManifests(root) {
  const found = new Map()
  for (const file of walkFiles(root)) {
    if (basename(file) !== 'package.json' || file.split('/').includes('node_modules')) continue
    let manifest
    try { manifest = JSON.parse(readFileSync(file, 'utf8')) } catch { continue }
    if (typeof manifest?.name !== 'string' || !manifest.name.startsWith('@deepseek-ai/')) continue
    const list = found.get(manifest.name) ?? []
    list.push({
      version: typeof manifest.version === 'string' ? manifest.version : '',
      os: manifest.os,
      cpu: manifest.cpu,
      dependencies: manifest.dependencies,
      optionalDependencies: manifest.optionalDependencies,
      peerDependencies: manifest.peerDependencies,
    })
    found.set(manifest.name, list)
  }
  return found
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(path, out)
    else out.push(path)
  }
  return out
}

function walk(value, visit) {
  visit(value)
  if (Array.isArray(value)) value.forEach(item => walk(item, visit))
  else if (value && typeof value === 'object') Object.values(value).forEach(item => walk(item, visit))
}

function list(value, label) {
  const items = Array.isArray(value) ? value : value === undefined ? [] : [value]
  if (items.length === 0) throw new Error(`${label} is required`)
  return items.map(item => absolute(item, label))
}

function absolute(value, label) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.split('/').includes('..')) throw new Error(`${label} must be an absolute path`)
  return value
}

function requiredSha(value, label) {
  if (typeof value !== 'string' || !SHA.test(value)) throw new Error(`${label} must be a 40-character sha`)
  return value
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function flags(argv) {
  const out = { overlay: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) throw new Error(`unexpected argument ${token}`)
    const key = token.slice(2)
    const value = argv[++i]
    if (value === undefined) throw new Error(`${token} requires a value`)
    if (key === 'overlay') out.overlay.push(value)
    else {
      const field = key === 'web-app' ? 'webApp' : key === 'package-root' ? 'packageRoot' : key
      if (out[field] !== undefined) throw new Error(`duplicate ${token}`)
      out[field] = value
    }
  }
  return out
}

const entry = process.argv[1] ? resolve(process.argv[1]) : ''
if (entry === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(packDeploymentBundle(flags(process.argv.slice(2))))}\n`)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
