import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../scripts/pack-deployment-bundle.mjs', import.meta.url))
const pipeline = fileURLToPath(new URL('../bundle/product-pipeline.cordis.yml', import.meta.url))
const compliance = fileURLToPath(new URL('../bundle/product-compliance.cordis.yml', import.meta.url))
const whitelistFile = fileURLToPath(new URL('../bundle/deployment-packages.json', import.meta.url))
const NAMES = JSON.parse(readFileSync(whitelistFile, 'utf8')).packages as string[]
const EPOCH = '1700000000'
const BC = 'a'.repeat(40)
const DSH = 'b'.repeat(40)
const roots: string[] = []

function version(name: string) {
  const index = NAMES.indexOf(name)
  return index === NAMES.length - 1 ? '2.0.0-rc.1' : `1.0.${index}`
}

function tarball(dir: string, name: string, packedVersion: string, fileName = `${name.replace('@', '').replace('/', '-')}-${packedVersion}.tgz`, extra: Record<string, unknown> = {}) {
  const stage = mkdtempSync(join(tmpdir(), 'pkg-'))
  mkdirSync(join(stage, 'package'))
  writeFileSync(join(stage, 'package/package.json'), `${JSON.stringify({ name, version: packedVersion, ...extra })}\n`)
  const packed = spawnSync('tar', ['-czf', '-', 'package'], { cwd: stage })
  rmSync(stage, { recursive: true, force: true })
  if (packed.status !== 0) throw new Error(packed.stderr.toString())
  writeFileSync(join(dir, fileName), packed.stdout)
}

