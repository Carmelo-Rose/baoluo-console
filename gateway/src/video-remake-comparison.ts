import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

interface ComparisonInput { id: string; version: number; source: string; final: string; binding?: string }
interface FileInfo { fingerprint: string; size: number }

const RETRY_MS = 60_000
const ENCODE_TIMEOUT_MS = 15 * 60_000
const MAX_QUEUED = 128
const SHA256 = /^[a-f0-9]{64}$/i

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

async function fileInfo(path: string): Promise<FileInfo> {
  const info = await stat(path, { bigint: true })
  if (!info.isFile() || info.size <= 0n) throw new Error('invalid comparison file')
  return {
    fingerprint: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':'),
    size: Number(info.size),
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

function encode(source: string, final: string, output: string): Promise<void> {
  const fit = 'setpts=PTS-STARTPTS,fps=25,scale=640:720:force_original_aspect_ratio=decrease:force_divisible_by=2,'
    + 'pad=640:720:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p'
  const filter = `[0:v:0]${fit}[left];[1:v:0]${fit}[right];[left][right]hstack=inputs=2:shortest=1[video]`
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
      '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm', '-i', source,
      '-protocol_whitelist', 'file', '-format_whitelist', 'mov', '-i', final,
      '-filter_complex_threads', '1', '-filter_complex', filter,
      '-map', '[video]', '-map', '1:a:0?', '-c:v', 'libx264', '-threads', '2',
      '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-af', 'apad',
      '-shortest', '-movflags', '+faststart', output,
    ], { stdio: 'ignore', windowsHide: true })
    const timer = setTimeout(() => { child.kill(); reject(new Error('comparison encoding timed out')) }, ENCODE_TIMEOUT_MS)
    timer.unref()
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error('comparison encoding failed'))
    })
  })
}

/** Background comparison videos. Callers supply trusted local source and delivery paths. */
export class RemakeComparisons {
  private readonly directory: string
  private readonly ready = new Map<string, string>()
  private readonly pending = new Set<string>()
  private readonly retryAfter = new Map<string, number>()
  private readonly queue: (() => Promise<void>)[] = []
  private running = false

  constructor(stateDir: string) {
    this.directory = join(stateDir, 'video-remake-comparisons')
  }

  async ensure(input: ComparisonInput): Promise<string | undefined> {
    if (!input.id || !Number.isSafeInteger(input.version) || input.version < 1) return undefined
    try {
      const [source, final] = await Promise.all([fileInfo(input.source), fileInfo(input.final)])
      const key = digest(JSON.stringify([input.id, input.version, input.source, input.final, source.fingerprint, final.fingerprint]))
      const path = this.ready.get(key)
      if (path !== undefined) {
        try { await fileInfo(path); return path } catch { this.ready.delete(key) }
      }
      if (this.pending.has(key) || (this.retryAfter.get(key) ?? 0) > Date.now() || this.pending.size >= MAX_QUEUED) return undefined
      this.pending.add(key)
      const snapshot = { ...input }
      this.queue.push(async () => {
        try {
          const result = await this.prepare(snapshot, source, final)
          if (this.ready.size >= 256) this.ready.delete(this.ready.keys().next().value!)
          this.ready.set(key, result)
          this.retryAfter.delete(key)
        } catch {
          if (this.retryAfter.size >= 256) this.retryAfter.delete(this.retryAfter.keys().next().value!)
          this.retryAfter.set(key, Date.now() + RETRY_MS)
        } finally { this.pending.delete(key) }
      })
      this.pump()
    } catch { /* Missing or inaccessible files can be retried by a later request. */ }
    return undefined
  }

  private pump(): void {
    if (this.running) return
    const next = this.queue.shift()
    if (next === undefined) return
    this.running = true
    // Start after the request has received its response.
    setImmediate(() => { void next().finally(() => { this.running = false; this.pump() }) })
  }

  private async prepare(input: ComparisonInput, source: FileInfo, final: FileInfo): Promise<string> {
    const unchanged = async (): Promise<void> => {
      const [a, b] = await Promise.all([fileInfo(input.source), fileInfo(input.final)])
      if (a.fingerprint !== source.fingerprint || b.fingerprint !== final.fingerprint) throw new Error('comparison inputs changed')
    }
    const [sourceHash, finalHash] = await Promise.all([sha256File(input.source), sha256File(input.final)])
    await unchanged()
    const name = digest(JSON.stringify([input.id, input.version, sourceHash, finalHash]))
    await mkdir(this.directory, { recursive: true })
    const output = join(this.directory, name + '.mp4')
    try { await fileInfo(output); return output } catch { /* No completed cached file. */ }
    const temporary = join(this.directory, name + '.' + randomUUID() + '.tmp.mp4')
    try {
      let copied = false
      // Read only from the operator's work area, never the tenant delivery directory.
      try {
        if (!input.binding) throw new Error('no producer binding')
        const manifestPath = input.binding + '.compare.json'
        const manifestInfo = await fileInfo(manifestPath)
        if (manifestInfo.size > 4096) throw new Error('invalid comparison manifest')
        const manifest: unknown = JSON.parse(await readFile(manifestPath, 'utf8'))
        if (typeof manifest !== 'object' || manifest === null) throw new Error('invalid comparison manifest')
        const m = manifest as Record<string, unknown>
        if (typeof m.sourceSha256 !== 'string' || typeof m.finalSha256 !== 'string' || typeof m.compareSha256 !== 'string'
          || !SHA256.test(m.compareSha256) || m.sourceSha256.toLowerCase() !== sourceHash || m.finalSha256.toLowerCase() !== finalHash) {
          throw new Error('comparison manifest does not match')
        }
        await copyFile(input.binding + '.compare.mp4', temporary)
        if (await sha256File(temporary) !== m.compareSha256.toLowerCase()) throw new Error('comparison hash does not match')
        copied = true
      } catch { await rm(temporary, { force: true }) }
      if (!copied) await encode(input.source, input.final, temporary)
      await fileInfo(temporary)
      await unchanged()
      await rename(temporary, output)
      return output
    } finally { await rm(temporary, { force: true }) }
  }
}
