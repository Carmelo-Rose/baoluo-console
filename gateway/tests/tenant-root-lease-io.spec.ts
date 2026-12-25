import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

const fault = vi.hoisted(() => ({
  fsync: false, field: '' as string, missing: false, target: '' as string,
  lockStat: false, replaceLock: false, cleanupStat: false, close: false,
}))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    closeSync(fd: number) { fs.closeSync(fd); if (fault.close) throw new Error('injected close failure') },
    fsyncSync(fd: number) { if (fault.fsync) throw new Error('injected fsync failure'); fs.fsyncSync(fd) },
    statSync(path: import('node:fs').PathLike) {
      const isLock = String(path).endsWith('.gateway-owner.lock')
      if (isLock && fault.replaceLock) {
        fs.renameSync(path, String(path) + '.original')
        fs.writeFileSync(path, '{"id":"another-owner"}')
        throw new Error('injected replacement during initialization')
      }
      if (isLock && fault.lockStat) throw new Error('injected published stat failure')
      const value = fs.statSync(path, { bigint: true })
      if (fault.field && (isLock ? fault.target === 'lock' : fault.target === 'root')) {
        Object.defineProperty(value, fault.field, { value: fault.missing ? undefined : 0n })
      }
      return value
    },
    lstatSync(path: import('node:fs').PathLike) {
      if (fault.cleanupStat && String(path).endsWith('.gateway-owner.lock') && fs.existsSync(path)) throw new Error('injected cleanup verification failure')
      return fs.lstatSync(path, { bigint: true })
    },
  }
})

import { acquireTenantRoot } from '../src/tenant-root-lease.ts'

afterEach(() => Object.assign(fault, { fsync: false, field: '', missing: false, target: '', lockStat: false, replaceLock: false, cleanupStat: false, close: false }))

it.each(['dev', 'ino', 'birthtimeNs'])('rejects missing or zero %s for root and published lock', field => {
  for (const target of ['root', 'lock']) for (const missing of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), 'gateway-owner-invalid-'))
    Object.assign(fault, { field, missing, target })
    expect(() => acquireTenantRoot(root)).toThrow(/stable identity/)
    expect(existsSync(join(root, '.gateway-owner.lock'))).toBe(false)
  }
})

it('accepts and releases a normal local filesystem identity', () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-normal-'))
  const release = acquireTenantRoot(root)
  release.assertIdentity()
  release()
  expect(existsSync(join(root, '.gateway-owner.lock'))).toBe(false)
})

it('does not leave an owner lock when its initial fsync fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-io-'))
  fault.fsync = true
  expect(() => acquireTenantRoot(root)).toThrow('injected fsync failure')
  expect(existsSync(join(root, '.gateway-owner.lock'))).toBe(false)
  fault.fsync = false
  const release = acquireTenantRoot(root)
  const saved = readFileSync(join(root, '.gateway-owner.lock'), 'utf8')
  expect(() => acquireTenantRoot(root)).toThrow()
  expect(readFileSync(join(root, '.gateway-owner.lock'), 'utf8')).toBe(saved)
  release()
})

it('cleans its verified published lock when its stat fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-published-io-'))
  fault.lockStat = true
  expect(() => acquireTenantRoot(root)).toThrow('injected published stat failure')
  expect(existsSync(join(root, '.gateway-owner.lock'))).toBe(false)
  fault.lockStat = false
  const release = acquireTenantRoot(root)
  release()
})

it('preserves a replacement owner record during failed initialization', () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-replaced-io-'))
  fault.replaceLock = true
  expect(() => acquireTenantRoot(root)).toThrow(/owner record retained for operator verification/)
  expect(readFileSync(join(root, '.gateway-owner.lock'), 'utf8')).toBe('{"id":"another-owner"}')
  expect(existsSync(join(root, '.gateway-owner.lock.original'))).toBe(true)
})

it('retains the published lock and reports when cleanup cannot verify identity', () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-unverifiable-io-'))
  fault.lockStat = true
  fault.cleanupStat = true
  expect(() => acquireTenantRoot(root)).toThrow(/owner record retained for operator verification/)
  expect(existsSync(join(root, '.gateway-owner.lock'))).toBe(true)
})


it('retains a published owner lock and reports its path when close fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-close-'))
  const lock = join(root, '.gateway-owner.lock')
  fault.close = true
  let message = ''
  try { acquireTenantRoot(root) } catch (error) { message = String(error) }
  expect(message).toContain('injected close failure')
  expect(message).toContain(lock)
  expect(message).toContain('verify the previous Gateway, all backend process trees, and the owner lock')
  expect(existsSync(lock)).toBe(true)
  expect(readdirSync(root).filter(name => name.endsWith('.tmp'))).toEqual([])
})

it('retains a published lock and both errors when initialization and close fail', () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-close-both-'))
  fault.lockStat = true
  fault.close = true
  let message = ''
  try { acquireTenantRoot(root) } catch (error) { message = String(error) }
  expect(message).toContain('injected published stat failure')
  expect(message).toContain('injected close failure')
  expect(message).toContain(join(root, '.gateway-owner.lock'))
  expect(existsSync(join(root, '.gateway-owner.lock'))).toBe(true)
  expect(readdirSync(root).filter(name => name.endsWith('.tmp'))).toEqual([])
})

it('never removes a replaced lock when close also fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-close-replaced-'))
  fault.replaceLock = true
  fault.close = true
  expect(() => acquireTenantRoot(root)).toThrow(/injected replacement during initialization/)
  expect(readFileSync(join(root, '.gateway-owner.lock'), 'utf8')).toBe('{"id":"another-owner"}')
  expect(readdirSync(root).filter(name => name.endsWith('.tmp'))).toEqual([])
})

it('preserves an earlier failure and cleans only the temp file if close fails before publication', () => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-owner-close-before-'))
  fault.fsync = true
  fault.close = true
  let message = ''
  try { acquireTenantRoot(root) } catch (error) { message = String(error) }
  expect(message).toContain('injected fsync failure')
  expect(message).toContain('injected close failure')
  expect(existsSync(join(root, '.gateway-owner.lock'))).toBe(false)
  expect(readdirSync(root).filter(name => name.endsWith('.tmp'))).toEqual([])
})