function fixture(mutate?: (layout: { root: string, tarballs: string, names: string[] }) => void) {
  const root = mkdtempSync(join(tmpdir(), 'bundle-'))
  roots.push(root)
  const tarballs = join(root, 'tarballs')
  const packages = join(root, 'packages')
  mkdirSync(tarballs)
  mkdirSync(packages)
  writeFileSync(join(root, 'base.json'), `${JSON.stringify({ dependencies: {
    '@deepseek-ai/dsh-llm-pi-ai': '1.0.0',
    '@deepseek-ai/dsh-tool-jobs': '1.0.0',
    '@deepseek-ai/dsh-tool-generate-image': '1.0.0',
  } })}\n`)
  writeFileSync(join(root, 'web-app.json'), `${JSON.stringify({ dependencies: {
    '@deepseek-ai/dsh-tool-image-to-prompt': '1.0.0',
    '@deepseek-ai/dsh-tool-video-to-prompt': '1.0.0',
  } })}\n`)
  for (const name of NAMES) {
    const dir = join(packages, name.split('/')[1])
    mkdirSync(dir)
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name, version: version(name) })}\n`)
    tarball(tarballs, name, version(name))
  }
  tarball(tarballs, '@deepseek-ai/dsh-cli', '9.9.9')
  mutate?.({ root, tarballs, names: [...NAMES] })
  return root
}

function pack(root: string, extra: string[] = [], env: NodeJS.ProcessEnv = {}, out = join(root, 'bundle.tgz')) {
  return spawnSync(process.execPath, [script,
    '--overlay', pipeline, '--overlay', compliance,
    '--base', join(root, 'base.json'), '--web-app', join(root, 'web-app.json'),
    '--package-root', join(root, 'packages'), '--tarballs', join(root, 'tarballs'),
    '--out', out, '--bc', BC, '--dsh', DSH, ...extra,
  ], { encoding: 'utf8', env: { ...process.env, SOURCE_DATE_EPOCH: EPOCH, ...env } })
}

function archive(bytes: Buffer) {
  expect(bytes[0]).toBe(0x1f)
  expect(bytes[1]).toBe(0x8b)
  expect(bytes[3]).toBe(0)
  expect(bytes.readUInt32LE(4)).toBe(0)
  const raw = gunzipSync(bytes)
  const members = []
  let offset = 0
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const size = Number.parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*/, '').trim(), 8) || 0
    const field = (start: number, end: number) => header.subarray(start, end).toString('utf8').replace(/\0.*/, '')
    members.push({
      name: field(0, 100),
      mode: Number.parseInt(field(100, 108).trim(), 8),
      uid: Number.parseInt(field(108, 116).trim(), 8),
      gid: Number.parseInt(field(116, 124).trim(), 8),
      mtime: Number.parseInt(field(136, 148).trim(), 8),
      type: String.fromCharCode(header[156]),
      uname: field(265, 297),
      gname: field(297, 329),
    })
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return members
}

afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }) })

// Each fixture creates every deployment package in a separate process.
describe('deployment bundle', { timeout: 30_000 }, () => {
  it('packs the same bytes twice and includes the pipelined packages', () => {
    const first = fixture()
    const second = fixture()
    const packed = pack(first)
    const again = pack(second)
    expect(packed.status, packed.stderr).toBe(0)
    expect(again.status, again.stderr).toBe(0)
    const left = readFileSync(join(first, 'bundle.tgz'))
    const right = readFileSync(join(second, 'bundle.tgz'))
    expect(Buffer.compare(left, right)).toBe(0)
    const receipt = JSON.parse(packed.stdout)
    expect(receipt.tarball.sha256).toBe(createHash('sha256').update(left).digest('hex'))
    expect(receipt.version).toBe('1.0.3-bc.aaaaaaaaaaaa.dsh.bbbbbbbbbbbb')
    const body = JSON.parse(spawnSync('tar', ['-xOzf', '-', 'package/package.json'], { input: left, encoding: 'utf8' }).stdout)
    expect(Object.keys(body.dependencies)).toEqual(NAMES)
    expect(body.dependencies).toEqual(Object.fromEntries(NAMES.map(name => [name, version(name)])))
    expect(body.files).toEqual(['cordis.patch.yml'])
    expect(body.dsh.bundle.patch).toBe('./cordis.patch.yml')
    expect(spawnSync('tar', ['-xOzf', '-', 'package/cordis.patch.yml'], { input: left, encoding: 'utf8' }).stdout).toBe('[]\n')
    expect(Object.keys(receipt.packages)).toEqual(NAMES)
    const members = archive(left)
    expect(members.map(member => member.name)).toEqual(['package/', 'package/cordis.patch.yml', 'package/package.json'])
    expect(members[0]).toMatchObject({ mode: 0o755, uid: 0, gid: 0, mtime: 1700000000, type: '5', uname: '', gname: '' })
    expect(members[1]).toMatchObject({ mode: 0o644, uid: 0, gid: 0, mtime: 1700000000, type: '0', uname: '', gname: '' })
    expect(members[2]).toMatchObject({ mode: 0o644, uid: 0, gid: 0, mtime: 1700000000, type: '0' })
    expect(receipt.files['package/cordis.patch.yml']).toBe(createHash('sha256').update('[]\n').digest('hex'))
  })

  it('rejects a missing tarball, an overlay outside the whitelist, version drift, and duplicates', () => {
    const missing = fixture(layout => rmSync(join(layout.tarballs, `${NAMES[0].replace('@', '').replace('/', '-')}-${version(NAMES[0])}.tgz`)))
    expect(pack(missing).stderr).toContain(`missing package ${NAMES[0]}`)

    const extra = fixture(layout => writeFileSync(join(layout.root, 'extra.yml'), `${readFileSync(pipeline, 'utf8')}\n- name: '@deepseek-ai/dsh-not-audited'\n`))
    const extraResult = pack(extra, ['--overlay', join(extra, 'extra.yml')])
    expect(extraResult.stderr).toContain('extra @deepseek-ai/dsh-not-audited')

    const drift = fixture(layout => writeFileSync(join(layout.root, 'packages', NAMES[1].split('/')[1], 'package.json'), `${JSON.stringify({ name: NAMES[1], version: '9.9.9' })}\n`))
    expect(pack(drift).stderr).toContain(`version drift ${NAMES[1]}: source 9.9.9 packed ${version(NAMES[1])}`)

    const range = fixture(layout => {
      const name = NAMES[2]
      writeFileSync(join(layout.root, 'packages', name.split('/')[1], 'package.json'), `${JSON.stringify({ name, version: '^1.0.0' })}\n`)
      rmSync(join(layout.tarballs, `${name.replace('@', '').replace('/', '-')}-${version(name)}.tgz`))
      tarball(layout.tarballs, name, '^1.0.0', 'ranged.tgz')
    })
    expect(pack(range).stderr).toContain(`range version ${NAMES[2]}: ^1.0.0`)

    const duplicate = fixture(layout => tarball(layout.tarballs, NAMES[3], version(NAMES[3]), 'second.tgz'))
    expect(pack(duplicate).stderr).toContain(`duplicate package ${NAMES[3]}`)

    const duplicateSource = fixture(layout => {
      mkdirSync(join(layout.root, 'packages/again'))
      writeFileSync(join(layout.root, 'packages/again/package.json'), `${JSON.stringify({ name: NAMES[4], version: version(NAMES[4]) })}\n`)
    })
    expect(pack(duplicateSource).stderr).toContain(`duplicate package ${NAMES[4]}`)
  })

  it('drops a darwin-only package from win32 and linux bundle dependencies', () => {
    const name = NAMES[0]
    const stamp = (root: string) => {
      writeFileSync(join(root, 'packages', name.split('/')[1], 'package.json'), `${JSON.stringify({ name, version: version(name), os: ['darwin'] })}\n`)
      rmSync(join(root, 'tarballs', `${name.replace('@', '').replace('/', '-')}-${version(name)}.tgz`))
      tarball(join(root, 'tarballs'), name, version(name), undefined, { os: ['darwin'] })
    }
    const read = (file: string) => JSON.parse(spawnSync('tar', ['-xOzf', '-', 'package/package.json'],
      { input: readFileSync(file), encoding: 'utf8' }).stdout).dependencies
    const winRoot = fixture()
    stamp(winRoot)
    const win = pack(winRoot, ['--target', 'win32-x64'], {}, join(winRoot, 'win.tgz'))
    expect(win.status, win.stderr).toBe(0)
    expect(read(join(winRoot, 'win.tgz'))[name]).toBeUndefined()
    expect(Object.keys(read(join(winRoot, 'win.tgz')))).toEqual(NAMES.filter(item => item !== name))
    const linuxRoot = fixture()
    stamp(linuxRoot)
    const linux = pack(linuxRoot, ['--target', 'linux-x64'], {}, join(linuxRoot, 'linux.tgz'))
    expect(linux.status, linux.stderr).toBe(0)
    expect(read(join(linuxRoot, 'linux.tgz'))[name]).toBeUndefined()
    const darwinRoot = fixture()
    stamp(darwinRoot)
    const darwin = pack(darwinRoot, ['--target', 'darwin'], {}, join(darwinRoot, 'darwin.tgz'))
    expect(darwin.status, darwin.stderr).toBe(0)
    expect(read(join(darwinRoot, 'darwin.tgz'))[name]).toBe(version(name))
  })

  it('rejects a relative output and a missing source date', () => {
    const root = fixture()
    const relative = pack(root, [], {}, 'bundle.tgz')
    expect(relative.status).not.toBe(0)
    expect(relative.stderr).toContain('--out must be an absolute path')
    const undated = pack(root, [], { SOURCE_DATE_EPOCH: '' })
    expect(undated.stderr).toContain('SOURCE_DATE_EPOCH is required')
  })
})
