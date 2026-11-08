import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { assertWebFrontendLock } from '../scripts/export-runtime.mjs'

const script = fileURLToPath(new URL('../scripts/export-runtime.mjs', import.meta.url))
const roots: string[] = []

function layout() {
  const root = mkdtempSync(join(tmpdir(), 'export-mode-'))
  roots.push(root)
  const bin = join(root, 'bin')
  const sentinel = join(root, 'called')
  mkdirSync(bin)
  for (const name of ['npm', 'pnpm']) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "$0" >> '${sentinel}'\nexit 1\n`)
    chmodSync(join(bin, name), 0o755)
  }
  return { root, sentinel, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }
}

function run(args: string[]) {
  const box = layout()
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: box.env })
  return { ...box, result, called: existsSync(box.sentinel) }
}

afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }) })

describe('export-runtime modes', () => {
  it('rejects relative prepare and finalize paths before packing or installing', () => {
    const prepared = run(['prepare', '--source', 'relative', '--output', '/tmp/out', '--bundle', '/tmp/bundle.tgz', '--kit', '/tmp/kit'])
    expect(prepared.result.status).not.toBe(0)
    expect(prepared.result.stderr).toContain('--source must be an absolute path')
    expect(prepared.called).toBe(false)

    const unfinished = run(['prepare', '--source', '/tmp'])
    expect(unfinished.result.stderr).toContain('--output is required')
    expect(unfinished.called).toBe(false)

    const finalized = run(['finalize', '--runtime', 'relative', '--policy', '/tmp/policy', '--kit', '/tmp/kit'])
    expect(finalized.result.stderr).toContain('--runtime must be an absolute path')
    expect(finalized.called).toBe(false)

    const dotted = run(['finalize', '--runtime', '/tmp/runtime/../runtime', '--policy', '/tmp/policy', '--kit', '/tmp/kit'])
    expect(dotted.result.stderr).toContain('--runtime must be an absolute path')
    expect(dotted.called).toBe(false)
  })

  it('keeps the one-step usage and does not install during finalize', () => {
    const usage = run([])
    expect(usage.result.stderr).toContain('usage: node --import tsx/esm export-runtime.mjs <DSH build> <output> <Baoluo bundle tarball>')
    expect(usage.called).toBe(false)

    const box = layout()
    const runtime = join(box.root, 'runtime')
    const policy = join(box.root, 'policy')
    const kit = join(box.root, 'kit')
    mkdirSync(join(runtime, 'node_modules'), { recursive: true })
    mkdirSync(join(runtime, 'tarballs'), { recursive: true })
    mkdirSync(policy)
    mkdirSync(kit)
    writeFileSync(join(runtime, 'package.json'), '{}\n')
    const bytes = Buffer.from('packed-web-frontend')
    const file = 'deepseek-ai-dsh-web-frontend-1.0.0.tgz'
    writeFileSync(join(runtime, 'tarballs', file), bytes)
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
    writeFileSync(join(runtime, 'package-lock.json'), JSON.stringify({ packages: {
      '': { dependencies: { '@deepseek-ai/dsh-web-frontend': `file:tarballs/${file}` } },
      'node_modules/@deepseek-ai/dsh-web-frontend': { resolved: `file:tarballs/${file}`, integrity },
    } }))
    writeFileSync(join(policy, 'gateway.config.yaml'), 'harness: {}\n')
    writeFileSync(join(kit, 'build-inputs.json'), `${JSON.stringify({
      schemaVersion: 1, clientBuild: { id: 'example' }, composerPackages: ['@deepseek-ai/dsh-product-pipeline'],
      features: { features: [] }, catalogBindings: [], composition: { patches: [], rolePatches: {} },
    })}\n`)
    const result = spawnSync(process.execPath, [script, 'finalize', '--runtime', runtime, '--policy', policy, '--kit', kit], { encoding: 'utf8', env: box.env })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('entitlement-catalog.json')
    expect(existsSync(box.sentinel)).toBe(false)

    writeFileSync(join(kit, 'pnpm-workspace.yaml'), 'packages: []\n')
    const checkout = spawnSync(process.execPath, [script, 'finalize', '--runtime', runtime, '--policy', policy, '--kit', kit], { encoding: 'utf8', env: box.env })
    expect(checkout.stderr).toContain('--kit must not be a source checkout')
    expect(existsSync(box.sentinel)).toBe(false)
  })

  it('pins the web frontend lock to the packed tarball', () => {
    const root = mkdtempSync(join(tmpdir(), 'web-lock-'))
    roots.push(root)
    const bytes = Buffer.from('frontend')
    const file = 'deepseek-ai-dsh-web-frontend-1.2.3.tgz'
    mkdirSync(join(root, 'tarballs'))
    writeFileSync(join(root, 'tarballs', file), bytes)
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
    const lock = {
      packages: {
        '': { dependencies: { '@deepseek-ai/dsh-web-frontend': `file:tarballs/${file}` } },
        'node_modules/@deepseek-ai/dsh-web-frontend': { resolved: `file:tarballs/${file}`, integrity },
      },
    }
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify(lock))
    expect(() => assertWebFrontendLock(root)).not.toThrow()
    lock.packages['node_modules/@deepseek-ai/dsh-web-frontend'].resolved = 'https://registry.npmjs.org/@deepseek-ai/dsh-web-frontend/-/dsh-web-frontend-1.2.3.tgz'
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify(lock))
    expect(() => assertWebFrontendLock(root)).toThrow(/packed tarball|registry/)
    lock.packages['node_modules/@deepseek-ai/dsh-web-frontend'].resolved = `file:tarballs/${file}`
    lock.packages['node_modules/@deepseek-ai/dsh-web-frontend'].integrity = 'sha512-not-the-tarball'
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify(lock))
    expect(() => assertWebFrontendLock(root)).toThrow(/integrity does not match/)
  })
})
