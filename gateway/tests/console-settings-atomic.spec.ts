import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeFileAtomicSync } from '../src/console-settings.ts'

const dirs: string[] = []

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bc-atomic-write-'))
  dirs.push(dir)
  return dir
}

function fsError(code: string): NodeJS.ErrnoException {
  const error = new Error(`mock ${code}`) as NodeJS.ErrnoException
  error.code = code
  return error
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('writeFileAtomicSync', () => {
  it('retries transient EPERM and EBUSY renames and leaves no staging file', () => {
    const dir = freshDir()
    const target = join(dir, 'hero-effects.cordis.patch.yml')
    const codes = ['EPERM', 'EBUSY']
    let calls = 0
    writeFileAtomicSync(target, 'enabled: true\n', {
      retryDelaysMs: [0, 0, 0],
      rename: (from, to) => {
        calls += 1
        const code = codes.shift()
        if (code !== undefined) throw fsError(code)
        renameSync(from, to)
      },
    })
    expect(calls).toBe(3)
    expect(readFileSync(target, 'utf8')).toBe('enabled: true\n')
    expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('cleans up the staging file when EPERM persists past retries', () => {
    const dir = freshDir()
    const target = join(dir, 'hero-effects.cordis.patch.yml')
    let calls = 0
    expect(() => {
      writeFileAtomicSync(target, 'enabled: true\n', {
        retryDelaysMs: [0, 0],
        rename: () => {
          calls += 1
          throw fsError('EPERM')
        },
      })
    }).toThrow('mock EPERM')
    expect(calls).toBe(3)
    expect(readdirSync(dir)).toEqual([])
  })

  it('does not retry non-retryable rename errors and removes the staging file', () => {
    const dir = freshDir()
    const target = join(dir, 'hero-effects.cordis.patch.yml')
    let calls = 0
    expect(() => {
      writeFileAtomicSync(target, 'enabled: true\n', {
        retryDelaysMs: [0, 0, 0],
        rename: () => {
          calls += 1
          throw fsError('ENOENT')
        },
      })
    }).toThrow('mock ENOENT')
    expect(calls).toBe(1)
    expect(readdirSync(dir)).toEqual([])
  })
})
