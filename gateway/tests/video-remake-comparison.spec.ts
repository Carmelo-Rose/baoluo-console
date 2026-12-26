import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))

import { RemakeComparisons } from '../src/video-remake-comparison.ts'

const roots: string[] = []
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'remake-comparison-'))
  roots.push(root)
  const source = join(root, 'source.mp4')
  const final = join(root, 'final.mp4')
  writeFileSync(source, 'original')
  writeFileSync(final, 'delivery')
  return { root, source, final, binding: join(root, 'job-1-request'), id: 'job-1', version: 1 }
}
function hash(value: string): string { return createHash('sha256').update(value).digest('hex') }
function mockEncoder(code = 0) {
  mocks.spawn.mockImplementation((_command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { kill: () => true })
    if (code === 0) writeFileSync(args.at(-1)!, 'encoded comparison')
    setImmediate(() => child.emit('close', code))
    return child
  })
}
async function ready(comparisons: RemakeComparisons, input: ReturnType<typeof fixture>): Promise<string> {
  let path: string | undefined
  await vi.waitFor(async () => {
    path = await comparisons.ensure(input)
    expect(path).toBeDefined()
  }, { timeout: 5000, interval: 20 })
  return path!
}

afterEach(() => {
  mocks.spawn.mockReset()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('reuses only a prebuilt comparison with all three matching hashes', async () => {
  const input = fixture()
  writeFileSync(input.binding + '.compare.mp4', 'prebuilt')
  writeFileSync(input.binding + '.compare.json', JSON.stringify({
    sourceSha256: hash('original'), finalSha256: hash('delivery'), compareSha256: hash('prebuilt'),
  }))
  const comparisons = new RemakeComparisons(input.root)
  expect(await comparisons.ensure(input)).toBeUndefined()
  const path = await ready(comparisons, input)
  expect(readFileSync(path, 'utf8')).toBe('prebuilt')
  expect(await comparisons.ensure(input)).toBe(path)
  expect(mocks.spawn).not.toHaveBeenCalled()
})

it('falls back to ffmpeg when any prebuilt hash differs', async () => {
  const input = fixture()
  mockEncoder()
  writeFileSync(input.binding + '.compare.mp4', 'untrusted')
  writeFileSync(input.binding + '.compare.json', JSON.stringify({
    sourceSha256: hash('original'), finalSha256: hash('delivery'), compareSha256: hash('other'),
  }))
  const comparisons = new RemakeComparisons(input.root)
  const path = await ready(comparisons, input)
  expect(readFileSync(path, 'utf8')).toBe('encoded comparison')
  expect(mocks.spawn).toHaveBeenCalledTimes(1)
  expect(mocks.spawn.mock.calls[0][0]).toBe('ffmpeg')
  expect(mocks.spawn.mock.calls[0][1].join(' ')).toContain('hstack=inputs=2:shortest=1')
})

it('keeps versions and changed input files separate', async () => {
  const input = fixture()
  mockEncoder()
  const comparisons = new RemakeComparisons(input.root)
  const first = await ready(comparisons, input)
  const second = await ready(comparisons, { ...input, version: 2 })
  writeFileSync(input.final, 'new delivery content')
  const third = await ready(comparisons, { ...input, version: 2 })
  expect(new Set([first, second, third]).size).toBe(3)
  expect(readFileSync(first, 'utf8')).toBe('encoded comparison')
  expect(mocks.spawn).toHaveBeenCalledTimes(3)
})

it('deduplicates requests and runs one encoder at a time', async () => {
  const input = fixture()
  const children: EventEmitter[] = []
  mocks.spawn.mockImplementation((_command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { kill: () => true })
    children.push(child)
    writeFileSync(args.at(-1)!, 'encoded comparison')
    return child
  })
  const comparisons = new RemakeComparisons(input.root)
  await Promise.all([comparisons.ensure(input), comparisons.ensure(input), comparisons.ensure({ ...input, version: 2 })])
  await vi.waitFor(() => expect(children).toHaveLength(1))
  children[0].emit('close', 0)
  await vi.waitFor(() => expect(children).toHaveLength(2))
  children[1].emit('close', 0)
  await ready(comparisons, input)
  await ready(comparisons, { ...input, version: 2 })
  expect(mocks.spawn).toHaveBeenCalledTimes(2)
})

it('returns no path on encoding failure and backs off retries', async () => {
  const input = fixture()
  mockEncoder(1)
  const comparisons = new RemakeComparisons(input.root)
  expect(await comparisons.ensure(input)).toBeUndefined()
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1))
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(await comparisons.ensure(input)).toBeUndefined()
  expect(mocks.spawn).toHaveBeenCalledTimes(1)
  expect(await comparisons.ensure({ ...input, version: 0 })).toBeUndefined()
})
